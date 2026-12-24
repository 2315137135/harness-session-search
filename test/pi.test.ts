import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { PiAdapter } from "../src/adapters/pi.js";
import { SessionService } from "../src/service.js";
import { config } from "../src/config.js";
import type { SessionInfo } from "../src/types.js";

const timestamp = "2026-11-20T12:00:00.000Z";
const header = (id = "session-native", version = 3) => ({
  type: "session",
  id,
  version,
  timestamp,
  cwd: "/project",
});
const entry = (
  id: string,
  parentId: string | null,
  role: string,
  content: unknown,
  extra = {},
) => ({
  type: "message",
  id,
  parentId,
  timestamp,
  message: { role, content, timestamp: Date.parse(timestamp), ...extra },
});
const jsonl = (entries: unknown[]) =>
  entries.map((value) => JSON.stringify(value)).join("\n") + "\n";

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

async function fixture(t: TestContext, entries: unknown[], tail = "") {
  const root = await mkdtemp(join(tmpdir(), "session-search-pi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "session.jsonl");
  await writeFile(path, jsonl(entries) + tail);
  const adapter = new PiAdapter();
  t.after(() => adapter.close());
  const infos = await collect(adapter.discover({ root }));
  assert.equal(infos.length, 1);
  return { root, path, adapter, info: infos[0]! };
}

test("list and search lazily index only the bound session and tolerate refresh failures", async (t) => {
  const { root, path, adapter } = await fixture(t, [
    header(),
    entry("u1", null, "user", "first marker"),
  ]);
  const cfg = config({ dataDir: join(root, "index") });
  cfg.roots.pi = root;
  const service = new SessionService(cfg);
  t.after(() => service.close());
  const prior = process.env.SESS_SESSION_ID;
  t.after(() => {
    if (prior === undefined) delete process.env.SESS_SESSION_ID;
    else process.env.SESS_SESSION_ID = prior;
  });
  process.env.SESS_SESSION_ID = `pi:${header().id}`;
  service.adapter = async () => adapter;
  const load = t.mock.method(adapter, "load");
  const discover = t.mock.method(adapter, "discover");
  const query = { query: "freshmarker", cwd: "/project", lexicalOnly: true };
  assert.deepEqual((await service.list({ refresh: false })).sessions, []);
  assert.equal(load.mock.callCount(), 0);
  const listed = await service.list({ scope: "all" });
  assert.equal(listed.sessions![0].sessionId, process.env.SESS_SESSION_ID);
  await service.search(query);
  assert.equal(load.mock.callCount(), 1);
  await appendFile(path, jsonl([entry("u2", "u1", "user", query.query)]));
  assert.deepEqual(
    (await service.search({ ...query, refresh: false })).results,
    [],
  );
  assert.equal((await service.search(query)).results!.length, 1);
  assert.equal(load.mock.callCount(), 2);
  assert.equal(discover.mock.callCount(), 0);
  await rm(path);
  assert.equal((await service.list({ scope: "all" })).sessions!.length, 1);
  assert.equal((await service.search(query)).results!.length, 1);
});

test("grep resolves exact Pi IDs and paths without duplicate loads and refreshes appended text", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sess-pi-grep-"));
  const path = join(root, "session.jsonl");
  await writeFile(
    path,
    jsonl([header(), entry("u1", null, "user", "first marker")]),
  );
  const adapter = new PiAdapter();
  const cfg = config({ dataDir: join(root, "index") });
  cfg.roots.pi = root;
  const service = new SessionService(cfg);
  service.adapter = async () => adapter;
  t.after(async () => {
    await service.close();
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  });
  adapter.discover = async function* () {
    throw new Error("must use exact lookup");
  };
  const load = adapter.load.bind(adapter);
  let loads = 0;
  adapter.load = async (value) => {
    loads++;
    return load(value);
  };
  const sid = `pi:${header().id}`;
  assert.equal(
    (await service.grep({ session: sid, pattern: "first marker" })).metrics
      ?.matches,
    1,
  );
  assert.equal(loads, 1);
  for (const session of [sid, path])
    assert.equal(
      (await service.grep({ session, pattern: "first marker" })).metrics
        ?.matches,
      1,
    );
  assert.equal(loads, 1);
  await appendFile(path, jsonl([entry("u2", "u1", "user", "appended marker")]));
  assert.equal(
    (await service.grep({ session: path, pattern: "appended marker" })).metrics
      ?.matches,
    1,
  );
  assert.equal(loads, 2);
  assert.equal(await adapter.lookup("does-not-exist", root), undefined);
});

test("Pi counts every dialogue in file order and preserves original text and tool names", async (t) => {
  const call = {
    type: "toolCall",
    id: "call-1",
    name: "bash",
    arguments: { command: "printf 'ok\\n'" },
  };
  const { adapter, info } = await fixture(t, [
    header(),
    entry("u1", null, "user", "  original user\n\ntext  "),
    entry("a1", "u1", "assistant", [
      { type: "thinking", thinking: "private reasoning" },
      call,
    ]),
    entry("r1", "a1", "toolResult", [{ type: "text", text: "ok\n" }], {
      toolName: "bash",
      toolCallId: "call-1",
    }),
    entry("a2", "r1", "assistant", [
      { type: "text", text: "  first block\n" },
      { type: "text", text: "second block  " },
    ]),
    entry("a3", "a2", "assistant", [
      { type: "tool_use", id: "call-2", name: "read", input: { path: "x" } },
    ]),
    entry("a4", "a3", "assistant", "incomplete", { stopReason: "length" }),
  ]);
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((message) => [
      message.nativeId,
      message.seq,
      message.role,
    ]),
    [
      ["u1", 1, "user"],
      ["a1", 2, "assistant"],
      ["r1", 2, "tool"],
      ["a2", 3, "assistant"],
      ["a3", 4, "assistant"],
      ["a4", 5, "assistant"],
    ],
  );
  assert.equal(transcript.messages[0]!.text, "  original user\n\ntext  ");
  assert.equal(transcript.messages[1]!.text, "");
  assert.deepEqual(transcript.messages[1]!.tools, ["bash"]);
  assert.equal(transcript.messages[3]!.text, "  first block\n\nsecond block  ");
  assert.deepEqual(transcript.messages[4]!.tools, ["read"]);
  assert.deepEqual(
    transcript.calls!.map((c) => [c.name, c.arguments, c.nativeId]),
    [
      ["bash", { command: "printf 'ok\\n'" }, "a1/call/0"],
      ["read", { path: "x" }, "a3/call/0"],
    ],
  );
  assert.deepEqual(
    transcript.messages.map((message) => message.final),
    [false, false, false, true, false, false],
  );
  assert.deepEqual(transcript.capabilities, {
    toolCalls: true,
    toolResults: true,
    branches: true,
  });

  const raw = await collect(
    adapter.raw(info, ["dialogue", "tool_calls", "tool_results"]),
  );
  assert.equal(
    raw.find((message) => message.part === "tool_calls")!.text,
    JSON.stringify(call),
  );
  assert.equal(
    raw.find((message) => message.part === "tool_results")!.text,
    "ok\n",
  );
  assert.equal(raw.filter((message) => message.part === "dialogue").length, 5);
  assert.ok(!JSON.stringify(raw).includes("private reasoning"));
  assert.ok(!JSON.stringify(transcript).includes("private reasoning"));
  assert.deepEqual(await collect(adapter.raw(info, [])), []);
  assert.ok(
    (await collect(adapter.raw(info, ["tool_calls"]))).every(
      (message) => message.part === "tool_calls",
    ),
  );
});

