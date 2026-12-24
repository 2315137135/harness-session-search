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

function splitShellCommand(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
    } else if (ch === "'") {
      inSingle = true;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

test("assistant delivery reports expose reliable same-branch turn tool commands without altering raw text", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sess-turn-tools-"));
  const s = new SessionService(
    config({ dataDir: join(dir, "index"), roots: { pi: dir } }),
  );
  t.after(async () => {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  });
  const longReport =
    "Delivery summary\n\n## Details\n" +
    "verification line\n".repeat(120) +
    "## Done\nAll checked.";
  const piRow = (
    id: string,
    parentId: string | null,
    role: string,
    content: unknown,
    extra: Record<string, unknown> = {},
  ) => ({
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role, content, ...extra },
  });
  // Session 1: active branch with historical gap + clean historical branch + unowned forked branch + no-tool turn
  await writeFile(
    join(dir, "branching.jsonl"),
    [
      { type: "session", id: "branching", version: 3, timestamp, cwd: "/proj" },
      // #1 user (active)
      piRow("u1", null, "user", "build CLI"),
      // #2 historical tool before active tool (branch jump!)
      piRow("h_tool_gap", "u1", "assistant", [call("abandoned_step")]),
      piRow("h_res_gap", "h_tool_gap", "toolResult", "abandoned output", {
        toolCallId: "abandoned_step",
        toolName: "bash",
        isError: false,
      }),
      // #3 active tool 1
      piRow("a1", "u1", "assistant", [call("step_one")]),
      piRow("r1", "a1", "toolResult", "step one ok", {
        toolCallId: "step_one",
        toolName: "bash",
        isError: false,
      }),
      // #4 historical mid-turn fork (no user in its own branch -> unreliable ownership)
      piRow("h_mid_tool", "r1", "assistant", [call("mid_fork_cmd")]),
      piRow("h_mid_res", "h_mid_tool", "toolResult", "mid fork ok", {
        toolCallId: "mid_fork_cmd",
        toolName: "bash",
        isError: false,
      }),
      piRow("h_mid_final", "h_mid_res", "assistant", "mid fork report", {
        stopReason: "stop",
      }),
      // #6 active tool 2 (skips historical #4-#5)
      piRow("a2", "r1", "assistant", [call("step_two")]),
      piRow("r2", "a2", "toolResult", "step two ok", {
        toolCallId: "step_two",
        toolName: "bash",
        isError: false,
      }),
      // #7 active delivery report (long)
      piRow("f1", "r2", "assistant", longReport, { stopReason: "stop" }),
      // #8-#10 clean historical branch with its own user boundary and contiguous seqs
      piRow("h_u", "f1", "user", "historical branch task"),
      piRow("h_a", "h_u", "assistant", [call("hist_cmd")]),
      piRow("h_r", "h_a", "toolResult", "hist ok", {
        toolCallId: "hist_cmd",
        toolName: "bash",
        isError: false,
      }),
      piRow("h_f", "h_r", "assistant", "historical branch report", {
        stopReason: "stop",
      }),
      // #11-#12 active second turn with NO tools
      piRow("u2", "f1", "user", "pure question"),
      piRow("f2", "u2", "assistant", "pure text answer", {
        stopReason: "stop",
      }),
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  // Session 2: orphan assistant messages with no user boundary (unreliable ownership)
  await writeFile(
    join(dir, "orphan.jsonl"),
    [
      { type: "session", id: "orphan", version: 3, timestamp, cwd: "/proj" },
      piRow("oa", null, "assistant", [call("orphan_cmd")]),
      piRow("or", "oa", "toolResult", "orphan ok", {
        toolCallId: "orphan_cmd",
        toolName: "bash",
        isError: false,
      }),
      piRow("of", "or", "assistant", "orphan report", { stopReason: "stop" }),
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const indexed = await s.index({ sources: ["pi"], embed: false });
  assert.deepEqual(indexed.errors, []);

  // 1. Active delivery report (#7): raw text stays verbatim, Tools points to active-only range #3..#6
  const rawReport = await s.read({
    session: "pi:branching",
    message: 7,
    view: "raw",
    refresh: false,
  });
  assert.equal(rawReport.raw!.text, longReport);
  assert.ok(rawReport.toolRead);
  assert.equal(rawReport.toolRead!.from, 3);
  assert.equal(rawReport.toolRead!.through, 6);
  assert.equal(
    rawReport.toolRead!.command,
    "sess read pi:branching --from 3 --to 6 --view tools --in tool_calls,tool_results",
  );
  assert.match(
    rawReport.text,
    /Tools: sess read pi:branching --from 3 --to 6 --view tools --in tool_calls,tool_results/,
  );

  // Default clipped preview also exposes Tools:
  const previewReport = await s.read({
    session: "pi:branching",
    message: 7,
    maxChars: 300,
    refresh: false,
  });
  assert.equal(previewReport.toolRead!.command, rawReport.toolRead!.command);
  assert.match(previewReport.text, /Tools: sess read pi:branching --from 3 --to 6/);

  // Executing that Tools range on active branch returns only step_one and step_two, excluding historical #4/#5
  const activeTools = await s.read({
    session: "pi:branching",
    from: 3,
    to: 6,
    view: "tools",
    in: ["tool_calls", "tool_results"],
    refresh: false,
  });
  assert.match(activeTools.text, /step_one/);
  assert.match(activeTools.text, /step_two/);
  assert.doesNotMatch(activeTools.text, /abandoned_step|mid_fork_cmd/);

  // 2. No-tool turn (#12) has NO Tools entry
  const noTools = await s.read({
    session: "pi:branching",
    message: 12,
    view: "raw",
    refresh: false,
  });
  assert.equal(noTools.toolRead, undefined);
  assert.doesNotMatch(noTools.text, /Tools:/);

  // 3. Clean historical branch report (#10) exposes --branches all command
  const histClean = await s.read({
    session: "pi:branching",
    message: 10,
    view: "raw",
    refresh: false,
  });
  assert.ok(histClean.toolRead);
  assert.equal(
    histClean.toolRead!.command,
    "sess read pi:branching --from 9 --to 9 --view tools --in tool_calls,tool_results --branches all",
  );
  const histTools = await s.read({
    session: "pi:branching",
    from: 9,
    to: 9,
    view: "tools",
    in: ["tool_calls", "tool_results"],
    branches: "all",
    refresh: false,
  });
  assert.match(histTools.text, /hist_cmd/);

  // 4. Mid-turn forked historical branch (#5) has no reliable turn boundary -> no Tools entry
  const histMid = await s.read({
    session: "pi:branching",
    message: 5,
    view: "raw",
    refresh: false,
  });
  assert.equal(histMid.toolRead, undefined);
  assert.doesNotMatch(histMid.text, /Tools:/);

  // 5. Orphan session without user boundary -> no Tools entry
  const orphan = await s.read({
    session: "pi:orphan",
    message: 2,
    view: "raw",
    refresh: false,
  });
  assert.equal(orphan.toolRead, undefined);
  assert.doesNotMatch(orphan.text, /Tools:/);

  // 6. Timeline with --tail skips merged tool blocks, so #7 gets Tools:; range #1..#7 already shows tool block, so no duplicate Tools: on #7
  const tailRead = await s.read({
    session: "pi:branching",
    tail: 3,
    refresh: false,
  });
  const tailDelivery = tailRead.messages!.find((m) => m.firstSeq === 7);
  assert.ok(tailDelivery?.toolRead);
  const fullTurn = await s.read({
    session: "pi:branching",
    from: 1,
    to: 7,
    refresh: false,
  });
  const fullDelivery = fullTurn.messages!.find((m) => m.firstSeq === 7);
  assert.equal(fullDelivery?.toolRead, undefined);
});

test("paired tool summaries match out-of-order parallel calls by ID, avoid blind pairing, distinguish status from output text, and keep long tails", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sess-paired-tools-"));
  const s = new SessionService(
    config({ dataDir: join(dir, "index"), roots: { pi: dir } }),
  );
  t.after(async () => {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  });
  const piRow = (
    id: string,
    parentId: string | null,
    role: string,
    content: unknown,
    extra: Record<string, unknown> = {},
  ) => ({
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role, content, ...extra },
  });
  const longFailureOutput =
    "== 1. setup ==\n" +
    "boilerplate line\n".repeat(40) +
    "SyntaxError: Unexpected end of JSON input\nCommand exited with code 1";
  const longOkWithDomainError =
    "== 1. setup ==\n" +
    "boilerplate line\n".repeat(40) +
    '== 4. atomic failure check ==\n退出码：2\n{"ok":false,"error":{"code":"invalid_reference","opIndex":2}}\nALL_CHECKS_PASSED';
  await writeFile(
    join(dir, "parallel.jsonl"),
    [
      { type: "session", id: "parallel", version: 3, timestamp, cwd: "/proj" },
      piRow("u1", null, "user", "run checks"),
      // #2: parallel calls WITH ids, results arrive OUT OF ORDER (c2 before c1)
      piRow("a_par", "u1", "assistant", [
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "echo first_job" } },
        { type: "toolCall", id: "c2", name: "bash", arguments: { command: "echo second_job" } },
      ]),
      piRow("r_par_2", "a_par", "toolResult", "OUTPUT_FOR_SECOND", {
        toolCallId: "c2",
        toolName: "bash",
        isError: false,
      }),
      piRow("r_par_1", "r_par_2", "toolResult", "OUTPUT_FOR_FIRST", {
        toolCallId: "c1",
        toolName: "bash",
        isError: false,
      }),
      // #3: parallel calls WITHOUT ids -> must NOT blindly pair by adjacency
      piRow("a_noid", "r_par_1", "assistant", [
        { type: "toolCall", name: "bash", arguments: { command: "echo noid_one" } },
        { type: "toolCall", name: "bash", arguments: { command: "echo noid_two" } },
      ]),
      piRow("r_noid_1", "a_noid", "toolResult", "NOID_RES_A", {
        toolName: "bash",
        isError: false,
      }),
      piRow("r_noid_2", "r_noid_1", "toolResult", "NOID_RES_B", {
        toolName: "bash",
        isError: false,
      }),
      // #4: failed bash run with long output
      piRow("a_fail", "r_noid_2", "assistant", [
        { type: "toolCall", id: "c_fail", name: "bash", arguments: { command: "run_demo_v1" } },
      ]),
      piRow("r_fail", "a_fail", "toolResult", longFailureOutput, {
        toolCallId: "c_fail",
        toolName: "bash",
        isError: true,
      }),
      // #5: succeeded bash run whose domain output contains "error" / "退出码：2"
      piRow("a_ok", "r_fail", "assistant", [
        { type: "toolCall", id: "c_ok", name: "bash", arguments: { command: "run_demo_v2" } },
      ]),
      piRow("r_ok", "a_ok", "toolResult", longOkWithDomainError, {
        toolCallId: "c_ok",
        toolName: "bash",
        isError: false,
      }),
      // #6: delivery report
      piRow("f", "r_ok", "assistant", "Checks finished.", { stopReason: "stop" }),
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  assert.deepEqual((await s.index({ sources: ["pi"], embed: false })).errors, []);

  // Out-of-order parallel calls are paired accurately by callId with batch markers [1/2], [2/2]
  const parallel = await s.read({
    session: "pi:parallel",
    from: 2,
    to: 2,
    view: "tools",
    in: ["tool_calls", "tool_results"],
    refresh: false,
  });
  assert.match(parallel.text, /#2 \[1\/2\] bash \[ok\]/);
  assert.match(parallel.text, /#2 \[2\/2\] bash \[ok\]/);
  const firstCallIdx = parallel.text.indexOf("echo first_job");
  const firstResIdx = parallel.text.indexOf("OUTPUT_FOR_FIRST");
  const secondCallIdx = parallel.text.indexOf("echo second_job");
  const secondResIdx = parallel.text.indexOf("OUTPUT_FOR_SECOND");
  assert.ok(firstCallIdx < firstResIdx && firstResIdx < secondCallIdx && secondCallIdx < secondResIdx);
  const c1Entry = parallel.toolEntries!.find((e) => e.callId === "c1" && e.part === "tool_calls");
  const r1Entry = parallel.toolEntries!.find((e) => e.callId === "c1" && e.part === "tool_results");
  assert.equal(c1Entry?.pairedRef, r1Entry?.ref);

  // Parallel calls without IDs are NOT blindly paired
  const noId = await s.read({
    session: "pi:parallel",
    from: 3,
    to: 3,
    view: "tools",
    in: ["tool_calls", "tool_results"],
    refresh: false,
  });
  assert.ok(noId.toolEntries!.every((e) => e.pairedRef === undefined));
  assert.match(noId.text, /#3 \[1\/2\] assistant \[tool_calls\]/);
  assert.match(noId.text, /#3 \[2\/2\] assistant \[tool_calls\]/);

  // Status distinguishes tool exit failure vs domain error text inside an ok run, and keeps long tails
  const statusCheck = await s.read({
    session: "pi:parallel",
    from: 4,
    to: 5,
    view: "tools",
    in: ["tool_calls", "tool_results"],
    refresh: false,
  });
  assert.match(statusCheck.text, /#4 bash \[error · exit=1\]/);
  assert.match(statusCheck.text, /SyntaxError: Unexpected end of JSON input/);
  assert.match(statusCheck.text, /#5 bash \[ok\]/);
  assert.match(statusCheck.text, /ALL_CHECKS_PASSED/);

  // Expanding individual result ref in --view raw returns exact verbatim text across pages
  const failResultEntry = statusCheck.toolEntries!.find(
    (e) => e.messageNumber === 4 && e.part === "tool_results",
  )!;
  let rebuilt = "";
  let cursor: string | undefined;
  do {
    const page = await s.read({
      ref: failResultEntry.ref,
      view: "raw",
      maxChars: 180,
      cursor,
      refresh: false,
    });
    rebuilt += page.toolEntries![0]!.text;
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(rebuilt, longFailureOutput);

  // CLI end-to-end: copyable Tools:, Next page:, and cursor mismatch recovery Restart without cursor:
  const runCli = (args: string[]) =>
    promisify(execFile)(process.execPath, [
      "--disable-warning=ExperimentalWarning",
      "--import",
      "tsx",
      resolve("src/cli.ts"),
      "--data-dir",
      s.cfg.dataDir,
      ...args,
    ]);
  const reportText = (
    await runCli(["read", "pi:parallel", "--message", "6", "--view", "raw", "--no-refresh"])
  ).stdout;
  const toolsCmd = /^Tools:\s+(.+)$/m.exec(reportText)?.[1];
  assert.ok(toolsCmd);
  const toolsArgs = splitShellCommand(toolsCmd).slice(1);
  const page1 = (await runCli([...toolsArgs, "--limit", "1", "--no-refresh"])).stdout;
  assert.match(page1, /Page: #2 · more/);
  const nextCmd = /^Next page:\s+(.+)$/m.exec(page1)?.[1];
  assert.ok(nextCmd);
  const nextCursor = /--cursor\s+(\S+)/.exec(nextCmd)?.[1];
  assert.ok(nextCursor);

  // Changing range while keeping old cursor is rejected and provides a copyable restart command on stderr
  let mismatchError: { stdout: string; stderr: string; code: number } | undefined;
  try {
    await runCli([
      "read",
      "pi:parallel",
      "--from",
      "4",
      "--to",
      "5",
      "--view",
      "tools",
      "--in",
      "tools",
      "--cursor",
      nextCursor,
      "--no-refresh",
    ]);
  } catch (err: any) {
    mismatchError = { stdout: err.stdout, stderr: err.stderr, code: err.code };
  }
  assert.ok(mismatchError);
  assert.equal(mismatchError.code, 1);
  assert.equal(mismatchError.stdout, "");
  assert.match(mismatchError.stderr, /Cursor does not match tool timeline/);
  assert.match(mismatchError.stderr, /drop --cursor/);
  const restartCmd = /^Restart without cursor:\s+(.+)$/m.exec(mismatchError.stderr)?.[1];
  assert.ok(restartCmd);
  assert.doesNotMatch(restartCmd, /--cursor/);
  const restartArgs = splitShellCommand(restartCmd).slice(1);
  // strip duplicate --data-dir injected by runCli if present
  const cleanedRestartArgs = restartArgs[0] === "--data-dir" ? restartArgs.slice(2) : restartArgs;
  const restarted = (await runCli(cleanedRestartArgs)).stdout;
  assert.match(restarted, /#4 bash \[error · exit=1\]/);
  assert.match(restarted, /#5 bash \[ok\]/);
});

test("tool reads support --last, --tool, --errors-only, progress totals, and grep supports --from/--to/--message", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sess-tool-filters-"));
  const s = new SessionService(
    config({ dataDir: join(dir, "index"), roots: { pi: dir } }),
  );
  t.after(async () => {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  });
  const piRow = (
    id: string,
    parentId: string | null,
    role: string,
    content: unknown,
    extra: Record<string, unknown> = {},
  ) => ({
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role, content, ...extra },
  });
  await writeFile(
    join(dir, "workflow.jsonl"),
    [
      { type: "session", id: "workflow", version: 3, timestamp, cwd: "/proj" },
      // #1 user turn 1
      piRow("u1", null, "user", "implement feature"),
      // #2 read
      piRow("a1", "u1", "assistant", [
        { type: "toolCall", id: "t1", name: "read", arguments: { path: "src/a.ts" } },
      ]),
      piRow("r1", "a1", "toolResult", "SHARED_TOKEN file contents", {
        toolCallId: "t1",
        toolName: "read",
        isError: false,
      }),
      // #3 edit
      piRow("a2", "r1", "assistant", [
        { type: "toolCall", id: "t2", name: "edit", arguments: { path: "src/a.ts" } },
      ]),
      piRow("r2", "a2", "toolResult", "Successfully replaced 1 block", {
        toolCallId: "t2",
        toolName: "edit",
        isError: false,
      }),
      // #4 bash failure
      piRow("a3", "r2", "assistant", [
        { type: "toolCall", id: "t3", name: "bash", arguments: { command: "npm test # first" } },
      ]),
      piRow("r3", "a3", "toolResult", "SHARED_TOKEN failed\nCommand exited with code 1", {
        toolCallId: "t3",
        toolName: "bash",
        isError: true,
      }),
      // #5 bash success
      piRow("a4", "r3", "assistant", [
        { type: "toolCall", id: "t4", name: "bash", arguments: { command: "npm test # second" } },
      ]),
      piRow("r4", "a4", "toolResult", "SHARED_TOKEN all green", {
        toolCallId: "t4",
        toolName: "bash",
        isError: false,
      }),
      // #6 delivery report 1
      piRow("f1", "r4", "assistant", "Turn 1 done with SHARED_TOKEN.", { stopReason: "stop" }),
      // #7 user turn 2
      piRow("u2", "f1", "user", "later question with SHARED_TOKEN"),
      // #8 assistant turn 2
      piRow("f2", "u2", "assistant", "Turn 2 answer with SHARED_TOKEN", { stopReason: "stop" }),
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  assert.deepEqual((await s.index({ sources: ["pi"], embed: false })).errors, []);

  // 1. Delivery report #6 shows Turn tools summary + Tools command and structured counts
  const report = await s.read({
    session: "pi:workflow",
    message: 6,
    view: "raw",
    refresh: false,
  });
  assert.equal(report.toolRead?.toolCount, 4);
  assert.deepEqual({ ...report.toolRead?.tools }, { bash: 2, edit: 1, read: 1 });
  assert.match(report.text, /Turn tools: 4 calls \(bash×2, edit×1, read×1\)/);
  assert.match(
    report.text,
    /Tools: sess read pi:workflow --from 2 --to 5 --view tools --in tool_calls,tool_results/,
  );

  // 2. --last 2 takes the last 2 pairs (#4 and #5) in chronological order and notes progress
  const lastTwo = await s.read({
    session: "pi:workflow",
    from: 2,
    to: 5,
    view: "tools",
    in: ["tools"],
    last: 2,
    refresh: false,
  });
  assert.match(lastTwo.text, /Page: #4–#5; may have gaps \(last 2\/4\)/);
  assert.ok(lastTwo.text.indexOf("#4 bash [error · exit=1]") < lastTwo.text.indexOf("#5 bash [ok]"));
  assert.doesNotMatch(lastTwo.text, /src\/a\.ts/);

  // 3. --tool bash filters to only bash pairs
  const bashOnly = await s.read({
    session: "pi:workflow",
    from: 2,
    to: 5,
    view: "tools",
    in: ["tools"],
    tool: ["BASH"],
    refresh: false,
  });
  assert.deepEqual(
    bashOnly.toolEntries!.map((e) => [e.messageNumber, e.part]),
    [
      [4, "tool_calls"],
      [4, "tool_results"],
      [5, "tool_calls"],
      [5, "tool_results"],
    ],
  );

  // 4. --errors-only returns only #4 failed pair; requires tool_results
  const errOnly = await s.read({
    session: "pi:workflow",
    from: 2,
    to: 5,
    view: "tools",
    in: ["tools"],
    errorsOnly: true,
    refresh: false,
  });
  assert.deepEqual(
    errOnly.toolEntries!.map((e) => [e.messageNumber, e.part]),
    [
      [4, "tool_calls"],
      [4, "tool_results"],
    ],
  );
  await assert.rejects(
    s.read({
      session: "pi:workflow",
      from: 2,
      to: 5,
      view: "tools",
      in: ["tool_calls"],
      errorsOnly: true,
      refresh: false,
    }),
    /errorsOnly requires tool_results/,
  );

  // 5. Paginated progress shows (1-2/4) on page 1 and rejects mismatched --tool on cursor
  const paged = await s.read({
    session: "pi:workflow",
    from: 2,
    to: 5,
    view: "tools",
    in: ["tools"],
    limit: 2,
    refresh: false,
  });
  assert.match(paged.text, /Page: #2–#3; may have gaps · more \(1-2\/4\)/);
  assert.ok(paged.nextCursor);
  await assert.rejects(
    s.read({
      session: "pi:workflow",
      from: 2,
      to: 5,
      view: "tools",
      in: ["tools"],
      tool: ["bash"],
      cursor: paged.nextCursor,
      refresh: false,
    }),
    /Cursor does not match tool timeline/,
  );

  // 6. grep --from/--to restricts dialogue and tool payload scans and preserves range in miss hint
  const grepToolsRange = await s.grep({
    session: "pi:workflow",
    pattern: "SHARED_TOKEN",
    from: 4,
    to: 5,
    in: ["tools"],
    refresh: false,
  });
  assert.match(grepToolsRange.text, /\(#4–#5\)/);
  assert.deepEqual(
    grepToolsRange.matches!.map((m) => m.messageNumber),
    [4, 5],
  );
  const grepDialogueRange = await s.grep({
    session: "pi:workflow",
    pattern: "SHARED_TOKEN",
    from: 6,
    to: 6,
    refresh: false,
  });
  assert.deepEqual(
    grepDialogueRange.matches!.map((m) => m.messageNumber),
    [6],
  );
  const grepMiss = await s.grep({
    session: "pi:workflow",
    pattern: "all green",
    from: 2,
    to: 5,
    refresh: false,
  });
  assert.match(
    grepMiss.text,
    /Search tool payloads too: sess grep pi:workflow 'all green' --from 2 --to 5 --in all/,
  );

  // Changing grep range with existing cursor fails cleanly
  const grepPage1 = await s.grep({
    session: "pi:workflow",
    pattern: "SHARED_TOKEN",
    from: 2,
    to: 5,
    in: ["tools"],
    limit: 1,
    refresh: false,
  });
  assert.ok(grepPage1.nextCursor);
  await assert.rejects(
    s.grep({
      session: "pi:workflow",
      pattern: "SHARED_TOKEN",
      from: 2,
      to: 6,
      in: ["tools"],
      limit: 1,
      cursor: grepPage1.nextCursor,
      refresh: false,
    }),
    /Cursor does not match search/,
  );

  // 7. CLI wiring for --last, --tool, --errors-only, and grep --message / --from / --to
  const runCli = (...args: string[]) =>
    promisify(execFile)(process.execPath, [
      "--disable-warning=ExperimentalWarning",
      "--import",
      "tsx",
      resolve("src/cli.ts"),
      "--data-dir",
      s.cfg.dataDir,
      ...args,
    ]);
  const cliLast = (
    await runCli(
      "read",
      "pi:workflow",
      "--from",
      "2",
      "--to",
      "5",
      "--view",
      "tools",
      "--in",
      "tools",
      "--tool",
      "bash,edit",
      "--last",
      "2",
      "--no-refresh",
    )
  ).stdout;
  assert.match(cliLast, /\(last 2\/3\)/);
  assert.match(cliLast, /#4 bash \[error · exit=1\]/);
  assert.match(cliLast, /#5 bash \[ok\]/);
  const cliErr = (
    await runCli(
      "read",
      "pi:workflow",
      "--from",
      "2",
      "--to",
      "5",
      "--view",
      "tools",
      "--in",
      "tools",
      "--errors-only",
      "--no-refresh",
    )
  ).stdout;
  assert.match(cliErr, /#4 bash \[error · exit=1\]/);
  assert.doesNotMatch(cliErr, /#5 bash/);
  const cliGrepMsg = JSON.parse(
    (
      await runCli(
        "--json",
        "grep",
        "pi:workflow",
        "SHARED_TOKEN",
        "--message",
        "4-5",
        "--in",
        "tools",
        "--no-refresh",
      )
    ).stdout,
  );
  assert.deepEqual(
    cliGrepMsg.matches.map((m: { messageNumber: number }) => m.messageNumber),
    [4, 5],
  );
});
