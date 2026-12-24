import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { config } from "../src/config.js";
import { operationArguments, operationSegments } from "../src/operations.js";
import { segmentTranscript } from "../src/segments.js";
import { SessionService } from "../src/service.js";
import type { ToolCall } from "../src/types.js";
import { estimateTokens, parseRef } from "../src/util.js";
import {
  makeMessage,
  makeTranscript,
  piHeader,
  piRow,
  piToolTurn,
  putTranscript,
  putTranscriptWithOps,
  useService,
  writePiSession,
} from "./helpers.js";

function opsTranscript(id = "operations", command = "xmind inspect map.xmind") {
  return makeTranscript(
    id,
    [makeMessage(1, `整理资料 ${id}`, { nativeId: "u", locator: "u", role: "user", ts: 1, final: false })],
    { cwd: "/home/test/work/code/demo", createdAt: 1, updatedAt: 2, stamp: "1" },
    {
      calls: [
        { name: "bash", arguments: { command }, nativeId: "a/call/0", seq: 2, ts: 2, active: true, injected: false, branch: "main" },
      ],
    },
  );
}

test("operation extraction is static, bounded and records skill loads and external paths without source payloads", async (t) => {
  const { dir } = useService(t, { prefix: "sess-operations-" });
  const path = join(dir, "skills", "xmind-file", "SKILL.md");
  await mkdir(join(dir, "skills", "xmind-file"), { recursive: true });
  await writeFile(path, `---\nname: xmind-file\ndescription: >-\n  编辑和校验思维导图 ${"说明".repeat(100)}\n---\n正文不索引`);
  const tr = opsTranscript();
  const base = tr.calls![0]!;
  const call = (name: string, args: unknown, n: number): ToolCall => ({ ...base, name, arguments: args, nativeId: `a/call/${n}`, seq: n + 2 });
  tr.calls = [
    call("codemode", { code: `const p = ${JSON.stringify(path)}; await tools.read({path:p}); await tools.bash({command:'xmind inspect map.xmind'}); globalThis.extractionMustNotRun = true;` }, 0),
    call("functions.exec_command", { cmd: "sctl tabs; cd /home/test/work/code/other; git status; cat ./README.md", workdir: tr.info.cwd }, 1),
    call("read", { path: "/home/test/work/code/demo/sub/file.ts" }, 2),
    call("write", { path: "/home/test/.agents/skills/not-loaded/SKILL.md", content: "payload" }, 3),
    call("bash", { command: "echo 'ffmpeg /home/test/work/code/fake'; sed -n '/not-a-directory/p' file; python3 -c 'print(\"/home/test/work/code/fake\")'" }, 4),
    { ...call("bash", { command: "ollama list" }, 5), injected: true },
    { ...call("bash", { command: "ffmpeg -version" }, 6), active: false, branch: "abandoned" },
  ];
  const segments = await operationSegments(tr);
  assert.equal(segments.length, 2);
  const active = segments.find((s) => s.active)!;
  assert.ok(estimateTokens(active.text) <= 650);
  for (const pat of [/Skill xmind-file/, /编辑和校验思维导图/, /命令 xmind/, /命令 sctl/, /cwd外目录 \/home\/test\/work\/code\/other/])
    assert.match(active.text, pat);
  assert.doesNotMatch(active.text, /not-loaded|fake|not-a-directory|ollama|ffmpeg|正文不索引|payload/);
  assert.ok(active.evidence!.find((r) => r.kind === "skill")!.description!.length <= 96);
  assert.equal((globalThis as any).extractionMustNotRun, undefined);
  assert.equal(parseRef(active.evidence!.find((r) => r.name === "xmind")!.ref).message, "a/call/0");
  assert.deepEqual(operationArguments({ path: "x", payload: "secret", content: "huge" }), { path: "x" });
  assert.deepEqual(await operationSegments({ ...tr, calls: [] }), []);
});

