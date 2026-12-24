import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { CodexAdapter, type CodexRpc } from "../src/adapters/codex.js";
import type { SessionInfo } from "../src/types.js";
import { useService, useTempDir } from "./helpers.js";

const info: SessionInfo = {
  source: "codex",
  nativeId: "thread-1",
  title: "stale",
  cwd: "/project",
  createdAt: 1000,
  updatedAt: 1000,
  locator: "codex://thread/thread-1",
  stamp: "stale",
};
const thread = {
  id: info.nativeId,
  preview: "题目",
  name: "新标题",
  cwd: "/project",
  createdAt: 1,
  updatedAt: 2,
  turns: [],
};
const entries = [
  {
    turnId: "turn-1",
    item: {
      type: "userMessage",
      id: "u",
      content: [
        { type: "text", text: "  用户\n" },
        { type: "image", url: "data:image/png;base64,abc" },
        { type: "text", text: "第二段  " },
      ],
    },
    startedAtMs: 1100,
  },
  { turnId: "turn-1", item: { type: "agentMessage", id: "c", text: " 检查中…\n", phase: "commentary" } },
  { turnId: "turn-1", item: { type: "reasoning", id: "r", summary: ["PRIVATE REASONING"], content: ["PRIVATE REASONING"] } },
  { turnId: "turn-1", item: { type: "commandExecution", id: "cmd", command: "echo hello", aggregatedOutput: "hello\n", exitCode: 0 } },
  {
    turnId: "turn-1",
    item: {
      type: "mcpToolCall",
      id: "mcp",
      server: "images",
      tool: "render",
      arguments: { width: 2 },
      result: { content: [{ type: "image", data: "abc", mimeType: "image/png" }], structuredContent: { ok: true } },
    },
  },
  {
    turnId: "turn-1",
    item: {
      type: "dynamicToolCall",
      id: "dynamic",
      tool: "audio",
      arguments: {},
      contentItems: [{ type: "inputAudio", audioUrl: "data:audio/wav;base64,AAA" }],
      success: true,
    },
  },
  { turnId: "turn-1", item: { type: "agentMessage", id: "f", text: "完成。\n  保留空格", phase: "final_answer" } },
  { turnId: "turn-2", item: { type: "userMessage", id: "u", content: [{ type: "text", text: "  用户\n第二段  " }] } },
  { turnId: "turn-2", item: { type: "agentMessage", id: "f", text: "完成。\n  保留空格", channel: "final" } },
];

type RpcHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

