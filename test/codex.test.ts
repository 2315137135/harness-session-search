import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexAdapter, type CodexRpc } from "../src/adapters/codex.js";
import type { SessionInfo } from "../src/types.js";
import { SessionService } from "../src/service.js";
import { config } from "../src/config.js";

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of iterable) result.push(item);
  return result;
}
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
  {
    turnId: "turn-1",
    item: {
      type: "agentMessage",
      id: "c",
      text: " 检查中…\n",
      phase: "commentary",
    },
  },
  {
    turnId: "turn-1",
    item: {
      type: "reasoning",
      id: "r",
      summary: ["PRIVATE REASONING"],
      content: ["PRIVATE REASONING"],
    },
  },
  {
    turnId: "turn-1",
    item: {
      type: "commandExecution",
      id: "cmd",
      command: "echo hello",
      aggregatedOutput: "hello\n",
      exitCode: 0,
    },
  },
  {
    turnId: "turn-1",
    item: {
      type: "mcpToolCall",
      id: "mcp",
      server: "images",
      tool: "render",
      arguments: { width: 2 },
      result: {
        content: [{ type: "image", data: "abc", mimeType: "image/png" }],
        structuredContent: { ok: true },
      },
    },
  },
  {
    turnId: "turn-1",
    item: {
      type: "dynamicToolCall",
      id: "dynamic",
      tool: "audio",
      arguments: {},
      contentItems: [
        { type: "inputAudio", audioUrl: "data:audio/wav;base64,AAA" },
      ],
      success: true,
    },
  },
  {
    turnId: "turn-1",
    item: {
      type: "agentMessage",
      id: "f",
      text: "完成。\n  保留空格",
      phase: "final_answer",
    },
  },
  {
    turnId: "turn-2",
    item: {
      type: "userMessage",
      id: "u",
      content: [{ type: "text", text: "  用户\n第二段  " }],
    },
  },
  {
    turnId: "turn-2",
    item: {
      type: "agentMessage",
      id: "f",
      text: "完成。\n  保留空格",
      channel: "final",
    },
  },
];

