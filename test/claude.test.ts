import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { SDKSessionInfo, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAdapter, type ClaudeHistorySdk } from "../src/adapters/claude.js";
import type { SessionInfo } from "../src/types.js";

const info: SessionInfo = {
  source: "claude",
  nativeId: "session-1",
  title: "old",
  cwd: "/project",
  createdAt: 1000,
  updatedAt: 1000,
  locator: "claude://session/session-1?dir=%2Fproject",
  stamp: "old",
};
const session: SDKSessionInfo = {
  sessionId: info.nativeId,
  summary: "标题",
  lastModified: 2000,
  fileSize: 42,
  cwd: "/project",
  createdAt: 1000,
};
const event = (type: "user" | "assistant", uuid: string, message: unknown, extra = {}): SessionMessage => ({
  type,
  uuid,
  session_id: info.nativeId,
  message,
  parent_tool_use_id: null,
  parent_agent_id: null,
  ...extra,
});
const commentBody = {
  id: "api-comment",
  channel: "commentary",
  content: [
    { type: "thinking", thinking: "PRIVATE REASONING" },
    { type: "text", text: " 检查中。\n" },
    { type: "tool_use", id: "call-1", name: "Read", input: { path: "file" } },
  ],
  stop_reason: "tool_use",
};
const events: SessionMessage[] = [
  event(
    "user",
    "u1",
    {
      role: "user",
      content: [
        { type: "text", text: "  第一行\n" },
        { type: "image", source: { type: "base64", data: "abc" } },
        { type: "text", text: "  第二行 " },
      ],
    },
    { timestamp: "2026-01-01T00:00:00Z" },
  ),
  event("assistant", "a1", commentBody),
  event("assistant", "a1-copy", commentBody),
  event("user", "result1", {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "call-1",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
          { type: "text", text: "工具输出\n" },
        ],
      },
    ],
  }),
  event("assistant", "a2", { id: "api-final", channel: "final", content: [{ type: "text", text: "完成。  \n" }], stop_reason: "end_turn" }),
  event("user", "u2", { role: "user", content: "  第一行\n  第二行 " }),
  event("assistant", "a3", { id: "api-final2", content: [{ type: "text", text: "完成。  \n" }], stop_reason: "end_turn" }),
];

function fixture(records = events) {
  const calls: { method: string; options: unknown; id?: string }[] = [];
  const metadata = { ...session };
  const sdk: ClaudeHistorySdk = {
    async listSessions(options) {
      calls.push({ method: "listSessions", options });
      return [metadata].slice(options?.offset ?? 0, (options?.offset ?? 0) + (options?.limit ?? 100));
    },
    async getSessionMessages(id, options) {
      calls.push({ method: "getSessionMessages", id, options });
      return records.slice(options?.offset ?? 0, (options?.offset ?? 0) + (options?.limit ?? 100));
    },
  };
  return { sdk, calls, metadata };
}

test("Claude refresh uses exact metadata lookup and discovery filters root/IDs while refreshing metadata", async () => {
  const exact = fixture();
  exact.sdk.getSessionInfo = async (id) => (id === exact.metadata.sessionId ? exact.metadata : undefined);
  const exactAdapter = new ClaudeAdapter({ sdk: exact.sdk });
  assert.equal(await exactAdapter.lookup("missing"), undefined);
  const inspected = await exactAdapter.inspect(info);
  assert.equal(exact.calls.length, 0);
  assert.equal((await exactAdapter.load(info)).info.stamp, inspected.stamp);
  assert.ok(exact.calls.every((c) => c.method === "getSessionMessages"));

  const { sdk, metadata, calls } = fixture();
  const adapter = new ClaudeAdapter({ sdk, pageSize: 1 });
  const [found] = await Array.fromAsync(adapter.discover({ root: "/project", ids: [info.nativeId] }));
  assert.ok(found);
  assert.equal(new URL(found.locator).searchParams.get("dir"), "/project");
  assert.equal((await adapter.load(found)).info.stamp, found.stamp);
  metadata.lastModified++;
  metadata.fileSize!++;
  metadata.summary = "新的标题";
  const refreshed = await adapter.load(found);
  assert.notEqual(refreshed.info.stamp, found.stamp);
  assert.equal(refreshed.info.title, "新的标题");
  assert.equal(refreshed.info.updatedAt, metadata.lastModified);
  assert.ok(calls.every((c) => (c.options as { dir: string }).dir === "/project"));
  assert.equal((await Array.fromAsync(adapter.discover({ ids: ["sion-"] }))).length, 1);
  assert.deepEqual(await Array.fromAsync(adapter.discover({ ids: ["other-id"] })), []);
  const count = calls.length;
  assert.deepEqual(await Array.fromAsync(adapter.discover({ ids: [] })), []);
  assert.equal(calls.length, count);
});