test("Pi keeps historical branches, pre-compaction ancestors, and file-stream jump boundaries", async (t) => {
  const { adapter, info } = await fixture(t, [
    header(),
    entry("u", null, "user", "question"),
    entry("abandoned", "u", "assistant", "old answer"),
    entry("old-followup", "abandoned", "user", "old followup"),
    {
      type: "branch_summary",
      id: "branch",
      parentId: "u",
      timestamp,
      fromId: "old-followup",
      summary: "synthetic branch summary",
    },
    entry("new", "branch", "assistant", "new answer"),
    {
      type: "compaction",
      id: "compact",
      parentId: "new",
      timestamp,
      firstKeptEntryId: "new",
      summary: "synthetic compaction",
      tokensBefore: 10,
    },
    {
      type: "context_edit",
      id: "edit",
      parentId: "compact",
      timestamp,
      targetId: "u",
      replacement: null,
    },
    entry("followup", "edit", "user", "new followup"),
    entry("old-resumed", "old-followup", "assistant", "resumed old branch"),
    entry("last", "followup", "assistant", "current answer"),
  ]);
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((message) => message.seq),
    [1, 2, 3, 4, 5, 6, 7],
  );
  const byId = new Map(
    transcript.messages.map((message) => [message.nativeId, message]),
  );
  for (const id of ["u", "new", "followup", "last"])
    assert.equal(byId.get(id)!.active, true, id);
  for (const id of ["abandoned", "old-followup", "old-resumed"])
    assert.equal(byId.get(id)!.active, false, id);
  assert.equal(byId.get("u")!.text, "question");
  assert.equal(byId.get("new")!.branch, byId.get("followup")!.branch);
  assert.notEqual(byId.get("old-followup")!.branch, byId.get("new")!.branch);
  assert.notEqual(byId.get("old-resumed")!.branch, byId.get("last")!.branch);
  assert.notEqual(byId.get("followup")!.branch, byId.get("last")!.branch);
  const raw = await collect(adapter.raw(info, ["dialogue"]));
  assert.equal(raw.length, 7);
  assert.ok(!JSON.stringify(raw).includes("synthetic"));
});

