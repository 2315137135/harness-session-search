import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  cliJson,
  cliText,
  execCliInProc,
  execCliSpawn,
  makeMessage,
  makeTranscript,
  piHeader,
  piRow,
  piToolTurn,
  putTranscriptWithOps,
  useService,
  useTempDir,
  writePiSession,
} from "./helpers.js";

test("CLI wires exclusions, tool blocks, dialogue filters, metadata refs and structured JSON", async (t) => {
  const { dir, service } = useService(t, { prefix: "sess-cli-" });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ embedding: { enabled: false } }));
  const file = join(dir, "original.jsonl");
  writeFileSync(file, "source");
  const original = `needle clean\nneedle second\n${"证据正文\n".repeat(100)}`;
  const msg = (seq: number, text: string, tools: string[] = []) =>
    makeMessage(seq, text, {
      tools,
      role: seq === 1 ? "user" : "assistant",
      ts: seq,
      branch: seq === 5 ? "noise" : "main",
      final: seq === 4,
    });
  const tr = makeTranscript(
    "cli",
    [msg(1, "create needle"), msg(2, "", ["bash", "read"]), msg(3, "", ["bash"]), msg(4, original), msg(5, "needle deja")],
    { title: "CLI fixture", cwd: dir, createdAt: 1, updatedAt: 5, locator: file, stamp: "test", native: { version: 3, path: file } },
    {
      calls: [
        { name: "bash", arguments: { command: "xmind inspect map.xmind" }, nativeId: "m2/call/0", seq: 2, ts: 2, active: true, injected: false, branch: "main" },
      ],
    },
  );
  await putTranscriptWithOps(service, tr);
  const reference = service.store.reference("pi:cli", "m1");
  await service.close();

  const cli = (...args: string[]) => cliJson(dir, args);
  const listed = await cli("list", "--cwd", dir, "--source", "pi", "--after", "1970-01-01T00:00:00.005Z", "--before", "1970-01-01T00:00:00.005Z");
  assert.equal(listed.sessions[0].sessionId, "pi:cli");
  assert.deepEqual((await cli("list", "--all", "--exclude", "pi:cli")).sessions, []);
  await assert.rejects(cli("list", "--limit", "51"), /limit/);
  await assert.rejects(cli("list", "--all", "--cwd", dir), /scope=all or cwd/);

  const search = await cli("search", "needle -deja", "--all", "--not", "other", "--lexical-only");
  assert.equal(search.results[0].sessionId, "pi:cli");
  assert.deepEqual(search.scope.not, ["other", "deja"]);
  assert.equal((await cli("search", "xmind", "--all", "--lexical-only")).results.length, 0);
  const operations = await cli("search", "xmind", "--ops", "--all", "--lexical-only");
  assert.equal(operations.results[0].sessionId, "pi:cli");
  assert.ok(operations.results[0].operations.some((e: any) => e.name === "xmind"));

  const timeline = await cli("read", "pi:cli", "--from", "2", "--limit", "2", "--no-refresh");
  assert.deepEqual(timeline.messages.map((m: any) => [m.firstSeq, m.lastSeq]), [[2, 3], [4, 4]]);
  assert.equal(timeline.messages[0].toolCount, 3);
  assert.equal((await cli("read", "pi:cli", "--message", "4", "--in", "dialogue", "--view", "raw", "--no-refresh")).raw.text, original);

  const read = (...args: string[]) => cli("read", "pi:cli", "--no-refresh", ...args);
  const range = await read("--message", "2-4");
  assert.deepEqual(range, await read("--from", "2", "--to", "4"));
  assert.deepEqual(range, await read("--around", "3", "-C", "1"));
  assert.match(range.text, /Page: #2–#4/);
  assert.match(range.text, /Expand: sess read --ref r\.[\w-]+ --view raw/);
  assert.deepEqual(await read("--around", "1"), await read("--message", "1-4"));
  const page = await read("--around", "4", "-C", "0", "--view", "raw", "--max-chars", "10");
  assert.match(page.text, /Page: #4 · partial/);
  assert.ok(page.nextCursor);

  const find = (...args: string[]) => cli("grep", "pi:cli", "create|deja", "--no-refresh", ...args);
  const hits = await find();
  assert.deepEqual(hits.matches.map((h: { messageNumber: number }) => h.messageNumber), [1, 5]);
  assert.doesNotMatch(hits.text, /Expand:/);
  assert.deepEqual(await find("-E"), hits);
  assert.deepEqual((await find("-F")).matches, []);

  for (const [args, error] of [
    [["read", "pi:cli", "--message", "abc"], /--message 118-122/],
    [["read", "pi:cli", "--message", "4-1"], /ascending range/],
    [["read", "--message", "2-4", "--from", "1"], /cannot be used/],
    [["read", "--around", "4", "--message", "3"], /cannot be used/],
    [["read", "--around", "4", "-C", "11"], /0 to 10/],
    [["read", "--view", "summary"], /preview.*raw.*tools/],
    [["read", "current", "--list"], /sess list/],
    [["search", "--scope", "current", "test"], /sess grep current/],
    [["grep", "pi:cli", "a", "-EF"], /cannot be used/],
    [["read", "pi:cli", "--limit", "101"], /limit/],
    [["read", "pi:cli", "--tail", "2", "--limit", "1"], /tail or limit/],
    [["search", "needle", "--all", "--cwd", dir], /scope=all or cwd/],
    [["index", "--vectors", "--limit", "0"], /limit/],
  ] as const) {
    await assert.rejects(cli(...args), error);
  }

  assert.deepEqual((await read("--from", "2", "--limit", "2", "--no-merge-tools")).messages.map((m: any) => m.firstSeq), [2, 3]);
  assert.deepEqual((await read("--text-only", "--role", "user")).messages.map((m: any) => m.firstSeq), [1]);
  assert.equal((await cli("grep", "pi:cli", "needle", "--role", "user", "--not", "deja", "--no-refresh")).matches[0].messageNumber, 1);

  const raw = await read("--from", "4", "--limit", "1", "--view", "raw", "--max-chars", "1800");
  assert.equal(raw.messages[0].text, original);
  assert.equal(raw.messages[0].raw.remainingChars, 0);
  assert.doesNotMatch(raw.text, /preview clipped/);

  const merged = await cli("grep", "pi:cli", "needle", "--role", "assistant", "--not", "deja", "--limit", "1", "--no-refresh");
  assert.deepEqual(merged.matches[0].lines, [1, 2]);
  assert.equal(merged.matches[0].messageNumber, 4);

  const metadata = await cli("info", reference, "--no-refresh");
  assert.equal(metadata.info.sourceFile, file);
  assert.deepEqual(metadata.info.resume.argv, ["pi", "--session", file]);

  // Real subprocess smoke: verifies CLI entrypoint execution and JSON output end-to-end
  const spawned = JSON.parse((await execCliSpawn(["--data-dir", dir, "--json", "list", "--all"])).stdout);
  assert.equal(spawned.sessions[0].sessionId, "pi:cli");
});