class FixtureRpc implements CodexRpc {
  calls: { method: string; params: Record<string, unknown> }[] = [];
  closed = false;
  constructor(
    readonly handle: (
      method: string,
      params: Record<string, unknown>,
    ) => unknown | Promise<unknown>,
  ) {}
  async request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    this.calls.push({ method, params });
    return this.handle(method, params);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

function paginatedRpc(path?: string): FixtureRpc {
  return new FixtureRpc((method, params) => {
    if (method === "thread/read") return { thread: { ...thread, path } };
    if (method === "thread/turns/list")
      return params.cursor
        ? {
            data: [
              { id: "turn-2", startedAt: 3, itemsView: "full", items: [] },
            ],
            nextCursor: null,
          }
        : {
            data: [
              { id: "turn-1", startedAt: 1, itemsView: "full", items: [] },
            ],
            nextCursor: "turn-page-2",
          };
    if (method === "thread/items/list")
      return params.cursor
        ? { data: entries.slice(3), nextCursor: null }
        : {
            data: [...entries.slice(0, 3), entries[1]],
            nextCursor: "item-page-2",
          };
    if (method === "thread/list")
      return params.archived
        ? { data: [], nextCursor: null }
        : { data: [{ ...thread, path }], nextCursor: null };
    throw new Error(`Unexpected method ${method}`);
  });
}

test("Codex preserves explicit fork lineage and only real active status, with archive scope retained on read", async () => {
  for (const status of ["active", "idle", "notLoaded"]) {
    const rpc = new FixtureRpc((method, params) => {
      const entry = {
        ...thread,
        forkedFromId: "parent-thread",
        status: { type: status },
      };
      if (method === "thread/list")
        return { data: params.archived ? [] : [entry], nextCursor: null };
      if (method === "thread/read") return { thread: entry };
      if (method === "thread/turns/list" || method === "thread/items/list")
        return { data: [], nextCursor: null };
      throw new Error(`Unexpected method ${method}`);
    });
    const adapter = new CodexAdapter({ rpc });
    const discovered = await collect(adapter.discover());
    assert.equal(discovered[0]!.parentSessionId, "codex:parent-thread");
    assert.equal(
      discovered[0]!.activity,
      status === "notLoaded" ? undefined : status,
    );
    const loaded = await adapter.load(discovered[0]!);
    assert.equal(loaded.info.parentSessionId, "codex:parent-thread");
    assert.equal(
      loaded.info.activity,
      status === "notLoaded" ? undefined : status,
    );
    await adapter.close();
  }
  const rpc = new FixtureRpc((method, params) => {
    if (method === "thread/list")
      return { data: params.archived ? [thread] : [], nextCursor: null };
    if (method === "thread/read") return { thread };
    if (method === "thread/turns/list" || method === "thread/items/list")
      return { data: [], nextCursor: null };
    throw new Error(`Unexpected method ${method}`);
  });
  const adapter = new CodexAdapter({ rpc });
  const discovered = await collect(adapter.discover());
  assert.equal(discovered[0]!.activity, "archived");
  assert.equal((await adapter.load(discovered[0]!)).info.activity, "archived");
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
  assert.deepEqual(
    first.messages.map((m) => m.seq),
    [1, 2, 3, 4, 5],
  );
  assert.equal(first.messages[0]!.ts, 1100);
  assert.equal(first.messages[3]!.ts, 3000);
  assert.equal(new Set(first.messages.map((m) => m.nativeId)).size, 5);
  assert.equal(first.info.title, "新标题");
  assert.equal(first.calls![0]!.name, "exec_command");
  assert.deepEqual(first.calls![0]!.arguments, {
    command: "echo hello",
  });
  assert.notEqual(first.info.stamp, info.stamp);
  assert.deepEqual(first.capabilities, {
    toolCalls: true,
    toolResults: true,
    branches: false,
  });
  const second = await adapter.load({ ...info, title: "changed input title" });
  assert.deepEqual(
    second.messages.map((m) => [m.nativeId, m.locator]),
    first.messages.map((m) => [m.nativeId, m.locator]),
  );
  assert.ok(
    rpc.calls.every((c) =>
      ["thread/read", "thread/turns/list", "thread/items/list"].includes(
        c.method,
      ),
    ),
  );
  assert.ok(
    rpc.calls
      .filter((c) => c.method === "thread/read")
      .every((c) => c.params.includeTurns === false),
  );
  assert.ok(
    rpc.calls.some(
      (c) =>
        c.method === "thread/turns/list" && c.params.cursor === "turn-page-2",
    ),
  );
  assert.ok(
    rpc.calls.some(
      (c) =>
        c.method === "thread/items/list" && c.params.cursor === "item-page-2",
    ),
  );
  await adapter.close();
  assert.equal(rpc.closed, true);
});

test("Codex raw returns requested parts, retaining structured and non-text tool output", async () => {
  const adapter = new CodexAdapter({ rpc: paginatedRpc() });
  const dialogue = await collect(adapter.raw(info, ["dialogue"]));
  assert.equal(dialogue.length, 5);
  assert.ok(dialogue.every((m) => m.part === "dialogue"));
  const calls = await collect(adapter.raw(info, ["tool_calls"]));
  assert.equal(calls.length, 3);
  assert.equal(JSON.parse(calls[0]!.text).command, "echo hello");
  assert.ok(!calls.some((m) => m.text.includes("aggregatedOutput")));
  const results = await collect(adapter.raw(info, ["tool_results"]));
  assert.equal(JSON.parse(results[0]!.text).aggregatedOutput, "hello\n");
  assert.equal(JSON.parse(results[1]!.text).result.content[0].data, "abc");
  assert.equal(
    JSON.parse(results[2]!.text).contentItems[0].audioUrl,
    "data:audio/wav;base64,AAA",
  );
  assert.ok(
    results.every((m) => m.role === "tool" && m.part === "tool_results"),
  );
  assert.ok(
    !JSON.stringify([...dialogue, ...calls, ...results]).includes(
      "PRIVATE REASONING",
    ),
  );
  assert.deepEqual(await collect(adapter.raw(info, [])), []);
});

test("Codex keeps commentary and final channels separate even when an item ID is shared", async () => {
  const rpc = new FixtureRpc((method) => {
    if (method === "thread/read") return { thread };
    if (method === "thread/turns/list") return { data: [], nextCursor: null };
    return {
      data: [
        {
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "same",
            channel: "commentary",
            text: "检查中",
          },
        },
        {
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "same",
            channel: "final",
            text: "完成",
          },
        },
        {
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "legacy",
            phase: null,
            text: "频道未知",
          },
        },
      ],
      nextCursor: null,
    };
  });
  const messages = (await new CodexAdapter({ rpc }).load(info)).messages;
  assert.deepEqual(
    messages.map((m) => [m.text, m.final]),
    [
      ["检查中", false],
      ["完成", true],
      ["频道未知", false],
    ],
  );
  assert.equal(new Set(messages.map((m) => m.nativeId)).size, 3);
  assert.equal(new Set(messages.map((m) => m.locator)).size, 3);
});

