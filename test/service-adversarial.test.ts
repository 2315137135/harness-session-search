import assert from "node:assert/strict";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { segmentTranscript } from "../src/segments.js";
import type { SessionService } from "../src/service.js";
import type { Adapter, Source, Transcript } from "../src/types.js";
import {
  clearSessionEnv,
  drainRaw,
  makeMessage,
  makeTranscript,
  piHeader,
  piRow,
  putTranscript,
  useService,
  useTempDir,
  writePiSession,
} from "./helpers.js";

const ts = "2026-11-20T12:00:00.000Z";
const piMsg = (id: string, parentId: string | null, role: string, content: unknown, extra = {}) =>
  piRow(id, parentId, role, content, extra, ts);

async function fixture(t: TestContext) {
  const root = useTempDir(t, "service-adversarial-");
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const { service } = useService(t, {
    dataDir: join(root, "index"),
    roots: { pi: sessions },
    embedding: { queryInstruction: "retrieve" },
  });
  return { service, sessions };
}

function memoryAdapter(values: Transcript[]): Adapter {
  return {
    source: values[0]!.info.source,
    async *discover() {
      for (const value of values) yield value.info;
    },
    async load(info) {
      return values.find((value) => value.info.nativeId === info.nativeId)!;
    },
    async *raw() {},
    async close() {},
  };
}

async function indexPi(service: SessionService, sessions: string, entries: unknown[]) {
  await writePiSession(sessions, "review.jsonl", [piHeader("review", 3, "/project", {}, ts), ...entries]);
  const indexed = await service.index({ sources: ["pi"], embed: false });
  assert.equal(indexed.imported, 1);
  assert.deepEqual(indexed.errors, []);
}

test("Pi index reuses persisted file metadata and force bypasses discovery caching", async (t) => {
  const { service, sessions } = await fixture(t);
  await indexPi(service, sessions, [piMsg("u", null, "user", "original")]);
  const path = join(sessions, "review.jsonl");
  const fixed = new Date("2026-11-20T12:00:00Z");
  await utimes(path, fixed, fixed);
  assert.equal((await service.index({ sources: ["pi"], embed: false })).updated, 1);
  const before = service.store.getInfo("pi:review")!;
  await writePiSession(sessions, "review.jsonl", [
    piHeader("review", 3, "/project", {}, ts),
    piMsg("u", null, "user", "changed at the same file timestamp"),
  ]);
  await utimes(path, fixed, fixed);
  const skipped = await service.index({ sources: ["pi"], embed: false });
  assert.equal(skipped.skipped, 1);
  assert.equal(skipped.imported, 0);
  assert.equal(service.store.getInfo("pi:review")!.stamp, before.stamp);
  assert.equal((await service.index({ sources: ["pi"], embed: false, force: true })).updated, 1);
  assert.match(service.store.messages("pi:review")[0]!.text, /changed at the same/);
});

