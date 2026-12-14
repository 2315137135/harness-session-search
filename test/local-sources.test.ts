import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { DshAdapter } from "../src/adapters/dsh.js";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { decodeMessage } from "../src/adapters/antigravity-proto.js";
import { SessionService } from "../src/service.js";
import { config } from "../src/config.js";
import { SESSION_ID } from "../src/types.js";
import { source, listParameters, parseParameters } from "../src/parameters.js";
import { FilterBar } from "../src/tui/filters.js";
import { safe } from "../src/tui/view.js";
import { sessionTarget } from "../src/session-target.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

async function collect<T>(values: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const value of values) out.push(value);
  return out;
}
async function temporary(t: any) {
  const path = await mkdtemp(join(tmpdir(), "sess-local-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
function varint(value: number): Buffer {
  let n = BigInt(value);
  const bytes: number[] = [];
  do {
    bytes.push(Number(n & 127n) | (n > 127n ? 128 : 0));
    n >>= 7n;
  } while (n);
  return Buffer.from(bytes);
}
function pb(number: number, value: string | number | Buffer): Buffer {
  if (typeof value === "number")
    return Buffer.concat([varint(number * 8), varint(value)]);
  const data = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([varint(number * 8 + 2), varint(data.length), data]);
}
const message = (...fields: Buffer[]) => Buffer.concat(fields);
function metadata(time = 1) {
  return pb(5, pb(1, pb(1, time)));
}
async function agyFixture(root: string) {
  await mkdir(join(root, "conversations"), { recursive: true });
  const summary = new DatabaseSync(join(root, "conversation_summaries.db"));
  summary.exec(
    `CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT, not_fully_idle INTEGER, step_count INTEGER)`,
  );
  summary
    .prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?)")
    .run(
      "agy-1",
      "needle Antigravity",
      '["file:///project"]',
      "2026-12-08T01:00:00Z",
      "parent",
      0,
      3,
    );
  summary.close();
  const path = join(root, "conversations", "agy-1.db"),
    db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_format INTEGER,step_payload BLOB)",
  );
  const call = message(
    pb(1, "call-1"),
    pb(2, "run_command"),
    pb(3, '{"command":"echo needle"}'),
  );
  const insert = db.prepare("INSERT INTO steps VALUES(?,?,3,0,?)");
  insert.run(
    0,
    14,
    message(pb(1, 14), metadata(), pb(19, pb(2, "find needle"))),
  );
  insert.run(
    1,
    15,
    message(
      pb(1, 15),
      metadata(2),
      pb(
        20,
        message(
          pb(1, "checking needle"),
          pb(3, "PRIVATE THOUGHT"),
          pb(7, call),
        ),
      ),
    ),
  );
  insert.run(
    2,
    132,
    message(
      pb(1, 132),
      pb(5, message(pb(1, pb(1, 3)), pb(4, call))),
      pb(140, pb(2, pb(1, "needle result"))),
    ),
  );
  db.close();
  return path;
}
async function dshFixture(
  root: string,
  id = "dsh-1",
  version = 4,
  tool = true,
  meta: Record<string, unknown> = {},
) {
  const dir = join(root, "project", id);
  await mkdir(dir, { recursive: true });
  const path = join(
    dir,
    version === 0 ? "session.jsonl.zstd" : `session.v${version}.jsonl.zstd`,
  );
  const header = {
    type: "session",
    version,
    id,
    createdAt: 1000,
    cwd: "/project",
    ...(version ? { isSeeded: false } : {}),
    delegationDepth: 0,
    ...meta,
  };
  const rows: any[] = [];
  const add = (type: string, data: unknown, surface = false) =>
    rows.push({
      type,
      seq: rows.length,
      time: 1000 + rows.length,
      data,
      ...(surface ? { surfaceOp: "append" } : {}),
    });
  if (meta.origin === "subagent")
    add("subagent/descriptor", {
      version: 3,
      mode: "continuable",
      provider: "spawn",
      label: "child",
    });
  if (version === 0) {
    add("turn/start", { turn: 1 });
    add("step/start", { turn: 1, step: 1 });
  }
  add(
    "user/message",
    {
      id: "u1",
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "find needle" }],
    },
    true,
  );
  if (tool) {
    add("turn/start", { turn: 1 });
    add("step/start", { turn: 1, step: 1 });
    add(
      "assistant/message",
      {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "checking needle" },
            {
              type: "tool-call",
              id: "call-1",
              name: "run_command",
              arguments: '{"command":"echo needle"}',
            },
          ],
          source: { kind: "model", provider: "fixture", model: "fixture" },
        },
      },
      true,
    );
    add("tool/call", {
      turn: 1,
      step: 1,
      callId: "call-1",
      name: "run_command",
      arguments: '{"command":"echo needle"}',
    });
    add(
      "tool/result",
      {
        turn: 1,
        step: 1,
        message: {
          id: "result-1",
          role: "tool",
          toolCallId: "call-1",
          source: { kind: "tool", callId: "call-1" },
          content: [{ type: "text", text: "needle result" }],
        },
      },
      true,
    );
    add("step/end", { turn: 1, step: 1 });
    add("turn/end", { turn: 1 });
  }
  await writeFile(
    path,
    Buffer.concat(
      [header, ...rows].map((row) =>
        zstdCompressSync(Buffer.from(JSON.stringify(row) + "\n")),
      ),
    ),
  );
  return { path, rows };
}

