import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { decodeMessage } from "../src/adapters/antigravity-proto.js";
import { DshAdapter } from "../src/adapters/dsh.js";
import { listParameters, parseParameters, source } from "../src/parameters.js";
import { sessionTarget } from "../src/session-target.js";
import { FilterBar } from "../src/tui/filters.js";
import { metadataText, safe } from "../src/tui/view.js";
import { SESSION_ID } from "../src/types.js";
import { cliJson, useService, useTempDir, withEnv } from "./helpers.js";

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
  if (typeof value === "number") return Buffer.concat([varint(number * 8), varint(value)]);
  const data = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([varint(number * 8 + 2), varint(data.length), data]);
}
const msg = (...fields: Buffer[]) => Buffer.concat(fields);
const meta = (time = 1) => pb(5, pb(1, pb(1, time)));

async function agyFixture(
  root: string,
  options: { id?: string; title?: string; workspaceUris?: string; updatedAt?: string; appDataDir?: string; transcript?: boolean } = {},
) {
  const id = options.id ?? "agy-1";
  await mkdir(join(root, "conversations"), { recursive: true });
  const summary = new DatabaseSync(join(root, "conversation_summaries.db"));
  summary.exec(
    "CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT, parent_conversation_id TEXT, not_fully_idle INTEGER, step_count INTEGER, app_data_dir TEXT)",
  );
  summary
    .prepare("INSERT OR REPLACE INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?)")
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
  db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_format INTEGER,step_payload BLOB)");
  const call = msg(pb(1, "call-1"), pb(2, "run_command"), pb(3, '{"command":"echo needle"}'));
  const insert = db.prepare("INSERT INTO steps VALUES(?,?,3,0,?)");
  insert.run(0, 14, msg(pb(1, 14), meta(), pb(19, pb(2, "find needle"))));
  insert.run(1, 15, msg(pb(1, 15), meta(2), pb(20, msg(pb(1, "checking needle"), pb(3, "PRIVATE THOUGHT"), pb(7, call)))));
  insert.run(2, 132, msg(pb(1, 132), pb(5, msg(pb(1, pb(1, 3)), pb(4, call))), pb(140, pb(2, pb(1, "needle result")))));
  db.close();
  return path;
}

async function dshFixture(root: string, id = "dsh-1", version = 4, tool = true, extra: Record<string, unknown> = {}) {
  const dir = join(root, "project", id);
  await mkdir(dir, { recursive: true });
  const path = join(dir, version === 0 ? "session.jsonl.zstd" : `session.v${version}.jsonl.zstd`);
  const header = { type: "session", version, id, createdAt: 1000, cwd: "/project", ...(version ? { isSeeded: false } : {}), delegationDepth: 0, ...extra };
  const rows: any[] = [];
  const add = (type: string, data: unknown, surface = false) =>
    rows.push({ type, seq: rows.length, time: 1000 + rows.length, data, ...(surface ? { surfaceOp: "append" } : {}) });
  if (extra.origin === "subagent") add("subagent/descriptor", { version: 3, mode: "continuable", provider: "spawn", label: "child" });
  if (version === 0) {
    add("turn/start", { turn: 1 });
    add("step/start", { turn: 1, step: 1 });
  }
  add("user/message", { id: "u1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "find needle" }] }, true);
  if (tool) {
    add("turn/start", { turn: 1 });
    add("step/start", { turn: 1, step: 1 });
    add("assistant/message", {
      turn: 1, step: 1,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "checking needle" }, { type: "tool-call", id: "call-1", name: "run_command", arguments: '{"command":"echo needle"}' }],
        source: { kind: "model", provider: "fixture", model: "fixture" },
      },
    }, true);
    add("tool/call", { turn: 1, step: 1, callId: "call-1", name: "run_command", arguments: '{"command":"echo needle"}' });
    add("tool/result", {
      turn: 1, step: 1,
      message: { id: "result-1", role: "tool", toolCallId: "call-1", source: { kind: "tool", callId: "call-1" }, content: [{ type: "text", text: "needle result" }] },
    }, true);
    add("step/end", { turn: 1, step: 1 });
    add("turn/end", { turn: 1 });
  }
  await writeFile(path, Buffer.concat([header, ...rows].map((row) => zstdCompressSync(Buffer.from(`${JSON.stringify(row)}\n`)))));
  return { path, rows };
}

