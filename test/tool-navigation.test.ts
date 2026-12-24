import assert from "node:assert/strict";
import { appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { toolPreview } from "../src/tool-preview.js";
import type { RawMessage } from "../src/types.js";
import {
  cliJson,
  cliText,
  DEFAULT_PI_TS,
  drainRaw,
  execCliInProc,
  piBashCall,
  piHeader,
  piRow,
  piToolTurn,
  useService,
  useTempDir,
  writePiSession,
} from "./helpers.js";

function splitShellCommand(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  for (const ch of command) {
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
    } else if (ch === "'") inSingle = true;
    else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else current += ch;
  }
  if (current) args.push(current);
  return args;
}

async function piFixture(t: test.TestContext) {
  const dir = useTempDir(t, "sess-tools-");
  const { service: s } = useService(t, {
    dataDir: join(dir, "index"),
    roots: { pi: dir },
  });
  const write = (id: string, cwd = "/project") =>
    writePiSession(dir, `${id}.jsonl`, [
      piHeader(id, 3, cwd),
      piRow("u", null, "user", "inspect repository"),
      piRow("discarded", "u", "assistant", [piBashCall("archived_only_token")]),
      piRow("a", "u", "assistant", [
        piBashCall("before"),
        piBashCall("cat AGENTS.md"),
        piBashCall("after"),
      ]),
      piRow("r", "a", "toolResult", [
        { type: "text", text: `schema_output_token\n${"large output\n".repeat(200)}` },
      ]),
      piRow("b", "r", "assistant", [piBashCall("last")]),
      piRow("f", "b", "assistant", "finished"),
    ]);
  await write("one");
  assert.deepEqual((await s.index({ sources: ["pi"], embed: false })).errors, []);
  return { dir, s, write };
}

test("payload search finds literal commands absent from dialogue and discloses scope and missing sources", async (t) => {
  const { s, write } = await piFixture(t);
  assert.equal((await s.search({ query: "AGENTS.md", cwd: "/project" })).results!.length, 0);
  const hit = await s.search({ query: "AGENTS.md", cwd: "/project", in: ["tool_calls"] });
  assert.equal(hit.results![0]!.sessionId, "pi:one");
  assert.match(hit.text, /literal, case-insensitive/);
  assert.equal(hit.coverage!.scanned, 1);
  assert.equal(hit.coverage!.unavailable, 0);
  const original = await s.read({ ref: hit.results![0]!.ref, view: "raw", refresh: false });
  assert.match(original.toolEntries![0]!.text, /AGENTS\.md/);

  for (const [opts, expected] of [
    [{ query: "archived_only_token", in: ["tool_calls"] as const }, 0],
    [{ query: "archived_only_token", in: ["tool_calls"] as const, branches: "all" as const }, 1],
    [{ query: "schema_output_token", in: ["tool_results"] as const }, 1],
    [{ query: "AGENTS.md", in: ["tool_calls"] as const, after: Date.parse(DEFAULT_PI_TS) + 1 }, 0],
  ] as const) {
    assert.equal(
      (await s.search({ cwd: "/project", ...opts, in: [...opts.in] })).results!.length,
      expected,
    );
  }

  await write("two");
  await write("other", "/other");
  const missing = await write("missing");
  await s.index({ sources: ["pi"], embed: false });
  await rm(missing);
  const first = await s.search({ query: "AGENTS.md", cwd: "/project", in: ["tool_calls"], limit: 1 });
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
  assert.match([...first.warnings!, ...rest.warnings!].join("\n"), /pi:missing/);
  assert.ok([...first.results!, ...rest.results!].every((h) => h.cwd === "/project"));
  await assert.rejects(
    s.search({ query: "changed", in: ["tool_calls"], cursor: first.nextCursor }),
    /Cursor/,
  );
});

test("compact reads show adjacent calls within the same message and preserve exact payload refs", async (t) => {
  const { s } = await piFixture(t);
  const found = await s.grep({ session: "pi:one", pattern: "AGENTS.md", in: ["tool_calls"], refresh: false });
  const page = await s.read({ ref: found.matches![0]!.ref, view: "tools", context: 1, refresh: false });
  assert.deepEqual(
    page.toolEntries!.map((e) => e.text),
    ["bash: before", "bash: cat AGENTS.md", "bash: after"],
  );
  assert.match(page.text, /\[anchor\]/);
  assert.doesNotMatch(page.text, /archived_only_token|commandActions|large output/);
  const exact = await s.read({ ref: page.toolEntries![1]!.ref, view: "raw", refresh: false });
  assert.equal(exact.toolEntries![0]!.text, JSON.stringify(piBashCall("cat AGENTS.md")));
  await assert.rejects(
    s.read({ ref: found.matches![0]!.ref, view: "tools", context: 11, refresh: false }),
    /context/i,
  );
});