test("Pi indexes operation-only clues automatically and their search refs read the original calls", async (t) => {
  const { dir, service } = useService(t, { prefix: "sess-operations-" });
  service.cfg.roots.pi = dir;
  const ts = "2026-11-01T00:00:00.000Z";
  await writePiSession(dir, "session.jsonl", [
    piHeader("native-ops", 3, "/home/test/project", {}, ts),
    piRow("u", null, "user", "帮我处理这份资料", {}, ts),
    ...piToolTurn({ id: "a", resId: "r", parentId: "u", callId: "call", command: "xmind inspect map.xmind", result: [{ type: "text", text: "output_not_for_embedding" }], timestamp: ts }),
  ]);
  assert.equal((await service.index({ sources: ["pi"], embed: false })).created, 1);
  assert.equal((await service.search({ query: "xmind", scope: "all" })).results!.length, 0);
  const result = await service.search({ query: "xmind", scope: "all", ops: true });
  assert.equal(result.results!.length, 1);
  assert.match(result.text, /线索/);
  assert.match(result.text, /不代表成功/);
  assert.match(result.text, /<result [^>]*hit="operations"[^>]*>\n#2 tool · 操作线索 · 命中 · ref="r\.[\w-]+"/);
  assert.equal((result.text.match(/command=xmind/g) ?? []).length, 1);
  assert.doesNotMatch(result.text, /会话操作线索|命令 xmind/);
  const hit = result.results![0]!;
  assert.equal(hit.sessionId, "pi:native-ops");
  assert.ok(hit.via.includes("operations-keyword"));
  assert.ok(hit.operations!.some((e) => e.kind === "command" && e.name === "xmind"));
  const raw = await service.read({ ref: hit.ref, refresh: false });
  assert.equal(raw.toolEntries![0]!.part, "tool_calls");
  assert.match(raw.toolEntries![0]!.text, /xmind inspect map.xmind/);
  assert.equal((await service.search({ query: "output_not_for_embedding", scope: "all", ops: true })).results!.length, 0);
  assert.equal((await service.index({ sources: ["pi"], embed: false })).skipped, 1);
  service.store.db.exec("UPDATE sessions SET projection='dialogue-v1'");
  assert.equal((await service.index({ sources: ["pi"], embed: false })).updated, 1);
  assert.equal((await service.index({ sources: ["pi"], embed: false })).skipped, 1);
  assert.equal(service.store.db.prepare("SELECT count(*) n FROM segments WHERE kind='operations'").get()!.n, 1);
});

test("operation search keeps identical tool distributions separate, merges each session and binds filters and pagination", async (t) => {
  const { service } = useService(t);
  for (let i = 0; i < 8; i++) await putTranscriptWithOps(service, opsTranscript(`session-${i}`));
  const other = opsTranscript("other");
  other.info.cwd = "/different";
  await putTranscriptWithOps(service, other);
  const abandoned = opsTranscript("abandoned", "ffmpeg -version");
  abandoned.calls![0]!.active = false;
  await putTranscriptWithOps(service, abandoned);

  const opts = { query: "xmind", cwd: opsTranscript().info.cwd, ops: true, lexicalOnly: true, limit: 3 };
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const result = await service.search({ ...opts, cursor });
    ids.push(...result.results!.map((r) => r.sessionId));
    assert.ok(result.results!.every((r) => r.relatedCount === 0));
    cursor = result.nextCursor;
    if (cursor) await assert.rejects(service.search({ ...opts, ops: false, cursor }), /Cursor/);
  } while (cursor);
  assert.equal(ids.length, 8);
  assert.equal(new Set(ids).size, 8);

  const cases: [Partial<Parameters<typeof service.search>[0]>, number][] = [
    [{ sources: ["codex"] }, 0],
    [{ before: 1 }, 0],
    [{ not: ["xmind"] }, 0],
    [{ exclude: ids, limit: 20 }, 0],
    [{ query: "ffmpeg" }, 0],
    [{ query: "ffmpeg", branches: "all" }, 1],
  ];
  for (const [override, expected] of cases)
    assert.equal((await service.search({ ...opts, ...override })).results!.length, expected);
  const both = await service.search({ ...opts, query: "整理 xmind", scope: "all", cwd: undefined, limit: 20 });
  assert.equal(new Set(both.results!.map((r) => r.sessionId)).size, both.results!.length);
  const oldCount = service.store.db.prepare("SELECT id FROM segments WHERE kind='operations'").all().length;
  await putTranscriptWithOps(service, { ...opsTranscript("session-0"), calls: [] });
  service.store.removeSession("pi:session-1");
  assert.equal(service.store.db.prepare("SELECT count(*) n FROM operation_fts").get()!.n, oldCount - 2);
});