test("Antigravity reads dialogue and complete tool records without private reasoning or source writes", async (t) => {
  const root = await temporary(t),
    path = await agyFixture(root),
    adapter = new AntigravityAdapter();
  const before = await readFile(path),
    info = await adapter.lookup("agy-1", root);
  assert.ok(info);
  assert.equal(info.parentSessionId, "parent");
  assert.equal(info.cwd, "/project");
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((m) => m.text),
    ["find needle", "checking needle"],
  );
  assert.equal(transcript.info.createdAt, 1000);
  assert.equal(transcript.calls?.length, 1);
  assert.deepEqual(transcript.calls![0].arguments, { command: "echo needle" });
  const raw = await collect(
    adapter.raw(info, ["dialogue", "tool_calls", "tool_results"]),
  );
  assert.equal(raw.filter((m) => m.part === "tool_calls").length, 1);
  assert.match(
    raw.find((m) => m.part === "tool_results")!.text,
    /needle result/,
  );
  assert.doesNotMatch(JSON.stringify(raw), /PRIVATE THOUGHT/);
  assert.deepEqual(await readFile(path), before);
});

test("Antigravity opens WAL-mode archives without creating source sidecars", async (t) => {
  const root = await temporary(t),
    path = await agyFixture(root);
  const writer = new DatabaseSync(path);
  writer.exec("PRAGMA journal_mode=WAL");
  writer.close();
  const before = await readdir(join(root, "conversations"));
  assert.deepEqual(before, ["agy-1.db"]);
  const adapter = new AntigravityAdapter(),
    info = (await adapter.lookup("agy-1", root))!;
  assert.equal((await adapter.load(info)).messages.length, 2);
  assert.deepEqual(await readdir(join(root, "conversations")), before);
});

test("Antigravity retains structured tool text and rejects truncated protobufs", () => {
  const structured = pb(
    10,
    pb(1, message(pb(1, "output"), pb(2, pb(3, "needle structured result")))),
  );
  assert.match(
    JSON.stringify(
      decodeMessage(".exa.cortex_pb.GenericStepResult", structured),
    ),
    /needle structured result/,
  );
  assert.throws(
    () =>
      decodeMessage(
        ".exa.cortex_pb.GenericStepResult",
        structured.subarray(0, -1),
      ),
    /truncated/,
  );
});