class FixtureRpc implements CodexRpc {
  calls: { method: string; params: Record<string, unknown> }[] = [];
  closed = false;
  constructor(readonly handle: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>) {}
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    return this.handle(method, params);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

function makeCodexRpc(
  overrides: Partial<Record<string, RpcHandler>> = {},
  fallback?: (method: string, params: Record<string, unknown>) => unknown,
): FixtureRpc {
  const defaults: Record<string, RpcHandler> = {
    "thread/list": (p) => ({ data: p.archived ? [] : [thread], nextCursor: null }),
    "thread/read": () => ({ thread }),
    "thread/turns/list": () => ({ data: [], nextCursor: null }),
    "thread/items/list": () => ({ data: [], nextCursor: null }),
  };
  return new FixtureRpc((method, params) => {
    const fn = overrides[method] ?? defaults[method];
    if (fn) return fn(params);
    if (fallback) return fallback(method, params);
    throw new Error(`Unexpected method ${method}`);
  });
}

function paginatedRpc(path?: string): FixtureRpc {
  return makeCodexRpc({
    "thread/read": () => ({ thread: { ...thread, path } }),
    "thread/turns/list": (p) =>
      p.cursor
        ? { data: [{ id: "turn-2", startedAt: 3, itemsView: "full", items: [] }], nextCursor: null }
        : { data: [{ id: "turn-1", startedAt: 1, itemsView: "full", items: [] }], nextCursor: "turn-page-2" },
    "thread/items/list": (p) =>
      p.cursor
        ? { data: entries.slice(3), nextCursor: null }
        : { data: [...entries.slice(0, 3), entries[1]], nextCursor: "item-page-2" },
    "thread/list": (p) => ({ data: p.archived ? [] : [{ ...thread, path }], nextCursor: null }),
  });
}

test("Codex preserves explicit fork lineage and only real active status, with archive scope retained on read", async () => {
  for (const status of ["active", "idle", "notLoaded"]) {
    const entry = { ...thread, forkedFromId: "parent-thread", status: { type: status } };
    const adapter = new CodexAdapter({
      rpc: makeCodexRpc({
        "thread/list": (p) => ({ data: p.archived ? [] : [entry], nextCursor: null }),
        "thread/read": () => ({ thread: entry }),
      }),
    });
    const [discovered] = await Array.fromAsync(adapter.discover());
    assert.equal(discovered!.parentSessionId, "codex:parent-thread");
    assert.equal(discovered!.activity, status === "notLoaded" ? undefined : status);
    const loaded = await adapter.load(discovered!);
    assert.equal(loaded.info.parentSessionId, "codex:parent-thread");
    assert.equal(loaded.info.activity, status === "notLoaded" ? undefined : status);
    await adapter.close();
  }
  const adapter = new CodexAdapter({
    rpc: makeCodexRpc({ "thread/list": (p) => ({ data: p.archived ? [thread] : [], nextCursor: null }) }),
  });
  const [discovered] = await Array.fromAsync(adapter.discover());
  assert.equal(discovered!.activity, "archived");
  assert.equal((await adapter.load(discovered!)).info.activity, "archived");
  await adapter.close();
});

test("Codex pages public APIs, preserves channels and exact text, and deduplicates by identity", async () => {
  const rpc = paginatedRpc();
  const adapter = new CodexAdapter({ rpc });
  const first = await adapter.load(info);
  assert.deepEqual(
    first.messages.map((m) => [m.role, m.text, m.final]),
    [
      ["user", "  用户\n第二段  ", false],
      ["assistant", " 检查中…\n", false],
      ["assistant", "完成。\n  保留空格", true],
      ["user", "  用户\n第二段  ", false],
      ["assistant", "完成。\n  保留空格", true],
    ],
  );
  assert.deepEqual(first.messages.map((m) => m.seq), [1, 2, 3, 4, 5]);
  assert.equal(first.messages[0]!.ts, 1100);
  assert.equal(first.messages[3]!.ts, 3000);
  assert.equal(new Set(first.messages.map((m) => m.nativeId)).size, 5);
  assert.equal(first.info.title, "新标题");
  assert.equal(first.calls![0]!.name, "exec_command");
  assert.deepEqual(first.calls![0]!.arguments, { command: "echo hello" });
  assert.notEqual(first.info.stamp, info.stamp);
  assert.deepEqual(first.capabilities, { toolCalls: true, toolResults: true, branches: false });

  const second = await adapter.load({ ...info, title: "changed input title" });
  assert.deepEqual(second.messages.map((m) => [m.nativeId, m.locator]), first.messages.map((m) => [m.nativeId, m.locator]));
  assert.ok(rpc.calls.every((c) => ["thread/read", "thread/turns/list", "thread/items/list"].includes(c.method)));
  assert.ok(rpc.calls.filter((c) => c.method === "thread/read").every((c) => c.params.includeTurns === false));
  assert.ok(rpc.calls.some((c) => c.method === "thread/turns/list" && c.params.cursor === "turn-page-2"));
  assert.ok(rpc.calls.some((c) => c.method === "thread/items/list" && c.params.cursor === "item-page-2"));
  await adapter.close();
  assert.equal(rpc.closed, true);
});

test("Codex raw returns requested parts, retaining structured and non-text tool output", async () => {
  const adapter = new CodexAdapter({ rpc: paginatedRpc() });
  const dialogue = await Array.fromAsync(adapter.raw(info, ["dialogue"]));
  assert.equal(dialogue.length, 5);
  assert.ok(dialogue.every((m) => m.part === "dialogue"));
  const calls = await Array.fromAsync(adapter.raw(info, ["tool_calls"]));
  assert.equal(calls.length, 3);
  assert.equal(JSON.parse(calls[0]!.text).command, "echo hello");
  assert.ok(!calls.some((m) => m.text.includes("aggregatedOutput")));
  const results = await Array.fromAsync(adapter.raw(info, ["tool_results"]));
  assert.equal(JSON.parse(results[0]!.text).aggregatedOutput, "hello\n");
  assert.equal(JSON.parse(results[1]!.text).result.content[0].data, "abc");
  assert.equal(JSON.parse(results[2]!.text).contentItems[0].audioUrl, "data:audio/wav;base64,AAA");
  assert.ok(results.every((m) => m.role === "tool" && m.part === "tool_results"));
  assert.ok(!JSON.stringify([...dialogue, ...calls, ...results]).includes("PRIVATE REASONING"));
  assert.deepEqual(await Array.fromAsync(adapter.raw(info, [])), []);
});

test("Codex keeps commentary and final channels separate even when an item ID is shared", async () => {
  const rpc = makeCodexRpc({
    "thread/items/list": () => ({
      data: [
        { turnId: "turn-1", item: { type: "agentMessage", id: "same", channel: "commentary", text: "检查中" } },
        { turnId: "turn-1", item: { type: "agentMessage", id: "same", channel: "final", text: "完成" } },
        { turnId: "turn-1", item: { type: "agentMessage", id: "legacy", phase: null, text: "频道未知" } },
      ],
      nextCursor: null,
    }),
  });
  const messages = (await new CodexAdapter({ rpc }).load(info)).messages;
  assert.deepEqual(messages.map((m) => [m.text, m.final]), [["检查中", false], ["完成", true], ["频道未知", false]]);
  assert.equal(new Set(messages.map((m) => m.nativeId)).size, 3);
  assert.equal(new Set(messages.map((m) => m.locator)).size, 3);
});

test("Codex discovery filters root/IDs, visits archived pages, and uses updatedAt independently of files", async (t) => {
  const temp = useTempDir(t, "sess-codex-");
  const path = join(temp, "rollout.jsonl");
  await writeFile(path, "not parsed: public API owns transcript decoding");
  const rpc = paginatedRpc(path);
  const adapter = new CodexAdapter({ rpc });
  const [discovered] = await Array.fromAsync(adapter.discover({ root: "/project", ids: [info.nativeId] }));
  assert.ok(discovered);
  assert.equal((await adapter.load(discovered)).info.stamp, discovered.stamp);
  await writeFile(path, "a longer rollout revision, still deliberately invalid JSONL");
  const changed = await adapter.load(discovered);
  assert.equal(changed.info.stamp, discovered.stamp);
  assert.equal(changed.info.locator, discovered.locator);
  assert.ok(rpc.calls.some((c) => c.method === "thread/list" && c.params.archived === true));
  assert.ok(rpc.calls.filter((c) => c.method === "thread/list").every((c) => c.params.cwd === resolve("/project")));
  assert.equal((await Array.fromAsync(adapter.discover({ ids: ["read-"] }))).length, 1);
  assert.ok(rpc.calls.filter((c) => c.method === "thread/list").every((c) => !("includedThreadIds" in c.params)));
  assert.deepEqual(await Array.fromAsync(adapter.discover({ ids: ["not-this-id"] })), []);
  assert.deepEqual(await Array.fromAsync(adapter.discover({ root: "/elsewhere" })), []);
  const before = rpc.calls.length;
  assert.deepEqual(await Array.fromAsync(adapter.discover({ ids: [] })), []);
  assert.equal(rpc.calls.length, before);
});

for (const localFile of [true, false]) {
  test(`Codex indexing uses only ID and updatedAt with ${localFile ? "an accessible" : "a missing"} source file`, async (t) => {
    const dir = useTempDir(t, "sess-codex-incremental-");
    const path = join(dir, "rollout.jsonl");
    if (localFile) await writeFile(path, "revision one");
    let body = "original answer";
    const detail = { ...thread, path, forkedFromId: "parent", threadSource: "user", originator: "cli" };
    const rpc = makeCodexRpc({
      "thread/list": (p) => ({
        data: p.archived ? [] : [{ ...detail, forkedFromId: null, threadSource: null, originator: null }],
        nextCursor: null,
      }),
      "thread/read": () => ({ thread: detail }),
      "thread/turns/list": () => ({ data: [{ id: "turn", startedAt: 1 }], nextCursor: null }),
      "thread/items/list": () => ({
        data: [{ turnId: "turn", item: { id: "answer", type: "agentMessage", text: body, phase: "final_answer" } }],
        nextCursor: null,
      }),
    });
    const adapter = new CodexAdapter({ rpc });
    t.after(() => adapter.close());
    const { service } = useService(t, { dataDir: join(dir, "index") });
    service.adapter = async () => adapter;
    const run = () => service.index({ sources: ["codex"], embed: false });

    assert.equal((await run()).created, 1);
    assert.equal(service.store.getInfo("codex:thread-1")!.parentSessionId, "codex:parent");
    const changesBefore = service.store.db.prepare("SELECT total_changes() AS n").get()!.n;
    const historyReads = () => rpc.calls.filter((c) => c.method === "thread/items/list").length;
    const readsBefore = historyReads();

    const second = await run();
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 1);
    assert.equal(service.store.db.prepare("SELECT total_changes() AS n").get()!.n, changesBefore);
    assert.equal(historyReads(), readsBefore);
    assert.ok(rpc.calls.slice(rpc.calls.findLastIndex((c) => c.method === "thread/items/list") + 1).every((c) => c.method === "thread/list"));

    body = "changed within the same API updatedAt second";
    if (localFile) await writeFile(path, "revision two, longer");
    detail.threadSource = "changed metadata";
    const sameTs = await run();
    assert.equal(sameTs.imported, 0);
    assert.equal(sameTs.skipped, 1);
    assert.equal(historyReads(), readsBefore);
    assert.equal(service.store.messages("codex:thread-1")[0]!.text, "original answer");

    detail.updatedAt++;
    const third = await run();
    assert.deepEqual([third.created, third.updated, third.imported], [0, 1, 1]);
    assert.equal(service.store.messages("codex:thread-1")[0]!.text, body);
    assert.equal(service.store.sessionSize("codex:thread-1").messages, 1);
    assert.equal((await run()).imported, 0);
    detail.updatedAt--;
    assert.equal((await run()).updated, 1, "any timestamp change, including backwards, triggers an update");
    body = "explicit force reads a change at the same timestamp";
    assert.equal((await service.index({ sources: ["codex"], embed: false, force: true })).updated, 1);
    assert.equal(service.store.messages("codex:thread-1")[0]!.text, body);
  });
}