test("Antigravity reads dialogue, tool records, status-5 calls, workspaces and structured/truncated protobufs without writing", async (t) => {
  const root = useTempDir(t, "sess-local-");
  const path = await agyFixture(root);
  const adapter = new AntigravityAdapter();
  const before = await readFile(path);
  const info = (await adapter.lookup("agy-1", root))!;
  assert.equal(info.parentSessionId, "parent");
  assert.equal(info.cwd, "/project");
  const tr = await adapter.load(info);
  assert.deepEqual(tr.messages.map((m) => m.text), ["find needle", "checking needle"]);
  assert.equal(tr.info.createdAt, 1000);
  assert.deepEqual(tr.calls![0]!.arguments, { command: "echo needle" });
  const raw = await Array.fromAsync(adapter.raw(info, ["dialogue", "tool_calls", "tool_results"]));
  assert.equal(raw.filter((m) => m.part === "tool_calls").length, 1);
  assert.match(raw.find((m) => m.part === "tool_results")!.text, /needle result/);
  assert.doesNotMatch(JSON.stringify(raw), /PRIVATE THOUGHT/);
  assert.deepEqual(await readFile(path), before);

  // Discover with and without workspace
  const wsRoot = useTempDir(t, "sess-agy-ws-");
  await agyFixture(wsRoot, { id: "empty", workspaceUris: "" });
  await agyFixture(wsRoot, { id: "project" });
  assert.deepEqual(
    (await Array.fromAsync(new AntigravityAdapter({ roots: [wsRoot] }).discover())).map(({ nativeId, cwd }) => [nativeId, cwd]),
    [["empty", ""], ["project", "/project"]],
  );

  // Metadata-only status 5 steps keep tool calls and reject unsupported layouts
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const insert = db.prepare("INSERT INTO steps VALUES(?,?,5,0,?)");
  insert.run(3, 101, msg(pb(1, 101), meta(4)));
  insert.run(4, 23, msg(pb(1, 23), meta(5)));
  insert.run(5, 132, msg(pb(1, 132), pb(5, pb(4, msg(pb(1, "call-2"), pb(2, "view_file"))))));
  const loaded = await new AntigravityAdapter({ roots: [root] }).load(info);
  assert.equal(loaded.messages.length, 2);
  assert.equal(loaded.calls?.length, 2);
  assert.equal(loaded.calls?.[1]?.name, "view_file");
  insert.run(6, 14, msg(pb(1, 14), meta(7)));
  await assert.rejects(new AntigravityAdapter({ roots: [root] }).load(info), /Unsupported.*layout/);

  // Structured tool text & truncated protobuf rejection
  const structured = pb(10, pb(1, msg(pb(1, "output"), pb(2, pb(3, "needle structured result")))));
  assert.match(JSON.stringify(decodeMessage(".exa.cortex_pb.GenericStepResult", structured)), /needle structured result/);
  assert.throws(() => decodeMessage(".exa.cortex_pb.GenericStepResult", structured.subarray(0, -1)), /truncated/);
});

test("Antigravity opens WAL archives without sidecars, detects committed WAL updates and rejects bad step_format", async (t) => {
  const root = useTempDir(t, "sess-agy-wal-");
  const path = await agyFixture(root);
  const writer = new DatabaseSync(path);
  writer.exec("PRAGMA journal_mode=WAL");
  writer.close();
  const before = await readdir(join(root, "conversations"));
  assert.deepEqual(before, ["agy-1.db"]);
  const adapter = new AntigravityAdapter();
  const info = (await adapter.lookup("agy-1", root))!;
  assert.equal((await adapter.load(info)).messages.length, 2);
  assert.deepEqual(await readdir(join(root, "conversations")), before);

  const live = new DatabaseSync(path);
  t.after(() => live.close());
  live.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  const frozen = await readFile(path);
  const stamp = (await adapter.inspect(info)).stamp;
  live.prepare("INSERT INTO steps VALUES(3,15,3,0,?)").run(msg(pb(1, 15), meta(4), pb(20, pb(1, "WAL answer"))));
  assert.deepEqual(await readFile(path), frozen);
  assert.notEqual((await adapter.inspect(info)).stamp, stamp);
  assert.equal((await adapter.load(info)).messages.at(-1)?.text, "WAL answer");
  live.exec("UPDATE steps SET step_format=99 WHERE idx=3");
  await assert.rejects(adapter.load(info), /Unsupported.*format/);
});