test("Antigravity detects committed WAL changes and refuses unsupported protobuf layouts", async (t) => {
  const root = await temporary(t),
    path = await agyFixture(root),
    adapter = new AntigravityAdapter();
  const first = (await adapter.lookup("agy-1", root))!;
  const writer = new DatabaseSync(path);
  t.after(() => writer.close());
  writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  const frozen = await readFile(path);
  const stamp = (await adapter.inspect(first)).stamp;
  writer
    .prepare("INSERT INTO steps VALUES(3,15,3,0,?)")
    .run(message(pb(1, 15), metadata(4), pb(20, pb(1, "WAL answer"))));
  assert.deepEqual(await readFile(path), frozen);
  assert.notEqual((await adapter.inspect(first)).stamp, stamp);
  assert.equal((await adapter.load(first)).messages.at(-1)?.text, "WAL answer");
  writer.exec("UPDATE steps SET step_format=99 WHERE idx=3");
  await assert.rejects(adapter.load(first), /Unsupported.*format/);
});

for (const version of [0, 3, 4])
  test(`dsh v${version} decodes all concatenated frames and deduplicates tool calls`, async (t) => {
    const root = await temporary(t),
      { path } = await dshFixture(root, "native-id", version, version !== 0);
    const before = await readFile(path),
      adapter = new DshAdapter(),
      info = await adapter.lookup("native-id", root);
    assert.ok(info);
    assert.equal(info.native?.version, version);
    const transcript = await adapter.load(info);
    assert.equal(transcript.messages[0].text, "find needle");
    if (version !== 0) {
      assert.equal(transcript.messages.length, 2);
      assert.equal(transcript.calls?.length, 1);
      assert.match(
        (await collect(adapter.raw(info, ["tool_results"])))[0].text,
        /needle result/,
      );
    }
    assert.deepEqual(await readFile(path), before);
  });

test("dsh selects the newest generation, caches metadata, and handles torn tails", async (t) => {
  const root = await temporary(t);
  await dshFixture(root, "native-id", 3);
  const { path } = await dshFixture(root, "native-id", 4);
  const adapter = new DshAdapter(),
    infos = await collect(adapter.discover({ root }));
  assert.equal(infos.length, 1);
  assert.equal(infos[0].locator, path);
  const transcript = await adapter.load(infos[0]);
  const cached = await collect(
    adapter.discover({ root, cached: new Map([[path, transcript.info]]) }),
  );
  assert.equal(cached[0], transcript.info);
  const buffer = await readFile(path);
  await writeFile(
    path,
    Buffer.concat([
      buffer,
      zstdCompressSync(Buffer.from('{"type":"user/message"}\n')).subarray(0, 7),
    ]),
  );
  const partial = await adapter.load(infos[0]);
  assert.equal(partial.messages.length, transcript.messages.length);
  assert.match(String(partial.info.native?.readWarning), /Incomplete/);
  await writeFile(path, buffer);
  assert.equal(
    (await adapter.load(partial.info)).info.native?.readWarning,
    undefined,
  );
  const corrupt = Buffer.from(buffer);
  corrupt[0] = 0;
  await writeFile(path, corrupt);
  await assert.rejects(adapter.load(infos[0]), /Invalid.*frame/);
});

test("dsh reads historical parent/child relationships and follows a newly published generation", async (t) => {
  const root = await temporary(t),
    adapter = new DshAdapter();
  const parent = await dshFixture(root, "parent", 3, false);
  await dshFixture(root, "child", 3, false, {
    parentSession: "parent",
    origin: "subagent",
    delegationDepth: 1,
  });
  const old = (await adapter.lookup("parent", root))!,
    original = await readFile(parent.path);
  assert.equal((await adapter.load(old)).messages[0].text, "find needle");
  assert.equal(
    (await adapter.lookup("child", root))?.parentSessionId,
    "parent",
  );
  assert.deepEqual(await readFile(parent.path), original);
  const current = await dshFixture(root, "parent", 4, false);
  assert.equal((await adapter.inspect(old)).locator, current.path);
  assert.equal((await adapter.load(old)).info.locator, current.path);
});

