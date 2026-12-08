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
  for (const [args, error] of [
    [["read", "pi:cli", "--message", "abc"], /message/],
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