test("Codex discovery filters root/IDs, visits archived pages, and uses updatedAt independently of files", async () => {
  const temp = await mkdtemp(join(tmpdir(), "sess-codex-"));
  try {
    const path = join(temp, "rollout.jsonl");
    await writeFile(path, "not parsed: public API owns transcript decoding");
    const rpc = paginatedRpc(path);
    const adapter = new CodexAdapter({ rpc });
    const [discovered] = await collect(
      adapter.discover({ root: "/project", ids: [info.nativeId] }),
    );
    assert.ok(discovered);
    const unchanged = await adapter.load(discovered);
    assert.equal(unchanged.info.stamp, discovered.stamp);
    await writeFile(
      path,
      "a longer rollout revision, still deliberately invalid JSONL",
    );
    const changed = await adapter.load(discovered);
    assert.equal(changed.info.stamp, discovered.stamp);
    assert.equal(changed.info.locator, discovered.locator);
    assert.ok(
      rpc.calls.some(
        (c) => c.method === "thread/list" && c.params.archived === true,
      ),
    );
    assert.ok(
      rpc.calls
        .filter((c) => c.method === "thread/list")
        .every((c) => c.params.cwd === resolve("/project")),
    );
    assert.equal(
      (await collect(adapter.discover({ ids: ["read-"] }))).length,
      1,
    );
    assert.ok(
      rpc.calls
        .filter((c) => c.method === "thread/list")
        .every((c) => !("includedThreadIds" in c.params)),
    );
    assert.deepEqual(
      await collect(adapter.discover({ ids: ["not-this-id"] })),
      [],
    );
    assert.deepEqual(
      await collect(adapter.discover({ root: "/elsewhere" })),
      [],
    );
    const before = rpc.calls.length;
    assert.deepEqual(await collect(adapter.discover({ ids: [] })), []);
    assert.equal(rpc.calls.length, before);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

for (const localFile of [true, false]) {
  test(`Codex indexing uses only ID and updatedAt with ${localFile ? "an accessible" : "a missing"} source file`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "sess-codex-incremental-"));
    const path = join(dir, "rollout.jsonl");
    if (localFile) await writeFile(path, "revision one");
    let body = "original answer";
    const detail = {
      ...thread,
      path,
      forkedFromId: "parent",
      threadSource: "user",
      originator: "cli",
    };
    const rpc = new FixtureRpc((method, params) => {
      if (method === "thread/list")
        return {
          data: params.archived
            ? []
            : [
                {
                  ...detail,
                  forkedFromId: null,
                  threadSource: null,
                  originator: null,
                },
              ],
          nextCursor: null,
        };
      if (method === "thread/read") return { thread: detail };
      if (method === "thread/turns/list")
        return { data: [{ id: "turn", startedAt: 1 }], nextCursor: null };
      if (method === "thread/items/list")
        return {
          data: [
            {
              turnId: "turn",
              item: {
                id: "answer",
                type: "agentMessage",
                text: body,
                phase: "final_answer",
              },
            },
          ],
          nextCursor: null,
        };
      throw new Error(`Unexpected method ${method}`);
    });
    const adapter = new CodexAdapter({ rpc });
    const service = new SessionService(config({ dataDir: join(dir, "index") }));
    service.adapter = async () => adapter;
    t.after(async () => {
      await service.close();
      await adapter.close();
      await rm(dir, { recursive: true, force: true });
    });
    const run = () => service.index({ sources: ["codex"], embed: false });
    const first = await run();
    assert.equal(first.created, 1);
    assert.equal(
      service.store.getInfo("codex:thread-1")!.parentSessionId,
      "codex:parent",
    );
    const changesBefore = service.store.db
      .prepare("SELECT total_changes() AS n")
      .get()!.n;
    const historyReads = () =>
      rpc.calls.filter((c) => c.method === "thread/items/list").length;
    const readsBefore = historyReads();
    const second = await run();
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 1);
    assert.equal(
      service.store.db.prepare("SELECT total_changes() AS n").get()!.n,
      changesBefore,
    );
    assert.equal(historyReads(), readsBefore);
    const secondCalls = rpc.calls.slice(
      rpc.calls.findLastIndex((c) => c.method === "thread/items/list") + 1,
    );
    assert.ok(secondCalls.every((c) => c.method === "thread/list"));
    body = "changed within the same API updatedAt second";
    if (localFile) await writeFile(path, "revision two, longer");
    detail.threadSource = "changed metadata";
    const sameTimestamp = await run();
    assert.equal(sameTimestamp.imported, 0);
    assert.equal(sameTimestamp.skipped, 1);
    assert.equal(historyReads(), readsBefore);
    assert.equal(
      service.store.messages("codex:thread-1")[0]!.text,
      "original answer",
    );
    detail.updatedAt++;
    const third = await run();
    assert.equal(third.created, 0);
    assert.equal(third.updated, 1);
    assert.equal(third.imported, 1);
    assert.equal(service.store.messages("codex:thread-1")[0]!.text, body);
    assert.equal(service.store.sessionSize("codex:thread-1").messages, 1);
    assert.equal((await run()).imported, 0);
    detail.updatedAt--;
    assert.equal(
      (await run()).updated,
      1,
      "any timestamp change, including backwards, triggers an update",
    );
    body = "explicit force reads a change at the same timestamp";
    assert.equal(
      (await service.index({ sources: ["codex"], embed: false, force: true }))
        .updated,
      1,
    );
    assert.equal(service.store.messages("codex:thread-1")[0]!.text, body);
  });
}

