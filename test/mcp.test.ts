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
import type { Transcript } from "../src/types.js";

test("MCP stdio exposes four bounded read-only tools and returns usable original refs", async (t) => {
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
    "read_session",
    "search_session",
    "search_sessions",
    "session_info",
  ]);
  assert.ok(list.tools.every((t) => t.annotations?.readOnlyHint));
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