test("Claude preserves text/channels, deduplicates API representations, and filters raw parts", async () => {
  const { sdk, calls } = fixture();
  const adapter = new ClaudeAdapter({ sdk, pageSize: 2 });
  const transcript = await adapter.load(info);
  assert.deepEqual(
    transcript.messages.map((m) => [m.role, m.text, m.final]),
    [
      ["user", "  第一行\n  第二行 ", false],
      ["assistant", " 检查中。\n", false],
      ["assistant", "完成。  \n", true],
      ["user", "  第一行\n  第二行 ", false],
      ["assistant", "完成。  \n", true],
    ],
  );
  assert.deepEqual(transcript.messages.map((m) => m.seq), [1, 2, 3, 4, 5]);
  assert.equal(transcript.messages[0]!.ts, Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(transcript.messages[1]!.tools[0], "Read");
  assert.equal(transcript.calls![0]!.name, "Read");
  assert.deepEqual(transcript.calls![0]!.arguments, { path: "file" });
  assert.equal(new Set(transcript.messages.map((m) => m.nativeId)).size, 5);
  assert.deepEqual(transcript.capabilities, { toolCalls: true, toolResults: true, branches: false });
  const again = await adapter.load(info);
  assert.deepEqual(again.messages.map((m) => [m.nativeId, m.locator]), transcript.messages.map((m) => [m.nativeId, m.locator]));
  assert.ok(calls.every((c) => c.method === "listSessions" || c.method === "getSessionMessages"));
  assert.ok(calls.some((c) => c.method === "getSessionMessages" && (c.options as { offset: number }).offset === 2));

  const dialogue = await Array.fromAsync(adapter.raw(info, ["dialogue"]));
  const rawCalls = await Array.fromAsync(adapter.raw(info, ["tool_calls"]));
  const results = await Array.fromAsync(adapter.raw(info, ["tool_results"]));
  assert.equal(dialogue.length, 5);
  assert.equal(rawCalls.length, 1);
  assert.deepEqual(JSON.parse(rawCalls[0]!.text), { type: "tool_use", id: "call-1", name: "Read", input: { path: "file" } });
  assert.equal(results.length, 1);
  assert.equal(results[0]!.role, "tool");
  assert.equal(results[0]!.nativeId, "result1/tool_result/0");
  assert.equal(JSON.parse(results[0]!.text).content[0].source.data, "abc");
  assert.equal(JSON.parse(results[0]!.text).content[1].text, "工具输出\n");
  assert.ok(!JSON.stringify(dialogue).includes("工具输出"));
  assert.ok(!JSON.stringify([...dialogue, ...rawCalls, ...results]).includes("PRIVATE REASONING"));
  assert.deepEqual(await Array.fromAsync(adapter.raw(info, [])), []);
  await adapter.close();
});

test("Claude handles channel separation, repeated blocks, injected summaries, and unique raw block refs", async () => {
  const channels = (
    await new ClaudeAdapter({
      sdk: fixture([
        event("assistant", "c", { id: "same-api-id", channel: "commentary", content: "先检查", stop_reason: "end_turn" }),
        event("assistant", "f", { id: "same-api-id", channel: "final", content: "完成", stop_reason: "end_turn" }),
        event("assistant", "unknown", { id: "legacy", content: "未知频道", stop_reason: null }),
      ]).sdk,
    }).load(info)
  ).messages;
  assert.deepEqual(channels.map((m) => [m.text, m.final]), [["先检查", false], ["完成", true], ["未知频道", false]]);
  assert.equal(new Set(channels.map((m) => m.nativeId)).size, 3);

  const repeated = (
    await new ClaudeAdapter({
      sdk: fixture([
        event("assistant", "a", { id: "api", content: [{ type: "text", text: "同一段" }, { type: "text", text: "同一段" }], stop_reason: "end_turn" }),
        event("user", "summary", { content: "上下文摘要" }, { is_meta: true, isCompactSummary: true }),
      ]).sdk,
    }).load(info)
  ).messages;
  assert.equal(repeated[0]!.text, "同一段同一段");
  assert.equal(repeated[1]!.injected, true);

  const blockAdapter = new ClaudeAdapter({
    sdk: fixture([
      event("assistant", "a", {
        id: "api",
        content: [
          { type: "tool_use", id: "same", name: "Read", input: { path: "first" } },
          { type: "tool_use", id: "same", name: "Read", input: { path: "second" } },
        ],
      }),
      event("user", "r1", {
        content: [
          { type: "tool_result", tool_use_id: "same", content: "first" },
          { type: "tool_result", tool_use_id: "same", content: "second" },
        ],
      }),
      event("user", "r2", { content: [{ type: "tool_result", tool_use_id: "same", content: "third" }] }),
    ]).sdk,
  });
  const raw = await Array.fromAsync(blockAdapter.raw(info, ["tool_calls", "tool_results"]));
  for (const [part, count] of [["tool_calls", 2], ["tool_results", 3]] as const) {
    const selected = raw.filter((m) => m.part === part);
    assert.equal(selected.length, count);
    assert.equal(new Set(selected.map((m) => m.nativeId)).size, count);
  }
  assert.deepEqual(
    (await Array.fromAsync(blockAdapter.raw(info, ["tool_results"]))).map((m) => m.nativeId),
    raw.filter((m) => m.part === "tool_results").map((m) => m.nativeId),
  );
});

test("Claude reports inaccessible/missing tool results and deleted sessions explicitly", async () => {
  const disabled = new ClaudeAdapter({ sdk: fixture().sdk, toolResults: false });
  assert.equal((await disabled.load(info)).capabilities.toolResults, false);
  await assert.rejects(Array.fromAsync(disabled.raw(info, ["tool_results"])), /public history API/);

  const emptySdk: ClaudeHistorySdk = { listSessions: async () => [], getSessionMessages: async () => [] };
  await assert.rejects(new ClaudeAdapter({ sdk: emptySdk }).load(info), /no longer available/);

  const missingResults = new ClaudeAdapter({ sdk: fixture([events[0]!, events[1]!, events[4]!]).sdk });
  const tr = await missingResults.load(info);
  assert.equal(tr.messages.length, 3);
  assert.equal(tr.capabilities.toolResults, false);
  assert.equal((await Array.fromAsync(missingResults.raw(info, ["dialogue"]))).length, 3);
  assert.equal((await Array.fromAsync(missingResults.raw(info, ["tool_calls"]))).length, 1);
  await assert.rejects(Array.fromAsync(missingResults.raw(info, ["tool_results"])), /no saved result.*call-1/);

  const noTools = new ClaudeAdapter({ sdk: fixture([events[0]!, events[4]!]).sdk });
  assert.equal((await noTools.load(info)).capabilities.toolResults, false);
  assert.deepEqual(await Array.fromAsync(noTools.raw(info, ["tool_results"])), []);
});

test("Claude official SDK exposes the fixture's saved tool blocks without modifying history", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "sess-claude-sdk-")));
  try {
    const project = join(temp, "project");
    const configDir = join(temp, "config");
    const id = "12345678-1234-4234-8234-123456789abc";
    const projectDir = join(configDir, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    const fixtureEvents = [
      { type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: " 真实 SDK fixture\n" } },
      {
        type: "assistant",
        uuid: "a",
        parentUuid: "u",
        message: {
          role: "assistant",
          id: "msg-fixture-tools",
          content: [{ type: "text", text: "正在读取" }, { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/fixture" } }],
          stop_reason: "tool_use",
        },
      },
      {
        type: "user",
        uuid: "result",
        parentUuid: "a",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-1",
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, { type: "text", text: "原始结果\n" }],
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "final",
        parentUuid: "result",
        message: { role: "assistant", id: "msg-fixture-final", content: [{ type: "text", text: "完成。\n" }], stop_reason: "end_turn" },
      },
    ].map((e, i) => ({
      ...e,
      sessionId: id,
      cwd: project,
      version: "2.1.0",
      timestamp: new Date(1700000000000 + i * 1000).toISOString(),
      isSidechain: false,
    }));
    const path = join(projectDir, `${id}.jsonl`);
    const original = `${fixtureEvents.map((e) => JSON.stringify(e)).join("\n")}\n`;
    await writeFile(path, original);
    const script = `
      import assert from 'node:assert/strict';
      import {ClaudeAdapter} from ${JSON.stringify(new URL("../src/adapters/claude.ts", import.meta.url).href)};
      const adapter = new ClaudeAdapter();
      const sessions = await Array.fromAsync(adapter.discover({root:${JSON.stringify(project)}}));
      assert.equal(sessions.length,1); assert.equal(sessions[0].nativeId,${JSON.stringify(id)});
      const transcript = await adapter.load(sessions[0]);
      assert.deepEqual(transcript.messages.map(m=>m.text),[' 真实 SDK fixture\\n','正在读取','完成。\\n']);
      const results = await Array.fromAsync(adapter.raw(sessions[0],['tool_results']));
      assert.equal(results.length,1); assert.equal(JSON.parse(results[0].text).content[0].source.data,'AAAA');
      assert.equal(transcript.capabilities.toolResults,true);
      assert.equal(transcript.info.stamp,sessions[0].stamp);
      await adapter.close(); console.log('official SDK fixture passed');
    `;
    const result = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, timeout: 20_000 },
    );
    assert.match(result.stdout, /official SDK fixture passed/);
    assert.equal(await readFile(path, "utf8"), original);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
