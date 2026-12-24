import { parentPort, workerData } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { markdownPreview, previewText } from "../presentation.js";
import { SessionService, type Result, type TimelineItem } from "../service.js";
import { sessionId } from "../types.js";
import {
  searchOptions,
  type Request,
  type Response,
  type WorkerConfig,
  type PreviewItem,
  type UserPrompt,
} from "./protocol.js";

const port = parentPort!;
const send = (response: Response) => port.postMessage(response);
let service: SessionService;
let closing = false;
let controller: AbortController | undefined;
let pending: Extract<Request, { type: "search" }> | undefined;
let searching = false;
const tasks = new Set<Promise<void>>();
try {
  service = new SessionService(workerData as WorkerConfig);
  port.on("message", (request: Request) => {
    if (request.type === "close") {
      if (closing) return;
      closing = true;
      pending = undefined;
      controller?.abort();
      void Promise.allSettled([...tasks])
        .then(() => service.close())
        .then(() => {
          send({ type: "closed" });
          port.close();
        })
        .catch((error) => {
          send({ type: "fatal", error: error.message });
          port.close();
        });
      return;
    }
    if (closing) return;
    if (request.type === "cancel") {
      pending = undefined;
      controller?.abort();
      return;
    }
    if (request.type === "search") {
      pending = request;
      controller?.abort();
      pump();
      return;
    }
    track(
      (async () => {
        try {
          const result =
            request.type === "preview"
              ? preview(request.session)
              : request.type === "info"
                ? await service.info(request.session, false)
                : request.type === "message"
                  ? await service.read({
                      session: request.session,
                      message: request.message,
                      view: "raw",
                      maxChars: 40_000,
                      refresh: false,
                      cursor: request.cursor,
                    })
                  : await service.read({
                      session: request.session,
                      from: request.from,
                      view: request.full ? "raw" : "preview",
                      skipInjected: request.full,
                      limit: 24,
                      maxChars: request.full ? 40_000 : 24_000,
                      refresh: false,
                      cursor: request.cursor,
                    });
          if (
            request.type === "read" &&
            request.full &&
            result.messages?.length
          ) {
            const sid = service.store.resolve(request.session);
            let prompt = service.store.db
              .prepare(
                "SELECT seq, substr(text,1,1200) AS text FROM messages WHERE session_id=? AND active=1 AND injected=0 AND role='user' AND sess_has_text(text)=1 AND seq<=? ORDER BY seq DESC LIMIT 1",
              )
              .get(sid, result.messages[0].firstSeq) as UserPrompt | undefined;
            for (const item of result.messages as PreviewItem[]) {
              if (
                !item.injected &&
                item.role === "user" &&
                item.kind === "message" &&
                !item.raw?.offset &&
                item.text.trim()
              )
                prompt = { seq: item.firstSeq, text: item.text.slice(0, 1200) };
              item.userPrompt = prompt;
            }
          }
          send({ type: request.type, id: request.id, result });
        } catch (error) {
          send({
            type: "error",
            id: request.id,
            error: (error as Error).message,
          });
        }
      })(),
    );
  });
  send({ type: "ready", agents: service.store.agents().map((a) => a.name) });
} catch (error) {
  send({ type: "fatal", error: (error as Error).message });
  port.close();
}

function track(task: Promise<void>) {
  tasks.add(task);
  void task.finally(() => tasks.delete(task));
}
function pump() {
  if (searching || !pending || closing) return;
  const request = pending;
  pending = undefined;
  searching = true;
  controller = new AbortController();
  const signal = controller.signal;
  track(
    (async () => {
      const started = performance.now();
      try {
        const q = request.options;
        if (!q.query.trim()) {
          const rows = service.store
            .recent({
              cwd: q.scope === "all" ? undefined : q.cwd,
              sources: q.sources,
              agent: q.agent,
            })
            .map((info) => ({
              sessionId: sessionId(info),
              agent: info.agent,
              title: info.title,
              cwd: info.cwd,
              updatedAt: info.updatedAt,
            }));
          send({
            type: "search",
            id: request.id,
            phase: "recent",
            rows,
            ms: performance.now() - started,
          });
          return;
        }
        const options = { ...searchOptions(q, signal), refresh: false };
        const keyword = await service.search({ ...options, lexicalOnly: true });
        signal.throwIfAborted();
        send({
          type: "search",
          id: request.id,
          phase: "keyword",
          rows: keyword.results ?? [],
          ms: performance.now() - started,
        });
        if (!service.cfg.embedding.enabled) return;
        await delay(
          Math.max(0, 250 - (performance.now() - started)),
          undefined,
          { signal },
        );
        const semantic = await service.search(options);
        signal.throwIfAborted();
        send({
          type: "search",
          id: request.id,
          phase: "semantic",
          rows: semantic.results ?? [],
          warnings: semantic.warnings,
          ms: performance.now() - started,
        });
      } catch (error) {
        if (!signal.aborted)
          send({
            type: "error",
            id: request.id,
            error: (error as Error).message,
          });
      } finally {
        searching = false;
        controller = undefined;
        pump();
      }
    })(),
  );
}

function preview(session: string): Result {
  const sid = service.store.resolve(session);
  const pick = (role: string, order: string) =>
    (
      service.store.db
        .prepare(
          `SELECT native_id FROM messages WHERE session_id=? AND active=1 AND injected=0 AND role=? AND sess_has_text(text)=1 ORDER BY seq ${order} LIMIT 1`,
        )
        .get(sid, role) as { native_id: string } | undefined
    )?.native_id;
  const ids = [
    ...new Set(
      [
        pick("user", "ASC"),
        pick("user", "DESC"),
        pick("assistant", "DESC"),
      ].filter((id): id is string => !!id),
    ),
  ];
  const messages: PreviewItem[] = ids
    .map((id): TimelineItem => {
      const m = service.store.message(sid, id)!;
      const excerpt = markdownPreview(
        m.text,
        m.role === "assistant" ? 12_000 : 1800,
      );
      const ref = service.store.reference(sid, m.nativeId);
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
        text: previewText(excerpt),
        preview: excerpt,
      };
    })
    .sort((a, b) => a.firstSeq - b.firstSeq);
  const countGap = service.store.db.prepare(
    "SELECT count(*) AS count FROM messages WHERE session_id=? AND active=1 AND injected=0 AND role IN ('user','assistant') AND seq>? AND seq<?",
  );
  for (let i = 1; i < messages.length; i++) {
    messages[i].omittedBefore = (
      countGap.get(sid, messages[i - 1].lastSeq, messages[i].firstSeq) as {
        count: number;
      }
    ).count;
  }
  return { session: sid, messages, text: "" };
}