test("Codex falls back to thread/read full history only when pagination is unsupported and reports partial/loop errors", async () => {
  const turns = [{ id: "turn-1", items: entries.filter((e) => e.turnId === "turn-1").map((e) => e.item) }];
  const rpc = new FixtureRpc((method, params) => {
    if (method === "thread/read") return { thread: { ...thread, turns: params.includeTurns ? turns : [] } };
    throw new Error(`unsupported method ${method}`);
  });
  assert.equal((await new CodexAdapter({ rpc }).load(info)).messages.length, 3);
  assert.ok(rpc.calls.some((c) => c.method === "thread/read" && c.params.includeTurns === true));

  const broken = new CodexAdapter({
    rpc: new FixtureRpc((method) => {
      if (method === "thread/read") return { thread };
      throw new Error("permission denied");
    }),
  });
  await assert.rejects(broken.load(info), /permission denied/);

  await assert.rejects(
    new CodexAdapter({
      rpc: makeCodexRpc({
        "thread/turns/list": () => ({ data: [{ id: "turn-1", itemsView: "summary", items: [] }], nextCursor: null }),
        "thread/items/list": () => {
          throw new Error("unsupported method thread/items/list");
        },
      }),
    }).load(info),
    /summarized history/,
  );
  await assert.rejects(
    new CodexAdapter({ rpc: makeCodexRpc({ "thread/turns/list": () => ({ data: [], nextCursor: "same" }) }) }).load(info),
    /repeated pagination cursor/,
  );
});

