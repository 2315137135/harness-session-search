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
import { metadataText, safe } from "../src/tui/view.js";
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
async function agyFixture(
  root: string,
  options: {
    id?: string;
    title?: string;
    workspaceUris?: string;
    updatedAt?: string;
    appDataDir?: string;
    transcript?: boolean;
  } = {},
) {
  const id = options.id ?? "agy-1";
  await mkdir(join(root, "conversations"), { recursive: true });
  const summary = new DatabaseSync(join(root, "conversation_summaries.db"));
  summary.exec(
    `CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT, not_fully_idle INTEGER, step_count INTEGER, app_data_dir TEXT)`,
  );
  summary
    .prepare(
      "INSERT OR REPLACE INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?)",
    )
    .run(
      id,
      options.title ?? "needle Antigravity",
      options.workspaceUris ?? '["file:///project"]',
      options.updatedAt ?? "2026-12-08T01:00:00Z",
      "parent",
      0,
      3,
      options.appDataDir ?? "",
    );
  summary.close();
  const path = join(root, "conversations", `${id}.db`);
  if (options.transcript === false) return path;
  const db = new DatabaseSync(path);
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

test("Antigravity discovers sessions with and without a workspace together", async (t) => {
  const root = await temporary(t);
  await agyFixture(root, { id: "empty", workspaceUris: "" });
  await agyFixture(root, { id: "project" });
  const adapter = new AntigravityAdapter({ roots: [root] });
  const sessions = await collect(adapter.discover());
  assert.deepEqual(
    sessions.map(({ nativeId, cwd }) => [nativeId, cwd]),
    [
      ["empty", ""],
      ["project", "/project"],
    ],
  );
});

test("Antigravity preserves tool calls in metadata-only status 5 steps", async (t) => {
  const root = await temporary(t);
  const db = new DatabaseSync(await agyFixture(root));
  t.after(() => db.close());
  const insert = db.prepare("INSERT INTO steps VALUES(?,?,5,0,?)");
  insert.run(3, 101, message(pb(1, 101), metadata(4)));
  insert.run(4, 23, message(pb(1, 23), metadata(5)));
  const call = message(pb(1, "call-2"), pb(2, "view_file"));
  insert.run(5, 132, message(pb(1, 132), pb(5, pb(4, call))));
  const adapter = new AntigravityAdapter({ roots: [root] });
  const info = (await adapter.lookup("agy-1"))!;
  const transcript = await adapter.load(info);
  assert.equal(transcript.messages.length, 2);
  assert.equal(transcript.calls?.length, 2);
  assert.equal(transcript.calls?.[1].name, "view_file");
  insert.run(6, 14, message(pb(1, 14), metadata(7)));
  await assert.rejects(adapter.load(info), /Unsupported.*layout/);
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

test("Antigravity merges App and CLI summaries and resolves mirrored storage without duplicate IDs", async (t) => {
  const base = await temporary(t),
    app = join(base, "antigravity"),
    cli = join(base, "antigravity-cli");
  const appFile = await agyFixture(app, {
    id: "app-1",
    appDataDir: "antigravity",
  });
  const cliFile = await agyFixture(cli, {
    id: "cli-1",
    appDataDir: "antigravity-cli",
  });
  await agyFixture(app, {
    id: "cli-1",
    appDataDir: "antigravity-cli",
    transcript: false,
    title: "new mirrored title",
    updatedAt: "2026-12-14T00:00:00Z",
  });
  const adapter = new AntigravityAdapter({ roots: [app, cli] });
  const infos = await collect(adapter.discover());
  assert.equal(infos.length, 2);
  const appInfo = infos.find((i) => i.nativeId === "app-1")!,
    cliInfo = infos.find((i) => i.nativeId === "cli-1")!;
  assert.equal(appInfo.locator, appFile);
  assert.equal(appInfo.native?.surface, "app");
  assert.equal(cliInfo.locator, cliFile);
  assert.equal(cliInfo.native?.surface, "cli");
  assert.equal(cliInfo.title, "new mirrored title");
  assert.equal(cliInfo.native?.summaryRoot, app);
  assert.equal((await adapter.load(appInfo)).calls?.length, 1);
  assert.equal((await adapter.load(cliInfo)).calls?.length, 1);
  assert.deepEqual(
    (await collect(adapter.discover({ ids: ["cli-"] }))).map((i) => i.nativeId),
    ["cli-1"],
  );
  assert.deepEqual(await collect(adapter.discover({ ids: [] })), []);
  const overridden = await collect(adapter.discover({ root: app }));
  assert.equal(
    overridden.find((i) => i.nativeId === "cli-1")!.locator,
    cliFile,
  );
  assert.equal((await adapter.inspect(cliInfo)).locator, cliFile);
  assert.deepEqual(await readdir(join(app, "conversations")), ["app-1.db"]);
});

test("Antigravity keeps readable duplicates and refreshes a session after its storage moves", async (t) => {
  const base = await temporary(t),
    app = join(base, "antigravity"),
    cli = join(base, "antigravity-cli");
  const cliFile = await agyFixture(cli, { id: "shared" });
  const adapter = new AntigravityAdapter({ roots: [app, cli] });
  const original = (await adapter.lookup("shared"))!;
  await agyFixture(app, {
    id: "shared",
    appDataDir: "missing-store",
    transcript: false,
    updatedAt: "2026-12-14T00:00:00Z",
  });
  assert.equal((await adapter.lookup("shared"))!.locator, cliFile);
  const file = await agyFixture(app, {
    id: "shared",
    appDataDir: "antigravity",
    updatedAt: "2026-12-14T01:00:00Z",
  });
  const fresh = await adapter.inspect(original);
  assert.equal(fresh.locator, file);
  assert.equal(fresh.native?.surface, "app");
  assert.notEqual(fresh.stamp, original.stamp);
  await rm(cliFile);
  assert.equal(
    (await collect(adapter.raw(original, ["dialogue"])))[0].text,
    "find needle",
  );
  assert.equal((await adapter.load(original)).info.locator, file);
});

test("Antigravity handles single installations, absolute/custom storage, missing files and corrupt summaries", async (t) => {
  const base = await temporary(t),
    app = join(base, "antigravity"),
    cli = join(base, "antigravity-cli");
  const adapter = new AntigravityAdapter({ roots: [app, cli] });
  await assert.rejects(collect(adapter.discover()), /not installed/);
  await agyFixture(app, { appDataDir: "antigravity" });
  assert.equal((await collect(adapter.discover())).length, 1);
  await assert.rejects(collect(adapter.discover({ root: cli })), {
    code: "ENOENT",
  });
  const custom = join(base, "custom archive");
  const stored = await agyFixture(custom, { id: "absolute" });
  await agyFixture(app, {
    id: "absolute",
    appDataDir: custom,
    transcript: false,
  });
  assert.equal((await adapter.lookup("absolute"))!.locator, stored);
  const missing = await agyFixture(app, {
    id: "missing",
    appDataDir: "antigravity",
    transcript: false,
  });
  const info = (await adapter.lookup("missing"))!;
  assert.equal(info.locator, missing);
  await assert.rejects(adapter.load(info), { code: "ENOENT" });
  await mkdir(cli, { recursive: true });
  await writeFile(join(cli, "conversation_summaries.db"), "broken database");
  await assert.rejects(collect(adapter.discover()), /database/);
});

test("Antigravity rejects relative storage escapes", async (t) => {
  const base = await temporary(t),
    app = join(base, "antigravity");
  await agyFixture(app, { appDataDir: "../outside", transcript: false });
  await assert.rejects(
    collect(new AntigravityAdapter({ roots: [app] }).discover()),
    /Invalid.*app_data_dir/,
  );
});

test("Antigravity App shares service navigation with CLI and reports resume separately from source availability", async (t) => {
  const base = await temporary(t),
    app = join(base, "antigravity"),
    cli = join(base, "antigravity-cli");
  await agyFixture(app, { id: "app-1", appDataDir: "antigravity" });
  await agyFixture(cli, { id: "cli-1", appDataDir: "antigravity-cli" });
  await agyFixture(app, {
    id: "cli-1",
    appDataDir: "antigravity-cli",
    transcript: false,
  });
  const adapter = new AntigravityAdapter({ roots: [app, cli] });
  const service = new SessionService(config({ dataDir: join(base, "index") }));
  t.after(() => service.close());
  service.adapter = async () => adapter;
  const indexed = await service.index({ sources: ["antigravity"] });
  assert.deepEqual(indexed.errors, []);
  assert.equal(indexed.imported, 2);
  assert.equal((await service.index({ sources: ["antigravity"] })).skipped, 2);
  assert.equal(
    (await service.list({ scope: "all", sources: ["antigravity"] })).sessions!
      .length,
    2,
  );
  const hits = (
    await service.search({
      query: "needle",
      scope: "all",
      sources: ["antigravity"],
      lexicalOnly: true,
    })
  ).results!;
  assert.equal(
    hits
      .flatMap((h) => [h.sessionId, ...h.related.map((i) => i.sessionId)])
      .includes("antigravity:app-1"),
    true,
  );
  const info = (await service.info("antigravity:app-1")).info!;
  assert.equal(info.sourceAvailable, true);
  assert.equal(info.native.surface, "app");
  assert.equal(info.resume, null);
  assert.match(info.resumeUnavailableReason!, /Antigravity App/);
  assert.match(metadataText(info), /\*\*界面\*\*  App/);
  assert.doesNotMatch(metadataText(info), /来源不可用/);
  assert.match(
    (await service.info("antigravity:app-1")).text,
    /resume=unavailable; Automatic resume/,
  );
  assert.match(
    (await service.info("antigravity:cli-1")).info!.resume!.command,
    /agy --conversation cli-1/,
  );
  const raw = await service.read({
    session: "antigravity:app-1",
    view: "raw",
    in: ["tool_results"],
  });
  assert.match(raw.text, /needle result/);
  assert.match(
    (await service.grep({ session: "antigravity:app-1", pattern: "needle" }))
      .text,
    /needle/,
  );
  await service.close();
  const execute = promisify(execFile);
  const args = [
    "--import",
    "tsx",
    fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
    "--data-dir",
    join(base, "index"),
    "--json",
  ];
  const cliInfo = JSON.parse(
    (await execute(process.execPath, [...args, "info", "antigravity:app-1"]))
      .stdout,
  ).info;
  assert.equal(cliInfo.sourceAvailable, true);
  assert.equal(cliInfo.resume, null);
  assert.equal(cliInfo.native.surface, "app");
  const client = new Client({ name: "app-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [...args, "mcp"],
      }),
    );
    const response = await client.callTool({
      name: "session_info",
      arguments: { session: "antigravity:app-1" },
    });
    assert.equal(response.isError, undefined);
    const metadata = (response.structuredContent as any).info;
    assert.equal(metadata.sourceAvailable, true);
    assert.equal(metadata.resume, null);
    assert.match(metadata.resumeUnavailableReason, /Antigravity App/);
  } finally {
    await client.close();
  }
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
