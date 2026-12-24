import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../src/config.js";
import { SessionService } from "../src/service.js";
import { segmentTranscript } from "../src/segments.js";
import { operationSegments } from "../src/operations.js";
import type { Message, Transcript } from "../src/types.js";

const execute = promisify(execFile);
test("CLI wires exclusions, tool blocks, dialogue filters, metadata refs and structured JSON", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sess-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ embedding: { enabled: false } }),
  );
  const file = join(dir, "original.jsonl");
  writeFileSync(file, "source");
  const original = "needle clean\nneedle second\n" + "证据正文\n".repeat(100);
  const message = (
    seq: number,
    text: string,
    tools: string[] = [],
  ): Message => ({
    nativeId: `m${seq}`,
    seq,
    text,
    tools,
    role: seq === 1 ? "user" : "assistant",
    ts: seq,
    active: true,
    branch: seq === 5 ? "noise" : "main",
    final: seq === 4,
    injected: false,
    locator: `m${seq}`,
  });
  const tr: Transcript = {
    info: {
      source: "pi",
      nativeId: "cli",
      title: "CLI fixture",
      cwd: dir,
      createdAt: 1,
      updatedAt: 5,
      locator: file,
      stamp: "test",
      native: { version: 3, path: file },
    },
    messages: [
      message(1, "create needle"),
      message(2, "", ["bash", "read"]),
      message(3, "", ["bash"]),
      message(4, original),
      message(5, "needle deja"),
    ],
    capabilities: { toolCalls: true, toolResults: true, branches: true },
    calls: [
      {
        name: "bash",
        arguments: { command: "xmind inspect map.xmind" },
        nativeId: "m2/call/0",
        seq: 2,
        ts: 2,
        active: true,
        injected: false,
        branch: "main",
      },
    ],
  };
  const service = new SessionService(config({ dataDir: dir }));
  let reference: string;
  try {
    service.store.put(
      tr,
      [...segmentTranscript(tr), ...(await operationSegments(tr))],
      "",
    );
    reference = service.store.reference("pi:cli", "m1");
  } finally {
    await service.close();
  }
  const cli = async (...args: string[]) =>
    JSON.parse(
      (
        await execute(process.execPath, [
          "--disable-warning=ExperimentalWarning",
          "--import",
          "tsx",
          resolve("src/cli.ts"),
          "--data-dir",
          dir,
          "--json",
          ...args,
        ])
      ).stdout,
    );
  const listed = await cli(
    "list",
    "--cwd",
    dir,
    "--source",
    "pi",
    "--after",
    "1970-01-01T00:00:00.005Z",
    "--before",
    "1970-01-01T00:00:00.005Z",
  );
  assert.equal(listed.sessions[0].sessionId, "pi:cli");
  assert.deepEqual(
    (await cli("list", "--all", "--exclude", "pi:cli")).sessions,
    [],
  );
  await assert.rejects(cli("list", "--limit", "51"), /limit/);
  await assert.rejects(cli("list", "--all", "--cwd", dir), /scope=all or cwd/);
  const search = await cli(
    "search",
    "needle -deja",
    "--all",
    "--not",
    "other",
    "--lexical-only",
  );
  assert.equal(search.results[0].sessionId, "pi:cli");
  assert.deepEqual(search.scope.not, ["other", "deja"]);
  assert.equal(
    (await cli("search", "xmind", "--all", "--lexical-only")).results.length,
    0,
  );
  const operations = await cli(
    "search",
    "xmind",
    "--ops",
    "--all",
    "--lexical-only",
  );
  assert.equal(operations.results[0].sessionId, "pi:cli");
  assert.ok(
    operations.results[0].operations.some((e: any) => e.name === "xmind"),
  );
  const timeline = await cli(
    "read",
    "pi:cli",
    "--from",
    "2",
    "--limit",
    "2",
    "--no-refresh",
  );
  assert.deepEqual(
    timeline.messages.map((m: any) => [m.firstSeq, m.lastSeq]),
    [
      [2, 3],
      [4, 4],
    ],
  );
  assert.equal(timeline.messages[0].toolCount, 3);
  const singleMessage = await cli(
    "read",
    "pi:cli",
    "--message",
    "4",
    "--in",
    "dialogue",
    "--view",
    "raw",
    "--no-refresh",
  );
  assert.equal(singleMessage.raw.text, original);
  const read = (...args: string[]) =>
    cli("read", "pi:cli", "--no-refresh", ...args);
  const range = await read("--message", "2-4");
  assert.deepEqual(range, await read("--from", "2", "--to", "4"));
  assert.deepEqual(range, await read("--around", "3", "-C", "1"));
  assert.match(range.text, /Page: #2–#4/);
  assert.match(range.text, /Expand: sess read --ref r\.[\w-]+ --view raw/);
  assert.deepEqual(await read("--around", "1"), await read("--message", "1-4"));
  const page = await read(
    "--around",
    "4",
    "-C",
    "0",
    "--view",
    "raw",
    "--max-chars",
    "10",
  );
  assert.match(page.text, /Page: #4 · partial/);
  assert.ok(page.nextCursor);
  const find = (...args: string[]) =>
    cli("grep", "pi:cli", "create|deja", "--no-refresh", ...args);
  const hits = await find();
  assert.deepEqual(
    hits.matches.map((hit: { messageNumber: number }) => hit.messageNumber),
    [1, 5],
  );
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
  ] as const)
    await assert.rejects(cli(...args), error);
  const expanded = await cli(
    "read",
    "pi:cli",
    "--from",
    "2",
    "--limit",
    "2",
    "--no-merge-tools",
    "--no-refresh",
  );
  assert.deepEqual(
    expanded.messages.map((m: any) => m.firstSeq),
    [2, 3],
  );
  const user = await cli(
    "read",
    "pi:cli",
    "--text-only",
    "--role",
    "user",
    "--no-refresh",
  );
  assert.deepEqual(
    user.messages.map((m: any) => m.firstSeq),
    [1],
  );
  const grep = await cli(
    "grep",
    "pi:cli",
    "needle",
    "--role",
    "user",
    "--not",
    "deja",
    "--no-refresh",
  );
  assert.equal(grep.matches[0].messageNumber, 1);
  const raw = await cli(
    "read",
    "pi:cli",
    "--from",
    "4",
    "--limit",
    "1",
    "--view",
    "raw",
    "--max-chars",
    "1800",
    "--no-refresh",
  );
  assert.equal(raw.messages[0].text, original);
  assert.equal(raw.messages[0].raw.remainingChars, 0);
  assert.doesNotMatch(raw.text, /preview clipped/);
  const merged = await cli(
    "grep",
    "pi:cli",
    "needle",
    "--role",
    "assistant",
    "--not",
    "deja",
    "--limit",
    "1",
    "--no-refresh",
  );
  assert.deepEqual(merged.matches[0].lines, [1, 2]);
  assert.equal(merged.matches[0].messageNumber, 4);
  const metadata = await cli("info", reference!, "--no-refresh");
  assert.equal(metadata.info.sourceFile, file);
  assert.deepEqual(metadata.info.resume.argv, ["pi", "--session", file]);
});