test("Antigravity merges App/CLI summaries, resolves mirrored/moved/custom storage and rejects invalid paths/corrupt dbs", async (t) => {
  const base = useTempDir(t, "sess-agy-merge-");
  const app = join(base, "antigravity");
  const cli = join(base, "antigravity-cli");
  const adapter = new AntigravityAdapter({ roots: [app, cli] });
  await assert.rejects(Array.fromAsync(adapter.discover()), /not installed/);

  const appFile = await agyFixture(app, { id: "app-1", appDataDir: "antigravity" });
  assert.equal((await Array.fromAsync(adapter.discover())).length, 1);
  await assert.rejects(Array.fromAsync(adapter.discover({ root: cli })), { code: "ENOENT" });

  const cliFile = await agyFixture(cli, { id: "cli-1", appDataDir: "antigravity-cli" });
  await agyFixture(app, { id: "cli-1", appDataDir: "antigravity-cli", transcript: false, title: "new mirrored title", updatedAt: "2026-12-14T00:00:00Z" });
  const infos = await Array.fromAsync(adapter.discover());
  assert.equal(infos.length, 2);
  const appInfo = infos.find((i) => i.nativeId === "app-1")!;
  const cliInfo = infos.find((i) => i.nativeId === "cli-1")!;
  assert.equal(appInfo.locator, appFile);
  assert.equal(appInfo.native?.surface, "app");
  assert.equal(cliInfo.locator, cliFile);
  assert.equal(cliInfo.native?.surface, "cli");
  assert.equal(cliInfo.title, "new mirrored title");
  assert.equal(cliInfo.native?.summaryRoot, app);
  assert.equal((await adapter.load(appInfo)).calls?.length, 1);
  assert.equal((await adapter.load(cliInfo)).calls?.length, 1);
  assert.deepEqual((await Array.fromAsync(adapter.discover({ ids: ["cli-"] }))).map((i) => i.nativeId), ["cli-1"]);
  assert.deepEqual(await Array.fromAsync(adapter.discover({ ids: [] })), []);
  assert.equal((await Array.fromAsync(adapter.discover({ root: app }))).find((i) => i.nativeId === "cli-1")!.locator, cliFile);
  assert.equal((await adapter.inspect(cliInfo)).locator, cliFile);
  assert.deepEqual(await readdir(join(app, "conversations")), ["app-1.db"]);

  // Readable duplicates and moved storage refresh
  const sharedCli = await agyFixture(cli, { id: "shared" });
  const original = (await adapter.lookup("shared"))!;
  await agyFixture(app, { id: "shared", appDataDir: "missing-store", transcript: false, updatedAt: "2026-12-14T00:00:00Z" });
  assert.equal((await adapter.lookup("shared"))!.locator, sharedCli);
  const movedFile = await agyFixture(app, { id: "shared", appDataDir: "antigravity", updatedAt: "2026-12-14T01:00:00Z" });
  const fresh = await adapter.inspect(original);
  assert.equal(fresh.locator, movedFile);
  assert.equal(fresh.native?.surface, "app");
  assert.notEqual(fresh.stamp, original.stamp);
  await rm(sharedCli);
  assert.equal((await Array.fromAsync(adapter.raw(original, ["dialogue"])))[0]!.text, "find needle");
  assert.equal((await adapter.load(original)).info.locator, movedFile);

  // Absolute/custom storage, missing file, corrupt summary db, relative escape
  const custom = join(base, "custom archive");
  const stored = await agyFixture(custom, { id: "absolute" });
  await agyFixture(app, { id: "absolute", appDataDir: custom, transcript: false });
  assert.equal((await adapter.lookup("absolute"))!.locator, stored);
  const missing = await agyFixture(app, { id: "missing", appDataDir: "antigravity", transcript: false });
  const missingInfo = (await adapter.lookup("missing"))!;
  assert.equal(missingInfo.locator, missing);
  await assert.rejects(adapter.load(missingInfo), { code: "ENOENT" });
  await writeFile(join(cli, "conversation_summaries.db"), "broken database");
  await assert.rejects(Array.fromAsync(adapter.discover()), /database/);

  const escRoot = useTempDir(t, "sess-agy-esc-");
  await agyFixture(escRoot, { appDataDir: "../outside", transcript: false });
  await assert.rejects(Array.fromAsync(new AntigravityAdapter({ roots: [escRoot] }).discover()), /Invalid.*app_data_dir/);
});

