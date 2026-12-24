import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PiAdapter } from "../src/adapters/pi.js";
import {
  piHeader,
  piRow,
  toJsonl,
  useService,
  useTempDir,
  withEnv,
  writePiSession,
} from "./helpers.js";

const ts = "2026-11-20T12:00:00.000Z";
const header = (id = "session-native", version = 3, extra = {}) =>
  piHeader(id, version, "/project", extra, ts);
const entry = (
  id: string,
  parentId: string | null,
  role: string,
  content: unknown,
  extra = {},
) => piRow(id, parentId, role, content, extra, ts);

async function piFixture(t: TestContext, entries: unknown[], tail = "") {
  const root = useTempDir(t, "session-search-pi-");
  const path = await writePiSession(root, "session.jsonl", entries, tail);
  const adapter = new PiAdapter();
  t.after(() => adapter.close());
  const infos = await Array.fromAsync(adapter.discover({ root }));
  assert.equal(infos.length, 1);
  return { root, path, adapter, info: infos[0]! };
}

test("list and search lazily index only the bound session and tolerate refresh failures", async (t) => {
  const { root, path, adapter } = await piFixture(t, [
    header(),
    entry("u1", null, "user", "first marker"),
  ]);
  const { service } = useService(t, { dataDir: join(root, "index"), roots: { pi: root } });
  withEnv(t, { SESS_SESSION_ID: `pi:${header().id}` });
  service.adapter = async () => adapter;
  const load = t.mock.method(adapter, "load");
  const discover = t.mock.method(adapter, "discover");
  const query = { query: "freshmarker", cwd: "/project", lexicalOnly: true };

  assert.deepEqual((await service.list({ refresh: false })).sessions, []);
  assert.equal(load.mock.callCount(), 0);
  assert.equal((await service.list({ scope: "all" })).sessions![0]!.sessionId, process.env.SESS_SESSION_ID);
  await service.search(query);
  assert.equal(load.mock.callCount(), 1);
  await appendFile(path, toJsonl([entry("u2", "u1", "user", query.query)]));
  assert.deepEqual((await service.search({ ...query, refresh: false })).results, []);
  assert.equal((await service.search(query)).results!.length, 1);
  assert.equal(load.mock.callCount(), 2);
  assert.equal(discover.mock.callCount(), 0);
  await rm(path);
  assert.equal((await service.list({ scope: "all" })).sessions!.length, 1);
  assert.equal((await service.search(query)).results!.length, 1);
});

test("grep resolves exact Pi IDs and paths without duplicate loads and refreshes appended text", async (t) => {
  const root = useTempDir(t, "sess-pi-grep-");
  const path = await writePiSession(root, "session.jsonl", [
    header(),
    entry("u1", null, "user", "first marker"),
  ]);
  const adapter = new PiAdapter();
  t.after(() => adapter.close());
  const { service } = useService(t, { dataDir: join(root, "index"), roots: { pi: root } });
  service.adapter = async () => adapter;
  adapter.discover = () => {
    throw new Error("must use exact lookup");
  };
  const origLoad = adapter.load.bind(adapter);
  let loads = 0;
  adapter.load = async (value) => {
    loads++;
    return origLoad(value);
  };
  const sid = `pi:${header().id}`;
  assert.equal((await service.grep({ session: sid, pattern: "first marker" })).metrics?.matches, 1);
  assert.equal(loads, 1);
  for (const session of [sid, path])
    assert.equal((await service.grep({ session, pattern: "first marker" })).metrics?.matches, 1);
  assert.equal(loads, 1);
  await appendFile(path, toJsonl([entry("u2", "u1", "user", "appended marker")]));
  assert.equal((await service.grep({ session: path, pattern: "appended marker" })).metrics?.matches, 1);
  assert.equal(loads, 2);
  assert.equal(await adapter.lookup("does-not-exist", root), undefined);
});