test("Codex falls back to thread/read full history only when pagination is unsupported", async () => {
  const turns = [
    {
      id: "turn-1",
      items: entries.filter((e) => e.turnId === "turn-1").map((e) => e.item),
    },
  ];
  const rpc = new FixtureRpc((method, params) => {
    if (method === "thread/read")
      return { thread: { ...thread, turns: params.includeTurns ? turns : [] } };
    throw new Error(`unsupported method ${method}`);
  });
  const adapter = new CodexAdapter({ rpc });
  assert.equal((await adapter.load(info)).messages.length, 3);
  assert.ok(
    rpc.calls.some(
      (c) => c.method === "thread/read" && c.params.includeTurns === true,
    ),
  );
  const broken = new CodexAdapter({
    rpc: new FixtureRpc((method) => {
      if (method === "thread/read") return { thread };
      throw new Error("permission denied");
    }),
  });
  await assert.rejects(broken.load(info), /permission denied/);
});

test("Codex reports partial history and pagination loops explicitly", async () => {
  const make = (methodHandler: (method: string) => unknown) =>
    new CodexAdapter({
      rpc: new FixtureRpc((method) =>
        method === "thread/read" ? { thread } : methodHandler(method),
      ),
    });
  await assert.rejects(
    make((method) => {
      if (method === "thread/turns/list")
        return {
          data: [{ id: "turn-1", itemsView: "summary", items: [] }],
          nextCursor: null,
        };
      throw new Error("unsupported method thread/items/list");
    }).load(info),
    /summarized history/,
  );
  await assert.rejects(
    make(() => ({ data: [], nextCursor: "same" })).load(info),
    /repeated pagination cursor/,
  );
});

test("Codex hydrates deferred results through the read-only items/read API", async () => {
  const rpc = new FixtureRpc((method, params) => {
    if (method === "thread/read") return { thread };
    if (method === "thread/turns/list") return { data: [], nextCursor: null };
    if (method === "thread/items/read") {
      assert.deepEqual(params, {
        threadId: info.nativeId,
        turnId: "turn-1",
        itemIds: ["cmd"],
      });
      return { data: [entries[3]] };
    }
    return {
      data: [
        entries[0],
        {
          ...entries[3],
          item: { ...entries[3]!.item, aggregatedOutput: null },
          outputDeferred: true,
        },
        entries[6],
      ],
      nextCursor: null,
    };
  });
  const adapter = new CodexAdapter({ rpc });
  const transcript = await adapter.load(info);
  assert.equal(transcript.messages.length, 2);
  assert.equal(transcript.capabilities.toolResults, true);
  assert.ok(!rpc.calls.some((c) => c.method === "thread/items/read"));
  assert.ok(
    rpc.calls
      .filter((c) => c.method === "thread/turns/list")
      .every((c) => c.params.itemsView === "notLoaded"),
  );
  assert.equal(
    JSON.parse((await collect(adapter.raw(info, ["tool_results"])))[0]!.text)
      .aggregatedOutput,
    "hello\n",
  );
});

