import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { SessionService } from "../src/service.js";
import { toolPreview } from "../src/tool-preview.js";
import type { RawMessage } from "../src/types.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";

const timestamp = "2026-12-04T12:00:00Z";
function message(
  id: string,
  parentId: string | null,
  role: string,
  content: unknown,
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role, content },
  };
}
function call(command: string) {
  return {
    type: "toolCall",
    id: command,
    name: "bash",
    arguments: { command },
  };
}
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "sess-tools-"));
  const s = new SessionService(
    config({ dataDir: join(dir, "index"), roots: { pi: dir } }),
  );
  async function write(id: string, cwd = "/project") {
    const path = join(dir, `${id}.jsonl`);
    await writeFile(
      path,
      [
        { type: "session", id, version: 3, timestamp, cwd },
        message("u", null, "user", "inspect repository"),
        message("discarded", "u", "assistant", [call("archived_only_token")]),
        message("a", "u", "assistant", [
          call("before"),
          call("cat AGENTS.md"),
          call("after"),
        ]),
        message("r", "a", "toolResult", [
          {
            type: "text",
            text: "schema_output_token\n" + "large output\n".repeat(200),
          },
        ]),
        message("b", "r", "assistant", [call("last")]),
        message("f", "b", "assistant", "finished"),
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    return path;
  }
  await write("one");
  const indexed = await s.index({ sources: ["pi"], embed: false });
  assert.deepEqual(indexed.errors, []);
  t.after(async () => {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { s, write };
}

test("payload search finds literal commands absent from dialogue and discloses scope and missing sources", async (t) => {
  const { s, write } = await fixture(t);
  assert.equal(
    (await s.search({ query: "AGENTS.md", cwd: "/project" })).results!.length,
    0,
  );
  const hit = await s.search({
    query: "AGENTS.md",
    cwd: "/project",
    in: ["tool_calls"],
  });
  assert.equal(hit.results![0]!.sessionId, "pi:one");
  assert.match(hit.text, /literal, case-insensitive/);
  assert.equal(hit.coverage!.scanned, 1);
  assert.equal(hit.coverage!.unavailable, 0);
  const original = await s.read({
    ref: hit.results![0]!.ref,
    view: "raw",
    refresh: false,
  });
  assert.match(original.toolEntries![0]!.text, /AGENTS\.md/);
  assert.equal(
    (
      await s.search({
        query: "archived_only_token",
        cwd: "/project",
        in: ["tool_calls"],
      })
    ).results!.length,
    0,
  );
  assert.equal(
    (
      await s.search({
        query: "archived_only_token",
        cwd: "/project",
        in: ["tool_calls"],
        branches: "all",
      })
    ).results!.length,
    1,
  );
  assert.equal(
    (
      await s.search({
        query: "schema_output_token",
        cwd: "/project",
        in: ["tool_results"],
      })
    ).results!.length,
    1,
  );
  assert.equal(
    (
      await s.search({
        query: "AGENTS.md",
        cwd: "/project",
        in: ["tool_calls"],
        after: Date.parse(timestamp) + 1,
      })
    ).results!.length,
    0,
  );
  await write("two");
  await write("other", "/other");
  const missing = await write("missing");
  await s.index({ sources: ["pi"], embed: false });
  await rm(missing);
  const first = await s.search({
    query: "AGENTS.md",
    cwd: "/project",
    in: ["tool_calls"],
    limit: 1,
  });
  assert.ok(first.nextCursor);
  const rest = await s.search({
    query: "AGENTS.md",
    cwd: "/project",
    in: ["tool_calls"],
    cursor: first.nextCursor,
    limit: 1,
  });
  assert.equal(rest.results!.length, 1);
  assert.notEqual(first.results![0]!.sessionId, rest.results![0]!.sessionId);
  assert.equal(first.coverage!.unavailable + rest.coverage!.unavailable, 1);
  assert.match(
    [...first.warnings!, ...rest.warnings!].join("\n"),
    /pi:missing/,
  );
  assert.ok(
    [...first.results!, ...rest.results!].every(
      (hit) => hit.cwd === "/project",
    ),
  );
  await assert.rejects(
    s.search({
      query: "changed",
      in: ["tool_calls"],
      cursor: first.nextCursor,
    }),
    /Cursor/,
  );
});

test("compact reads show adjacent calls within the same message and preserve exact payload refs", async (t) => {
  const { s } = await fixture(t);
  const found = await s.grep({
    session: "pi:one",
    pattern: "AGENTS.md",
    in: ["tool_calls"],
    refresh: false,
  });
  const page = await s.read({
    ref: found.matches![0]!.ref,
    view: "tools",
    context: 1,
    refresh: false,
  });
  assert.deepEqual(
    page.toolEntries!.map((entry) => entry.text),
    ["bash: before", "bash: cat AGENTS.md", "bash: after"],
  );
  assert.match(page.text, /\[anchor\]/);
  assert.doesNotMatch(
    page.text,
    /archived_only_token|commandActions|large output/,
  );
  const exact = await s.read({
    ref: page.toolEntries![1]!.ref,
    view: "raw",
    refresh: false,
  });
  assert.equal(
    exact.toolEntries![0]!.text,
    JSON.stringify(call("cat AGENTS.md")),
  );
  await assert.rejects(
    s.read({
      ref: found.matches![0]!.ref,
      view: "tools",
      context: 11,
      refresh: false,
    }),
    /context/i,
  );
});

test("payload scanning refreshes changed source branches before filtering calls", async (t) => {
  const { s, write } = await fixture(t);
  const path = await write("one");
  await appendFile(
    path,
    JSON.stringify(
      message("new-active", "u", "assistant", [call("fresh_active_token")]),
    ) + "\n",
  );
  const fresh = await s.search({
    query: "fresh_active_token",
    cwd: "/project",
    in: ["tool_calls"],
  });
  assert.equal(fresh.results!.length, 1);
  const abandoned = await s.search({
    query: "AGENTS.md",
    cwd: "/project",
    in: ["tool_calls"],
  });
  assert.equal(abandoned.results!.length, 0);
});

test("inclusive ranges bound merged blocks and tool expansion; raw pages reconstruct all records", async (t) => {
  const { s } = await fixture(t);
  const hit = await s.grep({
    session: "pi:one",
    pattern: "AGENTS.md",
    in: ["tool_calls"],
    refresh: false,
  });
  const seq = hit.matches![0]!.messageNumber;
  const summary = await s.read({
    session: "pi:one",
    from: seq,
    to: seq,
    refresh: false,
  });
  assert.ok(
    summary.messages!.every((m) => m.firstSeq >= seq && m.lastSeq <= seq),
  );
  const compact = await s.read({
    session: "pi:one",
    from: seq,
    to: seq,
    view: "tools",
    refresh: false,
  });
  assert.equal(compact.toolEntries!.length, 3);
  const byMessage = await s.read({
    ref: summary.messages![0]!.ref,
    view: "tools",
    refresh: false,
  });
  assert.equal(byMessage.toolEntries!.length, 3);
  const all: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await s.read({
      session: "pi:one",
      from: seq,
      to: seq,
      in: ["tool_calls"],
      view: "raw",
      maxChars: 33,
      limit: 2,
      cursor,
      refresh: false,
    });
    all.push(...page.toolEntries!.map((entry) => entry.text));
    assert.ok(
      page.toolEntries!.every(
        (entry) =>
          entry.raw!.end - entry.raw!.offset === entry.text.length &&
          entry.raw!.remainingChars >= 0,
      ),
    );
    assert.ok(page.toolEntries!.every((entry) => entry.messageNumber === seq));
    cursor = page.nextCursor;
    assert.ok(++pages < 30);
    if (cursor)
      await assert.rejects(
        s.read({
          session: "pi:one",
          from: seq,
          to: seq + 1,
          in: ["tool_calls"],
          view: "raw",
          cursor,
          refresh: false,
        }),
        /Cursor/,
      );
  } while (cursor);
  assert.equal(
    all.join(""),
    ["before", "cat AGENTS.md", "after"]
      .map((command) => JSON.stringify(call(command)))
      .join(""),
  );
});

test("compact provider previews retain commands and failure status without duplicated metadata", () => {
  const raw = (text: unknown, part: RawMessage["part"]): RawMessage => ({
    nativeId: "a",
    seq: 1,
    role: "assistant",
    ts: 1,
    part,
    text: JSON.stringify(text),
  });
  const command = toolPreview(
    raw(
      {
        type: "commandExecution",
        command: "rg -n needle src",
        cwd: "/project",
        commandActions: [{ command: "duplicate" }],
        processId: "123",
      },
      "tool_calls",
    ),
  );
  assert.equal(command, "commandExecution cwd=/project: rg -n needle src");
  assert.equal(
    toolPreview(
      raw(
        { type: "tool_use", name: "Read", input: { file_path: "src/main.ts" } },
        "tool_calls",
      ),
    ),
    "Read: src/main.ts",
  );
  assert.equal(
    toolPreview(
      raw(
        { exitCode: 1, aggregatedOutput: "test failed\nsee details" },
        "tool_results",
      ),
    ),
    "exit=1 test failed see details",
  );
});

test("CLI exposes literal payload search, bounded tool ranges and ref context", async (t) => {
  const { s } = await fixture(t);
  const cli = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [
          "--import",
          "tsx",
          resolve("src/cli.ts"),
          "--data-dir",
          s.cfg.dataDir,
          "--json",
          ...args,
        ])
      ).stdout,
    );
  const found = await cli(
    "search",
    "AGENTS.md",
    "--cwd",
    "/project",
    "--source",
    "pi",
    "--in",
    "tool_calls",
  );
  assert.equal(found.coverage.parts[0], "tool_calls");
  const nearby = await cli(
    "read",
    "--ref",
    found.results[0].ref,
    "--view",
    "tools",
    "-C",
    "1",
    "--no-refresh",
  );
  assert.equal(nearby.toolEntries.length, 3);
  const seq = nearby.toolEntries[1].messageNumber.toString();
  const range = await cli(
    "read",
    "pi:one",
    "--from",
    seq,
    "--to",
    seq,
    "--view",
    "tools",
    "--no-refresh",
  );
  assert.equal(range.toolEntries.length, 3);
});