test("Pi counts every dialogue in file order and preserves original text and tool names", async (t) => {
  const call = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "printf 'ok\\n'" } };
  const { adapter, info } = await piFixture(t, [
    header(),
    entry("u1", null, "user", "  original user\n\ntext  "),
    entry("a1", "u1", "assistant", [{ type: "thinking", thinking: "private reasoning" }, call]),
    entry("r1", "a1", "toolResult", [{ type: "text", text: "ok\n" }], { toolName: "bash", toolCallId: "call-1" }),
    entry("a2", "r1", "assistant", [{ type: "text", text: "  first block\n" }, { type: "text", text: "second block  " }]),
    entry("a3", "a2", "assistant", [{ type: "tool_use", id: "call-2", name: "read", input: { path: "x" } }]),
    entry("a4", "a3", "assistant", "incomplete", { stopReason: "length" }),
  ]);
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((m) => [m.nativeId, m.seq, m.role]),
    [["u1", 1, "user"], ["a1", 2, "assistant"], ["r1", 2, "tool"], ["a2", 3, "assistant"], ["a3", 4, "assistant"], ["a4", 5, "assistant"]],
  );
  assert.equal(transcript.messages[0]!.text, "  original user\n\ntext  ");
  assert.equal(transcript.messages[1]!.text, "");
  assert.deepEqual(transcript.messages[1]!.tools, ["bash"]);
  assert.equal(transcript.messages[3]!.text, "  first block\n\nsecond block  ");
  assert.deepEqual(transcript.messages[4]!.tools, ["read"]);
  assert.deepEqual(
    transcript.calls!.map((c) => [c.name, c.arguments, c.nativeId]),
    [["bash", { command: "printf 'ok\\n'" }, "a1/call/0"], ["read", { path: "x" }, "a3/call/0"]],
  );
  assert.deepEqual(transcript.messages.map((m) => m.final), [false, false, false, true, false, false]);
  assert.deepEqual(transcript.capabilities, { toolCalls: true, toolResults: true, branches: true });

  const raw = await Array.fromAsync(adapter.raw(info, ["dialogue", "tool_calls", "tool_results"]));
  assert.equal(raw.find((m) => m.part === "tool_calls")!.text, JSON.stringify(call));
  assert.equal(raw.find((m) => m.part === "tool_results")!.text, "ok\n");
  assert.equal(raw.filter((m) => m.part === "dialogue").length, 5);
  assert.ok(!JSON.stringify(raw).includes("private reasoning"));
  assert.ok(!JSON.stringify(transcript).includes("private reasoning"));
  assert.deepEqual(await Array.fromAsync(adapter.raw(info, [])), []);
  assert.ok((await Array.fromAsync(adapter.raw(info, ["tool_calls"]))).every((m) => m.part === "tool_calls"));
});

test("Pi keeps historical branches, pre-compaction ancestors, and file-stream jump boundaries", async (t) => {
  const { adapter, info } = await piFixture(t, [
    header(),
    entry("u", null, "user", "question"),
    entry("abandoned", "u", "assistant", "old answer"),
    entry("old-followup", "abandoned", "user", "old followup"),
    { type: "branch_summary", id: "branch", parentId: "u", timestamp: ts, fromId: "old-followup", summary: "synthetic branch summary" },
    entry("new", "branch", "assistant", "new answer"),
    { type: "compaction", id: "compact", parentId: "new", timestamp: ts, firstKeptEntryId: "new", summary: "synthetic compaction", tokensBefore: 10 },
    { type: "context_edit", id: "edit", parentId: "compact", timestamp: ts, targetId: "u", replacement: null },
    entry("followup", "edit", "user", "new followup"),
    entry("old-resumed", "old-followup", "assistant", "resumed old branch"),
    entry("last", "followup", "assistant", "current answer"),
  ]);
  const transcript = await adapter.load(info);
  assert.deepEqual(transcript.messages.map((m) => m.seq), [1, 2, 3, 4, 5, 6, 7]);
  const byId = new Map(transcript.messages.map((m) => [m.nativeId, m]));
  for (const id of ["u", "new", "followup", "last"]) assert.equal(byId.get(id)!.active, true, id);
  for (const id of ["abandoned", "old-followup", "old-resumed"]) assert.equal(byId.get(id)!.active, false, id);
  assert.equal(byId.get("u")!.text, "question");
  assert.equal(byId.get("new")!.branch, byId.get("followup")!.branch);
  assert.notEqual(byId.get("old-followup")!.branch, byId.get("new")!.branch);
  assert.notEqual(byId.get("old-resumed")!.branch, byId.get("last")!.branch);
  assert.notEqual(byId.get("followup")!.branch, byId.get("last")!.branch);
  const raw = await Array.fromAsync(adapter.raw(info, ["dialogue"]));
  assert.equal(raw.length, 7);
  assert.ok(!JSON.stringify(raw).includes("synthetic"));
});