test("Codex preserves dialogue when deferred tool outputs cannot be retrieved", async () => {
  for (const response of ["unsupported", "missing", "deferred"]) {
    const rpc = new FixtureRpc((method) => {
      if (method === "thread/read") return { thread };
      if (method === "thread/turns/list") return { data: [], nextCursor: null };
      if (method === "thread/items/read") {
        if (response === "unsupported")
          throw new Error("unsupported method thread/items/read");
        return {
          data:
            response === "missing"
              ? []
              : [{ ...entries[3], outputDeferred: true }],
        };
      }
      return {
        data: [entries[0], { ...entries[3], outputDeferred: true }, entries[6]],
        nextCursor: null,
      };
    });
    const adapter = new CodexAdapter({ rpc });
    const transcript = await adapter.load(info);
    assert.deepEqual(
      transcript.messages.map((message) => message.text),
      ["  用户\n第二段  ", "完成。\n  保留空格"],
    );
    assert.equal(transcript.capabilities.toolResults, true);
    assert.ok(!rpc.calls.some((c) => c.method === "thread/items/read"));
    assert.equal((await collect(adapter.raw(info, ["dialogue"]))).length, 2);
    assert.equal((await collect(adapter.raw(info, ["tool_calls"]))).length, 1);
    assert.ok(!rpc.calls.some((c) => c.method === "thread/items/read"));
    await assert.rejects(
      collect(adapter.raw(info, ["tool_results"])),
      /unavailable through the public API/,
    );
  }
});

test("Codex uses full turn output when items/read is unsupported and keeps result refs unique", async () => {
  const rpc = new FixtureRpc((method) => {
    if (method === "thread/read") return { thread };
    if (method === "thread/turns/list")
      return {
        data: [{ id: "turn-1", itemsView: "full", items: [entries[3]!.item] }],
        nextCursor: null,
      };
    if (method === "thread/items/read")
      throw new Error("unsupported method thread/items/read");
    return {
      data: [
        entries[0],
        { ...entries[3], outputDeferred: true },
        {
          turnId: "turn-1",
          item: {
            id: "cmd",
            type: "functionCallOutput",
            name: "command",
            output: "another recorded output",
          },
        },
      ],
      nextCursor: null,
    };
  });
  const adapter = new CodexAdapter({ rpc });
  assert.equal((await adapter.load(info)).capabilities.toolResults, true);
  const results = await collect(adapter.raw(info, ["tool_results"]));
  assert.equal(results.length, 2);
  assert.equal(new Set(results.map((message) => message.nativeId)).size, 2);
  assert.equal(JSON.parse(results[0]!.text).aggregatedOutput, "hello\n");
});