test("dsh decodes v0/v3/v4 frames, selects newest generation, caches, handles torn tails and lineage", async (t) => {
  const adapter = new DshAdapter();
  for (const version of [0, 3, 4]) {
    const root = useTempDir(t, `sess-dsh-v${version}-`);
    const { path } = await dshFixture(root, "native-id", version, version !== 0);
    const before = await readFile(path);
    const info = (await adapter.lookup("native-id", root))!;
    assert.equal(info.native?.version, version);
    const tr = await adapter.load(info);
    assert.equal(tr.messages[0]!.text, "find needle");
    if (version !== 0) {
      assert.equal(tr.messages.length, 2);
      assert.equal(tr.calls?.length, 1);
      assert.match((await Array.fromAsync(adapter.raw(info, ["tool_results"])))[0]!.text, /needle result/);
    }
    assert.deepEqual(await readFile(path), before);
  }

  // Newest generation, cache hit, torn tail recovery, corrupt frame rejection
  const root = useTempDir(t, "sess-dsh-gen-");
  await dshFixture(root, "native-id", 3);
  const { path } = await dshFixture(root, "native-id", 4);
  const infos = await Array.fromAsync(adapter.discover({ root }));
  assert.equal(infos.length, 1);
  assert.equal(infos[0]!.locator, path);
  const tr = await adapter.load(infos[0]!);
  assert.equal((await Array.fromAsync(adapter.discover({ root, cached: new Map([[path, tr.info]]) })))[0], tr.info);
  const buffer = await readFile(path);
  await writeFile(path, Buffer.concat([buffer, zstdCompressSync(Buffer.from('{"type":"user/message"}\n')).subarray(0, 7)]));
  const partial = await adapter.load(infos[0]!);
  assert.equal(partial.messages.length, tr.messages.length);
  assert.match(String(partial.info.native?.readWarning), /Incomplete/);
  await writeFile(path, buffer);
  assert.equal((await adapter.load(partial.info)).info.native?.readWarning, undefined);
  const corrupt = Buffer.from(buffer);
  corrupt[0] = 0;
  await writeFile(path, corrupt);
  await assert.rejects(adapter.load(infos[0]!), /Invalid.*frame/);

  // Parent/child lineage and following a newly published generation
  const linRoot = useTempDir(t, "sess-dsh-lin-");
  const parent = await dshFixture(linRoot, "parent", 3, false);
  await dshFixture(linRoot, "child", 3, false, { parentSession: "parent", origin: "subagent", delegationDepth: 1 });
  const old = (await adapter.lookup("parent", linRoot))!;
  const orig = await readFile(parent.path);
  assert.equal((await adapter.load(old)).messages[0]!.text, "find needle");
  assert.equal((await adapter.lookup("child", linRoot))?.parentSessionId, "parent");
  assert.deepEqual(await readFile(parent.path), orig);
  const current = await dshFixture(linRoot, "parent", 4, false);
  assert.equal((await adapter.inspect(old)).locator, current.path);
  assert.equal((await adapter.load(old)).info.locator, current.path);
});