test("Pi legacy migration is stable across loads and never writes the source", async (t) => {
  const legacyMessage = (role: string, content: unknown) => ({
    type: "message",
    timestamp,
    message: { role, content },
  });
  const { adapter, info, path, root } = await fixture(
    t,
    [
      header("legacy-session", 1),
      legacyMessage("user", "legacy user"),
      legacyMessage("assistant", [
        { type: "toolCall", id: "c", name: "read", arguments: { path: "x" } },
      ]),
      legacyMessage("toolResult", [{ type: "text", text: "legacy result" }]),
      {
        type: "compaction",
        timestamp,
        summary: "legacy compact",
        firstKeptEntryIndex: 1,
        tokensBefore: 12,
      },
      legacyMessage("hookMessage", "synthetic hook context"),
      legacyMessage("assistant", [{ type: "text", text: "legacy answer" }]),
    ],
    '{"type":"message","message":',
  );
  const original = await readFile(path);
  const before = await stat(path);
  const first = await adapter.load(info);
  const second = await new PiAdapter().load(info);
  const raw = await collect(
    adapter.raw(info, ["dialogue", "tool_calls", "tool_results"]),
  );
  assert.deepEqual(second, first);
  assert.equal(first.info.nativeId, "legacy-session");
  assert.deepEqual(
    first.messages.map((message) => message.seq),
    [1, 2, 2, 3],
  );
  assert.ok(first.messages.every((message) => message.active));
  assert.ok(
    first.messages.every((message) =>
      /^legacy-[a-f0-9]{32}$/.test(message.nativeId),
    ),
  );
  assert.equal(
    new Set(first.messages.map((message) => message.nativeId)).size,
    4,
  );
  assert.ok(!JSON.stringify(raw).includes("synthetic hook context"));
  assert.deepEqual(
    await collect(adapter.discover({ root, ids: ["legacy-session"] })),
    [info],
  );
  assert.deepEqual(await readFile(path), original);
  const after = await stat(path);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ctimeMs, before.ctimeMs);
});

test("Pi excludes injected context while keeping numbering and ordinary user quotations", async (t) => {
  const { adapter, info } = await fixture(t, [
    { ...header(), parentSession: "/parent.jsonl" },
    entry(
      "parent",
      null,
      "user",
      "# Parent Conversation Context\nparent transcript",
    ),
    {
      type: "custom_message",
      id: "custom",
      parentId: "parent",
      timestamp,
      customType: "session-search",
      display: false,
      content: "hidden synthetic context",
    },
    entry(
      "u",
      "custom",
      "user",
      "Please explain 'conversation history from the parent session' in this quote.",
    ),
    entry("synthetic", "u", "user", "synthetic user context", {
      synthetic: true,
    }),
    entry(
      "quoted-heading",
      "synthetic",
      "user",
      "# Parent Conversation Context\nThis is my later user quotation.",
    ),
    entry("a", "quoted-heading", "assistant", "answer"),
  ]);
  assert.equal(
    info.title,
    "Please explain 'conversation history from the parent session' in this quote.",
  );
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((message) => [message.seq, message.injected]),
    [
      [1, true],
      [2, false],
      [3, true],
      [4, false],
      [5, false],
    ],
  );
  assert.equal(
    transcript.messages[0]!.text,
    "# Parent Conversation Context\nparent transcript",
  );
  const raw = await collect(adapter.raw(info, ["dialogue"]));
  assert.deepEqual(
    raw.map((message) => message.seq),
    [2, 4, 5],
  );
  assert.equal(
    raw[1]!.text,
    "# Parent Conversation Context\nThis is my later user quotation.",
  );
  assert.ok(!JSON.stringify(raw).includes("synthetic"));
});

