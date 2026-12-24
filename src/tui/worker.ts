import { parentPort, workerData } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { markdownPreview, previewText } from "../presentation.js";
import { SessionService, type Result, type TimelineItem } from "../service.js";
import { sessionId } from "../types.js";
import * as proto from "./protocol.js";

const port = parentPort!;
const send = (res: proto.Response) => port.postMessage(res);
type Stmt = ReturnType<SessionService["store"]["db"]["prepare"]>;
let service: SessionService;
let stmts: { prompt: Stmt; pickAsc: Stmt; pickDesc: Stmt; countGap: Stmt };
let closing = false;
let controller: AbortController | undefined;
let pending: Extract<proto.Request, { type: "search" }> | undefined;
let pendingPreview: Extract<proto.Request, { type: "preview" }> | undefined;
let searching = false;
let previewQueued = false;
const tasks = new Set<Promise<void>>();
const toRow = (h: proto.SessionRow): proto.SessionRow => ({
  sessionId: h.sessionId,
  agent: h.agent,
  title: h.title,
  cwd: h.cwd,
  updatedAt: h.updatedAt,
  messageNumber: h.messageNumber,
});
const slim = (res: Result, drop = false): Result => ({
  ...res,
  text: "",
  ...(drop && res.messages ? { messages: res.messages.map(({ preview: _p, ...m }) => m) } : {}),
});
try {
  service = new SessionService(workerData as proto.WorkerConfig);
  const db = service.store.db;
  const w = "WHERE session_id=? AND active=1 AND injected=0";
  const txt = "trim(text, char(9,10,13,32)) != ''";
  const pickSql = (ord: string) =>
    `SELECT native_id FROM messages ${w} AND role=? AND ${txt} ORDER BY seq ${ord} LIMIT 1`;
  stmts = {
    prompt: db.prepare(
      `SELECT seq, substr(text,1,1200) AS text FROM messages ${w} AND role='user' AND ${txt} AND seq<=? ORDER BY seq DESC LIMIT 1`,
    ),
    pickAsc: db.prepare(pickSql("ASC")),
    pickDesc: db.prepare(pickSql("DESC")),
    countGap: db.prepare(
      `SELECT count(*) AS count FROM messages ${w} AND role IN ('user','assistant') AND seq>? AND seq<?`,
    ),
  };
  port.on("message", (req: proto.Request) => {
    if (req.type === "close") {
      if (closing) return;
      closing = true;
      pending = pendingPreview = undefined;
      controller?.abort();
      void Promise.allSettled([...tasks])
        .then(() => service.close())
        .then(() => send({ type: "closed" }))
        .catch((err) => send({ type: "fatal", error: err.message }))
        .finally(() => port.close());
      return;
    }
    if (closing) return;
    if (req.type === "cancel") {
      pending = undefined;
      return controller?.abort();
    }
    if (req.type === "search") {
      pending = req;
      controller?.abort();
      return pump();
    }
    if (req.type === "preview") return enqueuePreview(req);
    track(handleRpc(req));
  });
  send({ type: "ready", agents: service.store.agents().map((a) => a.name) });
} catch (err) {
  send({ type: "fatal", error: (err as Error).message });
  port.close();
}
function track(task: Promise<void>) {
  tasks.add(task);
  void task.finally(() => tasks.delete(task));
}
async function handleRpc(req: Extract<proto.Request, { type: "info" | "message" | "read" }>) {
  try {
    let res: Result;
    if (req.type === "info") res = await service.info(req.session, false);
    else {
      const msg = req.type === "message";
      const raw = msg || !!req.full;
      const opt = msg
        ? { message: req.message }
        : { from: req.from, skipInjected: req.full, limit: 24 };
      res = await service.read({
        session: req.session,
        refresh: false,
        cursor: req.cursor,
        view: raw ? "raw" : "preview",
        maxChars: raw ? 40_000 : 24_000,
        ...opt,
      });
    }
    if (req.type === "read" && req.full && res.messages?.length) {
      const sid = service.store.resolve(req.session);
      let prompt = stmts.prompt.get(sid, res.messages[0].firstSeq) as proto.UserPrompt | undefined;
      for (const m of res.messages as proto.PreviewItem[]) {
        if (
          !m.injected &&
          m.role === "user" &&
          m.kind === "message" &&
          !m.raw?.offset &&
          m.text.trim()
        )
          prompt = { seq: m.firstSeq, text: m.text.slice(0, 1200) };
        m.userPrompt = prompt;
      }
    }
    send({ type: req.type, id: req.id, result: slim(res, req.type === "read") });
  } catch (err) {
    send({ type: "error", id: req.id, error: (err as Error).message });
  }
}
function enqueuePreview(req: Extract<proto.Request, { type: "preview" }>) {
  if (pendingPreview)
    send({
      type: "preview",
      id: pendingPreview.id,
      result: { session: pendingPreview.session, messages: [], text: "" },
    });
  pendingPreview = req;
  if (previewQueued) return;
  previewQueued = true;
  setImmediate(() => {
    previewQueued = false;
    const next = pendingPreview;
    pendingPreview = undefined;
    if (!next || closing) return;
    try {
      send({ type: "preview", id: next.id, result: preview(next.session) });
    } catch (err) {
      send({ type: "error", id: next.id, error: (err as Error).message });
    }
  });
}
async function runSearch(req: Extract<proto.Request, { type: "search" }>, signal: AbortSignal) {
  const t0 = performance.now();
  const emit = (
    phase: "recent" | "keyword" | "semantic",
    rows: proto.SessionRow[],
    warnings?: string[],
  ) => send({ type: "search", id: req.id, phase, rows, warnings, ms: performance.now() - t0 });
  try {
    const q = req.options;
    if (!q.query.trim()) {
      const list = service.store.recent({
        cwd: q.scope === "all" ? undefined : q.cwd,
        sources: q.sources,
        agent: q.agent,
      });
      return emit(
        "recent",
        list.map((i) => toRow({ ...i, sessionId: sessionId(i) })),
      );
    }
    const opts = { ...proto.searchOptions(q, signal), refresh: false };
    const kw = await service.search({ ...opts, lexicalOnly: true });
    signal.throwIfAborted();
    emit("keyword", (kw.results ?? []).map(toRow));
    if (!service.cfg.embedding.enabled) return;
    const wait = Math.max(0, 250 - (performance.now() - t0));
    if (!req.immediate && wait) await delay(wait, undefined, { signal });
    const sem = await service.search(opts);
    signal.throwIfAborted();
    emit("semantic", (sem.results ?? []).map(toRow), sem.warnings);
  } catch (err) {
    if (!signal.aborted) send({ type: "error", id: req.id, error: (err as Error).message });
  } finally {
    searching = false;
    controller = undefined;
    pump();
  }
}
function pump() {
  if (searching || !pending || closing) return;
  const req = pending;
  pending = undefined;
  searching = true;
  controller = new AbortController();
  track(runSearch(req, controller.signal));
}
function preview(session: string): Result {
  const sid = service.store.resolve(session);
  const pick = (s: Stmt, r: string) =>
    (s.get(sid, r) as { native_id: string } | undefined)?.native_id;
  const ids = [
    ...new Set(
      [
        pick(stmts.pickAsc, "user"),
        pick(stmts.pickDesc, "user"),
        pick(stmts.pickDesc, "assistant"),
      ].filter((x): x is string => !!x),
    ),
  ];
  const messages: proto.PreviewItem[] = ids
    .map((id): TimelineItem => {
      const m = service.store.message(sid, id)!;
      const ref = service.store.reference(sid, m.nativeId);
      const text = previewText(markdownPreview(m.text, m.role === "assistant" ? 12_000 : 1800));
      return {
        kind: "message",
        firstSeq: m.seq,
        lastSeq: m.seq,
        messageCount: 1,
        toolCount: 0,
        tools: {},
        active: m.active,
        branch: m.branch,
        role: m.role,
        ref,
        endRef: ref,
        final: m.final,
        injected: false,
        text,
      };
    })
    .sort((a, b) => a.firstSeq - b.firstSeq);
  for (let i = 1; i < messages.length; i++) {
    const g = stmts.countGap.get(sid, messages[i - 1].lastSeq, messages[i].firstSeq) as {
      count: number;
    };
    messages[i].omittedBefore = g.count;
  }
  return { session: sid, messages, text: "" };
}