test("CLI help separates retrieval from maintenance and groups read options by purpose", async () => {
  const help = async (...args: string[]) =>
    (
      await execute(process.execPath, [
        "--import",
        "tsx",
        resolve("src/cli.ts"),
        ...args,
        "--help",
      ])
    ).stdout;
  const root = await help();
  assert.ok(
    root.indexOf("Search & read:") < root.indexOf("Maintenance & integration:"),
  );
  assert.match(root, /Start here:/);
  const read = await help("read");
  for (const heading of [
    "Position",
    "View & content:",
    "Pagination & budget:",
    "Timeline filters & source:",
    "Examples:",
  ])
    assert.ok(read.includes(heading));
  assert.match(read, /--message <n>/);
  assert.match(read, /-n, --limit <n>/);
  assert.doesNotMatch(read, /--(?:count|turn|include) </);
});

test("CLI grep/read parameter consistency: --in aliases, --view rejection on grep, and miss guidance", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sess-cli-in-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ embedding: { enabled: false } }),
  );
  const piFile = join(dir, "one.jsonl");
  const ts = "2026-12-05T10:00:00Z";
  writeFileSync(
    piFile,
    [
      { type: "session", id: "one", version: 3, timestamp: ts, cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: ts,
        message: { role: "user", content: "check opIndex behavior" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: ts,
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call_1",
              name: "bash",
              arguments: { command: "echo CALL_ONLY_TOKEN" },
            },
          ],
        },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: ts,
        message: {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "bash",
          isError: false,
          content: [{ type: "text", text: "RESULT_ONLY_TOKEN opIndex=2" }],
        },
      },
      {
        type: "message",
        id: "f1",
        parentId: "r1",
        timestamp: ts,
        message: { role: "assistant", content: "all verified", stopReason: "stop" },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const service = new SessionService(
    config({ dataDir: dir, roots: { pi: dir } }),
  );
  try {
    const idx = await service.index({ sources: ["pi"], embed: false });
    assert.deepEqual(idx.errors, []);
  } finally {
    await service.close();
  }
  const runText = (...args: string[]) =>
    execute(process.execPath, [
      "--disable-warning=ExperimentalWarning",
      "--import",
      "tsx",
      resolve("src/cli.ts"),
      "--data-dir",
      dir,
      ...args,
    ]);

  // Default grep searches indexed dialogue only and suggests --in all on miss
  const miss = (await runText("grep", "pi:one", "RESULT_ONLY_TOKEN", "--no-refresh")).stdout;
  assert.match(miss, /No matches in indexed dialogue/);
  assert.match(miss, /Search tool payloads too: sess grep pi:one RESULT_ONLY_TOKEN --in all/);

  // --in all expands to dialogue,tool_calls,tool_results
  const allJson = JSON.parse(
    (
      await runText(
        "--json",
        "grep",
        "pi:one",
        "CALL_ONLY_TOKEN|RESULT_ONLY_TOKEN|verified",
        "--in",
        "all",
        "--no-refresh",
      )
    ).stdout,
  );
  assert.deepEqual(
    new Set(allJson.matches.map((m: { part: string }) => m.part)),
    new Set(["dialogue", "tool_calls", "tool_results"]),
  );

  // --in tools works on read and grep
  const toolsJson = JSON.parse(
    (
      await runText(
        "--json",
        "read",
        "pi:one",
        "--from",
        "2",
        "--to",
        "2",
        "--view",
        "tools",
        "--in",
        "tools",
        "--no-refresh",
      )
    ).stdout,
  );
  assert.deepEqual(
    toolsJson.toolEntries.map((e: { part: string }) => e.part),
    ["tool_calls", "tool_results"],
  );

  // grep --view raw fails cleanly on stderr (never stdout) with exact recovery hint
  let viewErr: { stdout: string; stderr: string; code: number } | undefined;
  try {
    await runText("grep", "pi:one", "opIndex", "--view", "raw", "--no-refresh");
  } catch (err: any) {
    viewErr = { stdout: err.stdout, stderr: err.stderr, code: err.code };
  }
  assert.ok(viewErr);
  assert.equal(viewErr.code, 1);
  assert.equal(viewErr.stdout, "");
  assert.match(viewErr.stderr, /grep does not accept --view raw/);
  assert.match(viewErr.stderr, /--in all/);
  assert.match(viewErr.stderr, /sess read --ref <ref> --view raw/);

  // Invalid --in raw reports allowed values/aliases and points to --view raw
  let inErr: { stdout: string; stderr: string; code: number } | undefined;
  try {
    await runText("grep", "pi:one", "opIndex", "--in", "raw", "--no-refresh");
  } catch (err: any) {
    inErr = { stdout: err.stdout, stderr: err.stderr, code: err.code };
  }
  assert.ok(inErr);
  assert.equal(inErr.code, 1);
  assert.equal(inErr.stdout, "");
  assert.match(inErr.stderr, /dialogue, tool_calls, tool_results/);
  assert.match(inErr.stderr, /--view raw/);
});