test("CLI help separates retrieval from maintenance and groups read options by purpose", async () => {
  const root = (await execCliSpawn(["--help"])).stdout;
  assert.ok(root.indexOf("Search & read:") < root.indexOf("Maintenance & integration:"));
  assert.match(root, /Start here:/);
  const read = (await execCliInProc(["read", "--help"])).stdout;
  for (const heading of ["Position", "View & content:", "Pagination & budget:", "Timeline filters & source:", "Examples:"])
    assert.ok(read.includes(heading));
  assert.match(read, /--message <n>/);
  assert.match(read, /-n, --limit <n>/);
  assert.doesNotMatch(read, /--(?:count|turn|include) </);
});

test("CLI grep/read parameter consistency: --in aliases, --view rejection on grep, and miss guidance", async (t) => {
  const dir = useTempDir(t, "sess-cli-in-");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ embedding: { enabled: false } }));
  const ts = "2026-12-05T10:00:00Z";
  await writePiSession(dir, "one.jsonl", [
    piHeader("one", 3, dir, {}, ts),
    piRow("u1", null, "user", "check opIndex behavior", {}, ts),
    ...piToolTurn({
      id: "a1",
      resId: "r1",
      parentId: "u1",
      callId: "call_1",
      command: "echo CALL_ONLY_TOKEN",
      result: [{ type: "text", text: "RESULT_ONLY_TOKEN opIndex=2" }],
      timestamp: ts,
    }),
    piRow("f1", "r1", "assistant", "all verified", { stopReason: "stop" }, ts),
  ]);
  const { service } = useService(t, { dataDir: dir, roots: { pi: dir } });
  assert.deepEqual((await service.index({ sources: ["pi"], embed: false })).errors, []);
  await service.close();

  const miss = (await cliText(dir, ["grep", "pi:one", "RESULT_ONLY_TOKEN", "--no-refresh"])).stdout;
  assert.match(miss, /No matches in indexed dialogue/);
  assert.match(miss, /Search tool payloads too: sess grep pi:one RESULT_ONLY_TOKEN --in all/);

  const allJson = await cliJson(dir, ["grep", "pi:one", "CALL_ONLY_TOKEN|RESULT_ONLY_TOKEN|verified", "--in", "all", "--no-refresh"]);
  assert.deepEqual(new Set(allJson.matches.map((m: { part: string }) => m.part)), new Set(["dialogue", "tool_calls", "tool_results"]));

  const toolsJson = await cliJson(dir, ["read", "pi:one", "--from", "2", "--to", "2", "--view", "tools", "--in", "tools", "--no-refresh"]);
  assert.deepEqual(toolsJson.toolEntries.map((e: { part: string }) => e.part), ["tool_calls", "tool_results"]);

  const viewErr = await execCliInProc(["--data-dir", dir, "grep", "pi:one", "opIndex", "--view", "raw", "--no-refresh"]);
  assert.equal(viewErr.code, 1);
  assert.equal(viewErr.stdout, "");
  assert.match(viewErr.stderr, /grep does not accept --view raw/);
  assert.match(viewErr.stderr, /--in all/);
  assert.match(viewErr.stderr, /sess read --ref <ref> --view raw/);

  const inErr = await execCliInProc(["--data-dir", dir, "grep", "pi:one", "opIndex", "--in", "raw", "--no-refresh"]);
  assert.equal(inErr.code, 1);
  assert.equal(inErr.stdout, "");
  assert.match(inErr.stderr, /dialogue, tool_calls, tool_results/);
  assert.match(inErr.stderr, /--view raw/);
});
