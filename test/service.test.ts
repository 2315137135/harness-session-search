import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { segmentTranscript } from "../src/segments.js";
import {
  drainRaw,
  makeMessage,
  makeTranscript,
  putTranscript,
  useService,
  withEnv,
} from "./helpers.js";

const msg = (seq: number, text: string, role: "user" | "assistant" = "assistant") =>
  makeMessage(seq, text, { role });
const tr = (id: string, messages: ReturnType<typeof makeMessage>[], cwd = "/project") =>
  makeTranscript(id, messages, { cwd });

test("FTS retrieves Chinese and identifiers, applies project/source filters before candidates", async (t) => {
  const { service: s } = useService(t, { prefix: "session-service-" });
  putTranscript(s, tr("nodes", [msg(1, "蓝图右键和拖线统一创建节点", "user"), msg(2, "NodePicker 使用 show_dropped_wire_menu 过滤")]));
  putTranscript(s, tr("other", [msg(1, "show_dropped_wire_menu 在别的项目")], "/other"));
  const r = await s.search({ query: "蓝图 节点 创建", cwd: "/project" });
  assert.match(r.text, /pi:nodes/);
  assert.doesNotMatch(r.text, /pi:other/);
  assert.match((await s.search({ query: "show_dropped_wire_menu", cwd: "/project" })).text, /pi:nodes/);
  assert.match((await s.search({ query: "show_dropped_wire_menu", scope: "all", sources: ["claude"] })).text, /No matching/);
});

test("keyword coverage retains partial matches and checks actual tokens after substring screening", (t) => {
  const { service: s } = useService(t);
  const terms = ["alpha", "beta", "gamma", "delta", "epsilon"];
  for (let i = 0; i < terms.length; i++)
    putTranscript(s, tr(`coverage-${i}`, [msg(1, `${terms[i]} ${terms[(i + 1) % terms.length]} ${terms[(i + 2) % terms.length]}`)]));
  const query = terms.join(" ");
  assert.equal(s.store.lexical(query, {}).length, 5);
  putTranscript(s, tr("substring-only", [msg(1, "alpha betamax gammamax deltamax epsilonmax")]));
  const hits = s.store.lexical(query, {});
  assert.ok(hits.length > 0 && hits.every((h) => h.segment.sessionId !== "pi:substring-only"));
});

test("references round-trip full original in pages without silent truncation", async (t) => {
  const { service: s } = useService(t);
  const original = "你好\n".repeat(4000);
  putTranscript(s, tr("large", [msg(1, original)]));
  const ref = s.store.reference("pi:large", "m1");
  let sawContinue = false;
  const rebuilt = await drainRaw(s, { ref, maxChars: 3000, refresh: false }, (page) => {
    if (page.nextCursor) sawContinue = sawContinue || /continues/.test(page.text);
  });
  assert.equal(sawContinue, true);
  assert.equal(rebuilt, original);
});

