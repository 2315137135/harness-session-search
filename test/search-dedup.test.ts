import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, where } from "../src/store.js";
import { SessionService } from "../src/service.js";
import { config } from "../src/config.js";
import { segmentTranscript } from "../src/segments.js";
import type { Message, SessionInfo, Transcript } from "../src/types.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dedup-search-"));
  const service = new SessionService(
    config({
      dataDir: dir,
      embedding: {
        enabled: false,
        baseUrl: "",
        model: "test",
        revision: "test",
        queryInstruction: "",
        batchTokens: 6000,
      },
    }),
  );
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return service;
}
function message(
  seq: number,
  text: string,
  overrides: Partial<Message> = {},
): Message {
  return {
    nativeId: `m${seq}`,
    seq,
    role: "assistant",
    text,
    ts: seq * 3600_000,
    final: true,
    injected: false,
    active: true,
    branch: "main",
    tools: [],
    locator: `m${seq}`,
    ...overrides,
  };
}
function put(
  s: SessionService,
  id: string,
  texts: string[],
  opts: Partial<SessionInfo> = {},
  active = true,
) {
  const tr: Transcript = {
    info: {
      source: "codex",
      nativeId: id,
      title: "sonar discussion",
      cwd: "/project",
      createdAt: 1000,
      updatedAt: 2000,
      locator: id,
      stamp: "a",
      ...opts,
    },
    messages: texts.map((text, i) => message(i + 1, text, { active })),
    capabilities: { branches: false, toolCalls: false, toolResults: false },
  };
  s.store.put(tr, segmentTranscript(tr), "");
  return tr;
}
const shared =
  "Sonar_right shared_history_marker scans front back up down; angle zero is not confirmed.";
const options = {
  query: "shared_history_marker",
  scope: "all" as const,
  lexicalOnly: true,
};

