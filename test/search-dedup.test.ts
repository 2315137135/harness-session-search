import assert from "node:assert/strict";
import test from "node:test";
import type { SessionService } from "../src/service.js";
import { Store, where } from "../src/store.js";
import type { SessionInfo } from "../src/types.js";
import { makeMessage, makeTranscript, putTranscript, useService } from "./helpers.js";

function put(s: SessionService, id: string, texts: string[], opts: Partial<SessionInfo> = {}, active = true) {
  return putTranscript(
    s,
    makeTranscript(
      id,
      texts.map((text, i) => makeMessage(i + 1, text, { ts: (i + 1) * 3600_000, active })),
      { source: "codex", title: "sonar discussion", cwd: "/project", createdAt: 1000, updatedAt: 2000, ...opts },
      { capabilities: { branches: false, toolCalls: false, toolResults: false } },
    ),
  );
}

const shared = "Sonar_right shared_history_marker scans front back up down; angle zero is not confirmed.";
const options = { query: "shared_history_marker", scope: "all" as const, lexicalOnly: true };

test("existing indexes gain selective hash lookups without changing duplicate selection", (t) => {
  const { service: s } = useService(t, { prefix: "dedup-search-" });
  put(s, "old", [shared], { updatedAt: 1000 });
  put(s, "new", [shared], { updatedAt: 2000 });
  put(s, "active", [shared], { activity: "active", updatedAt: 500 });
  put(s, "historical", [shared], { updatedAt: 3000 }, false);
  put(s, "other-project", [shared], { cwd: "/other", updatedAt: 4000 });
  const contentHash = s.store.lexical(options.query, {})[0]!.segment.hash;
  s.store.db.exec("DROP INDEX segments_hash_kind_active_session");
  const filters = [{}, { branches: "all" as const }, { cwd: "/project", exclude: ["codex:new"] }, { not: ["not confirmed"] }];
  const before = filters.map((f) => s.store.equivalentSegments(contentHash, f));
  const reopened = new Store(s.cfg.dataDir);
  try {
    for (const [i, filter] of filters.entries()) {
      assert.deepEqual(reopened.equivalentSegments(contentHash, filter), before[i]);
      const { sql, params } = where(filter);
      const plan = reopened.db
        .prepare(`EXPLAIN QUERY PLAN SELECT count(DISTINCT g.session_id) FROM segments g JOIN sessions s ON s.id=g.session_id WHERE g.hash=? ${sql}`)
        .all(contentHash, ...params);
      assert.ok(plan.some((row) => /SEARCH g .*hash=\?/.test(String(row.detail))), JSON.stringify(plan));
    }
  } finally {
    reopened.close();
  }
});