test("Codex hydrates deferred results through items/read, falls back to full turns, and handles unavailable outputs", async () => {
  const rpc = makeCodexRpc({
    "thread/items/read": (p) => {
      assert.deepEqual(p, { threadId: info.nativeId, turnId: "turn-1", itemIds: ["cmd"] });
      return { data: [entries[3]] };
    },
    "thread/items/list": () => ({
      data: [entries[0], { ...entries[3], item: { ...entries[3]!.item, aggregatedOutput: null }, outputDeferred: true }, entries[6]],
      nextCursor: null,
    }),
  });
  const adapter = new CodexAdapter({ rpc });
  const transcript = await adapter.load(info);
  assert.equal(transcript.messages.length, 2);
  assert.equal(transcript.capabilities.toolResults, true);
  assert.ok(!rpc.calls.some((c) => c.method === "thread/items/read"));
  assert.ok(rpc.calls.filter((c) => c.method === "thread/turns/list").every((c) => c.params.itemsView === "notLoaded"));
  assert.equal(JSON.parse((await Array.fromAsync(adapter.raw(info, ["tool_results"])))[0]!.text).aggregatedOutput, "hello\n");

  for (const response of ["unsupported", "missing", "deferred"] as const) {
    const unavailable = new CodexAdapter({
      rpc: makeCodexRpc({
        "thread/items/read": () => {
          if (response === "unsupported") throw new Error("unsupported method thread/items/read");
          return { data: response === "missing" ? [] : [{ ...entries[3], outputDeferred: true }] };
        },
        "thread/items/list": () => ({ data: [entries[0], { ...entries[3], outputDeferred: true }, entries[6]], nextCursor: null }),
      }),
    });
    const tr = await unavailable.load(info);
    assert.deepEqual(tr.messages.map((m) => m.text), ["  用户\n第二段  ", "完成。\n  保留空格"]);
    assert.equal(tr.capabilities.toolResults, true);
    assert.equal((await Array.fromAsync(unavailable.raw(info, ["dialogue"]))).length, 2);
    assert.equal((await Array.fromAsync(unavailable.raw(info, ["tool_calls"]))).length, 1);
    await assert.rejects(Array.fromAsync(unavailable.raw(info, ["tool_results"])), /unavailable through the public API/);
  }

  // Full turn fallback when items/read is unsupported keeps result refs unique
  const fullTurn = new CodexAdapter({
    rpc: makeCodexRpc({
      "thread/turns/list": () => ({ data: [{ id: "turn-1", itemsView: "full", items: [entries[3]!.item] }], nextCursor: null }),
      "thread/items/read": () => {
        throw new Error("unsupported method thread/items/read");
      },
      "thread/items/list": () => ({
        data: [
          entries[0],
          { ...entries[3], outputDeferred: true },
          { turnId: "turn-1", item: { id: "cmd", type: "functionCallOutput", name: "command", output: "another recorded output" } },
        ],
        nextCursor: null,
      }),
    }),
  });
  assert.equal((await fullTurn.load(info)).capabilities.toolResults, true);
  const results = await Array.fromAsync(fullTurn.raw(info, ["tool_results"]));
  assert.equal(results.length, 2);
  assert.equal(new Set(results.map((m) => m.nativeId)).size, 2);
  assert.equal(JSON.parse(results[0]!.text).aggregatedOutput, "hello\n");
});

