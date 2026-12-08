import assert from "node:assert/strict";
import {
  readFile,
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { config } from "../src/config.js";
import { SessionService } from "../src/service.js";
import { segmentTranscript } from "../src/segments.js";
import type { Adapter, Message, Source, Transcript } from "../src/types.js";

function message(
  seq: number,
  text: string,
  overrides: Partial<Message> = {},
): Message {
  return {
    nativeId: `m${seq}`,
    seq,
    role: "assistant",
    text,
    ts: seq * 1000,
    final: true,
    injected: false,
    active: true,
    branch: "main",
    tools: [],
    locator: `m${seq}`,
    ...overrides,
  };
}

function transcript(
  id: string,
  messages: Message[],
  source: Source = "pi",
): Transcript {
  return {
    info: {
      source,
      nativeId: id,
      title: id,
      cwd: "/project",
      createdAt: 1000,
      updatedAt: 10_000,
      stamp: "old",
      locator: id,
    },
    messages,
    capabilities: { toolCalls: true, toolResults: true, branches: true },
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "service-adversarial-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const service = new SessionService(
    config({
      dataDir: join(root, "index"),
      roots: { pi: sessions },
      embedding: {
        enabled: false,
        baseUrl: "",
        model: "test",
        revision: "test",
        queryInstruction: "retrieve",
        batchTokens: 6000,
      },
    }),
  );
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  return { service, sessions };
}

function put(service: SessionService, value: Transcript) {
  service.store.put(value, segmentTranscript(value), "");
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

const timestamp = "2026-11-20T12:00:00.000Z";
function piMessage(
  id: string,
  parentId: string | null,
  role: string,
  content: unknown,
  extra = {},
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role, content, ...extra },
  };
}