test("Pi excludes injected context while keeping numbering and ordinary user quotations", async (t) => {
  const { adapter, info } = await piFixture(t, [
    header("session-native", 3, { parentSession: "/parent.jsonl" }),
    entry("parent", null, "user", "# Parent Conversation Context\nparent transcript"),
    { type: "custom_message", id: "custom", parentId: "parent", timestamp: ts, customType: "session-search", display: false, content: "hidden synthetic context" },
    entry("u", "custom", "user", "Please explain 'conversation history from the parent session' in this quote."),
    entry("synthetic", "u", "user", "synthetic user context", { synthetic: true }),
    entry("quoted-heading", "synthetic", "user", "# Parent Conversation Context\nThis is my later user quotation."),
    entry("a", "quoted-heading", "assistant", "answer"),
  ]);
  assert.equal(info.title, "Please explain 'conversation history from the parent session' in this quote.");
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((m) => [m.seq, m.injected]),
    [[1, true], [2, false], [3, true], [4, false], [5, false]],
  );
  assert.equal(transcript.messages[0]!.text, "# Parent Conversation Context\nparent transcript");
  const raw = await Array.fromAsync(adapter.raw(info, ["dialogue"]));
  assert.deepEqual(raw.map((m) => m.seq), [2, 4, 5]);
  assert.equal(raw[1]!.text, "# Parent Conversation Context\nThis is my later user quotation.");
  assert.ok(!JSON.stringify(raw).includes("synthetic"));
});

test("Pi raw structured tool results and calls are lossless JSON with unique stable IDs", async (t) => {
  const content = [{ type: "json", value: { answer: [1, "two"], nested: { ok: true } } }];
  const calls = [
    { type: "toolCall", id: "repeated", name: "read", arguments: { path: "first", nested: [1, { value: " \n " }] } },
    { type: "toolCall", id: "repeated", name: "read", arguments: { path: "second" } },
    { type: "tool_use", name: "bash", input: { command: "pwd" } },
  ];
  const { adapter, info, path } = await piFixture(t, [
    header(),
    entry("a", null, "assistant", [
      { type: "text", text: "Inspecting files" },
      calls[0],
      { type: "thinking", thinking: "private reasoning" },
      ...calls.slice(1),
    ]),
    entry("r", "a", "toolResult", content, { toolName: "read", toolCallId: "repeated" }),
  ]);
  const rawCalls = await Array.fromAsync(adapter.raw(info, ["tool_calls"]));
  assert.deepEqual(rawCalls.map((m) => m.nativeId), ["a/call/0", "a/call/1", "a/call/2"]);
  assert.deepEqual(rawCalls.map((m) => JSON.parse(m.text)), calls);
  assert.deepEqual(rawCalls.map((m) => m.seq), [1, 1, 1]);
  const rawResults = await Array.fromAsync(adapter.raw(info, ["tool_results"]));
  assert.deepEqual(JSON.parse(rawResults[0]!.text), content);
  assert.equal(rawResults[0]!.seq, 1);

  const mixed = await Array.fromAsync(adapter.raw(info, ["dialogue", "tool_calls"]));
  assert.equal(mixed.find((m) => m.part === "dialogue")!.nativeId, "a");
  assert.deepEqual(mixed.filter((m) => m.nativeId === "a/call/1"), [rawCalls[1]]);
  assert.deepEqual(await Array.fromAsync(new PiAdapter().raw(info, ["tool_calls"])), rawCalls);
  await appendFile(path, toJsonl([entry("u", "a", "user", "followup")]));
  assert.deepEqual(await Array.fromAsync(adapter.raw(info, ["tool_calls"])), rawCalls);
});

