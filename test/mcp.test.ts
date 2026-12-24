import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setDict } from "../src/dict.js";
import {
  makeMessage,
  makeTranscript,
  putTranscriptWithOps,
  useService,
} from "./helpers.js";

test("MCP stdio exposes bounded read-only tools and returns usable original refs", async (t) => {
  const { dir, service } = useService(t, { prefix: "session-mcp-" });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ embedding: { enabled: false } }));
  const tr = makeTranscript(
    "mcp-fixture",
    [makeMessage(1, "MCP needle original", { ts: 1 })],
    { title: "fixture", cwd: "/fixture", createdAt: 0, updatedAt: 1, locator: "missing" },
    {
      calls: [
        { name: "bash", arguments: { command: "xmind inspect map.xmind" }, nativeId: "a/call/0", seq: 2, ts: 2, active: true, injected: false, branch: "main" },
      ],
    },
  );
  await putTranscriptWithOps(service, tr);
  await service.close();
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
    args: ["--disable-warning=ExperimentalWarning", "--import", "tsx", resolve("src/cli.ts"), "--data-dir", dir, "mcp"],
    stderr: "pipe",
    env: { ...process.env, SESS_SESSION_ID: "pi:mcp-fixture" } as Record<string, string>,
  });
  let stderr = "";
  transport.stderr?.on("data", (b) => {
    stderr += b.toString();
  });
  t.after(() => client.close());
  await client.connect(transport);

  const list = await client.listTools();
  assert.deepEqual(list.tools.map((x) => x.name).sort(), [
    "get_dict",
    "list_dict",
    "list_sessions",
    "read_session",
    "search_session",
    "search_sessions",
    "session_info",
  ]);
  assert.ok(list.tools.every((x) => x.annotations?.readOnlyHint));

  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const dictList = await call("list_dict", { scope: "global", names: true });
  assert.equal((dictList.structuredContent as any).entries[0].name, "mcp-term");
  assert.match((dictList.content as any[])[0].text, /\[global\] mcp-term/);
  assert.equal(((await call("get_dict", { name: "mcp-term" })).structuredContent as any).entry.summary, "MCP dictionary fixture");

  assert.equal(((await call("list_sessions", { cwd: "/fixture", after: 1, before: 1 })).structuredContent as any).sessions[0].sessionId, "pi:mcp-fixture");
  assert.deepEqual(((await call("list_sessions", { scope: "all", exclude: ["current"] })).structuredContent as any).sessions, []);
  assert.equal((await call("list_sessions", { limit: 51 })).isError, true);

  const readSchema = list.tools.find((x) => x.name === "read_session")!.inputSchema.properties as any;
  assert.ok(readSchema.message && readSchema.limit && readSchema.in);
  assert.equal(((await call("read_session", { tail: 1, refresh: false })).structuredContent as any).session, "pi:mcp-fixture");
  assert.equal(((await call("read_session", { message: 1, view: "raw", refresh: false })).structuredContent as any).raw.text, "MCP needle original");
  for (const args of [{ limit: 101 }, { in: [] }, { tail: 1, limit: 1 }])
    assert.equal((await call("read_session", { ...args, refresh: false })).isError, true);

  assert.equal(((await call("search_sessions", { query: "needle", scope: "all", before: "2026-12-01", lexicalOnly: true })).structuredContent as any).results[0].sessionId, "pi:mcp-fixture");
  assert.ok(((await call("search_sessions", { query: "xmind", scope: "all", ops: true })).structuredContent as any).results[0].via.includes("operations-keyword"));

  const result = await call("search_sessions", { query: "needle", scope: "all" });
  const text = (result.content as any[])[0].text;
  assert.equal((result.structuredContent as any).results[0].sessionId, "pi:mcp-fixture");
  assert.match(text, /pi:mcp-fixture/);
  const value = /ref="([^"\s]+)"/.exec(text)![1]!;
  assert.match(((await call("read_session", { ref: value, refresh: false })).content as any[])[0].text, /MCP needle original/);
  assert.equal(((await call("read_session", { session: "pi:mcp-fixture", from: 1, to: 1, refresh: false })).structuredContent as any).messages.length, 1);
  assert.equal(((await call("search_sessions", { query: "xmind", in: ["tool_calls"], scope: "all" })).structuredContent as any).coverage.unavailable, 1);
  assert.equal(((await call("session_info", { session: value, refresh: false })).structuredContent as any).info.nativeId, "mcp-fixture");
  assert.equal((await call("read_session", { session: "absent", refresh: false })).isError, true);
  assert.doesNotMatch(stderr, /Unhandled|SyntaxError/);
});