test("TUI cycles every source and explicit current bindings accept new native IDs", () => {
  const values = [0, 0],
    filters = new FilterBar(
      () => values,
      (group, value) => {
        values[group] = value;
      },
      () => {},
    );
  const names: string[] = [];
  for (let i = 0; i < 6; i++) {
    names.push(filters.render(80).map(safe).join("\n"));
    filters.cycle(1);
  }
  assert.match(names[4], /antigravity/);
  assert.match(names[5], /dsh/);
  assert.equal(values[1], 0);
  const prior = process.env.SESS_SESSION_ID;
  try {
    for (const source of ["antigravity", "dsh"]) {
      process.env.SESS_SESSION_ID = `${source}:native`;
      assert.equal(sessionTarget("current"), `${source}:native`);
    }
  } finally {
    if (prior === undefined) delete process.env.SESS_SESSION_ID;
    else process.env.SESS_SESSION_ID = prior;
  }
});

test("new sources support indexing, filtering, raw tools, direct IDs and resume metadata", async (t) => {
  const base = await temporary(t),
    agy = join(base, "agy"),
    dsh = join(base, "dsh");
  await agyFixture(agy);
  await dshFixture(dsh);
  const service = new SessionService(
    config({ dataDir: join(base, "index"), roots: { antigravity: agy, dsh } }),
  );
  t.after(() => service.close());
  const first = await service.index({ sources: ["antigravity", "dsh"] });
  assert.deepEqual(first.errors, []);
  assert.equal(first.imported, 2);
  const second = await service.index({ sources: ["antigravity", "dsh"] });
  assert.equal(second.skipped, 2);
  assert.equal(second.imported, 0);
  const direct = new SessionService(
    config({ dataDir: join(base, "direct"), roots: { antigravity: agy, dsh } }),
  );
  t.after(() => direct.close());
  for (const provider of ["antigravity", "dsh"] as const) {
    assert.ok(SESSION_ID.test(`${provider}:native`));
    assert.equal(source.parse(provider), provider);
    parseParameters(listParameters, { exclude: [`${provider}:native`] });
    const sid = `${provider}:${provider === "dsh" ? "dsh-1" : "agy-1"}`;
    const list = await service.list({ scope: "all", sources: [provider] });
    assert.equal(list.sessions!.length, 1);
    const search = await service.search({
      query: "needle",
      scope: "all",
      sources: [provider],
      lexicalOnly: true,
    });
    assert.ok(search.text.includes(sid));
    const tools = await service.read({
      session: sid,
      view: "tools",
      in: ["tool_calls", "tool_results"],
    });
    assert.match(tools.text, /needle/);
    const info = await service.info(sid);
    assert.match(
      info.text,
      provider === "dsh" ? /dsh.*--resume/ : /agy.*--conversation/,
    );
    assert.equal((await direct.info(sid)).info?.nativeId, sid.split(":")[1]);
  }
  await direct.close();
  await writeFile(
    join(base, "index", "config.json"),
    JSON.stringify({
      roots: { antigravity: agy, dsh },
      embedding: { enabled: false },
    }),
  );
  const args = [
    "--disable-warning=ExperimentalWarning",
    "--import",
    "tsx",
    fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
    "--data-dir",
    join(base, "index"),
  ];
  const cli = await promisify(execFile)(process.execPath, [
    ...args,
    "--json",
    "list",
    "--all",
    "--source",
    "antigravity,dsh",
  ]);
  assert.equal(JSON.parse(cli.stdout).sessions.length, 2);
  const client = new Client({ name: "local-sources-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...args, "mcp"],
  });
  try {
    await client.connect(transport);
    for (const provider of ["antigravity", "dsh"]) {
      const result = await client.callTool({
        name: "list_sessions",
        arguments: { scope: "all", sources: [provider] },
      });
      assert.equal(result.isError, undefined);
      assert.equal(
        (result.structuredContent as any).sessions[0].source,
        provider,
      );
    }
  } finally {
    await client.close();
  }
  await service.close();
});