test("TUI cycles every source and explicit current bindings accept new native IDs", (t) => {
  const values = [0, 0];
  const filters = new FilterBar(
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
  assert.match(names[4]!, /antigravity/);
  assert.match(names[5]!, /dsh/);
  assert.equal(values[1], 0);
  withEnv(t, { SESS_SESSION_ID: undefined });
  for (const s of ["antigravity", "dsh"]) {
    process.env.SESS_SESSION_ID = `${s}:native`;
    assert.equal(sessionTarget("current"), `${s}:native`);
  }
});

test("Antigravity App/CLI and dsh share service navigation, resume metadata, CLI and MCP access", async (t) => {
  const base = useTempDir(t, "sess-local-int-");
  const app = join(base, "antigravity");
  const cli = join(base, "antigravity-cli");
  const dsh = join(base, "dsh");
  const indexDir = join(base, "index");
  await agyFixture(app, { id: "app-1", appDataDir: "antigravity" });
  await agyFixture(cli, { id: "cli-1", appDataDir: "antigravity-cli" });
  await agyFixture(app, { id: "cli-1", appDataDir: "antigravity-cli", transcript: false });
  await dshFixture(dsh);

  const agyAdapter = new AntigravityAdapter({ roots: [app, cli] });
  const { service } = useService(t, { dataDir: indexDir, roots: { antigravity: app, dsh } });
  const origAdapter = service.adapter.bind(service);
  service.adapter = async (src) => (src === "antigravity" ? agyAdapter : origAdapter(src));

  const first = await service.index({ sources: ["antigravity", "dsh"] });
  assert.deepEqual(first.errors, []);
  assert.equal(first.imported, 3);
  assert.equal((await service.index({ sources: ["antigravity", "dsh"] })).skipped, 3);
  assert.equal((await service.list({ scope: "all", sources: ["antigravity"] })).sessions!.length, 2);

  // Antigravity App reports resume unavailable separately from source availability
  const hits = (await service.search({ query: "needle", scope: "all", sources: ["antigravity"], lexicalOnly: true })).results!;
  assert.ok(hits.flatMap((h) => [h.sessionId, ...h.related.map((i) => i.sessionId)]).includes("antigravity:app-1"));
  const appInfoRes = await service.info("antigravity:app-1");
  const appInfo = appInfoRes.info!;
  assert.equal(appInfo.sourceAvailable, true);
  assert.equal(appInfo.native.surface, "app");
  assert.equal(appInfo.resume, null);
  assert.match(appInfo.resumeUnavailableReason!, /Antigravity App/);
  assert.match(metadataText(appInfo), /\*\*界面\*\* {2}App/);
  assert.doesNotMatch(metadataText(appInfo), /来源不可用/);
  assert.match(appInfoRes.text, /resume=unavailable; Automatic resume/);
  assert.match((await service.info("antigravity:cli-1")).info!.resume!.command, /agy --conversation cli-1/);
  assert.match((await service.read({ session: "antigravity:app-1", view: "raw", in: ["tool_results"] })).text, /needle result/);
  assert.match((await service.grep({ session: "antigravity:app-1", pattern: "needle" })).text, /needle/);

  // Cross-source validation, direct lookup, filtering, raw tools and resume
  const { service: direct } = useService(t, { dataDir: join(base, "direct"), roots: { antigravity: app, dsh } });
  for (const [provider, sid, resumePat] of [
    ["antigravity", "antigravity:cli-1", /agy.*--conversation/],
    ["dsh", "dsh:dsh-1", /dsh.*--resume/],
  ] as const) {
    assert.ok(SESSION_ID.test(`${provider}:native`));
    assert.equal(source.parse(provider), provider);
    parseParameters(listParameters, { exclude: [`${provider}:native`] });
    assert.ok((await service.list({ scope: "all", sources: [provider] })).sessions!.length >= 1);
    assert.ok((await service.search({ query: "needle", scope: "all", sources: [provider], lexicalOnly: true })).text.includes(sid));
    assert.match((await service.read({ session: sid, view: "tools", in: ["tool_calls", "tool_results"] })).text, /needle/);
    assert.match((await service.info(sid)).text, resumePat);
    assert.equal((await direct.info(sid)).info?.nativeId, sid.split(":")[1]);
  }
  await direct.close();
  await service.close();

  await writeFile(join(indexDir, "config.json"), JSON.stringify({ roots: { antigravity: app, dsh }, embedding: { enabled: false } }));

  // In-process CLI verification
  const cliInfo = (await cliJson(indexDir, ["info", "antigravity:app-1"])).info;
  assert.equal(cliInfo.sourceAvailable, true);
  assert.equal(cliInfo.resume, null);
  assert.equal(cliInfo.native.surface, "app");
  assert.equal((await cliJson(indexDir, ["list", "--all", "--source", "antigravity,dsh"])).sessions.length, 3);

  // Single MCP stdio server checks both session_info (App) and list_sessions (antigravity + dsh)
  const client = new Client({ name: "local-sources-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--disable-warning=ExperimentalWarning", "--import", "tsx", fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "--data-dir", indexDir, "mcp"],
  });
  try {
    await client.connect(transport);
    const infoRes = await client.callTool({ name: "session_info", arguments: { session: "antigravity:app-1" } });
    assert.equal(infoRes.isError, undefined);
    const metaInfo = (infoRes.structuredContent as any).info;
    assert.equal(metaInfo.sourceAvailable, true);
    assert.equal(metaInfo.resume, null);
    assert.match(metaInfo.resumeUnavailableReason, /Antigravity App/);
    for (const provider of ["antigravity", "dsh"]) {
      const listRes = await client.callTool({ name: "list_sessions", arguments: { scope: "all", sources: [provider] } });
      assert.equal(listRes.isError, undefined);
      assert.equal((listRes.structuredContent as any).sessions[0].source, provider);
    }
  } finally {
    await client.close();
  }
});
