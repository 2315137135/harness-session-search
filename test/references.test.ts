import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.js";
import { cursor, ref } from "../src/util.js";

function seed(store: Store) {
  store.db
    .prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      "pi:session",
      "pi",
      "session",
      "title",
      "/project",
      0,
      0,
      "missing",
      "a",
      "v1",
      "{}",
    );
}

test("short references are stable, 18 characters, persistent and compatible with long refs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "short-ref-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let store = new Store(dir);
  seed(store);
  const a = store.reference("pi:session", "message", 123, "tool_results");
  assert.match(a, /^r\.[A-Za-z0-9_-]{16}$/);
  assert.equal(a.length, 18);
  assert.equal(
    store.reference("pi:session", "message", 123, "tool_results"),
    a,
  );
  assert.notEqual(
    store.reference("pi:session", "message", 124, "tool_results"),
    a,
  );
  assert.notEqual(
    store.reference("pi:session", "message", 123, "tool_calls"),
    a,
  );
  const expected = {
    session: "pi:session",
    message: "message",
    offset: 123,
    part: "tool_results",
  };
  assert.deepEqual(store.parseReference(a), expected);
  assert.deepEqual(
    store.parseReference(ref("pi:session", "message", 123, "tool_results")),
    expected,
  );
  store.close();
  store = new Store(dir);
  try {
    assert.deepEqual(store.parseReference(a), expected);
    const second = new Store(dir);
    try {
      assert.equal(
        second.reference("pi:session", "message", 123, "tool_results"),
        a,
      );
    } finally {
      second.close();
    }
    assert.throws(
      () => store.parseReference("r.unknown"),
      /not found in this index/,
    );
  } finally {
    store.close();
  }
});

test("short refs report a missing local mapping and reject collisions rather than point elsewhere", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "short-ref-collision-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  seed(store);
  const value = store.reference("pi:session", "message");
  store.db
    .prepare("UPDATE read_refs SET target=? WHERE id=?")
    .run(ref("pi:session", "other"), value);
  assert.throws(() => store.reference("pi:session", "message"), /collision/);
  store.db.prepare("DELETE FROM read_refs").run();
  assert.throws(
    () => store.parseReference(value),
    /search again|original data directory/,
  );
});

test("short cursors persist across processes, preserve full state and accept legacy cursors", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "short-cursor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let store = new Store(dir);
  const state = {
    sig: "a".repeat(64),
    sid: "pi:session",
    after: 12,
    offset: 300,
    mid: "message",
  };
  const value = store.cursor(state);
  assert.match(value, /^c\.[A-Za-z0-9_-]{16}$/);
  assert.equal(value.length, 18);
  assert.equal(store.cursor(state), value);
  assert.notEqual(store.cursor({ ...state, offset: 301 }), value);
  assert.deepEqual(store.parseCursor(value), state);
  assert.deepEqual(store.parseCursor(cursor(state)), state);
  store.close();
  store = new Store(dir);
  try {
    assert.deepEqual(store.parseCursor(value), state);
    assert.equal(store.cursor(state), value);
    store.db
      .prepare("UPDATE navigation_cursors SET payload=? WHERE id=?")
      .run("{}", value);
    assert.throws(() => store.cursor(state), /collision/);
    store.db.prepare("DELETE FROM navigation_cursors").run();
    assert.throws(
      () => store.parseCursor(value),
      /repeat the request without cursor/,
    );
  } finally {
    store.close();
  }
});