async function indexPi(
  service: SessionService,
  sessions: string,
  entries: unknown[],
) {
  await writeFile(
    join(sessions, "review.jsonl"),
    [
      { type: "session", id: "review", version: 3, timestamp, cwd: "/project" },
      ...entries,
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  const indexed = await service.index({ sources: ["pi"], embed: false });
  assert.equal(indexed.imported, 1);
  assert.deepEqual(indexed.errors, []);
}

test("Pi index reuses persisted file metadata and force bypasses discovery caching", async (t) => {
  const { service, sessions } = await fixture(t);
  await indexPi(service, sessions, [piMessage("u", null, "user", "original")]);
  const path = join(sessions, "review.jsonl");
  const fixed = new Date("2026-11-20T12:00:00Z");
  await utimes(path, fixed, fixed);
  assert.equal(
    (await service.index({ sources: ["pi"], embed: false })).updated,
    1,
  );
  const before = service.store.getInfo("pi:review")!;
  await writeFile(
    path,
    [
      { type: "session", id: "review", version: 3, timestamp, cwd: "/project" },
      piMessage("u", null, "user", "changed at the same file timestamp"),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  await utimes(path, fixed, fixed);
  const skipped = await service.index({ sources: ["pi"], embed: false });
  assert.equal(skipped.skipped, 1);
  assert.equal(skipped.imported, 0);
  assert.equal(service.store.getInfo("pi:review")!.stamp, before.stamp);
  assert.equal(
    (await service.index({ sources: ["pi"], embed: false, force: true }))
      .updated,
    1,
  );
  assert.match(
    service.store.messages("pi:review")[0]!.text,
    /changed at the same/,
  );
});

test("current uses the bound Pi file, imports a fresh session and sees new messages without embeddings", async (t) => {
  const { service, sessions } = await fixture(t);
  const env = {
    SESS_SESSION_ID: process.env.SESS_SESSION_ID,
    CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
    PI_SESSION_FILE: process.env.PI_SESSION_FILE,
    PI_SESSION_ID: process.env.PI_SESSION_ID,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.SESS_SESSION_ID;
  delete process.env.CODEX_THREAD_ID;
  await indexPi(service, sessions, [
    piMessage("u", null, "user", "original constraint"),
    piMessage("a", "u", "assistant", "confirmed choice"),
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
  const appended =
    before +
    JSON.stringify(
      piMessage("u2", "a", "user", "fresh_after_compaction_marker"),
    ) +
    "\n";
  await writeFile(path, appended);
  const snapshot = await service.grep({
    session: "current",
    pattern: "fresh_after_compaction_marker",
    refresh: false,
  });
  assert.equal(snapshot.metrics?.matches, 0);
  const grep = await service.grep({
    session: "current",
    pattern: "fresh_after_compaction_marker",
  });
  assert.equal(grep.metrics?.matches, 1);
  assert.equal(await readFile(path, "utf8"), appended);
  process.env.SESS_SESSION_ID = "pi:review";
  process.env.PI_SESSION_FILE = "/wrong/file.jsonl";
  assert.equal((await service.current()).session, "pi:review");
  delete process.env.SESS_SESSION_ID;
  delete process.env.PI_SESSION_FILE;
  delete process.env.PI_SESSION_ID;
  await assert.rejects(service.resolveSession("current"), /not bound/);
  process.env.SESS_SESSION_ID = "review";
  await assert.rejects(
    service.resolveSession("current"),
    /full source:session-id/,
  );
});

test("Codex current imports its exact thread, refreshes read/grep and rejects ambiguous inherited bindings", async (t) => {
  const { service } = await fixture(t);
  const keys = [
    "SESS_SESSION_ID",
    "CODEX_THREAD_ID",
    "PI_SESSION_FILE",
    "PI_SESSION_ID",
  ];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of keys) delete process.env[key];
  const id = "01a21b0a-2e01-7d72-b4f4-5bc704b4e13f";
  const value = transcript(
    id,
    [message(1, "codex current constraint")],
    "codex",
  );
  const adapter = memoryAdapter([value]);
  const discover = adapter.discover.bind(adapter);
  adapter.discover = async function* (options) {
    assert.deepEqual(options?.ids, [id]);
    yield* discover(options);
  };
  service.adapter = async (source) => {
    assert.equal(source, "codex");
    return adapter;
  };
  process.env.CODEX_THREAD_ID = id;
  assert.equal((await service.current()).session, `codex:${id}`);
  assert.equal(service.store.getInfo(`codex:${id}`)?.nativeId, id);
  value.messages.push(message(2, "fresh_codex_current_marker"));
  value.info.stamp = "fresh";
  value.info.updatedAt += 1000;
  const read = await service.read({ session: "current", tail: 1 });
  assert.match(read.text, /fresh_codex_current_marker/);
  const grep = await service.grep({
    session: "current",
    pattern: "fresh_codex_current_marker",
  });
  assert.equal(grep.metrics?.matches, 1);
  for (const key of ["PI_SESSION_FILE", "PI_SESSION_ID"]) {
    process.env[key] = "inherited-pi-binding";
    await assert.rejects(
      service.resolveSession("current"),
      /Conflicting current session bindings/,
    );
    process.env.SESS_SESSION_ID = `codex:${id}`;
    assert.equal(await service.resolveSession("current"), `codex:${id}`);
    put(service, transcript("explicit-pi", [message(1, "explicit override")]));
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

test("timeline tail/from preserve chronological message IDs across active branch gaps and pagination", async (t) => {
  const { service } = await fixture(t);
  put(
    service,
    transcript("ranges", [
      ...Array.from({ length: 12 }, (_, i) =>
        message(i + 1, `body ${i + 1}`, { active: i !== 10 }),
      ),
      message(13, "", { tools: ["bash"] }),
      message(14, "injected tail", { injected: true }),
    ]),
  );
  const tail = await service.read({
    session: "pi:ranges",
    tail: 3,
    maxChars: 4000,
    refresh: false,
  });
  assert.match(tail.text, /#9 assistant/);
  assert.match(tail.text, /#10 assistant/);
  assert.match(tail.text, /#12 assistant/);
  assert.doesNotMatch(
    tail.text,
    /#11 assistant|#8 assistant|#13 assistant|#14 assistant/,
  );
  assert.ok(tail.text.indexOf("#9 ") < tail.text.indexOf("#12 "));
  const from = await service.read({
    session: "pi:ranges",
    from: 10,
    limit: 1,
    refresh: false,
  });
  assert.match(from.text, /#10 assistant/);
  assert.ok(from.nextCursor);
  const next = await service.read({
    session: "pi:ranges",
    from: 10,
    limit: 1,
    cursor: from.nextCursor,
    refresh: false,
  });
  assert.match(next.text, /#12 assistant/);
  await assert.rejects(
    service.read({ session: "pi:ranges", from: 2, tail: 2, refresh: false }),
    /tail or from/,
  );
  await assert.rejects(
    service.read({ session: "pi:ranges", message: 2, tail: 2, refresh: false }),
    /timelines/,
  );
});

test("full source ID can import a not-yet-indexed session without selecting a fragment match", async (t) => {
  const { service } = await fixture(t);
  const a = memoryAdapter([
    transcript("specific", [message(1, "target")]),
    transcript("specific-extra", [message(1, "other")]),
  ]);
  service.adapter = async () => a;
  const read = await service.read({ session: "pi:specific", refresh: false });
  assert.match(read.text, /target/);
  assert.doesNotMatch(read.text, /other/);
  assert.equal(service.store.getInfo("pi:specific-extra"), undefined);
});

function rawBody(text: string): string {
  const body = text
    .slice(text.indexOf("\n#") + 1)
    .split("\n")
    .slice(1)
    .join("\n");
  return body.split("\n[Raw content continues]")[0]!;
}

test("raw second-call and tool-result hit refs round-trip original text and continuation", async (t) => {
  const { service, sessions } = await fixture(t);
  const second = {
    type: "toolCall",
    id: "c2",
    name: "bash",
    arguments: { command: "second_call_marker_743" },
  };
  await indexPi(service, sessions, [
    piMessage("u", null, "user", "run commands"),
    piMessage("a", "u", "assistant", [
      {
        type: "toolCall",
        id: "c1",
        name: "read",
        arguments: { path: "first_file" },
      },
      second,
    ]),
    piMessage(
      "r",
      "a",
      "toolResult",
      [
        {
          type: "text",
          text: "unrelated first line\nresult_marker_744\nlast line",
        },
      ],
      { toolName: "bash", toolCallId: "c2" },
    ),
  ]);
  const timeline = await service.read({
    session: "pi:review",
    from: 2,
    limit: 1,
    refresh: false,
  });
  const empty = await service.read({
    ref: timeline.messages![0]!.ref,
    view: "raw",
    refresh: false,
  });
  assert.equal(empty.raw!.text, "");
  assert.match(empty.text, /no dialogue text; tool data not included/);
  assert.match(
    empty.text,
    /--from 2 --to 2 --view tools --in tool_calls,tool_results/,
  );
  const tools = await service.read({
    session: "pi:review",
    message: 2,
    in: ["tool_calls", "tool_results"],
    view: "raw",
    refresh: false,
  });
  assert.match(
    tools.toolEntries!.map((entry) => entry.text).join("\n"),
    /second_call_marker_743/,
  );
  assert.match(
    tools.toolEntries!.map((entry) => entry.text).join("\n"),
    /result_marker_744/,
  );
  const merged = await service.grep({
    session: "pi:review",
    pattern: "line|result_marker_744",
    match: "regex",
    in: ["tool_results"],
    context: 1,
    refresh: false,
  });
  assert.equal(merged.matches!.length, 1);
  assert.deepEqual(merged.matches![0]!.lines, [1, 2, 3]);
  const mergedRaw = await service.read({
    ref: merged.matches![0]!.ref,
    refresh: false,
  });
  assert.equal(
    mergedRaw.toolEntries![0]!.text,
    "unrelated first line\nresult_marker_744\nlast line",
  );
  for (const [part, pattern, expected] of [
    ["tool_calls", "second_call_marker_743", JSON.stringify(second)],
    ["tool_results", "result_marker_744", "result_marker_744\nlast line"],
  ] as const) {
    const hits = await service.grep({
      session: "pi:review",
      pattern,
      in: [part],
      context: 0,
      refresh: false,
    });
    const target = /^ref=(.+)$/m.exec(hits.text)?.[1];
    assert.ok(target);
    const parsed = service.store.parseReference(target);
    assert.equal(parsed.part, part);
    assert.equal(service.store.message("pi:review", parsed.message), undefined);
    let original = "";
    let cursor: string | undefined;
    do {
      const page = await service.read({
        ref: target,
        maxChars: 13,
        cursor,
        refresh: false,
      });
      original += page.toolEntries![0]!.text;
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(original, expected);
  }
});

for (const part of ["tool_calls", "tool_results"] as const) {
  test(`active-branch grep excludes abandoned ${part}`, async (t) => {
    const { service, sessions } = await fixture(t);
    await indexPi(service, sessions, [
      piMessage("u", null, "user", "question"),
      piMessage("old-a", "u", "assistant", [
        {
          type: "toolCall",
          id: "old-call",
          name: "bash",
          arguments: { command: "historical_marker_745" },
        },
      ]),
      piMessage("old-result", "old-a", "toolResult", "historical_marker_745", {
        toolName: "bash",
        toolCallId: "old-call",
      }),
      piMessage("current", "u", "assistant", "current answer"),
    ]);
    assert.equal(service.store.message("pi:review", "old-a")!.active, false);
    const all = await service.grep({
      session: "pi:review",
      pattern: "historical_marker_745",
      in: [part],
      branches: "all",
      refresh: false,
    });
    assert.equal(all.metrics?.matches, 1);
    const active = await service.grep({
      session: "pi:review",
      pattern: "historical_marker_745",
      in: [part],
      branches: "active",
      refresh: false,
    });
    assert.equal(
      active.metrics?.matches,
      0,
      "abandoned tool content appeared in an active-only search",
    );
    assert.doesNotMatch(active.text, /historical_marker_745/);
  });
}

test("search accepts its own next cursor with unchanged options", async (t) => {
  const { service } = await fixture(t);
  for (const id of ["one", "two", "three"])
    put(service, transcript(id, [message(1, `pagination_marker_746 ${id}`)]));
  const options = {
    query: "pagination_marker_746",
    scope: "all" as const,
    limit: 1,
    lexicalOnly: true,
  };
  const first = await service.search(options);
  assert.ok(first.nextCursor);
  assert.match(first.nextCursor, /^c\.[A-Za-z0-9_-]{16}$/);
  const second = await service.search({ ...options, cursor: first.nextCursor });
  assert.equal(second.metrics?.sessions, 1);
  const firstId = first.results?.[0]?.sessionId;
  const secondId = second.results?.[0]?.sessionId;
  assert.notEqual(secondId, firstId);
});

test("search rejects a cursor when lexical-only mode changes the ranking", async (t) => {
  const { service } = await fixture(t);
  for (const id of ["lexical-a", "lexical-b"])
    put(service, transcript(id, [message(1, `ranking_marker_751 ${id}`)]));
  service.cfg.embedding.enabled = true;
  const lexical = service.store.lexical("ranking_marker_751", {});
  service.vectors.search = async () => [
    { segment: lexical[1]!.segment, score: 1 },
  ];
  const options = {
    query: "ranking_marker_751",
    scope: "all" as const,
    limit: 1,
  };
  const first = await service.search({ ...options, lexicalOnly: true });
  assert.ok(first.nextCursor);
  let second;
  try {
    second = await service.search({
      ...options,
      lexicalOnly: false,
      cursor: first.nextCursor,
    });
  } catch (error) {
    assert.match(String(error), /cursor/i);
    return;
  }
  const firstId = first.results?.[0]?.sessionId;
  const secondId = second.results?.[0]?.sessionId;
  assert.fail(
    `changed retrieval mode accepted the cursor: first page=${firstId}, second page=${secondId}`,
  );
});

test("parallel default-refresh reads both succeed when the session has changed", async (t) => {
  const { service } = await fixture(t);
  const old = transcript("concurrent", [message(1, "old text")]);
  put(service, old);
  const changed = {
    ...old,
    info: { ...old.info, stamp: "new" },
    messages: [message(1, "new text")],
  };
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
  await new Promise<void>((resolve) => setImmediate(resolve));
  loaded.resolve();
  const results = await Promise.allSettled(requests);
  const failures = results.filter((result) => result.status === "rejected");
  assert.deepEqual(
    failures.map((failure) => String(failure.reason)),
    [],
    "concurrent reads must not compete as independent writers",
  );
  assert.equal(service.store.getInfo("pi:concurrent")!.stamp, "new");
});

test("timeline tool summaries stay within the requested output budget", async (t) => {
  const { service } = await fixture(t);
  put(
    service,
    transcript("tool-budget", [
      message(1, "", { final: false, tools: Array(5000).fill("bash") }),
    ]),
  );
  const result = await service.read({
    session: "pi:tool-budget",
    maxChars: 256,
    refresh: false,
  });
  t.diagnostic(
    `Timeline returned ${result.text.length} characters for maxChars=256.`,
  );
  assert.ok(
    result.text.length <= 1256,
    "one tool-only row expanded beyond the budget plus metadata allowance",
  );
});

test("grep context stays within the requested output budget", async (t) => {
  const { service } = await fixture(t);
  const lines = Array(21).fill("x".repeat(600)) as string[];
  lines[10] = "context_marker_747";
  put(service, transcript("grep-budget", [message(1, lines.join("\n"))]));
  const result = await service.grep({
    session: "pi:grep-budget",
    pattern: "context_marker_747",
    context: 10,
    maxChars: 256,
    refresh: false,
  });
  t.diagnostic(
    `Grep returned ${result.text.length} characters for maxChars=256.`,
  );
  assert.ok(
    result.text.length <= 1256,
    "the first matching context block expanded beyond the budget plus metadata allowance",
  );
});

test("index limit caps the total across sources", async (t) => {
  const { service } = await fixture(t);
  const adapters = new Map<Source, Adapter>(
    ["pi", "codex", "claude"].map((source) => [
      source as Source,
      memoryAdapter([
        transcript("a", [message(1, "first")], source as Source),
        transcript("b", [message(1, "second")], source as Source),
      ]),
    ]),
  );
  service.adapter = async (source) => adapters.get(source)!;
  const result = await service.index({ limit: 1, embed: false });
  assert.equal(result.imported, 1);
});

test("index rejects invalid limits before loading histories", async (t) => {
  const { service } = await fixture(t);
  let loads = 0;
  const adapter = memoryAdapter([
    transcript("invalid-limit", [message(1, "text")]),
  ]);
  const load = adapter.load;
  adapter.load = async (info) => {
    loads++;
    return load(info);
  };
  service.adapter = async () => adapter;
  const accepted: string[] = [];
  for (const limit of [0, -1, 1.5, NaN, Infinity]) {
    try {
      await service.index({ sources: ["pi"], limit, embed: false });
      accepted.push(String(limit));
    } catch (error) {
      assert.match(String(error), /limit|integer|positive/i);
    }
  }
  assert.deepEqual(accepted, [], "invalid limits silently enabled indexing");
  assert.equal(loads, 0);
});

test("semantic filters track metadata changes even when segment text stays identical", async (t) => {
  const { service } = await fixture(t);
  service.vectors.embedder.identity = async () => "adversarial-fixed-model";
  service.vectors.embedder.embed = async (texts) =>
    texts.map(() => [1, 0, 0, 0]);
  service.vectors.embedder.query = async () => [1, 0, 0, 0];
  const old = transcript("metadata", [
    message(1, "metadata_marker_748", { active: false }),
  ]);
  old.info.cwd = "/old";
  put(service, old);
  const before = segmentTranscript(old)[0]!;
  await service.vectors.drain();
  const changed = {
    ...old,
    info: { ...old.info, stamp: "new", cwd: "/new" },
    messages: [message(1, "metadata_marker_748", { active: true })],
  };
  const after = segmentTranscript(changed)[0]!;
  assert.equal(before.id, after.id);
  assert.equal(before.hash, after.hash);
  put(service, changed);
  assert.equal(
    service.store.lexical("metadata_marker_748", { cwd: "/new" }).length,
    1,
  );
  const refreshed = await service.vectors.drain();
  t.diagnostic(`Metadata refresh wrote ${refreshed.written} vector rows.`);
  const hits = await service.vectors.search(
    "metadata_marker_748",
    { cwd: "/new" },
    10,
    true,
  );
  assert.equal(
    hits.length,
    1,
    "the unchanged text hash left the old cwd and active flag in Lance",
  );
});

test("deleted vector candidates do not hide a live semantic match", async (t) => {
  const { service } = await fixture(t);
  service.vectors.embedder.identity = async () => "adversarial-fixed-model";
  service.vectors.embedder.embed = async (texts) =>
    texts.map((text) =>
      text.includes("live_marker_752") ? [0.8, 0.6, 0, 0] : [1, 0, 0, 0],
    );
  service.vectors.embedder.query = async () => [1, 0, 0, 0];
  for (let i = 0; i < 4; i++)
    put(service, transcript(`dead-${i}`, [message(1, `obsolete_vector_${i}`)]));
  put(service, transcript("live", [message(1, "live_marker_752")]));
  await service.vectors.drain();
  for (let i = 0; i < 4; i++) put(service, transcript(`dead-${i}`, []));
  const hits = await service.vectors.search(
    "semantic query",
    { cwd: "/project" },
    1,
    true,
  );
  await service.vectors.optimize();
  const optimized = await service.vectors.search(
    "semantic query",
    { cwd: "/project" },
    1,
    true,
  );
  assert.equal(optimized.length, 1);
  t.diagnostic(
    `Semantic matches before cleanup: ${hits.length}; after cleanup: ${optimized.length}.`,
  );
  assert.equal(
    hits.length,
    1,
    "dead Lance rows consumed the fixed candidate limit before SQLite validation",
  );
});

test("search excerpts do not read past their matching segment boundary", async (t) => {
  const { service } = await fixture(t);
  const original =
    " ".repeat(3100) +
    "boundary_marker_749" +
    " ".repeat(200) +
    "outside_segment_marker_750" +
    " ".repeat(3000);
  const value = transcript("excerpt-boundary", [message(1, original)]);
  const segments = segmentTranscript(value);
  const matching = segments.filter((segment) =>
    segment.text.includes("boundary_marker_749"),
  );
  assert.equal(matching.length, 1);
  assert.ok(!matching[0]!.text.includes("outside_segment_marker_750"));
  put(service, value);
  const result = await service.search({
    query: "boundary_marker_749",
    scope: "all",
    lexicalOnly: true,
  });
  assert.match(result.text, /boundary_marker_749/);
  assert.doesNotMatch(
    result.text,
    /outside_segment_marker_750/,
    "the excerpt read original text belonging to the next segment",
  );
});

test("an image-only user turn stops carrying the preceding user's question into new answer segments", async (t) => {
  const { service } = await fixture(t);
  const value = transcript("question-boundary", [
    message(1, "old_question_marker_753", { role: "user", final: false }),
    message(2, "a".repeat(5000)),
    message(3, "", { role: "user", final: false }),
    message(4, "new_answer_marker_754 " + "b".repeat(5000)),
  ]);
  const segments = segmentTranscript(value);
  const answer = segments.find((segment) =>
    segment.text.includes("new_answer_marker_754"),
  );
  assert.ok(answer);
  put(service, value);
  assert.equal(
    answer.text.includes("old_question_marker_753"),
    false,
    "a skipped user turn left the prior question attached to another turn's answer",
  );
});

test("default dialogue grep excludes injected parent context", async (t) => {
  const { service, sessions } = await fixture(t);
  await indexPi(service, sessions, [
    piMessage(
      "parent",
      null,
      "user",
      "# Parent Conversation Context\nsynthetic_parent_marker_755",
    ),
    piMessage("u", "parent", "user", "actual question"),
    piMessage("a", "u", "assistant", "actual answer"),
  ]);
  assert.equal(service.store.message("pi:review", "parent")!.injected, true);
  const search = await service.search({
    query: "synthetic_parent_marker_755",
    scope: "all",
    lexicalOnly: true,
  });
  assert.match(search.text, /No matching/);
  const grep = await service.grep({
    session: "pi:review",
    pattern: "synthetic_parent_marker_755",
    refresh: false,
  });
  assert.equal(
    grep.metrics?.matches,
    0,
    "dialogue grep exposed context that the adapter and segment index excluded",
  );
});