test("existing indexes gain selective hash lookups without changing duplicate selection", (t) => {
  const s = fixture(t);
  put(s, "old", [shared], { updatedAt: 1000 });
  put(s, "new", [shared], { updatedAt: 2000 });
  put(s, "active", [shared], { activity: "active", updatedAt: 500 });
  put(s, "historical", [shared], { updatedAt: 3000 }, false);
  put(s, "other-project", [shared], { cwd: "/other", updatedAt: 4000 });
  const contentHash = s.store.lexical(options.query, {})[0]!.segment.hash;
  s.store.db.exec("DROP INDEX segments_hash_kind_active_session");
  const filters = [
    {},
    { branches: "all" as const },
    { cwd: "/project", exclude: ["codex:new"] },
    { not: ["not confirmed"] },
  ];
  const before = filters.map((filter) =>
    s.store.equivalentSegments(contentHash, filter),
  );
  const reopened = new Store(s.cfg.dataDir);
  try {
    for (const [i, filter] of filters.entries()) {
      assert.deepEqual(
        reopened.equivalentSegments(contentHash, filter),
        before[i],
      );
      const { sql, params } = where(filter);
      const plan = reopened.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT count(DISTINCT g.session_id) FROM segments g JOIN sessions s ON s.id=g.session_id WHERE g.hash=? ${sql}`,
        )
        .all(contentHash, ...params);
      assert.ok(
        plan.some((row) => /SEARCH g .*hash=\?/.test(String(row.detail))),
        JSON.stringify(plan),
      );
    }
  } finally {
    reopened.close();
  }
});

test("identical inherited hits collapse before limit, select latest rather than longest and retain readable alternatives", async (t) => {
  const s = fixture(t);
  put(s, "old", [shared, "long old tail ".repeat(100)], { updatedAt: 1000 });
  put(s, "middle", [shared], { updatedAt: 2000, parentSessionId: "codex:old" });
  put(s, "new", [shared], { updatedAt: 3000, parentSessionId: "codex:middle" });
  put(s, "other", ["shared_history_marker independent evidence"], {
    updatedAt: 2500,
  });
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
  for (const value of r.text.matchAll(/ref="?(r\.[\w-]+)/g)) {
    const read = await s.read({ ref: value[1], view: "raw", refresh: false });
    assert.match(read.text, /shared_history_marker/);
  }
  const read = await s.read({
    session: "codex:new",
    message: 1,
    refresh: false,
  });
  assert.match(read.text, /forked-from=codex:middle/);
});

test("source-reported active wins over newer copies; branch-active messages are not mistaken for active sessions", async (t) => {
  const s = fixture(t);
  put(s, "active", [shared], { activity: "active", updatedAt: 1000 });
  put(s, "latest", [shared], { activity: "idle", updatedAt: 9000 });
  let r = await s.search({ ...options, limit: 1 });
  assert.match(r.text, /<result rank="1" session="codex:active"/);
  assert.match(r.text, /main="active"/);
  put(s, "active", [shared], { activity: "idle", updatedAt: 1000 });
  r = await s.search({ ...options, limit: 1 });
  assert.match(r.text, /<result rank="1" session="codex:latest"/);
  assert.match(r.text, /main="latest"/);
});

test("dedup respects cwd, source, date, exclusion and branch filters for every associated occurrence", async (t) => {
  const s = fixture(t);
  put(s, "visible", [shared], { updatedAt: 2000 });
  put(s, "wrong-project", [shared], { cwd: "/other", updatedAt: 9000 });
  put(s, "excluded", [shared], { updatedAt: 8000 });
  put(s, "pi-copy", [shared], { source: "pi", updatedAt: 7000 });
  put(s, "historical", [shared], { updatedAt: 6000 }, false);
  const r = await s.search({
    ...options,
    scope: "cwd",
    cwd: "/project",
    sources: ["codex"],
    exclude: ["codex:excluded"],
  });
  assert.match(r.text, /<result rank="1" session="codex:visible"/);
  assert.doesNotMatch(r.text, /wrong-project|excluded|pi-copy|historical/);
  const all = await s.search({
    ...options,
    branches: "all",
    sources: ["codex"],
    exclude: ["codex:wrong-project", "codex:excluded"],
  });
  assert.match(all.text, /codex:historical/);
  const timed = await s.search({ ...options, before: 1 });
  assert.match(timed.text, /No matching/);
});

test("unique revised evidence remains a separate hit even when its session shares an ancestor segment", async (t) => {
  const s = fixture(t);
  put(
    s,
    "ancestor",
    [shared, "shared_history_marker correction: angle zero is unknown"],
    { updatedAt: 1000 },
  );
  put(s, "descendant", [shared], {
    updatedAt: 2000,
    parentSessionId: "codex:ancestor",
  });
  const r = await s.search({ ...options, limit: 3 });
  assert.equal(r.metrics?.sessions, 2);
  assert.match(r.text, /correction: angle zero is unknown/);
  assert.match(r.text, /session="codex:descendant"/);
  assert.match(r.text, /session="codex:ancestor"/);
});

test("group pagination has no duplicate body and candidate duplicates do not crowd out distinct evidence", async (t) => {
  const s = fixture(t);
  for (let i = 0; i < 210; i++)
    put(s, `copy-${i}`, [shared], { updatedAt: i + 1000 });
  put(s, "distinct", ["shared_history_marker second distinct answer"], {
    updatedAt: 4000,
  });
  const first = await s.search({ ...options, limit: 1 });
  assert.ok(first.nextCursor);
  const second = await s.search({
    ...options,
    limit: 1,
    cursor: first.nextCursor,
  });
  const both = `${first.text}\n${second.text}`;
  assert.match(both, /codex:copy-209/);
  assert.match(both, /\+206 related sessions/);
  assert.match(both, /codex:distinct/);
  assert.equal(second.nextCursor, undefined);
  const candidates = s.store.lexical(options.query, {});
  assert.equal(candidates.length, 2);
});

test("new unique primary excerpt still lists associated inherited matches with accurate labels", async (t) => {
  const s = fixture(t);
  put(s, "old", [shared], { updatedAt: 1000 });
  put(
    s,
    "new",
    [
      shared,
      "latest calibration result " + "shared_history_marker ".repeat(20),
    ],
    { updatedAt: 2000, parentSessionId: "codex:old" },
  );
  const r = await s.search({ ...options, limit: 1 });
  assert.match(r.text, /<result rank="1" session="codex:new"/);
  assert.match(r.text, /latest calibration result/);
  assert.match(r.text, /main="latest"/);
  assert.match(r.text, /related \[codex:old\].*shared history hit ref=/);
});

test("vector candidate retrieval overfetches past copies to fill the distinct-content budget", async (t) => {
  const s = fixture(t);
  s.vectors.embedder.identity = async () => "dedup-fixed";
  s.vectors.embedder.embed = async (texts) =>
    texts.map((text) =>
      text.includes("other_vector_marker") ? [0.8, 0.6, 0, 0] : [1, 0, 0, 0],
    );
  s.vectors.embedder.query = async () => [1, 0, 0, 0];
  for (let i = 0; i < 70; i++) put(s, `vector-copy-${i}`, [shared]);
  put(s, "other-vector", ["other_vector_marker distinct evidence"]);
  await s.vectors.drain();
  const hits = await s.vectors.search("query", {}, 2, true, true);
  assert.equal(hits.length, 2);
  assert.equal(new Set(hits.map((h) => h.segment.hash)).size, 2);
  assert.ok(hits.some((h) => h.segment.sessionId === "codex:other-vector"));
});

test("Codex ignores metadata-only changes at the same timestamp and counters survive reopen", async (t) => {
  const s = fixture(t);
  const tr = put(s, "meta", [shared], {
    parentSessionId: "codex:root",
    activity: "idle",
  });
  assert.equal(s.store.unchanged(tr.info), true);
  assert.equal(
    s.store.unchanged({ ...tr.info, activity: "active", stamp: "different" }),
    true,
  );
  assert.equal(
    s.store.unchanged({ ...tr.info, updatedAt: tr.info.updatedAt + 1000 }),
    false,
  );
  assert.equal(s.store.getInfo("codex:meta")?.parentSessionId, "codex:root");
  assert.equal(s.store.sessionSize("codex:meta").messages, 1);
  assert.equal(s.store.sessionSize("codex:meta").chars, shared.length);
  const reopened = new Store(s.cfg.dataDir);
  try {
    assert.equal(reopened.getInfo("codex:meta")?.parentSessionId, "codex:root");
    assert.deepEqual(reopened.sessionSize("codex:meta"), {
      messages: 1,
      chars: shared.length,
    });
  } finally {
    reopened.close();
  }
});

test("existing index gets length counters without reparsing source histories", async (t) => {
  const s = fixture(t);
  put(s, "legacy", [shared]);
  s.store.db.exec("DROP TABLE session_relations");
  const upgraded = new Store(s.cfg.dataDir);
  try {
    assert.deepEqual(upgraded.sessionSize("codex:legacy"), {
      messages: 1,
      chars: shared.length,
    });
    assert.ok(upgraded.getInfo("codex:legacy"));
  } finally {
    upgraded.close();
  }
});