test("operation blocks leave dialogue keyword rankings and reused dialogue vectors unchanged", async (t) => {
  const { service } = useService(t);
  const transcripts = ["one", "two", "three"].map((id) => opsTranscript(id));
  for (const tr of transcripts) putTranscript(service, tr);
  const before = service.store.lexical("整理 资料", {});
  for (const tr of transcripts) await putTranscriptWithOps(service, tr);
  assert.deepEqual(
    service.store.lexical("整理 资料", {}).map((r) => [r.segment.id, r.score]),
    before.map((r) => [r.segment.id, r.score]),
  );
  const tr = transcripts[0]!;
  const seg = (await operationSegments(tr))[0]!;
  service.store.db.prepare("INSERT INTO vector_ready VALUES(?,?,?)").run(seg.id, "model", seg.hash);
  await putTranscriptWithOps(service, tr);
  assert.equal(service.store.db.prepare("SELECT hash FROM vector_ready WHERE segment_id=?").get(seg.id)!.hash, seg.hash);
  tr.calls![0]!.arguments = { command: "sctl tabs" };
  await putTranscriptWithOps(service, tr);
  assert.equal(service.store.lexical("xmind", { kind: "operations" }).some((r) => r.segment.sessionId === "pi:one"), false);
  assert.equal(service.store.lexical("sctl", { kind: "operations" })[0]!.segment.sessionId, "pi:one");
});

test("Lance operation vectors use existing table schemas, remain isolated and share one query embedding", async (t) => {
  const { service } = useService(t, { embedding: { enabled: true } });
  service.vectors.embedder.identity = async () => "operations-test";
  service.vectors.embedder.embed = async (texts) => texts.map((s) => (s.startsWith("会话操作线索") ? [1, 0] : [0, 1]));
  let queries = 0;
  service.vectors.embedder.query = async () => {
    queries++;
    return [1, 0];
  };
  const tr = opsTranscript();
  putTranscript(service, tr);
  await service.vectors.drain();
  const originalHash = service.store.db.prepare("SELECT hash FROM segments WHERE kind='dialogue'").get()!.hash;
  await putTranscriptWithOps(service, tr);
  const added = await service.vectors.drain();
  assert.equal(added.embedded, 1);
  assert.equal(added.written, 1);
  assert.equal(service.store.db.prepare("SELECT hash FROM segments WHERE kind='dialogue'").get()!.hash, originalHash);
  assert.ok((await service.vectors.search("query", {}, 10, true)).every((r) => r.segment.kind === "dialogue"));
  assert.ok((await service.vectors.search("query", { kind: "operations" }, 10, true)).every((r) => r.segment.kind === "operations"));
  queries = 0;
  const result = await service.search({ query: "a new semantic concept", scope: "all", ops: true, exact: true });
  assert.equal(result.results!.length, 1);
  assert.ok(result.results![0]!.via.includes("operations-vector"));
  assert.equal(queries, 1);
  assert.equal((await service.search({ query: "a new semantic concept", scope: "all", exact: true })).results!.length, 0);
  tr.calls = [];
  await putTranscriptWithOps(service, tr);
  assert.equal((await service.vectors.search("query", { kind: "operations" }, 10, true)).length, 0);
});

test("legacy SQLite indices add operation storage without changing dialogue hashes or requiring a reset", async (t) => {
  const { service, dir } = useService(t);
  const tr = opsTranscript();
  service.store.put(tr, segmentTranscript(tr), "");
  const hash = service.store.db.prepare("SELECT hash FROM segments").get()!.hash;
  service.store.db.exec(
    "DROP INDEX segments_hash_kind_active_session; DROP INDEX segments_kind; ALTER TABLE segments DROP COLUMN kind; ALTER TABLE segments DROP COLUMN evidence; UPDATE sessions SET projection='dialogue-v1'",
  );
  await service.close();
  const upgraded = new SessionService(config({ dataDir: dir, embedding: { ...config({ dataDir: dir }).embedding, enabled: false } }));
  t.after(() => upgraded.close());
  assert.equal(upgraded.store.db.prepare("SELECT hash FROM segments").get()!.hash, hash);
  assert.equal(upgraded.store.unchanged(tr.info), false);
  assert.equal((await upgraded.search({ query: "整理", scope: "all" })).results!.length, 1);
  await putTranscriptWithOps(upgraded, tr);
  assert.equal(upgraded.store.unchanged(tr.info), true);
  assert.equal((await upgraded.search({ query: "xmind", scope: "all", ops: true })).results!.length, 1);
});