test("payload scanning refreshes changed source branches before filtering calls", async (t) => {
  const { s, write } = await piFixture(t);
  const path = await write("one");
  await appendFile(
    path,
    `${JSON.stringify(piRow("new-active", "u", "assistant", [piBashCall("fresh_active_token")]))}\n`,
  );
  assert.equal(
    (await s.search({ query: "fresh_active_token", cwd: "/project", in: ["tool_calls"] })).results!.length,
    1,
  );
  assert.equal(
    (await s.search({ query: "AGENTS.md", cwd: "/project", in: ["tool_calls"] })).results!.length,
    0,
  );
});

test("inclusive ranges bound merged blocks and tool expansion; raw pages reconstruct all records", async (t) => {
  const { s } = await piFixture(t);
  const seq = (await s.grep({ session: "pi:one", pattern: "AGENTS.md", in: ["tool_calls"], refresh: false }))
    .matches![0]!.messageNumber;
  const summary = await s.read({ session: "pi:one", from: seq, to: seq, refresh: false });
  assert.ok(summary.messages!.every((m) => m.firstSeq >= seq && m.lastSeq <= seq));
  assert.equal((await s.read({ session: "pi:one", from: seq, to: seq, view: "tools", refresh: false })).toolEntries!.length, 3);
  assert.equal((await s.read({ ref: summary.messages![0]!.ref, view: "tools", refresh: false })).toolEntries!.length, 3);

  const rebuilt = await drainRaw(
    s,
    { session: "pi:one", from: seq, to: seq, in: ["tool_calls"], maxChars: 33, limit: 2, refresh: false },
    async (page) => {
      assert.ok(
        page.toolEntries!.every(
          (e) => e.raw!.end - e.raw!.offset === e.text.length && e.raw!.remainingChars >= 0 && e.messageNumber === seq,
        ),
      );
      if (page.nextCursor)
        await assert.rejects(
          s.read({ session: "pi:one", from: seq, to: seq + 1, in: ["tool_calls"], view: "raw", cursor: page.nextCursor, refresh: false }),
          /Cursor/,
        );
    },
  );
  assert.equal(
    rebuilt,
    ["before", "cat AGENTS.md", "after"].map((c) => JSON.stringify(piBashCall(c))).join(""),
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
  for (const [payload, part, expected] of [
    [
      { type: "commandExecution", command: "rg -n needle src", cwd: "/project", commandActions: [{ command: "duplicate" }], processId: "123" },
      "tool_calls",
      "commandExecution cwd=/project: rg -n needle src",
    ],
    [{ type: "tool_use", name: "Read", input: { file_path: "src/main.ts" } }, "tool_calls", "Read: src/main.ts"],
    [{ exitCode: 1, aggregatedOutput: "test failed\nsee details" }, "tool_results", "exit=1 test failed see details"],
  ] as const) {
    assert.equal(toolPreview(raw(payload, part)), expected);
  }
});

test("CLI exposes literal payload search, bounded tool ranges and ref context", async (t) => {
  const { s } = await piFixture(t);
  const cli = (...args: string[]) => cliJson(s.cfg.dataDir, args);
  const found = await cli("search", "AGENTS.md", "--cwd", "/project", "--source", "pi", "--in", "tool_calls");
  assert.equal(found.coverage.parts[0], "tool_calls");
  const nearby = await cli("read", "--ref", found.results[0].ref, "--view", "tools", "-C", "1", "--no-refresh");
  assert.equal(nearby.toolEntries.length, 3);
  const seq = String(nearby.toolEntries[1].messageNumber);
  assert.equal((await cli("read", "pi:one", "--from", seq, "--to", seq, "--view", "tools", "--no-refresh")).toolEntries.length, 3);
});

test("assistant delivery reports expose reliable same-branch turn tool commands without altering raw text", async (t) => {
  const dir = useTempDir(t, "sess-turn-tools-");
  const { service: s } = useService(t, { dataDir: join(dir, "index"), roots: { pi: dir } });
  const longReport = `Delivery summary\n\n## Details\n${"verification line\n".repeat(120)}## Done\nAll checked.`;
  await writePiSession(dir, "branching.jsonl", [
    piHeader("branching", 3, "/proj"),
    piRow("u1", null, "user", "build CLI"),
    ...piToolTurn({ id: "h_gap", resId: "h_gap_r", parentId: "u1", command: "abandoned_step", result: "abandoned output" }),
    ...piToolTurn({ id: "a1", resId: "r1", parentId: "u1", command: "step_one", result: "step one ok" }),
    ...piToolTurn({ id: "h_mid", resId: "h_mid_r", parentId: "r1", command: "mid_fork_cmd", result: "mid fork ok" }),
    piRow("h_mid_f", "h_mid_r", "assistant", "mid fork report", { stopReason: "stop" }),
    ...piToolTurn({ id: "a2", resId: "r2", parentId: "r1", command: "step_two", result: "step two ok" }),
    piRow("f1", "r2", "assistant", longReport, { stopReason: "stop" }),
    piRow("h_u", "f1", "user", "historical branch task"),
    ...piToolTurn({ id: "h_a", resId: "h_r", parentId: "h_u", command: "hist_cmd", result: "hist ok" }),
    piRow("h_f", "h_r", "assistant", "historical branch report", { stopReason: "stop" }),
    piRow("u2", "f1", "user", "pure question"),
    piRow("f2", "u2", "assistant", "pure text answer", { stopReason: "stop" }),
  ]);
  await writePiSession(dir, "orphan.jsonl", [
    piHeader("orphan", 3, "/proj"),
    ...piToolTurn({ id: "oa", resId: "or", parentId: null, command: "orphan_cmd", result: "orphan ok" }),
    piRow("of", "or", "assistant", "orphan report", { stopReason: "stop" }),
  ]);
  assert.deepEqual((await s.index({ sources: ["pi"], embed: false })).errors, []);

  // 1. Active delivery report (#7): raw text stays verbatim, Tools points to active-only range #3..#6
  const rawReport = await s.read({ session: "pi:branching", message: 7, view: "raw", refresh: false });
  assert.equal(rawReport.raw!.text, longReport);
  assert.equal(rawReport.toolRead!.from, 3);
  assert.equal(rawReport.toolRead!.through, 6);
  const expectedCmd = "sess read pi:branching --from 3 --to 6 --view tools --in tool_calls,tool_results";
  assert.equal(rawReport.toolRead!.command, expectedCmd);
  assert.ok(rawReport.text.includes(`Tools: ${expectedCmd}`));

  const previewReport = await s.read({ session: "pi:branching", message: 7, maxChars: 300, refresh: false });
  assert.equal(previewReport.toolRead!.command, expectedCmd);
  assert.match(previewReport.text, /Tools: sess read pi:branching --from 3 --to 6/);

  const activeTools = await s.read({ session: "pi:branching", from: 3, to: 6, view: "tools", in: ["tool_calls", "tool_results"], refresh: false });
  assert.match(activeTools.text, /step_one/);
  assert.match(activeTools.text, /step_two/);
  assert.doesNotMatch(activeTools.text, /abandoned_step|mid_fork_cmd/);

  // 2-5. Clean historical branch gets --branches all; no-tool, mid-fork, and orphan turns have no Tools:
  const histClean = await s.read({ session: "pi:branching", message: 10, view: "raw", refresh: false });
  assert.equal(
    histClean.toolRead!.command,
    "sess read pi:branching --from 9 --to 9 --view tools --in tool_calls,tool_results --branches all",
  );
  assert.match(
    (await s.read({ session: "pi:branching", from: 9, to: 9, view: "tools", in: ["tool_calls", "tool_results"], branches: "all", refresh: false })).text,
    /hist_cmd/,
  );
  for (const [session, message] of [["pi:branching", 12], ["pi:branching", 5], ["pi:orphan", 2]] as const) {
    const res = await s.read({ session, message, view: "raw", refresh: false });
    assert.equal(res.toolRead, undefined);
    assert.doesNotMatch(res.text, /Tools:/);
  }

  // 6. --tail skips merged tool blocks so #7 gets Tools:; full turn #1..#7 already shows tool block
  const tailRead = await s.read({ session: "pi:branching", tail: 3, refresh: false });
  assert.ok(tailRead.messages!.find((m) => m.firstSeq === 7)?.toolRead);
  const fullTurn = await s.read({ session: "pi:branching", from: 1, to: 7, refresh: false });
  assert.equal(fullTurn.messages!.find((m) => m.firstSeq === 7)?.toolRead, undefined);
});

test("paired tool summaries match out-of-order parallel calls by ID, avoid blind pairing, distinguish status from output text, and keep long tails", async (t) => {
  const dir = useTempDir(t, "sess-paired-tools-");
  const { service: s } = useService(t, { dataDir: join(dir, "index"), roots: { pi: dir } });
  const longFailureOutput = `== 1. setup ==\n${"boilerplate line\n".repeat(40)}SyntaxError: Unexpected end of JSON input\nCommand exited with code 1`;
  const longOkWithDomainError = `== 1. setup ==\n${"boilerplate line\n".repeat(40)}== 4. atomic failure check ==\n退出码：2\n{"ok":false,"error":{"code":"invalid_reference","opIndex":2}}\nALL_CHECKS_PASSED`;
  await writePiSession(dir, "parallel.jsonl", [
    piHeader("parallel", 3, "/proj"),
    piRow("u1", null, "user", "run checks"),
    piRow("a_par", "u1", "assistant", [piBashCall("echo first_job", "c1"), piBashCall("echo second_job", "c2")]),
    piRow("r_par_2", "a_par", "toolResult", "OUTPUT_FOR_SECOND", { toolCallId: "c2", toolName: "bash", isError: false }),
    piRow("r_par_1", "r_par_2", "toolResult", "OUTPUT_FOR_FIRST", { toolCallId: "c1", toolName: "bash", isError: false }),
    piRow("a_noid", "r_par_1", "assistant", [
      { type: "toolCall", name: "bash", arguments: { command: "echo noid_one" } },
      { type: "toolCall", name: "bash", arguments: { command: "echo noid_two" } },
    ]),
    piRow("r_noid_1", "a_noid", "toolResult", "NOID_RES_A", { toolName: "bash", isError: false }),
    piRow("r_noid_2", "r_noid_1", "toolResult", "NOID_RES_B", { toolName: "bash", isError: false }),
    ...piToolTurn({ id: "a_fail", resId: "r_fail", parentId: "r_noid_2", callId: "c_fail", command: "run_demo_v1", result: longFailureOutput, isError: true }),
    ...piToolTurn({ id: "a_ok", resId: "r_ok", parentId: "r_fail", callId: "c_ok", command: "run_demo_v2", result: longOkWithDomainError, isError: false }),
    piRow("f", "r_ok", "assistant", "Checks finished.", { stopReason: "stop" }),
  ]);
  assert.deepEqual((await s.index({ sources: ["pi"], embed: false })).errors, []);

  const readTools = (from: number, to = from) =>
    s.read({ session: "pi:parallel", from, to, view: "tools", in: ["tool_calls", "tool_results"], refresh: false });

  // Out-of-order parallel calls are paired accurately by callId with batch markers [1/2], [2/2]
  const parallel = await readTools(2);
  assert.match(parallel.text, /#2 \[1\/2\] bash \[ok\]/);
  assert.match(parallel.text, /#2 \[2\/2\] bash \[ok\]/);
  const idxs = ["echo first_job", "OUTPUT_FOR_FIRST", "echo second_job", "OUTPUT_FOR_SECOND"].map((k) => parallel.text.indexOf(k));
  assert.ok(idxs[0]! < idxs[1]! && idxs[1]! < idxs[2]! && idxs[2]! < idxs[3]!);
  const c1 = parallel.toolEntries!.find((e) => e.callId === "c1" && e.part === "tool_calls");
  const r1 = parallel.toolEntries!.find((e) => e.callId === "c1" && e.part === "tool_results");
  assert.equal(c1?.pairedRef, r1?.ref);

  // Parallel calls without IDs are NOT blindly paired
  const noId = await readTools(3);
  assert.ok(noId.toolEntries!.every((e) => e.pairedRef === undefined));
  assert.match(noId.text, /#3 \[1\/2\] assistant \[tool_calls\]/);
  assert.match(noId.text, /#3 \[2\/2\] assistant \[tool_calls\]/);

  // Status distinguishes exit failure vs domain error text inside ok run, and keeps long tails
  const statusCheck = await readTools(4, 5);
  assert.match(statusCheck.text, /#4 bash \[error · exit=1\]/);
  assert.match(statusCheck.text, /SyntaxError: Unexpected end of JSON input/);
  assert.match(statusCheck.text, /#5 bash \[ok\]/);
  assert.match(statusCheck.text, /ALL_CHECKS_PASSED/);

  const failRes = statusCheck.toolEntries!.find((e) => e.messageNumber === 4 && e.part === "tool_results")!;
  assert.equal(await drainRaw(s, { ref: failRes.ref, maxChars: 180, refresh: false }), longFailureOutput);

  // CLI copyable Tools:, Next page:, and cursor mismatch recovery Restart without cursor:
  const reportText = (await cliText(s.cfg.dataDir, ["read", "pi:parallel", "--message", "6", "--view", "raw", "--no-refresh"])).stdout;
  const toolsCmd = /^Tools:\s+(.+)$/m.exec(reportText)?.[1];
  assert.ok(toolsCmd);
  const page1 = (await cliText(s.cfg.dataDir, [...splitShellCommand(toolsCmd).slice(1), "--limit", "1", "--no-refresh"])).stdout;
  assert.match(page1, /Page: #2 · more/);
  const nextCursor = /--cursor\s+(\S+)/.exec(/^Next page:\s+(.+)$/m.exec(page1)?.[1] ?? "")?.[1];
  assert.ok(nextCursor);

  const mismatch = await execCliInProc([
    "--data-dir", s.cfg.dataDir, "read", "pi:parallel", "--from", "4", "--to", "5",
    "--view", "tools", "--in", "tools", "--cursor", nextCursor, "--no-refresh",
  ]);
  assert.equal(mismatch.code, 1);
  assert.equal(mismatch.stdout, "");
  assert.match(mismatch.stderr, /Cursor does not match tool timeline/);
  assert.match(mismatch.stderr, /drop --cursor/);
  const restartCmd = /^Restart without cursor:\s+(.+)$/m.exec(mismatch.stderr)?.[1];
  assert.ok(restartCmd);
  assert.doesNotMatch(restartCmd, /--cursor/);
  const restartArgs = splitShellCommand(restartCmd).slice(1);
  const cleaned = restartArgs[0] === "--data-dir" ? restartArgs.slice(2) : restartArgs;
  const restarted = (await cliText(s.cfg.dataDir, cleaned)).stdout;
  assert.match(restarted, /#4 bash \[error · exit=1\]/);
  assert.match(restarted, /#5 bash \[ok\]/);
});

test("tool reads support --last, --tool, --errors-only, progress totals, and grep supports --from/--to/--message", async (t) => {
  const dir = useTempDir(t, "sess-tool-filters-");
  const { service: s } = useService(t, { dataDir: join(dir, "index"), roots: { pi: dir } });
  await writePiSession(dir, "workflow.jsonl", [
    piHeader("workflow", 3, "/proj"),
    piRow("u1", null, "user", "implement feature"),
    ...piToolTurn({ id: "a1", resId: "r1", parentId: "u1", callId: "t1", tool: "read", args: { path: "src/a.ts" }, result: "SHARED_TOKEN file contents" }),
    ...piToolTurn({ id: "a2", resId: "r2", parentId: "r1", callId: "t2", tool: "edit", args: { path: "src/a.ts" }, result: "Successfully replaced 1 block" }),
    ...piToolTurn({ id: "a3", resId: "r3", parentId: "r2", callId: "t3", command: "npm test # first", result: "SHARED_TOKEN failed\nCommand exited with code 1", isError: true }),
    ...piToolTurn({ id: "a4", resId: "r4", parentId: "r3", callId: "t4", command: "npm test # second", result: "SHARED_TOKEN all green" }),
    piRow("f1", "r4", "assistant", "Turn 1 done with SHARED_TOKEN.", { stopReason: "stop" }),
    piRow("u2", "f1", "user", "later question with SHARED_TOKEN"),
    piRow("f2", "u2", "assistant", "Turn 2 answer with SHARED_TOKEN", { stopReason: "stop" }),
  ]);
  assert.deepEqual((await s.index({ sources: ["pi"], embed: false })).errors, []);

  // 1. Delivery report #6 shows Turn tools summary + Tools command and structured counts
  const report = await s.read({ session: "pi:workflow", message: 6, view: "raw", refresh: false });
  assert.equal(report.toolRead?.toolCount, 4);
  assert.deepEqual({ ...report.toolRead?.tools }, { bash: 2, edit: 1, read: 1 });
  assert.match(report.text, /Turn tools: 4 calls \(bash×2, edit×1, read×1\)/);
  assert.match(report.text, /Tools: sess read pi:workflow --from 2 --to 5 --view tools --in tool_calls,tool_results/);

  const readWorkflowTools = (extra: Parameters<typeof s.read>[0] = {}) =>
    s.read({ session: "pi:workflow", from: 2, to: 5, view: "tools", in: ["tools"], refresh: false, ...extra });

  // 2. --last 2 takes last 2 pairs (#4, #5) in chronological order
  const lastTwo = await readWorkflowTools({ last: 2 });
  assert.match(lastTwo.text, /Page: #4–#5; may have gaps \(last 2\/4\)/);
  assert.ok(lastTwo.text.indexOf("#4 bash [error · exit=1]") < lastTwo.text.indexOf("#5 bash [ok]"));
  assert.doesNotMatch(lastTwo.text, /src\/a\.ts/);

  // 3-4. --tool bash & --errors-only
  const bashOnly = await readWorkflowTools({ tool: ["BASH"] });
  assert.deepEqual(bashOnly.toolEntries!.map((e) => [e.messageNumber, e.part]), [[4, "tool_calls"], [4, "tool_results"], [5, "tool_calls"], [5, "tool_results"]]);
  const errOnly = await readWorkflowTools({ errorsOnly: true });
  assert.deepEqual(errOnly.toolEntries!.map((e) => [e.messageNumber, e.part]), [[4, "tool_calls"], [4, "tool_results"]]);
  await assert.rejects(readWorkflowTools({ in: ["tool_calls"], errorsOnly: true }), /errorsOnly requires tool_results/);

  // 5. Paginated progress & mismatched --tool cursor rejection
  const paged = await readWorkflowTools({ limit: 2 });
  assert.match(paged.text, /Page: #2–#3; may have gaps · more \(1-2\/4\)/);
  assert.ok(paged.nextCursor);
  await assert.rejects(readWorkflowTools({ tool: ["bash"], cursor: paged.nextCursor }), /Cursor does not match tool timeline/);

  // 6. grep --from/--to restricts dialogue & tool scans and binds cursors
  const grepToolsRange = await s.grep({ session: "pi:workflow", pattern: "SHARED_TOKEN", from: 4, to: 5, in: ["tools"], refresh: false });
  assert.match(grepToolsRange.text, /\(#4–#5\)/);
  assert.deepEqual(grepToolsRange.matches!.map((m) => m.messageNumber), [4, 5]);
  assert.deepEqual(
    (await s.grep({ session: "pi:workflow", pattern: "SHARED_TOKEN", from: 6, to: 6, refresh: false })).matches!.map((m) => m.messageNumber),
    [6],
  );
  assert.match(
    (await s.grep({ session: "pi:workflow", pattern: "all green", from: 2, to: 5, refresh: false })).text,
    /Search tool payloads too: sess grep pi:workflow 'all green' --from 2 --to 5 --in all/,
  );
  const grepPage1 = await s.grep({ session: "pi:workflow", pattern: "SHARED_TOKEN", from: 2, to: 5, in: ["tools"], limit: 1, refresh: false });
  assert.ok(grepPage1.nextCursor);
  await assert.rejects(
    s.grep({ session: "pi:workflow", pattern: "SHARED_TOKEN", from: 2, to: 6, in: ["tools"], limit: 1, cursor: grepPage1.nextCursor, refresh: false }),
    /Cursor does not match search/,
  );

  // 7. CLI wiring for --last, --tool, --errors-only, and grep --message
  const cliLast = (await cliText(s.cfg.dataDir, ["read", "pi:workflow", "--from", "2", "--to", "5", "--view", "tools", "--in", "tools", "--tool", "bash,edit", "--last", "2", "--no-refresh"])).stdout;
  assert.match(cliLast, /\(last 2\/3\)/);
  assert.match(cliLast, /#4 bash \[error · exit=1\]/);
  assert.match(cliLast, /#5 bash \[ok\]/);
  const cliErr = (await cliText(s.cfg.dataDir, ["read", "pi:workflow", "--from", "2", "--to", "5", "--view", "tools", "--in", "tools", "--errors-only", "--no-refresh"])).stdout;
  assert.match(cliErr, /#4 bash \[error · exit=1\]/);
  assert.doesNotMatch(cliErr, /#5 bash/);
  const cliGrepMsg = await cliJson(s.cfg.dataDir, ["grep", "pi:workflow", "SHARED_TOKEN", "--message", "4-5", "--in", "tools", "--no-refresh"]);
  assert.deepEqual(cliGrepMsg.matches.map((m: { messageNumber: number }) => m.messageNumber), [4, 5]);
});
