import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SessionService } from "../src/service.js";
import { config } from "../src/config.js";
import { segmentTranscript } from "../src/segments.js";
import { operationSegments } from "../src/operations.js";
import { setDict } from "../src/dict.js";
import type { Transcript } from "../src/types.js";

test("MCP stdio exposes bounded read-only tools and returns usable original refs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-mcp-"));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ embedding: { enabled: false } }),
  );
  const s = new SessionService(config({ dataDir: dir }));
  const tr: Transcript = {
    info: {
      source: "pi",
      nativeId: "mcp-fixture",
      title: "fixture",
      cwd: "/fixture",
      createdAt: 0,
      updatedAt: 1,
      locator: "missing",
      stamp: "a",
    },
    messages: [
      {
        nativeId: "m1",
        seq: 1,
        role: "assistant",
        text: "MCP needle original",
        ts: 1,
        final: true,
        injected: false,
        active: true,
        branch: "main",
        tools: [],
        locator: "m1",
      },
    ],
    capabilities: { toolCalls: true, toolResults: true, branches: true },
    calls: [
      {
        name: "bash",
        arguments: { command: "xmind inspect map.xmind" },
        nativeId: "a/call/0",
        seq: 2,
        ts: 2,
        active: true,
        injected: false,
        branch: "main",
      },
    ],
  };
  s.store.put(
    tr,
    [...segmentTranscript(tr), ...(await operationSegments(tr))],
    "",
  );
  await s.close();
  await setDict(dir, {
    name: "mcp-term",
    scope: "global",
    summary: "MCP dictionary fixture",
    queries: ["needle"],
    body: "Check original session with search_sessions.",
  });
  const client = new Client({ name: "session-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--disable-warning=ExperimentalWarning",
      "--import",
      "tsx",
      resolve("src/cli.ts"),
      "--data-dir",
      dir,
      "mcp",
    ],
    stderr: "pipe",
    env: { ...process.env, SESS_SESSION_ID: "pi:mcp-fixture" } as Record<
      string,
      string
    >,
  });
  let stderr = "";
  transport.stderr?.on("data", (b) => {
    stderr += b.toString();
  });
  t.after(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(transport);
  const list = await client.listTools();
  assert.deepEqual(list.tools.map((t) => t.name).sort(), [
    "get_dict",
    "list_dict",
    "list_sessions",
    "read_session",
    "search_session",
    "search_sessions",
    "session_info",
  ]);
  assert.ok(list.tools.every((t) => t.annotations?.readOnlyHint));
  const dictList = await client.callTool({
    name: "list_dict",
    arguments: { scope: "global", names: true },
  });
  assert.equal(
    (dictList.structuredContent as any).entries[0].name,
    "mcp-term",
  );
  assert.match((dictList.content as any[])[0].text, /\[global\] mcp-term/);
  const dictCard = await client.callTool({
    name: "get_dict",
    arguments: { name: "mcp-term" },
  });
  assert.equal(
    (dictCard.structuredContent as any).entry.summary,
    "MCP dictionary fixture",
  );
  const recent = await client.callTool({
    name: "list_sessions",
    arguments: { cwd: "/fixture", after: 1, before: 1 },
  });
  assert.equal(
    (recent.structuredContent as any).sessions[0].sessionId,
    "pi:mcp-fixture",
  );
  const skipped = await client.callTool({
    name: "list_sessions",
    arguments: { scope: "all", exclude: ["current"] },
  });
  assert.deepEqual((skipped.structuredContent as any).sessions, []);
  const invalidList = await client.callTool({
    name: "list_sessions",
    arguments: { limit: 51 },
  });
  assert.equal(invalidList.isError, true);
  const readSchema = list.tools.find((t) => t.name === "read_session")!
    .inputSchema.properties as any;
  assert.ok(readSchema.message && readSchema.limit && readSchema.in);
  const current = await client.callTool({
    name: "read_session",
    arguments: { tail: 1, refresh: false },
  });
  assert.equal((current.structuredContent as any).session, "pi:mcp-fixture");
  const direct = await client.callTool({
    name: "read_session",
    arguments: { message: 1, view: "raw", refresh: false },
  });
  assert.equal(
    (direct.structuredContent as any).raw.text,
    "MCP needle original",
  );
  for (const args of [{ limit: 101 }, { in: [] }, { tail: 1, limit: 1 }]) {
    const invalid = await client.callTool({
      name: "read_session",
      arguments: { ...args, refresh: false },
    });
    assert.equal(invalid.isError, true);
  }
  const dated = await client.callTool({
    name: "search_sessions",
    arguments: {
      query: "needle",
      scope: "all",
      before: "2026-12-01",
      lexicalOnly: true,
    },
  });
  assert.equal(
    (dated.structuredContent as any).results[0].sessionId,
    "pi:mcp-fixture",
  );
  const operations = await client.callTool({
    name: "search_sessions",
    arguments: { query: "xmind", scope: "all", ops: true },
  });
  assert.ok(
    (operations.structuredContent as any).results[0].via.includes(
      "operations-keyword",
    ),
  );
  const result = await client.callTool({
    name: "search_sessions",
    arguments: { query: "needle", scope: "all" },
  });
  const text = (result.content as any[])[0].text;
  assert.equal(
    (result.structuredContent as any).results[0].sessionId,
    "pi:mcp-fixture",
  );
  assert.match(text, /pi:mcp-fixture/);
  const value = /ref="([^"\s]+)"/.exec(text)![1];
  const original = await client.callTool({
    name: "read_session",
    arguments: { ref: value, refresh: false },
  });
  assert.match((original.content as any[])[0].text, /MCP needle original/);
  const bounded = await client.callTool({
    name: "read_session",
    arguments: { session: "pi:mcp-fixture", from: 1, to: 1, refresh: false },
  });
  assert.equal((bounded.structuredContent as any).messages.length, 1);
  const payload = await client.callTool({
    name: "search_sessions",
    arguments: { query: "xmind", in: ["tool_calls"], scope: "all" },
  });
  assert.equal((payload.structuredContent as any).coverage.unavailable, 1);
  const metadata = await client.callTool({
    name: "session_info",
    arguments: { session: value, refresh: false },
  });
  assert.equal(
    (metadata.structuredContent as any).info.nativeId,
    "mcp-fixture",
  );
  const error = await client.callTool({
    name: "read_session",
    arguments: { session: "absent", refresh: false },
  });
  assert.equal(error.isError, true);
  assert.doesNotMatch(stderr, /Unhandled|SyntaxError/);
});