test("Pi legacy v1/v2 migration is stable, discards bulky payloads from index, preserves raw/IDs and never writes sources", async (t) => {
  const payload = "large payload\n".repeat(2_000);
  const call = { type: "toolCall", id: "large-call", name: "read", arguments: { payload } };
  const result = [
    { type: "text", text: payload },
    { type: "image", data: payload, mimeType: "image/png" },
  ];
  const originals = [
    header("legacy-bulky", 1),
    { type: "message", timestamp: ts, message: { role: "user", content: "  exact user\n" } },
    {
      type: "message",
      timestamp: ts,
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: payload }, { type: "text", text: "  exact answer\n" }, call],
      },
    },
    { type: "message", timestamp: ts, message: { role: "toolResult", toolName: "read", content: result, details: { payload } } },
    { type: "compaction", timestamp: ts, summary: payload, firstKeptEntryIndex: 1, tokensBefore: 10 },
    { type: "custom", timestamp: ts, customType: "large-state", data: { payload } },
    { type: "message", timestamp: ts, message: { role: "hookMessage", content: "synthetic hook context" } },
    { type: "message", timestamp: ts, message: { role: "assistant", content: "final" } },
  ];
  const { adapter, info, path, root } = await piFixture(t, originals, '{"type":"message"');
  const source = await readFile(path);
  const before = await stat(path);
  const transcript = await adapter.load(info);
  assert.deepEqual(await new PiAdapter().load(info), transcript);
  const indexed = transcript.messages;
  assert.deepEqual(indexed.map((m) => m.text), ["  exact user\n", "  exact answer\n", "", "final"]);
  assert.deepEqual(indexed.map((m) => m.tools), [[], ["read"], ["read"], []]);
  assert.deepEqual(indexed.map((m) => m.seq), [1, 2, 2, 3]);
  assert.ok(indexed.every((m) => m.active));
  assert.ok(JSON.stringify(transcript).length < 10_000);
  const expectedIds = [1, 2, 3, 7].map(
    (index) =>
      `legacy-${createHash("sha256").update(`legacy-bulky:${index}:${JSON.stringify(originals[index])}`).digest("hex").slice(0, 32)}`,
  );
  assert.deepEqual(indexed.map((m) => m.nativeId), expectedIds);
  const raw = await Array.fromAsync(adapter.raw(info, ["dialogue", "tool_calls", "tool_results"]));
  assert.deepEqual(raw.filter((m) => m.part === "dialogue").map((m) => m.text), ["  exact user\n", "  exact answer\n", "final"]);
  assert.equal(raw.find((m) => m.part === "tool_calls")!.text, JSON.stringify(call));
  assert.equal(raw.find((m) => m.part === "tool_calls")!.nativeId, `${expectedIds[1]}/call/0`);
  assert.equal(raw.find((m) => m.part === "tool_results")!.text, JSON.stringify(result));
  assert.ok(!JSON.stringify(raw).includes("synthetic hook context"));
  assert.deepEqual(await Array.fromAsync(adapter.discover({ root, ids: ["legacy-bulky"] })), [info]);
  assert.deepEqual(await readFile(path), source);
  const after = await stat(path);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ctimeMs, before.ctimeMs);

  // Version 2 preserves native IDs; v1 fallback IDs remain stable across appends; missing header ID gets deterministic fallback
  const v2 = await piFixture(t, [header("v2-session", 2), entry("native-u", null, "user", "q"), entry("native-a", "native-u", "assistant", "a")]);
  const v2Before = await readFile(v2.path);
  assert.deepEqual((await v2.adapter.load(v2.info)).messages.map((m) => m.nativeId), ["native-u", "native-a"]);
  assert.deepEqual(await readFile(v2.path), v2Before);

  await writeFile(v2.path, toJsonl([header("v1-session", 1), { type: "message", timestamp: ts, message: { role: "user", content: "legacy" } }]));
  const first = await v2.adapter.load(v2.info);
  await appendFile(v2.path, toJsonl([{ type: "message", timestamp: ts, message: { role: "assistant", content: "appended" } }]));
  const second = await v2.adapter.load(v2.info);
  assert.equal(second.messages[0]!.nativeId, first.messages[0]!.nativeId);
  assert.equal(second.messages[0]!.branch, first.messages[0]!.branch);
  assert.notEqual(second.info.stamp, first.info.stamp);
  assert.ok(second.messages.every((m) => m.active));

  const noId = await piFixture(t, [
    { type: "session", timestamp: ts, cwd: "/legacy" },
    { type: "message", timestamp: ts, message: { role: "user", content: "hello" } },
    { type: "message", timestamp: ts, message: { role: "assistant", content: "answer" } },
  ]);
  assert.match(noId.info.nativeId, /^legacy-[a-f0-9]{32}$/);
  const noIdLoaded = await noId.adapter.load(noId.info);
  assert.equal(noIdLoaded.info.nativeId, noId.info.nativeId);
  assert.deepEqual(noIdLoaded.messages, (await noId.adapter.load(noId.info)).messages);
});