test("Pi raw structured tool results and calls are lossless JSON", async (t) => {
  const content = [
    { type: "json", value: { answer: [1, "two"], nested: { ok: true } } },
  ];
  const call = {
    type: "toolCall",
    id: "c",
    name: "structured",
    arguments: { nested: [1, { value: " \n " }] },
  };
  const { adapter, info } = await fixture(t, [
    header(),
    entry("a", null, "assistant", [call]),
    entry("r", "a", "toolResult", content, {
      toolName: "structured",
      toolCallId: "c",
    }),
  ]);
  const raw = await collect(adapter.raw(info, ["tool_calls", "tool_results"]));
  assert.equal(raw.length, 2);
  assert.deepEqual(JSON.parse(raw[0]!.text), call);
  assert.deepEqual(JSON.parse(raw[1]!.text), content);
  assert.deepEqual(
    raw.map((message) => message.seq),
    [1, 1],
  );
});

test("Pi indexing discards bulky tools and thinking while raw preserves original payloads and legacy IDs", async (t) => {
  const payload = "large payload\n".repeat(80_000);
  const call = {
    type: "toolCall",
    id: "large-call",
    name: "read",
    arguments: { payload },
  };
  const result = [
    { type: "text", text: payload },
    { type: "image", data: payload, mimeType: "image/png" },
  ];
  const originals = [
    header("legacy-bulky", 1),
    {
      type: "message",
      timestamp,
      message: { role: "user", content: "  exact user\n" },
    },
    {
      type: "message",
      timestamp,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: payload },
          { type: "text", text: "  exact answer\n" },
          call,
        ],
      },
    },
    {
      type: "message",
      timestamp,
      message: {
        role: "toolResult",
        toolName: "read",
        content: result,
        details: { payload },
      },
    },
    {
      type: "compaction",
      timestamp,
      summary: payload,
      firstKeptEntryIndex: 1,
      tokensBefore: 10,
    },
    { type: "custom", timestamp, customType: "large-state", data: { payload } },
    {
      type: "message",
      timestamp,
      message: { role: "assistant", content: "final" },
    },
  ];
  const { adapter, info, path } = await fixture(
    t,
    originals,
    '{"type":"message"',
  );
  const source = await readFile(path);
  const before = await stat(path);
  const transcript = await adapter.load(info);
  const indexed = transcript.messages;
  assert.deepEqual(
    indexed.map(({ text }) => text),
    ["  exact user\n", "  exact answer\n", "", "final"],
  );
  assert.deepEqual(
    indexed.map(({ tools }) => tools),
    [[], ["read"], ["read"], []],
  );
  assert.deepEqual(
    indexed.map(({ seq }) => seq),
    [1, 2, 2, 3],
  );
  assert.ok(indexed.every(({ active }) => active));
  assert.ok(JSON.stringify(transcript).length < 10_000);
  const expectedIds = [1, 2, 3, 6].map(
    (index) =>
      `legacy-${createHash("sha256")
        .update(`legacy-bulky:${index}:${JSON.stringify(originals[index])}`)
        .digest("hex")
        .slice(0, 32)}`,
  );
  assert.deepEqual(
    indexed.map(({ nativeId }) => nativeId),
    expectedIds,
  );
  const raw = await collect(
    adapter.raw(info, ["dialogue", "tool_calls", "tool_results"]),
  );
  assert.deepEqual(
    raw.filter(({ part }) => part === "dialogue").map(({ text }) => text),
    ["  exact user\n", "  exact answer\n", "final"],
  );
  assert.equal(
    raw.find(({ part }) => part === "tool_calls")!.text,
    JSON.stringify(call),
  );
  assert.equal(
    raw.find(({ part }) => part === "tool_calls")!.nativeId,
    `${expectedIds[1]}/call/0`,
  );
  assert.equal(
    raw.find(({ part }) => part === "tool_results")!.text,
    JSON.stringify(result),
  );
  assert.deepEqual(await readFile(path), source);
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
});