test("Codex JSONL transport initializes once, rejects server approvals, and sends only read methods", async () => {
  const temp = await mkdtemp(join(tmpdir(), "sess-codex-rpc-"));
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
  try {
    const [session] = await collect(adapter.discover());
    assert.ok(session);
    assert.equal((await adapter.load(session)).messages.length, 2);
    await adapter.load(session);
    await collect(adapter.raw(session, ["tool_results"]));
    await adapter.close();
    const requests = (await readFile(audit, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(requests.filter((m) => m.method === "initialize").length, 1);
    assert.equal(requests.filter((m) => m.method === "initialized").length, 1);
    assert.equal(requests.find((m) => m.id === "approval").error.code, -32601);
    assert.ok(requests.some((m) => m.method === "thread/items/read"));
    assert.ok(
      requests
        .filter((m) => m.method)
        .every((m) =>
          [
            "initialize",
            "initialized",
            "thread/list",
            "thread/read",
            "thread/turns/list",
            "thread/items/list",
            "thread/items/read",
          ].includes(m.method),
        ),
    );
    await assert.rejects(adapter.load(info), /closed/);
  } finally {
    await adapter.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("Codex transport reports process failures, malformed JSON and timeouts", async () => {
  const missing = new CodexAdapter({
    command: "/does-not-exist/codex",
    timeoutMs: 200,
  });
  try {
    await assert.rejects(
      missing.load(info),
      /ENOENT.*codex --version works in the same terminal/,
    );
  } finally {
    await missing.close();
  }
  for (const [script, pattern] of [
    ["process.stdout.write('not json\\n')", /invalid JSONL/],
    ["process.stdin.resume()", /timed out/],
  ] as const) {
    const adapter = new CodexAdapter({
      command: process.execPath,
      args: ["-e", script],
      timeoutMs: 200,
    });
    try {
      await assert.rejects(adapter.load(info), pattern);
    } finally {
      await adapter.close();
    }
  }
});

test("Codex counts repeated calls rather than distinct tool names and retains native source metadata", async () => {
  const rpc = new FixtureRpc((method) => {
    if (method === "thread/read")
      return {
        thread: {
          ...thread,
          path: "/source/rollout.jsonl",
          modelProvider: "provider",
        },
      };
    if (method === "thread/turns/list")
      return { data: [{ id: "turn-1", startedAt: 1 }], nextCursor: null };
    if (method === "thread/items/list")
      return {
        data: [
          entries[0],
          entries[1],
          entries[3],
          {
            ...entries[3],
            item: { ...entries[3]!.item, id: "second-command" },
          },
        ],
        nextCursor: null,
      };
    throw new Error(`Unexpected method ${method}`);
  });
  const adapter = new CodexAdapter({ rpc });
  try {
    const tr = await adapter.load(info);
    assert.deepEqual(tr.messages[1]!.tools, [
      "commandExecution",
      "commandExecution",
    ]);
    assert.equal(tr.info.native!.path, "/source/rollout.jsonl");
    assert.equal(tr.info.native!.modelProvider, "provider");
    assert.equal(tr.info.native!.turns, undefined);
  } finally {
    await adapter.close();
  }
});

test("Codex increments use listing timestamps even when detail timestamps differ, including after a refresh", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sess-codex-clocks-"));
  let listed = 5000,
    detail = 2000;
  const base = paginatedRpc();
  const rpc = new FixtureRpc((method, params) => {
    if (method === "thread/list")
      return {
        data: params.archived ? [] : [{ ...thread, updatedAt: listed / 1000 }],
        nextCursor: null,
      };
    if (method === "thread/read")
      return { thread: { ...thread, updatedAt: detail / 1000 } };
    return base.handle(method, params);
  });
  const adapter = new CodexAdapter({ rpc });
  const service = new SessionService(config({ dataDir: dir }));
  service.adapter = async () => adapter;
  t.after(async () => {
    await service.close();
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  });
  const run = () => service.index({ sources: ["codex"], embed: false });
  assert.equal((await run()).created, 1);
  assert.equal(service.store.getInfo("codex:thread-1")!.updatedAt, detail);
  assert.equal((await run()).skipped, 1);
  detail += 1000;
  await service.info("codex:thread-1");
  assert.equal(service.store.getInfo("codex:thread-1")!.updatedAt, detail);
  assert.equal((await run()).skipped, 1);
  listed += 1000;
  assert.equal((await run()).updated, 1);
  assert.equal((await run()).skipped, 1);
});

test("grep locates an exact Codex thread without listing and reloads history only when changed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sess-codex-grep-"));
  const base = paginatedRpc();
  let updatedAt = thread.updatedAt;
  let answer = "before update";
  const rpc = new FixtureRpc((method, params) => {
    assert.notEqual(
      method,
      "thread/list",
      "exact IDs must not scan the history inventory",
    );
    if (method === "thread/read") return { thread: { ...thread, updatedAt } };
    if (method === "thread/items/list")
      return {
        data: [
          {
            turnId: "turn-1",
            item: { id: "answer", type: "agentMessage", text: answer },
          },
        ],
        nextCursor: null,
      };
    return base.handle(method, params);
  });
  const adapter = new CodexAdapter({ rpc });
  const service = new SessionService(config({ dataDir: dir }));
  service.adapter = async () => adapter;
  t.after(async () => {
    await service.close();
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  });
  const grep = (pattern: string) =>
    service.grep({ session: "codex:thread-1", pattern });
  assert.equal((await grep("before update")).metrics?.matches, 1);
  const loads = () =>
    rpc.calls.filter((call) => call.method === "thread/items/list").length;
  assert.equal(loads(), 1, "first import reads history only once");
  assert.equal((await grep("before update")).metrics?.matches, 1);
  assert.equal(loads(), 1, "unchanged history needs only a metadata check");
  updatedAt++;
  answer = "newly appended marker";
  assert.equal((await grep(answer)).metrics?.matches, 1);
  assert.equal(loads(), 2);
  const calls = rpc.calls.length;
  assert.equal(
    (
      await service.grep({
        session: "codex:thread-1",
        pattern: answer,
        refresh: false,
      })
    ).metrics?.matches,
    1,
  );
  assert.equal(rpc.calls.length, calls);
  assert.equal(
    await adapter.lookup("thread-1", "/different-project"),
    undefined,
  );
});