test("current uses the bound Pi file, imports a fresh session and sees new messages without embeddings", async (t) => {
  const { service, sessions } = await fixture(t);
  clearSessionEnv(t);
  await indexPi(service, sessions, [
    piMsg("u", null, "user", "original constraint"),
    piMsg("a", "u", "assistant", "confirmed choice"),
  ]);
  service.store.removeSession("pi:review");
  const path = join(sessions, "review.jsonl");
  process.env.PI_SESSION_FILE = path;
  process.env.PI_SESSION_ID = "wrong-id";
  const before = await readFile(path, "utf8");
  const current = await service.current();
  assert.equal(current.session, "pi:review");
  assert.equal(current.messages, 2);
  const tail = await service.read({ session: "current", tail: 1 });
  assert.match(tail.text, /#2 assistant/);
  assert.doesNotMatch(tail.text, /#1 user/);

  const appended = `${before}${JSON.stringify(piMsg("u2", "a", "user", "fresh_after_compaction_marker"))}\n`;
  await writeFile(path, appended);
  assert.equal((await service.grep({ session: "current", pattern: "fresh_after_compaction_marker", refresh: false })).metrics?.matches, 0);
  assert.equal((await service.grep({ session: "current", pattern: "fresh_after_compaction_marker" })).metrics?.matches, 1);
  assert.equal(await readFile(path, "utf8"), appended);

  process.env.SESS_SESSION_ID = "pi:review";
  process.env.PI_SESSION_FILE = "/wrong/file.jsonl";
  assert.equal((await service.current()).session, "pi:review");
  delete process.env.SESS_SESSION_ID;
  delete process.env.PI_SESSION_FILE;
  delete process.env.PI_SESSION_ID;
  await assert.rejects(service.resolveSession("current"), /not bound/);
  process.env.SESS_SESSION_ID = "review";
  await assert.rejects(service.resolveSession("current"), /full source:session-id/);
});

test("Codex current imports its exact thread, refreshes read/grep and rejects ambiguous inherited bindings", async (t) => {
  const { service } = await fixture(t);
  clearSessionEnv(t);
  const id = "01a21b0a-2e01-7d72-b4f4-5bc704b4e13f";
  const value = makeTranscript(id, [makeMessage(1, "codex current constraint")], { source: "codex", stamp: "old" });
  const adapter = memoryAdapter([value]);
  const origDiscover = adapter.discover.bind(adapter);
  adapter.discover = async function* (options) {
    assert.deepEqual(options?.ids, [id]);
    yield* origDiscover(options);
  };
  service.adapter = async (source) => {
    assert.equal(source, "codex");
    return adapter;
  };
  process.env.CODEX_THREAD_ID = id;
  assert.equal((await service.current()).session, `codex:${id}`);
  assert.equal(service.store.getInfo(`codex:${id}`)?.nativeId, id);
  value.messages.push(makeMessage(2, "fresh_codex_current_marker"));
  value.info.stamp = "fresh";
  value.info.updatedAt += 1000;
  assert.match((await service.read({ session: "current", tail: 1 })).text, /fresh_codex_current_marker/);
  assert.equal((await service.grep({ session: "current", pattern: "fresh_codex_current_marker" })).metrics?.matches, 1);

  for (const key of ["PI_SESSION_FILE", "PI_SESSION_ID"]) {
    process.env[key] = "inherited-pi-binding";
    await assert.rejects(service.resolveSession("current"), /Conflicting current session bindings/);
    process.env.SESS_SESSION_ID = `codex:${id}`;
    assert.equal(await service.resolveSession("current"), `codex:${id}`);
    putTranscript(service, makeTranscript("explicit-pi", [makeMessage(1, "explicit override")]));
    process.env.SESS_SESSION_ID = "pi:explicit-pi";
    assert.equal(await service.resolveSession("current"), "pi:explicit-pi");
    delete process.env.SESS_SESSION_ID;
    delete process.env[key];
  }
  process.env.CODEX_THREAD_ID = "invalid thread id";
  await assert.rejects(service.resolveSession("current"), /native thread ID/);
  delete process.env.CODEX_THREAD_ID;
  await assert.rejects(service.resolveSession("current"), /not bound/);
});

test("timeline tail/from preserve chronological IDs across active gaps and direct source ID avoids fragments", async (t) => {
  const { service } = await fixture(t);
  putTranscript(service, makeTranscript("ranges", [
    ...Array.from({ length: 12 }, (_, i) => makeMessage(i + 1, `body ${i + 1}`, { active: i !== 10 })),
    makeMessage(13, "", { tools: ["bash"] }),
    makeMessage(14, "injected tail", { injected: true }),
  ]));
  const tail = await service.read({ session: "pi:ranges", tail: 3, maxChars: 4000, refresh: false });
  for (const seq of ["#9 ", "#10 ", "#12 "]) assert.ok(tail.text.includes(seq));
  assert.doesNotMatch(tail.text, /#11 assistant|#8 assistant|#13 assistant|#14 assistant/);
  assert.ok(tail.text.indexOf("#9 ") < tail.text.indexOf("#12 "));
  const from = await service.read({ session: "pi:ranges", from: 10, limit: 1, refresh: false });
  assert.match(from.text, /#10 assistant/);
  assert.ok(from.nextCursor);
  assert.match((await service.read({ session: "pi:ranges", from: 10, limit: 1, cursor: from.nextCursor, refresh: false })).text, /#12 assistant/);
  await assert.rejects(service.read({ session: "pi:ranges", from: 2, tail: 2, refresh: false }), /tail or from/);

  // Full source ID imports exact session without selecting fragment match
  service.adapter = async () => memoryAdapter([
    makeTranscript("specific", [makeMessage(1, "target")]),
    makeTranscript("specific-extra", [makeMessage(1, "other")]),
  ]);
  const read = await service.read({ session: "pi:specific", refresh: false });
  assert.match(read.text, /target/);
  assert.doesNotMatch(read.text, /other/);
  assert.equal(service.store.getInfo("pi:specific-extra"), undefined);
});

test("raw second-call and tool-result hit refs round-trip original text and continuation", async (t) => {
  const { service, sessions } = await fixture(t);
  const second = { type: "toolCall", id: "c2", name: "bash", arguments: { command: "second_call_marker_743" } };
  await indexPi(service, sessions, [
    piMsg("u", null, "user", "run commands"),
    piMsg("a", "u", "assistant", [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "first_file" } }, second]),
    piMsg("r", "a", "toolResult", [{ type: "text", text: "unrelated first line\nresult_marker_744\nlast line" }], { toolName: "bash", toolCallId: "c2" }),
  ]);
  const timeline = await service.read({ session: "pi:review", from: 2, limit: 1, refresh: false });
  const empty = await service.read({ ref: timeline.messages![0]!.ref, view: "raw", refresh: false });
  assert.equal(empty.raw!.text, "");
  assert.match(empty.text, /no dialogue text; tool data not included/);
  assert.match(empty.text, /--from 2 --to 2 --view tools --in tool_calls,tool_results/);

  const tools = await service.read({ session: "pi:review", message: 2, in: ["tool_calls", "tool_results"], view: "raw", refresh: false });
  const joined = tools.toolEntries!.map((e) => e.text).join("\n");
  assert.match(joined, /second_call_marker_743/);
  assert.match(joined, /result_marker_744/);

  const merged = await service.grep({ session: "pi:review", pattern: "line|result_marker_744", match: "regex", in: ["tool_results"], context: 1, refresh: false });
  assert.equal(merged.matches!.length, 1);
  assert.deepEqual(merged.matches![0]!.lines, [1, 2, 3]);
  assert.equal((await service.read({ ref: merged.matches![0]!.ref, refresh: false })).toolEntries![0]!.text, "unrelated first line\nresult_marker_744\nlast line");

  for (const [part, pattern, expected] of [
    ["tool_calls", "second_call_marker_743", JSON.stringify(second)],
    ["tool_results", "result_marker_744", "result_marker_744\nlast line"],
  ] as const) {
    const hits = await service.grep({ session: "pi:review", pattern, in: [part], context: 0, refresh: false });
    const target = /^ref=(.+)$/m.exec(hits.text)?.[1];
    assert.ok(target);
    const parsed = service.store.parseReference(target);
    assert.equal(parsed.part, part);
    assert.equal(service.store.message("pi:review", parsed.message), undefined);
    assert.equal(await drainRaw(service, { ref: target, maxChars: 13, refresh: false }), expected);
  }
});

test("active-branch grep excludes abandoned tool_calls/tool_results and injected parent context", async (t) => {
  const { service, sessions } = await fixture(t);
  await indexPi(service, sessions, [
    piMsg("parent", null, "user", "# Parent Conversation Context\nsynthetic_parent_marker_755"),
    piMsg("u", "parent", "user", "question"),
    piMsg("old-a", "u", "assistant", [{ type: "toolCall", id: "old-call", name: "bash", arguments: { command: "historical_marker_745" } }]),
    piMsg("old-result", "old-a", "toolResult", "historical_marker_745", { toolName: "bash", toolCallId: "old-call" }),
    piMsg("current", "u", "assistant", "current answer"),
  ]);
  assert.equal(service.store.message("pi:review", "old-a")!.active, false);
  assert.equal(service.store.message("pi:review", "parent")!.injected, true);
  assert.match((await service.search({ query: "synthetic_parent_marker_755", scope: "all", lexicalOnly: true })).text, /No matching/);
  assert.equal((await service.grep({ session: "pi:review", pattern: "synthetic_parent_marker_755", refresh: false })).metrics?.matches, 0);

  for (const part of ["tool_calls", "tool_results"] as const) {
    assert.equal((await service.grep({ session: "pi:review", pattern: "historical_marker_745", in: [part], branches: "all", refresh: false })).metrics?.matches, 1);
    const active = await service.grep({ session: "pi:review", pattern: "historical_marker_745", in: [part], branches: "active", refresh: false });
    assert.equal(active.metrics?.matches, 0);
    assert.doesNotMatch(active.text, /historical_marker_745/);
  }
});

test("search cursor paging works with unchanged options and rejects retrieval-mode switches", async (t) => {
  const { service } = await fixture(t);
  for (const id of ["one", "two", "three"])
    putTranscript(service, makeTranscript(id, [makeMessage(1, `pagination_marker_746 ${id}`)]));
  const opts = { query: "pagination_marker_746", scope: "all" as const, limit: 1, lexicalOnly: true };
  const first = await service.search(opts);
  assert.match(first.nextCursor!, /^c\.[A-Za-z0-9_-]{16}$/);
  const second = await service.search({ ...opts, cursor: first.nextCursor });
  assert.equal(second.metrics?.sessions, 1);
  assert.notEqual(second.results?.[0]?.sessionId, first.results?.[0]?.sessionId);

  service.cfg.embedding.enabled = true;
  const lexical = service.store.lexical("pagination_marker_746", {});
  service.vectors.search = async () => [{ segment: lexical[1]!.segment, score: 1 }];
  await assert.rejects(service.search({ ...opts, lexicalOnly: false, cursor: first.nextCursor }), /cursor/i);
});

test("parallel default-refresh reads succeed together and output budgets stay bounded", async (t) => {
  const { service } = await fixture(t);
  const old = makeTranscript("concurrent", [makeMessage(1, "old text")], { stamp: "old" });
  putTranscript(service, old);
  const changed = { ...old, info: { ...old.info, stamp: "new" }, messages: [makeMessage(1, "new text")] };
  const loaded = Promise.withResolvers<void>();
  const adapter = memoryAdapter([changed]);
  adapter.load = async () => {
    await loaded.promise;
    return changed;
  };
  service.adapter = async () => adapter;
  const requests = [
    service.read({ session: "pi:concurrent" }),
    service.grep({ session: "pi:concurrent", pattern: "new text" }),
  ];
  await new Promise<void>((r) => setImmediate(r));
  loaded.resolve();
  const failures = (await Promise.allSettled(requests)).filter((r) => r.status === "rejected");
  assert.deepEqual(failures, []);
  assert.equal(service.store.getInfo("pi:concurrent")!.stamp, "new");

  // Output budgets for huge tool runs and huge grep context lines
  putTranscript(service, makeTranscript("tool-budget", [makeMessage(1, "", { final: false, tools: Array(5000).fill("bash") })]));
  assert.ok((await service.read({ session: "pi:tool-budget", maxChars: 256, refresh: false })).text.length <= 1256);

  const lines = Array(21).fill("x".repeat(600)) as string[];
  lines[10] = "context_marker_747";
  putTranscript(service, makeTranscript("grep-budget", [makeMessage(1, lines.join("\n"))]));
  assert.ok((await service.grep({ session: "pi:grep-budget", pattern: "context_marker_747", context: 10, maxChars: 256, refresh: false })).text.length <= 1256);
});

test("index limit caps total across sources and rejects invalid limits before loading", async (t) => {
  const { service } = await fixture(t);
  let loads = 0;
  const adapters = new Map<Source, Adapter>(
    (["pi", "codex", "claude"] as const).map((source) => {
      const base = memoryAdapter([
        makeTranscript("a", [makeMessage(1, "first")], { source }),
        makeTranscript("b", [makeMessage(1, "second")], { source }),
      ]);
      const origLoad = base.load;
      base.load = async (info) => {
        loads++;
        return origLoad(info);
      };
      return [source, base];
    }),
  );
  service.adapter = async (source) => adapters.get(source)!;
  for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
    await assert.rejects(service.index({ sources: ["pi"], limit, embed: false }), /limit|integer|positive/i);
  assert.equal(loads, 0);
  assert.equal((await service.index({ limit: 1, embed: false })).imported, 1);
});

test("semantic filters track metadata changes and dead vector candidates do not hide live matches", async (t) => {
  const { service } = await fixture(t);
  service.vectors.embedder.identity = async () => "adversarial-fixed-model";
  service.vectors.embedder.embed = async (texts) =>
    texts.map((text) => (text.includes("live_marker_752") ? [0.8, 0.6, 0, 0] : [1, 0, 0, 0]));
  service.vectors.embedder.query = async () => [1, 0, 0, 0];

  const old = makeTranscript("metadata", [makeMessage(1, "metadata_marker_748", { active: false })], { cwd: "/old", stamp: "old" });
  putTranscript(service, old);
  const before = segmentTranscript(old)[0]!;
  await service.vectors.drain();
  const changed = { ...old, info: { ...old.info, stamp: "new", cwd: "/new" }, messages: [makeMessage(1, "metadata_marker_748", { active: true })] };
  assert.equal(before.id, segmentTranscript(changed)[0]!.id);
  assert.equal(before.hash, segmentTranscript(changed)[0]!.hash);
  putTranscript(service, changed);
  assert.equal(service.store.lexical("metadata_marker_748", { cwd: "/new" }).length, 1);
  await service.vectors.drain();
  assert.equal((await service.vectors.search("metadata_marker_748", { cwd: "/new" }, 10, true)).length, 1);

  for (let i = 0; i < 4; i++) putTranscript(service, makeTranscript(`dead-${i}`, [makeMessage(1, `obsolete_vector_${i}`)]));
  putTranscript(service, makeTranscript("live", [makeMessage(1, "live_marker_752")]));
  await service.vectors.drain();
  for (let i = 0; i < 4; i++) putTranscript(service, makeTranscript(`dead-${i}`, []));
  assert.equal((await service.vectors.search("semantic query", { cwd: "/project" }, 1, true)).length, 1);
  await service.vectors.optimize();
  assert.equal((await service.vectors.search("semantic query", { cwd: "/project" }, 1, true)).length, 1);
});

test("search excerpts stay within segment boundaries and empty user turns break carried questions", async (t) => {
  const { service } = await fixture(t);
  const original = `${" ".repeat(3100)}boundary_marker_749${" ".repeat(200)}outside_segment_marker_750${" ".repeat(3000)}`;
  const value = makeTranscript("excerpt-boundary", [makeMessage(1, original)]);
  const matching = segmentTranscript(value).filter((s) => s.text.includes("boundary_marker_749"));
  assert.equal(matching.length, 1);
  assert.ok(!matching[0]!.text.includes("outside_segment_marker_750"));
  putTranscript(service, value);
  const result = await service.search({ query: "boundary_marker_749", scope: "all", lexicalOnly: true });
  assert.match(result.text, /boundary_marker_749/);
  assert.doesNotMatch(result.text, /outside_segment_marker_750/);

  const qVal = makeTranscript("question-boundary", [
    makeMessage(1, "old_question_marker_753", { role: "user", final: false }),
    makeMessage(2, "a".repeat(5000)),
    makeMessage(3, "", { role: "user", final: false }),
    makeMessage(4, `new_answer_marker_754 ${"b".repeat(5000)}`),
  ]);
  const answer = segmentTranscript(qVal).find((s) => s.text.includes("new_answer_marker_754"));
  assert.ok(answer);
  assert.equal(answer.text.includes("old_question_marker_753"), false);
});