test("Pi raw tool calls have unique stable IDs that target each call independently", async (t) => {
  const calls = [
    {
      type: "toolCall",
      id: "repeated",
      name: "read",
      arguments: { path: "first" },
    },
    {
      type: "toolCall",
      id: "repeated",
      name: "read",
      arguments: { path: "second" },
    },
    { type: "tool_use", name: "bash", input: { command: "pwd" } },
  ];
  const { adapter, info, path } = await fixture(t, [
    header(),
    entry("a", null, "assistant", [
      { type: "text", text: "Inspecting files" },
      calls[0],
      { type: "thinking", thinking: "private reasoning" },
      ...calls.slice(1),
    ]),
  ]);
  const first = await collect(adapter.raw(info, ["tool_calls"]));
  assert.deepEqual(
    first.map((message) => message.nativeId),
    ["a/call/0", "a/call/1", "a/call/2"],
  );
  assert.deepEqual(
    first.map((message) => JSON.parse(message.text)),
    calls,
  );
  assert.deepEqual(
    first.map((message) => message.seq),
    [1, 1, 1],
  );
  const target = first[1]!.nativeId;
  const mixed = await collect(adapter.raw(info, ["dialogue", "tool_calls"]));
  assert.equal(
    mixed.find((message) => message.part === "dialogue")!.nativeId,
    "a",
  );
  assert.deepEqual(
    mixed.filter((message) => message.nativeId === target),
    [first[1]],
  );
  assert.deepEqual(
    await collect(new PiAdapter().raw(info, ["tool_calls"])),
    first,
  );
  await appendFile(path, jsonl([entry("u", "a", "user", "followup")]));
  assert.deepEqual(await collect(adapter.raw(info, ["tool_calls"])), first);
});

test("Pi tool results follow their parent dialogue position across branch jumps", async (t) => {
  const { adapter, info } = await fixture(t, [
    header(),
    entry("u", null, "user", "question"),
    entry("a1", "u", "assistant", [
      { type: "toolCall", name: "bash", id: "c", arguments: {} },
    ]),
    entry("a2", "u", "assistant", "other branch"),
    {
      type: "model_change",
      id: "state",
      parentId: "a1",
      timestamp,
      provider: "test",
      modelId: "test",
    },
    entry("r", "state", "toolResult", "original result", {
      toolName: "bash",
      toolCallId: "c",
    }),
    entry("a3", "r", "assistant", "answer on first branch"),
  ]);
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((message) => [
      message.nativeId,
      message.seq,
      message.active,
    ]),
    [
      ["u", 1, true],
      ["a1", 2, true],
      ["a2", 3, false],
      ["r", 2, true],
      ["a3", 4, true],
    ],
  );
  assert.notEqual(
    transcript.messages[1]!.branch,
    transcript.messages[3]!.branch,
  );
  assert.equal(transcript.messages[3]!.branch, transcript.messages[4]!.branch);
  assert.deepEqual(
    (await collect(adapter.raw(info, ["tool_results"]))).map(
      ({ seq, text }) => ({ seq, text }),
    ),
    [{ seq: 2, text: "original result" }],
  );
});

test("Pi preserves version 2 native IDs and legacy fallback IDs across appends", async (t) => {
  const { adapter, info, path } = await fixture(t, [
    header("v2-session", 2),
    entry("native-u", null, "user", "question"),
    entry("native-a", "native-u", "assistant", "answer"),
  ]);
  const before = await readFile(path);
  assert.deepEqual(
    (await adapter.load(info)).messages.map((message) => message.nativeId),
    ["native-u", "native-a"],
  );
  assert.deepEqual(await readFile(path), before);

  await writeFile(
    path,
    jsonl([
      header("v1-session", 1),
      {
        type: "message",
        timestamp,
        message: { role: "user", content: "legacy" },
      },
    ]),
  );
  const first = await adapter.load(info);
  await appendFile(
    path,
    jsonl([
      {
        type: "message",
        timestamp,
        message: { role: "assistant", content: "appended" },
      },
    ]),
  );
  const second = await adapter.load(info);
  assert.equal(second.messages[0]!.nativeId, first.messages[0]!.nativeId);
  assert.equal(second.messages[0]!.branch, first.messages[0]!.branch);
  assert.notEqual(second.info.stamp, first.info.stamp);
  assert.ok(second.messages.every((message) => message.active));
});