test("Pi tool results follow their parent dialogue position across branch jumps", async (t) => {
  const { adapter, info } = await piFixture(t, [
    header(),
    entry("u", null, "user", "question"),
    entry("a1", "u", "assistant", [{ type: "toolCall", name: "bash", id: "c", arguments: {} }]),
    entry("a2", "u", "assistant", "other branch"),
    { type: "model_change", id: "state", parentId: "a1", timestamp: ts, provider: "test", modelId: "test" },
    entry("r", "state", "toolResult", "original result", { toolName: "bash", toolCallId: "c" }),
    entry("a3", "r", "assistant", "answer on first branch"),
  ]);
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((m) => [m.nativeId, m.seq, m.active]),
    [["u", 1, true], ["a1", 2, true], ["a2", 3, false], ["r", 2, true], ["a3", 4, true]],
  );
  assert.notEqual(transcript.messages[1]!.branch, transcript.messages[3]!.branch);
  assert.equal(transcript.messages[3]!.branch, transcript.messages[4]!.branch);
  assert.deepEqual(
    (await Array.fromAsync(adapter.raw(info, ["tool_results"]))).map(({ seq, text }) => ({ seq, text })),
    [{ seq: 2, text: "original result" }],
  );
});

test("Pi discovery supports roots, ID fragments, nested subagents without symlink loops, and mtime caching", async (t) => {
  const { adapter, root, info, path } = await piFixture(t, [
    header("direct"),
    entry("u", null, "user", "direct title"),
  ]);
  const project = join(root, "--project--");
  const nested = join(project, "parent-session", "26539715", "run-0");
  await mkdir(nested, { recursive: true });
  const subPath = await writePiSession(
    nested,
    "session.jsonl",
    [
      header("nested-subagent-id"),
      entry("parent", null, "user", "# Parent Conversation Context\nlarge injected context"),
      entry("actual", "parent", "user", "subagent task"),
    ],
    '{"type":"message"',
  );
  await writePiSession(nested, "legacy.jsonl", [
    { type: "session", timestamp: ts, cwd: "/legacy" },
    { type: "message", timestamp: ts, message: { role: "user", content: "nested legacy" } },
  ]);
  await writePiSession(nested, "not-session.jsonl", [entry("orphan", null, "user", "no header")]);
  await writeFile(join(nested, "malformed.jsonl"), "not JSON\n");
  await symlink(root, join(nested, "loop"), "dir");
  await symlink(project, join(root, "alias-project"), "dir");
  await symlink(subPath, join(root, "alias-session.jsonl"));
  await symlink(join(root, "missing"), join(root, "broken-link"));

  const infos = await Array.fromAsync(adapter.discover({ root }));
  assert.equal(infos.length, 3);
  assert.equal(new Set(infos.map((i) => i.locator)).size, 3);
  assert.deepEqual(infos.find((i) => i.nativeId === "direct"), info);
  const subagent = infos.find((i) => i.nativeId === "nested-subagent-id")!;
  assert.equal(subagent.locator, subPath);
  assert.equal(subagent.title, "subagent task");
  assert.deepEqual(await Array.fromAsync(adapter.discover({ root, ids: ["subagent"] })), [subagent]);
  assert.deepEqual(
    (await Array.fromAsync(adapter.discover({ root: nested }))).map((i) => i.nativeId).sort(),
    infos.map((i) => i.nativeId).sort(),
  );
  assert.deepEqual((await adapter.load(subagent)).messages.map((m) => [m.nativeId, m.seq]), [["parent", 1], ["actual", 2]]);
  assert.equal((await Array.fromAsync(adapter.raw(subagent, ["dialogue"])))[0]!.text, "subagent task");

  const discoverCases: [Parameters<typeof adapter.discover>[0], string[]][] = [
    [{ root, ids: ["direct"] }, ["direct"]],
    [{ root, ids: ["ire"] }, ["direct"]],
    [{ root, ids: ["ire", "subagent"] }, ["direct", "nested-subagent-id"]],
    [{ root, ids: ["dir", "direct"] }, ["direct"]],
    [{ root, ids: ["missing-id"] }, []],
    [{ root, ids: [] }, []],
    [{ root: join(root, "missing") }, []],
  ];
  for (const [opts, expected] of discoverCases) {
    assert.deepEqual((await Array.fromAsync(adapter.discover(opts))).map((i) => i.nativeId).sort(), expected);
  }

  // Default PI_CODING_AGENT_DIR root discovery
  const agentRoot = join(root, "agent-config");
  const defaultNested = join(agentRoot, "sessions", "project", "parent", "run-0");
  await mkdir(defaultNested, { recursive: true });
  await writePiSession(join(agentRoot, "sessions"), "direct.jsonl", [header("default-root-direct")]);
  await writePiSession(defaultNested, "session.jsonl", [header("default-root-subagent")]);
  withEnv(t, { PI_CODING_AGENT_DIR: agentRoot });
  assert.deepEqual(
    (await Array.fromAsync(adapter.discover())).map((i) => i.nativeId).sort(),
    ["default-root-direct", "default-root-subagent"],
  );

  // Appends (including torn tail) refresh stamp; mtime caching skips unchanged and reloads changed/new/removed
  assert.equal((await adapter.load(info)).info.stamp, info.stamp);
  await appendFile(path, `${toJsonl([entry("a", "u", "assistant", "fresh answer")])}{"type":"message"`);
  const refreshed = await adapter.load(info);
  assert.notEqual(refreshed.info.stamp, info.stamp);
  assert.deepEqual(refreshed.messages.map((m) => m.nativeId), ["u", "a"]);

  const cacheRoot = useTempDir(t, "sess-pi-cache-");
  const cachedFile = await writePiSession(cacheRoot, "session.jsonl", [header(), entry("u", null, "user", "original")]);
  const fixed = new Date("2026-11-20T12:00:00Z");
  await utimes(cachedFile, fixed, fixed);
  const [known] = await Array.fromAsync(adapter.discover({ root: cacheRoot }));
  const cached = new Map([[cachedFile, known!]]);
  await writePiSession(cacheRoot, "session.jsonl", [header(), entry("u", null, "user", "changed without a timestamp change")]);
  await utimes(cachedFile, fixed, fixed);
  assert.equal((await Array.fromAsync(adapter.discover({ root: cacheRoot, cached })))[0], known);
  assert.equal((await Array.fromAsync(adapter.discover({ root: cacheRoot, cached, ids: ["not-the-session"] }))).length, 0);
  assert.match((await Array.fromAsync(adapter.discover({ root: cacheRoot })))[0]!.title, /changed without/);
  await utimes(cachedFile, fixed, new Date(fixed.getTime() + 1000));
  assert.match((await Array.fromAsync(adapter.discover({ root: cacheRoot, cached })))[0]!.title, /changed without/);
  await writePiSession(cacheRoot, "new.jsonl", [header("new-session"), entry("u", null, "user", "new conversation")]);
  assert.equal((await Array.fromAsync(adapter.discover({ root: cacheRoot, cached }))).length, 2);
  await rm(cachedFile);
  assert.deepEqual((await Array.fromAsync(adapter.discover({ root: cacheRoot, cached }))).map((i) => i.nativeId), ["new-session"]);
});

