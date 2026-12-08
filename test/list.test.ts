import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionService } from "../src/service.js";
import { config } from "../src/config.js";
import type { Source, Transcript } from "../src/types.js";

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sess-list-"));
  const cfg = config({ dataDir: dir });
  const service = new SessionService({
    ...cfg,
    embedding: { ...cfg.embedding, enabled: false },
  });
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  service.adapter = async () => {
    throw new Error("Browsing must not contact a source");
  };
  const put = (
    id: string,
    updatedAt: number,
    cwd = process.cwd(),
    source: Source = "pi",
  ) => {
    const transcript: Transcript = {
      info: {
        source,
        nativeId: id,
        title: id,
        cwd,
        createdAt: 9999,
        updatedAt,
        locator: "/missing",
        stamp: "1",
        activity: "archived",
      },
      messages: [
        {
          nativeId: "m1",
          seq: 1,
          text: "hello",
          role: "user",
          ts: 0,
          final: true,
          injected: false,
          active: true,
          branch: "main",
          tools: [],
          locator: "m1",
        },
      ],
      capabilities: { toolCalls: true, toolResults: true, branches: true },
    };
    service.store.put(transcript, [], "");
  };
  return { service, dir, put };
}

test("list browses cached metadata with inclusive updated-time filters and stable tie pagination", async (t) => {
  const { service: s, put } = fixture(t);
  put("a", 100);
  put("b", 100);
  put("older", 50);
  put("elsewhere", 200, "/elsewhere");
  put("codex", 150, process.cwd(), "codex");
  const first = await s.list({ sources: ["pi"], limit: 1 });
  assert.deepEqual(
    first.sessions!.map((x) => x.sessionId),
    ["pi:b"],
  );
  assert.deepEqual(first.sessions![0].size, { messages: 1, chars: 5 });
  assert.equal(first.sessions![0].activity, "archived");
  assert.ok(first.sessions![0].indexedAt! <= first.latestImportAt!);
  const second = await s.list({
    sources: ["pi"],
    limit: 1,
    cursor: first.nextCursor,
  });
  assert.equal(second.sessions![0].sessionId, "pi:a");
  const third = await s.list({
    sources: ["pi"],
    limit: 1,
    cursor: second.nextCursor,
  });
  assert.equal(third.sessions![0].sessionId, "pi:older");
  assert.equal(third.nextCursor, undefined);
  assert.equal((await s.list()).sessions![0].sessionId, "codex:codex");
  assert.equal(
    (await s.list({ scope: "all" })).sessions![0].sessionId,
    "pi:elsewhere",
  );
  const bounded = await s.list({
    sources: ["pi"],
    after: 100,
    before: 100,
    exclude: ["pi:b"],
  });
  assert.deepEqual(
    bounded.sessions!.map((x) => x.sessionId),
    ["pi:a"],
  );
  assert.equal(
    (await s.list({ cwd: "/elsewhere" })).sessions![0].sessionId,
    "pi:elsewhere",
  );
  await assert.rejects(
    s.list({ sources: ["codex"], limit: 1, cursor: first.nextCursor }),
    /Cursor does not match list/,
  );
  await assert.rejects(
    s.list({ sources: ["pi"], limit: 2, cursor: first.nextCursor }),
    /Cursor does not match list/,
  );
});

test("list rejects invalid filters and distinguishes an empty index from unmatched filters", async (t) => {
  const { service: s, put } = fixture(t);
  const empty = await s.list();
  assert.deepEqual(empty.sessions, []);
  assert.equal(empty.latestImportAt, null);
  assert.match(empty.text, /No indexed sessions yet/);
  put("one", 1);
  const noMatch = await s.list({ sources: ["claude"] });
  assert.deepEqual(noMatch.sessions, []);
  assert.match(noMatch.text, /match these filters/);
  for (const options of [
    { limit: 0 },
    { limit: 51 },
    { limit: 1.5 },
    { sources: [] },
    { exclude: ["short-id"] },
  ])
    await assert.rejects(s.list(options as any));
  await assert.rejects(
    s.list({ scope: "all", cwd: "/project" }),
    /scope=all or cwd/,
  );
  await assert.rejects(s.list({ after: 2, before: 1 }), /after must be/);
});

test("exclude current needs a binding but no index entry, and Pi needs only its header", async (t) => {
  const keys = [
    "SESS_SESSION_ID",
    "CODEX_THREAD_ID",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
  ] as const;
  const saved = keys.map((k) => process.env[k]);
  keys.forEach((k) => delete process.env[k]);
  t.after(() =>
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    }),
  );
  const { service: s, dir, put } = fixture(t);
  put("current", 20);
  put("previous", 10);
  assert.equal((await s.list()).sessions!.length, 2);
  await assert.rejects(s.list({ exclude: ["current"] }), /not bound/);
  process.env.CODEX_THREAD_ID = "unindexed";
  assert.equal(
    (await s.list({ exclude: ["current"], limit: 1 })).sessions![0].sessionId,
    "pi:current",
  );
  process.env.PI_SESSION_ID = "current";
  await assert.rejects(s.list({ exclude: ["current"] }), /Conflicting/);
  delete process.env.CODEX_THREAD_ID;
  const piFile = join(dir, "current.jsonl");
  writeFileSync(piFile, '{"type":"session","id":"current"}\nnot valid JSON\n');
  process.env.PI_SESSION_FILE = piFile;
  const prior = await s.list({ exclude: ["current"], limit: 1 });
  assert.equal(prior.sessions![0].sessionId, "pi:previous");
  assert.deepEqual(prior.scope!.excluded, ["pi:current"]);
  process.env.SESS_SESSION_ID = "pi:previous";
  assert.equal(
    (await s.list({ exclude: ["current"], limit: 1 })).sessions![0].sessionId,
    "pi:current",
  );
});

test("list pages at the upper limit without losing the lookahead entry", async (t) => {
  const { service: s, put } = fixture(t);
  for (let i = 0; i < 51; i++) put(`session-${i}`, i);
  const page = await s.list({ limit: 50 });
  assert.equal(page.sessions!.length, 50);
  const tail = await s.list({ limit: 50, cursor: page.nextCursor });
  assert.deepEqual(
    tail.sessions!.map((x) => x.sessionId),
    ["pi:session-0"],
  );
  assert.equal(tail.nextCursor, undefined);
});