test("Pi discovery supports session roots, ID fragments, exact IDs, and missing roots", async (t) => {
  const { adapter, root, info } = await fixture(t, [
    header("direct"),
    entry("u", null, "user", "direct title"),
  ]);
  const project = join(root, "--project--");
  await mkdir(project);
  await writeFile(
    join(project, "other.jsonl"),
    jsonl([header("nested"), entry("n", null, "user", "nested title")]),
  );
  await writeFile(join(project, "broken.jsonl"), "broken\n");
  assert.deepEqual(
    (await collect(adapter.discover({ root })))
      .map((value) => value.nativeId)
      .sort(),
    ["direct", "nested"],
  );
  assert.deepEqual(
    (await collect(adapter.discover({ root: project }))).map(
      (value) => value.nativeId,
    ),
    ["nested"],
  );
  assert.deepEqual(
    (await collect(adapter.discover({ root, ids: ["direct"] }))).map(
      (value) => value.nativeId,
    ),
    [info.nativeId],
  );
  assert.deepEqual(
    (await collect(adapter.discover({ root, ids: ["ire"] }))).map(
      (value) => value.nativeId,
    ),
    ["direct"],
  );
  assert.deepEqual(
    (await collect(adapter.discover({ root, ids: ["ire", "est"] })))
      .map((value) => value.nativeId)
      .sort(),
    ["direct", "nested"],
  );
  assert.deepEqual(
    (await collect(adapter.discover({ root, ids: ["dir", "direct"] }))).map(
      (value) => value.nativeId,
    ),
    ["direct"],
  );
  assert.deepEqual(
    await collect(adapter.discover({ root, ids: ["missing-id"] })),
    [],
  );
  assert.deepEqual(await collect(adapter.discover({ root, ids: [] })), []);
  assert.deepEqual(
    await collect(adapter.discover({ root: join(root, "missing") })),
    [],
  );
});

test("Pi recursively discovers nested subagent JSONL without duplicate aliases or symlink loops", async (t) => {
  const { adapter, root, info } = await fixture(t, [
    header("normal-id"),
    entry("u", null, "user", "normal"),
  ]);
  const nested = join(
    root,
    "--project--",
    "parent-session",
    "26539715",
    "run-0",
  );
  await mkdir(nested, { recursive: true });
  const path = join(nested, "session.jsonl");
  await writeFile(
    path,
    jsonl([
      header("nested-subagent-id"),
      entry(
        "parent",
        null,
        "user",
        "# Parent Conversation Context\nlarge injected context",
      ),
      entry("actual", "parent", "user", "subagent task"),
    ]) + '{"type":"message"',
  );
  await writeFile(
    join(nested, "legacy.jsonl"),
    jsonl([
      { type: "session", timestamp, cwd: "/legacy" },
      {
        type: "message",
        timestamp,
        message: { role: "user", content: "nested legacy" },
      },
    ]),
  );
  await writeFile(
    join(nested, "not-session.jsonl"),
    jsonl([entry("orphan", null, "user", "no header")]),
  );
  await writeFile(join(nested, "malformed.jsonl"), "not JSON\n");
  await symlink(root, join(nested, "loop"), "dir");
  await symlink(join(root, "--project--"), join(root, "alias-project"), "dir");
  await symlink(path, join(root, "alias-session.jsonl"));
  await symlink(join(root, "missing"), join(root, "broken-link"));
  const infos = await collect(adapter.discover({ root }));
  assert.equal(infos.length, 3);
  assert.equal(new Set(infos.map(({ locator }) => locator)).size, 3);
  assert.deepEqual(
    infos.find(({ nativeId }) => nativeId === "normal-id"),
    info,
  );
  const subagent = infos.find(
    ({ nativeId }) => nativeId === "nested-subagent-id",
  )!;
  assert.equal(subagent.locator, path);
  assert.equal(subagent.title, "subagent task");
  assert.deepEqual(
    await collect(adapter.discover({ root, ids: ["subagent"] })),
    [subagent],
  );
  assert.deepEqual(
    (await collect(adapter.discover({ root: nested })))
      .map(({ nativeId }) => nativeId)
      .sort(),
    infos.map(({ nativeId }) => nativeId).sort(),
  );
  const loaded = await adapter.load(subagent);
  assert.deepEqual(
    loaded.messages.map(({ nativeId, seq }) => [nativeId, seq]),
    [
      ["parent", 1],
      ["actual", 2],
    ],
  );
  assert.equal(
    (await collect(adapter.raw(subagent, ["dialogue"])))[0]!.text,
    "subagent task",
  );

  const agentRoot = join(root, "agent-config");
  await mkdir(join(agentRoot, "sessions"), { recursive: true });
  await writeFile(
    join(agentRoot, "sessions", "direct.jsonl"),
    jsonl([header("default-root-direct")]),
  );
  const defaultNested = join(
    agentRoot,
    "sessions",
    "project",
    "parent",
    "run-0",
  );
  await mkdir(defaultNested, { recursive: true });
  await writeFile(
    join(defaultNested, "session.jsonl"),
    jsonl([header("default-root-subagent")]),
  );
  const previous = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  process.env.PI_CODING_AGENT_DIR = agentRoot;
  assert.deepEqual(
    (await collect(adapter.discover())).map(({ nativeId }) => nativeId).sort(),
    ["default-root-direct", "default-root-subagent"],
  );
});