test("Codex JSONL transport initializes once, rejects server approvals, sends only read methods, and reports failures", async (t) => {
  const temp = useTempDir(t, "sess-codex-rpc-");
  const audit = join(temp, "requests.jsonl");
  const script = `
    import {createInterface} from 'node:readline'; import {appendFileSync} from 'node:fs';
    let initialized=false;
    const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
    createInterface({input:process.stdin}).on('line', line=>{
      const m=JSON.parse(line); appendFileSync(process.env.SESS_RPC_AUDIT,line+'\\n');
      if(m.method==='initialized'){initialized=true;return;}
      if(!m.method){if(m.id==='approval')return;process.exit(8);}
      if(m.method==='initialize'){
        send({id:m.id,result:{}});send({method:'item/agentMessage/delta',params:{delta:'DUPLICATE'}});
        send({id:'approval',method:'item/commandExecution/requestApproval',params:{command:'rm -rf nope'}});return;
      }
      if(!initialized)process.exit(9);
      if(m.method==='thread/list')send({id:m.id,result:{data:m.params.archived?[]:[${JSON.stringify(thread)}],nextCursor:null}});
      else if(m.method==='thread/read')send({id:m.id,result:{thread:${JSON.stringify(thread)}}});
      else if(m.method==='thread/turns/list')send({id:m.id,result:{data:[{id:'turn-1',itemsView:'full',items:[]}],nextCursor:null}});
      else if(m.method==='thread/items/list')send({id:m.id,result:{data:${JSON.stringify([...entries.slice(0, 2), { ...entries[3], outputDeferred: true }])},nextCursor:null}});
      else if(m.method==='thread/items/read')send({id:m.id,result:{data:${JSON.stringify([entries[3]])}}});
      else process.exit(10);
    });
  `;
  const adapter = new CodexAdapter({
    command: process.execPath,
    args: ["--input-type=module", "-e", script],
    env: { ...process.env, SESS_RPC_AUDIT: audit },
    timeoutMs: 2000,
  });
  t.after(() => adapter.close());
  const [session] = await Array.fromAsync(adapter.discover());
  assert.ok(session);
  assert.equal((await adapter.load(session)).messages.length, 2);
  await adapter.load(session);
  await Array.fromAsync(adapter.raw(session, ["tool_results"]));
  await adapter.close();
  const requests = (await readFile(audit, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(requests.filter((m) => m.method === "initialize").length, 1);
  assert.equal(requests.filter((m) => m.method === "initialized").length, 1);
  assert.equal(requests.find((m) => m.id === "approval").error.code, -32601);
  assert.ok(requests.some((m) => m.method === "thread/items/read"));
  const allowed = ["initialize", "initialized", "thread/list", "thread/read", "thread/turns/list", "thread/items/list", "thread/items/read"];
  assert.ok(requests.filter((m) => m.method).every((m) => allowed.includes(m.method)));
  await assert.rejects(adapter.load(info), /closed/);

  const missing = new CodexAdapter({ command: "/does-not-exist/codex", timeoutMs: 200 });
  t.after(() => missing.close());
  await assert.rejects(missing.load(info), /ENOENT.*codex --version works in the same terminal/);
  for (const [errScript, pattern] of [
    ["process.stdout.write('not json\\n')", /invalid JSONL/],
    ["process.stdin.resume()", /timed out/],
  ] as const) {
    const failing = new CodexAdapter({ command: process.execPath, args: ["-e", errScript], timeoutMs: 200 });
    try {
      await assert.rejects(failing.load(info), pattern);
    } finally {
      await failing.close();
    }
  }
});

test("Codex counts repeated calls, retains metadata, uses listing clocks, and greps exact threads without listing", async (t) => {
  const repeated = new CodexAdapter({
    rpc: makeCodexRpc({
      "thread/read": () => ({ thread: { ...thread, path: "/source/rollout.jsonl", modelProvider: "provider" } }),
      "thread/turns/list": () => ({ data: [{ id: "turn-1", startedAt: 1 }], nextCursor: null }),
      "thread/items/list": () => ({
        data: [entries[0], entries[1], entries[3], { ...entries[3], item: { ...entries[3]!.item, id: "second-command" } }],
        nextCursor: null,
      }),
    }),
  });
  t.after(() => repeated.close());
  const tr = await repeated.load(info);
  assert.deepEqual(tr.messages[1]!.tools, ["commandExecution", "commandExecution"]);
  assert.equal(tr.info.native!.path, "/source/rollout.jsonl");
  assert.equal(tr.info.native!.modelProvider, "provider");
  assert.equal(tr.info.native!.turns, undefined);

  // Increments use listing timestamps even when detail timestamps differ
  let listed = 5000;
  let detail = 2000;
  const base = paginatedRpc();
  const clockAdapter = new CodexAdapter({
    rpc: new FixtureRpc((method, params) => {
      if (method === "thread/list") return { data: params.archived ? [] : [{ ...thread, updatedAt: listed / 1000 }], nextCursor: null };
      if (method === "thread/read") return { thread: { ...thread, updatedAt: detail / 1000 } };
      return base.handle(method, params);
    }),
  });
  t.after(() => clockAdapter.close());
  const { service: clockSvc } = useService(t, { prefix: "sess-codex-clocks-" });
  clockSvc.adapter = async () => clockAdapter;
  const runClock = () => clockSvc.index({ sources: ["codex"], embed: false });
  assert.equal((await runClock()).created, 1);
  assert.equal(clockSvc.store.getInfo("codex:thread-1")!.updatedAt, detail);
  assert.equal((await runClock()).skipped, 1);
  detail += 1000;
  await clockSvc.info("codex:thread-1");
  assert.equal(clockSvc.store.getInfo("codex:thread-1")!.updatedAt, detail);
  assert.equal((await runClock()).skipped, 1);
  listed += 1000;
  assert.equal((await runClock()).updated, 1);
  assert.equal((await runClock()).skipped, 1);

  // Exact thread grep never lists and reloads only when changed
  let updatedAt = thread.updatedAt;
  let answer = "before update";
  const grepRpc = new FixtureRpc((method, params) => {
    assert.notEqual(method, "thread/list", "exact IDs must not scan the history inventory");
    if (method === "thread/read") return { thread: { ...thread, updatedAt } };
    if (method === "thread/items/list")
      return { data: [{ turnId: "turn-1", item: { id: "answer", type: "agentMessage", text: answer } }], nextCursor: null };
    return base.handle(method, params);
  });
  const grepAdapter = new CodexAdapter({ rpc: grepRpc });
  t.after(() => grepAdapter.close());
  const { service: grepSvc } = useService(t, { prefix: "sess-codex-grep-" });
  grepSvc.adapter = async () => grepAdapter;
  const grep = (pattern: string) => grepSvc.grep({ session: "codex:thread-1", pattern });
  const loads = () => grepRpc.calls.filter((c) => c.method === "thread/items/list").length;
  assert.equal((await grep("before update")).metrics?.matches, 1);
  assert.equal(loads(), 1);
  assert.equal((await grep("before update")).metrics?.matches, 1);
  assert.equal(loads(), 1);
  updatedAt++;
  answer = "newly appended marker";
  assert.equal((await grep(answer)).metrics?.matches, 1);
  assert.equal(loads(), 2);
  const callsBefore = grepRpc.calls.length;
  assert.equal((await grepSvc.grep({ session: "codex:thread-1", pattern: answer, refresh: false })).metrics?.matches, 1);
  assert.equal(grepRpc.calls.length, callsBefore);
  assert.equal(await grepAdapter.lookup("thread-1", "/different-project"), undefined);
});