test("timeline and exact search pagination do not skip matches", async (t) => {
  const { service: s } = useService(t);
  putTranscript(s, tr("pages", Array.from({ length: 8 }, (_, i) => msg(i + 1, `needle ${i}\nmore`))));
  const a = await s.read({ session: "pi:pages", limit: 3, refresh: false });
  assert.match(a.text, /#3 /);
  assert.ok(a.nextCursor);
  const b = await s.read({ session: "pi:pages", limit: 3, cursor: a.nextCursor, refresh: false });
  assert.match(b.text, /#4 /);
  assert.doesNotMatch(b.text, /#3 /);

  const hits = await s.grep({ session: "pi:pages", pattern: "needle", limit: 3, refresh: false });
  assert.equal(hits.metrics?.matches, 3);
  assert.ok(hits.nextCursor);
  assert.match((await s.grep({ session: "pi:pages", pattern: "needle", limit: 3, cursor: hits.nextCursor, refresh: false })).text, /#4 /);
  await assert.rejects(s.grep({ session: "pi:pages", pattern: "other", cursor: hits.nextCursor, refresh: false }), /Cursor/);
});

test("raw timelines return full messages and continue within messages without gaps", async (t) => {
  const { service: s } = useService(t);
  const originals = [`## Original\n${"证据 α\n".repeat(91)}`, "second\n".repeat(43), "last"];
  putTranscript(s, tr("raw-timeline", originals.map((text, i) => msg(i + 1, text))));
  const whole = await s.read({ session: "pi:raw-timeline", from: 1, limit: 1, view: "raw", maxChars: 1800, refresh: false });
  assert.equal(whole.messages![0]!.text, originals[0]);
  assert.equal(whole.messages![0]!.preview, undefined);
  assert.doesNotMatch(whole.text, /preview|omitted/);

  for (const limit of [1, 3]) {
    const recovered = new Map<number, string>();
    await drainRaw(s, { session: "pi:raw-timeline", from: 1, limit, maxChars: 97, refresh: false }, async (page) => {
      assert.ok(page.messages!.reduce((n, m) => n + m.text.length, 0) <= 97);
      for (const item of page.messages!) {
        assert.equal(item.raw!.offset, recovered.get(item.firstSeq)?.length ?? 0);
        recovered.set(item.firstSeq, (recovered.get(item.firstSeq) ?? "") + item.text);
        assert.equal(item.raw!.remainingChars, originals[item.firstSeq - 1]!.length - item.raw!.end);
        const byRef = await s.read({ ref: item.ref, view: "raw", maxChars: item.text.length, refresh: false });
        assert.equal(byRef.raw!.text, item.text);
      }
    });
    assert.deepEqual([...recovered.values()], originals);
  }
  const tail = await s.read({ session: "pi:raw-timeline", tail: 2, view: "raw", maxChars: 1800, refresh: false });
  assert.deepEqual(tail.messages!.map((m) => m.text), originals.slice(-2));
  await assert.rejects(s.read({ session: "pi:raw-timeline", cursor: whole.nextCursor, view: "preview", refresh: false }), /Cursor/);
  await assert.rejects(s.read({ session: "pi:raw-timeline", from: 3, to: 2, refresh: false }), /to must/);
});

test("grep merges overlapping and adjacent contexts, paginates windows and keeps hit refs", async (t) => {
  const { service: s } = useService(t);
  const body = ["before", "needle A", "needle B", "after", "needle C", "gap", "gap", "gap", "needle D", "end"].join("\n");
  putTranscript(s, tr("grep-windows", [msg(1, body), msg(2, "needle E")]));
  for (const match of ["literal", "regex"] as const) {
    let cursor: string | undefined;
    const windows = [];
    do {
      const result = await s.grep({ session: "pi:grep-windows", pattern: "needle", match, context: 1, limit: 1, cursor, refresh: false });
      assert.equal(result.matches!.length, 1);
      windows.push(result.matches![0]!);
      cursor = result.nextCursor;
      assert.ok(windows.length <= 3, "window cursor did not advance");
    } while (cursor);
    assert.deepEqual(
      windows.map((w) => [w.messageNumber, w.lines, w.startLine, w.endLine]),
      [[1, [2, 3, 5], 1, 6], [1, [9], 8, 10], [2, [1], 1, 1]],
    );
    assert.equal(windows[0]!.excerpt, body.split("\n").slice(0, 6).join("\n"));
    for (const w of windows)
      assert.match((await s.read({ ref: w.ref, view: "raw", refresh: false })).raw!.text, /^needle/);
  }
  assert.match((await s.grep({ session: "pi:grep-windows", pattern: "needle", maxChars: 120, refresh: false })).matches![0]!.excerpt, /needle/);
});

test("historical branches are explicit and direct references remain readable", async (t) => {
  const { service: s } = useService(t);
  putTranscript(s, tr("branches", [makeMessage(1, "abandoned_unique_791", { active: false, branch: "old" }), msg(2, "current")]));
  assert.match((await s.search({ query: "abandoned_unique_791", scope: "all" })).text, /No matching/);
  assert.match((await s.search({ query: "abandoned_unique_791", scope: "all", branches: "all" })).text, /branch="historical"/);
  assert.match((await s.read({ ref: s.store.reference("pi:branches", "m1"), refresh: false })).text, /abandoned_unique_791/);
});

test("incremental upsert removes obsolete FTS postings and retains unrelated sessions", async (t) => {
  const { service: s } = useService(t);
  putTranscript(s, tr("edit", [msg(1, "obsolete781")]));
  putTranscript(s, tr("keep", [msg(1, "preserved782")]));
  putTranscript(s, tr("edit", [msg(1, "replacement783")]));
  assert.match((await s.search({ query: "obsolete781", scope: "all" })).text, /No matching/);
  assert.match((await s.search({ query: "preserved782", scope: "all" })).text, /pi:keep/);
  assert.equal((s.store.db.prepare("SELECT count(*) n FROM segments").get() as any).n, 2);
});

test("regex is isolated, reports invalid patterns, scans long sessions and enforces CPU timeout", async (t) => {
  const { service: s } = useService(t);
  withEnv(t, { SESS_REGEX_TIMEOUT_MS: "120" });
  putTranscript(s, tr("regex", [msg(1, "Alpha-42\nbeta")]));
  assert.match((await s.grep({ session: "pi:regex", pattern: "alpha-\\d+", match: "regex", ignoreCase: true, refresh: false })).text, /Alpha-42/);
  await assert.rejects(s.grep({ session: "pi:regex", pattern: "[", match: "regex", refresh: false }), /Invalid regular expression/);

  putTranscript(s, tr("regex-long", [...Array.from({ length: 300 }, (_, i) => msg(i + 1, "ordinary text")), msg(301, "Last marker-42")]));
  assert.equal((await s.grep({ session: "pi:regex-long", pattern: "marker-\\d+", match: "regex", refresh: false })).matches?.[0]?.messageNumber, 301);
  putTranscript(s, tr("regex-pathological", [msg(1, `${"a".repeat(100_000)}!`)]));
  await assert.rejects(s.grep({ session: "pi:regex-pathological", pattern: "^(a+)+$", match: "regex", refresh: false }), /Regex exceeded 120ms/);
  assert.equal((await s.grep({ session: "pi:regex-long", pattern: "Last", refresh: false })).metrics?.matches, 1);
});

test("segments preserve long answer tails and avoid injected text and cross-branch joins", () => {
  const value = tr("long", [
    msg(1, "我的问题", "user"),
    msg(2, `${"回答\n".repeat(5000)}final_tail_marker`),
    makeMessage(3, "synthetic_context_790", { injected: true }),
    makeMessage(4, "branch_marker", { branch: "else" }),
  ]);
  const segs = segmentTranscript(value);
  assert.ok(segs.length > 3);
  assert.ok(segs.some((s) => s.text.includes("final_tail_marker")));
  assert.ok(segs.every((s) => !s.text.includes("synthetic_context_790")));
  assert.ok(segs.every((s) => !(s.text.includes("branch_marker") && s.text.includes("final_tail_marker"))));
  assert.deepEqual(segs, segmentTranscript(value));
});

test("long message previews expose section refs while raw reading stays exact", async (t) => {
  const { service: s } = useService(t);
  const original = `## Context\n${"context ".repeat(400)}\n## Component\nNodePicker unifies creation menus.\n${"details ".repeat(400)}\n## Checks\nTests passed.\n`;
  putTranscript(s, tr("outline", [msg(1, original)]));
  const preview = await s.read({ session: "pi:outline", message: 1, maxChars: 650, refresh: false });
  assert.match(preview.text, /preview clipped/);
  for (const token of ["## Context", "## Component", "## Checks", "NodePicker"])
    assert.ok(preview.text.includes(token));
  assert.equal(preview.nextCursor, undefined);
  const refs = [...preview.text.matchAll(/^ref=(.+)$/gm)].map((m) => m[1]!);
  assert.equal(refs.length, 3);
  assert.ok(preview.text.includes(`sess read --ref ${refs[0]} --view raw`));
  const originalPage = await s.read({ ref: refs[1], view: "raw", maxChars: 100, refresh: false });
  assert.match(originalPage.text, /NodePicker unifies creation menus/);
  assert.match(originalPage.text, /original chars/);
  const first = await s.read({ session: "pi:outline", message: 1, view: "raw", maxChars: 100, refresh: false });
  assert.ok(first.nextCursor);
  assert.doesNotMatch(first.text, /next_cursor=|cursor=/);
  assert.match(first.text, /## Context/);
});

test("search and timeline are labelled previews; navigation is separate from JSON text", async (t) => {
  const { service: s } = useService(t);
  const text = `## Background\n${"background ".repeat(100)}\n## Name\nNodePicker is the shared component.\n${"more ".repeat(100)}`;
  for (const id of ["format-a", "format-b"]) putTranscript(s, tr(id, [msg(1, `${text}\n${id}`)]));
  const search = await s.search({ query: "NodePicker", scope: "all", limit: 1 });
  assert.match(search.text, /<result rank="1"[^>]*hit="dialogue"[^>]*>\n#1 assistant/);
  assert.match(search.text, /cwd="\/project" updated="/);
  assert.match(search.text, /NodePicker/);
  assert.equal((search.text.match(/<result /g) ?? []).length, 1);
  assert.equal((search.text.match(/<\/result>/g) ?? []).length, 1);
  assert.match(search.text, /messages="1" chars="\d+"/);
  assert.match(search.text, new RegExp(`ref="${search.results![0]!.ref.replaceAll(".", "\\.")}"`));
  assert.ok(search.nextCursor);
  assert.doesNotMatch(search.text, /cursor=/);
  const timeline = await s.read({ session: "pi:format-a", refresh: false });
  assert.match(timeline.text, /#1 assistant \[final\] \[preview/);
  assert.match(timeline.text, /## Name/);
});

test("tool blocks count real calls, merge across storage batches and page without dropping dialogue", async (t) => {
  const { service: s } = useService(t);
  const tool = (seq: number, tools: string[]) => makeMessage(seq, "", { tools, final: false });
  putTranscript(s, tr("blocks", [msg(1, "start", "user"), tool(2, ["bash", "read"]), tool(3, ["bash"]), msg(4, "progress"), tool(5, ["edit"]), msg(6, "finish")]));

  const first = await s.read({ session: "pi:blocks", limit: 2, maxChars: 4000, refresh: false });
  assert.match(first.text, /#2~#3 tool ×3 · bash×2, read×1 · 2 msgs/);
  assert.deepEqual(first.messages!.map((m) => [m.firstSeq, m.lastSeq]), [[1, 1], [2, 3]]);
  assert.equal(first.messages![1]!.toolCount, 3);
  assert.equal(first.messages![1]!.toolRead!.through, 3);
  assert.match(first.text, /sess read pi:blocks --from 2 --to 3 --view tools --in tool_calls,tool_results/);

  const next = await s.read({ session: "pi:blocks", limit: 2, maxChars: 4000, cursor: first.nextCursor, refresh: false });
  assert.deepEqual(next.messages!.map((m) => m.firstSeq), [4, 5]);
  const last = await s.read({ session: "pi:blocks", limit: 2, cursor: next.nextCursor, refresh: false });
  assert.deepEqual(last.messages!.map((m) => m.firstSeq), [6]);
  assert.equal(last.nextCursor, undefined);

  const expanded = await s.read({ session: "pi:blocks", from: 2, limit: 2, mergeTools: false, maxChars: 4000, refresh: false });
  assert.match(expanded.text, /tools: bash, read/);
  assert.deepEqual(expanded.messages!.map((m) => [m.kind, m.firstSeq]), [["message", 2], ["message", 3]]);

  const exact = await s.read({ ref: first.messages![1]!.endRef, in: ["dialogue"], view: "raw", refresh: false });
  assert.equal(exact.raw?.text, "");
  assert.match(exact.text, /no dialogue text; tool data not included/);
  assert.equal(exact.messages![0]!.toolRead!.command, "sess read pi:blocks --from 3 --to 3 --view tools --in tool_calls,tool_results");

  const rawTimeline = await s.read({ session: "pi:blocks", from: 2, limit: 2, view: "raw", maxChars: 4, refresh: false });
  assert.deepEqual(rawTimeline.messages!.map((m) => [m.kind, m.firstSeq, m.text]), [["tools", 2, ""], ["message", 4, "prog"]]);
  const rawCont = await s.read({ session: "pi:blocks", from: 2, limit: 2, view: "raw", maxChars: 4, cursor: rawTimeline.nextCursor, refresh: false });
  assert.equal(rawCont.messages![0]!.text, "ress");
  await assert.rejects(s.read({ session: "pi:blocks", cursor: first.nextCursor, textOnly: true, refresh: false }), /Cursor/);

  // Large runs merge across storage batches and stop at branch/role gaps
  const tools = Array.from({ length: 450 }, (_, i) => makeMessage(i + 1, "", { tools: ["bash"] }));
  tools[250]!.branch = "other";
  putTranscript(s, tr("many-tools", [...tools, msg(451, "answer")]));
  const big = await s.read({ session: "pi:many-tools", limit: 4, maxChars: 4000, refresh: false });
  assert.deepEqual(big.messages!.map((m) => [m.firstSeq, m.lastSeq]), [[1, 250], [251, 251], [252, 450], [451, 451]]);
  assert.equal(big.messages![0]!.toolCount, 250);

  putTranscript(s, tr("gaps", [makeMessage(1, "", { tools: ["bash"] }), msg(2, "user stop", "user"), makeMessage(3, "", { tools: ["read"] })]));
  assert.deepEqual(
    (await s.read({ session: "pi:gaps", role: "assistant", refresh: false })).messages!.map((m) => [m.firstSeq, m.lastSeq]),
    [[1, 1], [3, 3]],
  );
});

test("timeline and grep role/text filters preserve native numbering and omit injected noise", async (t) => {
  const { service: s } = useService(t);
  putTranscript(s, tr("roles", [
    msg(1, "needle user", "user"),
    makeMessage(2, " \n\t", { tools: ["bash"] }),
    msg(3, "needle assistant"),
    makeMessage(4, "needle injected", { role: "user", injected: true }),
    msg(5, "needle noisy user", "user"),
  ]));
  assert.deepEqual((await s.read({ session: "pi:roles", from: 1, textOnly: true, maxChars: 4000, refresh: false })).messages!.map((m) => m.firstSeq), [1, 3, 5]);
  assert.deepEqual((await s.read({ session: "pi:roles", tail: 1, role: "user", refresh: false })).messages!.map((m) => m.firstSeq), [5]);
  const grep = await s.grep({ session: "pi:roles", pattern: "needle", role: "user", not: ["NOISY"], refresh: false });
  assert.deepEqual(grep.matches!.map((m) => m.messageNumber), [1]);
  assert.equal((await s.read({ ref: grep.matches![0]!.ref, view: "raw", refresh: false })).raw?.text, "needle user");
});

test("search exclusions remove matching segments, bind cursors and stay out of vector queries", async (t) => {
  const { service: s } = useService(t);
  putTranscript(s, tr("mixed", [msg(1, "needle Deja noise"), makeMessage(2, "needle clean evidence", { branch: "clean" })]));
  putTranscript(s, tr("copy", [msg(1, "needle other evidence")]));
  const r = await s.search({ query: "needle -deja", scope: "all", limit: 1 });
  assert.ok(r.results!.length && !/Deja/.test(r.results![0]!.excerpt));
  const all = await s.search({ query: "needle", not: ["DEJA"], scope: "all" });
  assert.equal(all.results!.length, 2);
  assert.ok(all.results!.some((x) => x.sessionId === "pi:mixed" && x.messageNumber === 2));
  assert.match(all.text, /scope=all/);
  assert.deepEqual(all.scope?.not, ["deja"]);
  await assert.rejects(s.search({ query: "needle -other", scope: "all", limit: 1, cursor: r.nextCursor }), /Cursor/);
  await assert.rejects(s.search({ query: "-deja", scope: "all" }), /positive/);
  assert.deepEqual((await s.search({ query: "needle", scope: "all", exclude: ["pi:mixed"] })).results!.map((x) => x.sessionId), ["pi:copy"]);

  // Negative terms never enter embedding query and cannot return through vector results
  putTranscript(s, tr("vector-noise", [msg(1, "semantic deja")]));
  putTranscript(s, tr("vector-clean", [msg(1, "semantic clean")]));
  const candidates = s.store.lexical("semantic", { branches: "all" });
  s.cfg.embedding.enabled = true;
  let query = "";
  s.vectors.search = async (input) => {
    query = input;
    return candidates.map((h) => ({ ...h, score: 1 }));
  };
  const vRes = await s.search({ query: "meaning -deja", scope: "all" });
  assert.equal(query, "meaning");
  assert.deepEqual(vRes.results!.map((x) => x.sessionId), ["pi:vector-clean"]);
});

test("structured previews count omitted original characters and search displays user request gaps accurately", async (t) => {
  const { service: s } = useService(t);
  const body = `## First\n${"intro ".repeat(200)}\n## Result\nneedle evidence\n${"tail ".repeat(200)}`;
  putTranscript(s, tr("omissions", [msg(1, body)]));
  const result = await s.search({ query: "needle", scope: "all" });
  const hit = result.results![0]!;
  assert.equal(hit.preview!.originalChars, body.length);
  assert.equal(hit.preview!.shownChars + hit.preview!.omittedChars, body.length);
  assert.match(hit.excerpt, /omitted \d+ chars/);
  assert.ok(result.text.includes(`sess read --ref ${hit.ref} --view raw`));
  assert.match(result.text, />\n#1 assistant · 命中 · ref="r\.[\w-]+"\n/);
  const grep = await s.grep({ session: "pi:omissions", pattern: "intro|missing", maxChars: 80, refresh: false });
  assert.ok(grep.text.includes(`sess read --ref ${grep.matches![0]!.ref} --view raw`));
  const raw = await s.read({ ref: hit.ref, view: "raw", maxChars: 50, refresh: false });
  assert.equal(raw.raw!.text, body.slice(raw.raw!.offset, raw.raw!.end));
  assert.equal(raw.raw!.remainingChars, body.length - raw.raw!.end);

  // User request before hit with explicit message gap
  putTranscript(s, tr("search-timeline", [
    msg(1, "根据提交填报工时", "user"),
    ...Array.from({ length: 41 }, (_, i) => makeMessage(i + 2, "", { tools: ["exec"], final: false })),
    msg(43, "已完成工时填报 timeline_needle"),
  ]));
  const tl = await s.search({ query: "timeline_needle", scope: "all" });
  const tlHit = tl.results![0]!;
  assert.equal(tlHit.messageNumber, 43);
  assert.equal(tlHit.request!.messageNumber, 1);
  assert.ok(!/<result [^>]*\bref=/.test(tl.text));
  assert.ok(
    tl.text.includes(
      `#1 user · ref="${tlHit.request!.ref}"\n根据提交填报工时\n\n[omitted #2~#42 · 41 messages]\n\n#43 assistant · 命中 · ref="${tlHit.ref}"\n已完成工时填报 timeline_needle`,
    ),
  );
  assert.doesNotMatch(tl.text, /request #/);
  for (const [ref, expected] of [[tlHit.request!.ref, "根据提交填报工时"], [tlHit.ref, "已完成工时填报 timeline_needle"]])
    assert.equal((await s.read({ ref, view: "raw", refresh: false })).raw!.text, expected);

  // Matching user message appears once without an artificial gap
  putTranscript(s, tr("user-hit", [msg(1, "user_needle", "user")]));
  const uRes = await s.search({ query: "user_needle", scope: "all" });
  assert.match(uRes.text, /#1 user · 命中 · ref="r\.[\w-]+"\nuser_needle/);
  assert.equal((uRes.text.match(/#1 user/g) ?? []).length, 1);
  assert.doesNotMatch(uRes.text, /\[omitted|request #/);
});

test("info accepts refs, persists native metadata, quotes resume commands, survives missing sources and handles Codex/Claude", async (t) => {
  const { service: s } = useService(t);
  const file = join(s.cfg.dataDir, "session '$(safe).jsonl");
  writeFileSync(file, "fixture");
  const value = makeTranscript("metadata", [msg(1, "needle")], {
    cwd: "/project with 'quotes'",
    locator: file,
    native: { version: 3, path: file, custom: { harness: "pi" } },
  });
  putTranscript(s, value);
  const result = await s.info(s.store.reference("pi:metadata", "m1"), false);
  assert.equal(result.info!.nativeId, "metadata");
  assert.deepEqual(result.info!.native.custom, { harness: "pi" });
  assert.equal(result.info!.sourceFile, file);
  assert.equal(result.info!.sourceAvailable, true);
  assert.deepEqual(result.info!.resume!.argv, ["pi", "--session", file]);
  assert.match(result.info!.resume!.command, /'"'"'/);
  assert.ok(result.info!.indexedAt);
  assert.equal(result.info!.branches[0]!.messages, 1);
  assert.equal(result.info!.capabilities.toolCalls, true);

  s.adapter = async () => {
    throw new Error("source offline");
  };
  rmSync(file);
  const missing = await s.info("pi:metadata");
  assert.equal(missing.info!.sourceAvailable, false);
  assert.equal(missing.info!.resume, null);
  assert.match(missing.warnings![0]!, /source offline/);
  assert.deepEqual(missing.info!.native, value.info.native);

  for (const source of ["codex", "claude"] as const) {
    const rollout = join(s.cfg.dataDir, "rollout.jsonl");
    writeFileSync(rollout, "history");
    putTranscript(
      s,
      makeTranscript(`${source}-metadata`, [msg(1, "history")], {
        source,
        locator: `${source}://session/native`,
        native: source === "codex" ? { path: rollout, modelProvider: "provider" } : { sessionId: "native", fileSize: 12 },
      }),
    );
    const info = (await s.info(`${source}:${source}-metadata`, false)).info!;
    assert.equal(info.sourceFile, source === "codex" ? rollout : null);
    assert.deepEqual(
      info.resume!.argv,
      source === "codex" ? ["codex", "resume", "codex-metadata"] : ["claude", "--resume", "claude-metadata"],
    );
  }
});