test("Pi load refreshes the discovery stamp after appends, including an unfinished tail", async (t) => {
  const { adapter, info, path } = await fixture(t, [
    header(),
    entry("u", null, "user", "hello"),
  ]);
  const original = await adapter.load(info);
  assert.equal(original.info.stamp, info.stamp);
  await appendFile(
    path,
    jsonl([entry("a", "u", "assistant", "fresh answer")]) + '{"type":"message"',
  );
  const refreshed = await adapter.load(info);
  assert.notEqual(refreshed.info.stamp, info.stamp);
  assert.deepEqual(
    refreshed.messages.map((message) => message.nativeId),
    ["u", "a"],
  );
  assert.equal(
    (await collect(adapter.discover({ root: join(path, "..") })))[0]!.stamp,
    refreshed.info.stamp,
  );
});

test("Pi cached discovery skips unchanged modification times and reads changed or new files", async (t) => {
  const { adapter, root, path } = await fixture(t, [
    header(),
    entry("u", null, "user", "original"),
  ]);
  const fixed = new Date("2026-11-20T12:00:00Z");
  await utimes(path, fixed, fixed);
  const [known] = await collect(adapter.discover({ root }));
  const cached = new Map([[path, known!]]);
  await writeFile(
    path,
    jsonl([
      header(),
      entry("u", null, "user", "changed without a timestamp change"),
    ]),
  );
  await utimes(path, fixed, fixed);
  assert.equal((await collect(adapter.discover({ root, cached })))[0], known);
  assert.equal(
    (
      await collect(
        adapter.discover({ root, cached, ids: ["not-the-session"] }),
      )
    ).length,
    0,
  );
  assert.match(
    (await collect(adapter.discover({ root })))[0]!.title,
    /changed without/,
  );
  await utimes(path, fixed, new Date(fixed.getTime() + 1000));
  assert.match(
    (await collect(adapter.discover({ root, cached })))[0]!.title,
    /changed without/,
  );
  const other = join(root, "new.jsonl");
  await writeFile(
    other,
    jsonl([
      { ...header(), id: "new-session" },
      entry("u", null, "user", "new conversation"),
    ]),
  );
  assert.equal((await collect(adapter.discover({ root, cached }))).length, 2);
  await rm(path);
  assert.deepEqual(
    (await collect(adapter.discover({ root, cached }))).map((i) => i.nativeId),
    ["new-session"],
  );
});

test("Pi uses deterministic fallback IDs for header and entry IDs absent from legacy files", async (t) => {
  const { adapter, info } = await fixture(t, [
    { type: "session", timestamp, cwd: "/legacy" },
    { type: "message", timestamp, message: { role: "user", content: "hello" } },
    {
      type: "message",
      timestamp,
      message: { role: "assistant", content: "answer" },
    },
  ]);
  const first = await adapter.load(info);
  const second = await adapter.load(info);
  assert.match(info.nativeId, /^legacy-[a-f0-9]{32}$/);
  assert.equal(first.info.nativeId, info.nativeId);
  assert.deepEqual(first.messages, second.messages);
  assert.ok(first.messages.every((message) => message.active));
});

test(
  "Pi local smoke matches existing pi-session-search dialogue sequence",
  {
    skip: !process.env.PI_SMOKE_SESSION,
  },
  async (t) => {
    const path = process.env.PI_SMOKE_SESSION!;
    const parser = process.env.PI_PREVIOUS_PARSER!;
    assert.ok(parser, "PI_PREVIOUS_PARSER names the existing parser module");
    const original = await readFile(path, "utf8");
    const before = await stat(path);
    const { extractTurns } = await import(pathToFileURL(parser).href);
    const turns = extractTurns(original) as Array<{
      seq: number;
      role: string;
      tools: string[];
    }>;
    const adapter = new PiAdapter();
    const info: SessionInfo = {
      source: "pi",
      nativeId: "",
      title: "",
      cwd: "",
      createdAt: 0,
      updatedAt: 0,
      locator: path,
      stamp: "",
    };
    const transcript = await adapter.load(info);
    const dialogue = transcript.messages.filter(
      (message) => message.role !== "tool",
    );
    assert.deepEqual(
      dialogue.map(({ seq, role, tools }) => ({ seq, role, tools })),
      turns.map(({ seq, role, tools }) => ({ seq, role, tools })),
    );
    assert.equal(await readFile(path, "utf8"), original);
    assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
    t.diagnostic(
      `Compared ${dialogue.length} dialogue positions with the existing parser.`,
    );
    await adapter.close();
  },
);