test("identical inherited hits collapse before limit, select latest rather than longest and retain readable alternatives", async (t) => {
  const { service: s } = useService(t);
  put(s, "old", [shared, "long old tail ".repeat(100)], { updatedAt: 1000 });
  put(s, "middle", [shared], { updatedAt: 2000, parentSessionId: "codex:old" });
  put(s, "new", [shared], { updatedAt: 3000, parentSessionId: "codex:middle" });
  put(s, "other", ["shared_history_marker independent evidence"], { updatedAt: 2500 });
  const r = await s.search({ ...options, limit: 2 });
  assert.equal(r.metrics?.sessions, 2);
  assert.match(r.text, /<result rank="[12]" session="codex:new"/);
  assert.match(r.text, /main="latest"/);
  assert.match(r.text, /related \[codex:old\] · 2 msgs/);
  assert.match(r.text, /related \[codex:middle\] · 1 msgs/);
  assert.equal((r.text.match(/scans front back up down/g) ?? []).length, 1);
  assert.match(r.text, /<result rank="[12]" session="codex:other"/);
  assert.equal(r.metrics?.duplicatesCollapsed, 2);
  assert.equal(r.nextCursor, undefined);
  for (const value of r.text.matchAll(/ref="?(r\.[\w-]+)/g))
    assert.match((await s.read({ ref: value[1], view: "raw", refresh: false })).text, /shared_history_marker/);
  assert.match((await s.read({ session: "codex:new", message: 1, refresh: false })).text, /forked-from=codex:middle/);
});

test("source-reported active wins over newer copies; dedup respects filters and preserves revised evidence", async (t) => {
  const { service: s } = useService(t);
  put(s, "active", [shared], { activity: "active", updatedAt: 1000 });
  put(s, "latest", [shared], { activity: "idle", updatedAt: 9000 });
  let r = await s.search({ ...options, limit: 1 });
  assert.match(r.text, /<result rank="1" session="codex:active"/);
  assert.match(r.text, /main="active"/);
  put(s, "active", [shared], { activity: "idle", updatedAt: 1000 });
  r = await s.search({ ...options, limit: 1 });
  assert.match(r.text, /<result rank="1" session="codex:latest"/);
  assert.match(r.text, /main="latest"/);

  // Filters apply to every associated occurrence
  const { service: f } = useService(t);
  put(f, "visible", [shared], { updatedAt: 2000 });
  put(f, "wrong-project", [shared], { cwd: "/other", updatedAt: 9000 });
  put(f, "excluded", [shared], { updatedAt: 8000 });
  put(f, "pi-copy", [shared], { source: "pi", updatedAt: 7000 });
  put(f, "historical", [shared], { updatedAt: 6000 }, false);
  const filtered = await f.search({ ...options, scope: "cwd", cwd: "/project", sources: ["codex"], exclude: ["codex:excluded"] });
  assert.match(filtered.text, /<result rank="1" session="codex:visible"/);
  assert.doesNotMatch(filtered.text, /wrong-project|excluded|pi-copy|historical/);
  assert.match((await f.search({ ...options, branches: "all", sources: ["codex"], exclude: ["codex:wrong-project", "codex:excluded"] })).text, /codex:historical/);
  assert.match((await f.search({ ...options, before: 1 })).text, /No matching/);

  // Unique revised evidence stays separate even when sharing an ancestor segment
  const { service: rev } = useService(t);
  put(rev, "ancestor", [shared, "shared_history_marker correction: angle zero is unknown"], { updatedAt: 1000 });
  put(rev, "descendant", [shared], { updatedAt: 2000, parentSessionId: "codex:ancestor" });
  const revRes = await rev.search({ ...options, limit: 3 });
  assert.equal(revRes.metrics?.sessions, 2);
  assert.match(revRes.text, /correction: angle zero is unknown/);
  assert.match(revRes.text, /session="codex:descendant"/);
  assert.match(revRes.text, /session="codex:ancestor"/);

  // New unique primary excerpt still lists associated inherited matches
  const { service: prim } = useService(t);
  put(prim, "old", [shared], { updatedAt: 1000 });
  put(prim, "new", [shared, `latest calibration result ${"shared_history_marker ".repeat(20)}`], { updatedAt: 2000, parentSessionId: "codex:old" });
  const primRes = await prim.search({ ...options, limit: 1 });
  assert.match(primRes.text, /<result rank="1" session="codex:new"/);
  assert.match(primRes.text, /latest calibration result/);
  assert.match(primRes.text, /main="latest"/);
  assert.match(primRes.text, /related \[codex:old\].*shared history hit ref=/);
});

test("group pagination avoids duplicate bodies and vector search overfetches past copies", async (t) => {
  const { service: s } = useService(t);
  for (let i = 0; i < 210; i++) put(s, `copy-${i}`, [shared], { updatedAt: i + 1000 });
  put(s, "distinct", ["shared_history_marker second distinct answer"], { updatedAt: 4000 });
  const first = await s.search({ ...options, limit: 1 });
  assert.ok(first.nextCursor);
  const second = await s.search({ ...options, limit: 1, cursor: first.nextCursor });
  const both = `${first.text}\n${second.text}`;
  assert.match(both, /codex:copy-209/);
  assert.match(both, /\+206 related sessions/);
  assert.match(both, /codex:distinct/);
  assert.equal(second.nextCursor, undefined);
  assert.equal(s.store.lexical(options.query, {}).length, 2);

  const { service: v } = useService(t);
  v.vectors.embedder.identity = async () => "dedup-fixed";
  v.vectors.embedder.embed = async (texts) => texts.map((text) => (text.includes("other_vector_marker") ? [0.8, 0.6, 0, 0] : [1, 0, 0, 0]));
  v.vectors.embedder.query = async () => [1, 0, 0, 0];
  for (let i = 0; i < 70; i++) put(v, `vector-copy-${i}`, [shared]);
  put(v, "other-vector", ["other_vector_marker distinct evidence"]);
  await v.vectors.drain();
  const hits = await v.vectors.search("query", {}, 2, true, true);
  assert.equal(hits.length, 2);
  assert.equal(new Set(hits.map((h) => h.segment.hash)).size, 2);
  assert.ok(hits.some((h) => h.segment.sessionId === "codex:other-vector"));
});

test("Codex ignores metadata-only changes at the same timestamp, counters survive reopen and legacy upgrades", (t) => {
  const { service: s } = useService(t);
  const tr = put(s, "meta", [shared], { parentSessionId: "codex:root", activity: "idle" });
  assert.equal(s.store.unchanged(tr.info), true);
  assert.equal(s.store.unchanged({ ...tr.info, activity: "active", stamp: "different" }), true);
  assert.equal(s.store.unchanged({ ...tr.info, updatedAt: tr.info.updatedAt + 1000 }), false);
  assert.equal(s.store.getInfo("codex:meta")?.parentSessionId, "codex:root");
  assert.deepEqual(s.store.sessionSize("codex:meta"), { messages: 1, chars: shared.length });

  const reopened = new Store(s.cfg.dataDir);
  try {
    assert.equal(reopened.getInfo("codex:meta")?.parentSessionId, "codex:root");
    assert.deepEqual(reopened.sessionSize("codex:meta"), { messages: 1, chars: shared.length });
  } finally {
    reopened.close();
  }

  s.store.db.exec("DROP TABLE session_relations");
  const upgraded = new Store(s.cfg.dataDir);
  try {
    assert.deepEqual(upgraded.sessionSize("codex:meta"), { messages: 1, chars: shared.length });
    assert.ok(upgraded.getInfo("codex:meta"));
  } finally {
    upgraded.close();
  }
});