test("named Pi sessions isolate dialogue, duplicates, operations, raw tools and cursors", async (t) => {
  const root = useTempDir(t, "sess-agents-");
  const { service } = useService(t, { dataDir: join(root, "index"), roots: { pi: root } });
  withEnv(t, { PI_SESSION_FILE: undefined });
  const binding = (sessionId: string, name: string | null, id = "binding", parentId = "t") => ({
    type: "custom",
    id,
    parentId,
    customType: "sess.agent",
    timestamp: "2026-12-01T00:00:00Z",
    data: { v: 1, sessionId, name },
  });
  const file = (id: string) => join(root, `${id}.jsonl`);
  for (const [id, name] of [["a", "阿岚"], ["b", "小河"], ["c", "阿岚"], ["d", "阿岚"], ["fork", "小河"]] as const) {
    await writePiSession(root, `${id}.jsonl`, [
      header(id),
      entry("u", null, "user", "unicorn decision"),
      entry("t", "u", "assistant", [{ type: "toolCall", name: "bash", id: "call", arguments: { command: "git status" } }]),
      binding(id === "fork" ? "b" : id, name),
    ]);
  }
  process.env.PI_SESSION_FILE = file("d");
  assert.equal((await service.current()).agent, "阿岚");
  assert.deepEqual((await service.index({ sources: ["pi"], embed: false })).errors, []);
  assert.equal((await service.info("pi:fork")).info?.agent, null);
  assert.equal((await service.info("pi:a")).info?.updatedAt, Date.parse(ts));
  assert.deepEqual(service.agents().agents.map((a) => [a.name, a.sessions]), [["小河", 1], ["阿岚", 3]]);

  const query = { scope: "all" as const, agent: "self", exclude: ["current"] };
  const page = await service.list({ ...query, limit: 1 });
  assert.equal(page.sessions![0]!.sessionId, "pi:c");
  assert.ok(page.nextCursor);
  await assert.rejects(service.list({ ...query, agent: "小河", limit: 1, cursor: page.nextCursor }), /Cursor/);
  const hits = await service.search({ ...query, query: "unicorn" });
  assert.equal(hits.results!.length, 1);
  const hit = hits.results![0]!;
  assert.equal(hit.agent, "阿岚");
  assert.deepEqual(hit.related.map((x) => x.agent), ["阿岚"]);
  assert.equal((await service.read({ ref: hit.ref })).agent, "阿岚");
  const ops = await service.search({ ...query, query: "bash", ops: true });
  assert.ok(ops.results!.length && ops.results!.every((x) => x.agent === "阿岚" && x.sessionId !== "pi:d"));
  const raw = await service.search({ ...query, query: "status", in: ["tool_calls"] });
  assert.deepEqual(raw.results!.map((x) => x.sessionId).sort(), ["pi:a", "pi:c"]);

  process.env.PI_SESSION_FILE = file("fork");
  await assert.rejects(service.search({ ...query, query: "unicorn" }), /anonymous/);
  await appendFile(file("fork"), toJsonl([binding("fork", "小河", "new", "binding")]));
  assert.equal((await service.current()).agent, "小河");
  await appendFile(file("fork"), toJsonl([binding("fork", null, "clear", "new")]));
  assert.equal((await service.current()).agent, null);
  await assert.rejects(service.list({ agent: "<bad>" }), /agent/);
});