test("named Pi sessions isolate dialogue, duplicates, operations, raw tools and cursors", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sess-agents-"));
  const cfg = config({ dataDir: join(root, "index") });
  cfg.roots.pi = root;
  const service = new SessionService(cfg);
  const prior = process.env.PI_SESSION_FILE;
  t.after(async () => {
    if (prior === undefined) delete process.env.PI_SESSION_FILE;
    else process.env.PI_SESSION_FILE = prior;
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const binding = (sessionId: string, name: string | null) => ({
    type: "custom",
    id: "binding",
    parentId: "t",
    customType: "sess.agent",
    timestamp: "2026-12-01T00:00:00Z",
    data: { v: 1, sessionId, name },
  });
  const file = (id: string) => join(root, id + ".jsonl");
  for (const [id, name] of [
    ["a", "阿岚"],
    ["b", "小河"],
    ["c", "阿岚"],
    ["d", "阿岚"],
    ["fork", "小河"],
  ] as const) {
    await writeFile(
      file(id),
      jsonl([
        header(id),
        entry("u", null, "user", "unicorn decision"),
        entry("t", "u", "assistant", [
          {
            type: "toolCall",
            name: "bash",
            id: "call",
            arguments: { command: "git status" },
          },
        ]),
        binding(id === "fork" ? "b" : id, name),
      ]),
    );
  }
  process.env.PI_SESSION_FILE = file("d");
  assert.equal((await service.current()).agent, "阿岚");
  assert.deepEqual(
    (await service.index({ sources: ["pi"], embed: false })).errors,
    [],
  );
  assert.equal((await service.info("pi:fork")).info?.agent, null);
  assert.equal(
    (await service.info("pi:a")).info?.updatedAt,
    Date.parse(timestamp),
  );
  assert.deepEqual(
    service.agents().agents.map((a) => [a.name, a.sessions]),
    [
      ["小河", 1],
      ["阿岚", 3],
    ],
  );
  const query = { scope: "all" as const, agent: "self", exclude: ["current"] };
  const page = await service.list({ ...query, limit: 1 });
  assert.equal(page.sessions![0]!.sessionId, "pi:c");
  assert.ok(page.nextCursor);
  await assert.rejects(
    service.list({
      ...query,
      agent: "小河",
      limit: 1,
      cursor: page.nextCursor,
    }),
    /Cursor/,
  );
  const hits = await service.search({ ...query, query: "unicorn" });
  assert.equal(hits.results!.length, 1);
  const hit = hits.results![0]!;
  assert.equal(hit.agent, "阿岚");
  assert.deepEqual(
    hit.related.map((x) => x.agent),
    ["阿岚"],
  );
  assert.equal((await service.read({ ref: hit.ref })).agent, "阿岚");
  const ops = await service.search({ ...query, query: "bash", ops: true });
  assert.ok(ops.results!.length);
  assert.ok(
    ops.results!.every((x) => x.agent === "阿岚" && x.sessionId !== "pi:d"),
  );
  const raw = await service.search({
    ...query,
    query: "status",
    in: ["tool_calls"],
  });
  assert.deepEqual(raw.results!.map((x) => x.sessionId).sort(), [
    "pi:a",
    "pi:c",
  ]);
  process.env.PI_SESSION_FILE = file("fork");
  await assert.rejects(
    service.search({ ...query, query: "unicorn" }),
    /anonymous/,
  );
  await appendFile(
    file("fork"),
    jsonl([{ ...binding("fork", "小河"), id: "new", parentId: "binding" }]),
  );
  assert.equal((await service.current()).agent, "小河");
  await appendFile(
    file("fork"),
    jsonl([{ ...binding("fork", null), id: "clear", parentId: "new" }]),
  );
  assert.equal((await service.current()).agent, null);
  await assert.rejects(service.list({ agent: "<bad>" }), /agent/);
});
