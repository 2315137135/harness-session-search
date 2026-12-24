import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../src/config.js";
import { segmentTranscript } from "../src/segments.js";
import { Store } from "../src/store.js";
import { Vectors } from "../src/vectors.js";
import {
  makeMessage,
  makeTranscript,
  readJsonBody,
  startMockEmbedServer,
  useTempDir,
  withEnv,
} from "./helpers.js";

function batchFixture(t: test.TestContext, count: number) {
  const dir = useTempDir(t, "session-vector-batches-");
  const cfg = config({
    dataDir: dir,
    embedding: { enabled: true, baseUrl: "", model: "batch-test", revision: "1", queryInstruction: "", batchTokens: 8 },
  });
  const db = new Store(dir);
  const instances: Vectors[] = [];
  const make = () => {
    const v = new Vectors(db, cfg);
    v.embedder.identity = async () => "batch-test";
    instances.push(v);
    return v;
  };
  for (let i = 0; i < count; i++) {
    const tr = makeTranscript(
      `session-${i}`,
      [makeMessage(1, `unique content for vector ${i}`, { nativeId: "m", locator: "m", ts: 1 })],
      { title: "batch", cwd: "/test", createdAt: 0, updatedAt: 1, stamp: "1" },
      { capabilities: { toolCalls: false, toolResults: false, branches: false } },
    );
    db.put(tr, segmentTranscript(tr), "");
  }
  t.after(() => {
    for (const v of instances) v.close();
    db.close();
  });
  return { db, make };
}

test("embedding token batches and vector write batches are independent, including cache hits and limits", async (t) => {
  withEnv(t, { SESS_VECTOR_WRITE_BATCH: "8" });
  const { db, make } = batchFixture(t, 20);
  const vectors = make();
  let requests = 0;
  vectors.embedder.embed = async (texts) => {
    requests++;
    assert.equal(texts.length, 1);
    return texts.map(() => [1, 0, 0, 0]);
  };
  const first = await vectors.drain(undefined, 13);
  assert.deepEqual(first, { written: 13, embedded: 13, cached: 0, embeddingBatches: 13, writeBatches: 2 });
  assert.equal(requests, 13);
  assert.equal((await vectors.drain()).written, 7);
  assert.equal(await (await vectors.open())!.countRows(), 20);

  db.db.exec("DELETE FROM vector_ready");
  vectors.embedder.embed = async () => {
    throw new Error("cached vectors must not invoke the model");
  };
  const cached = await vectors.drain();
  assert.deepEqual(cached, { embedded: 0, cached: 20, written: 20, writeBatches: 3, embeddingBatches: 0 });
  assert.equal(await (await vectors.open())!.countRows(), 20);
  assert.equal((await vectors.drain()).written, 0);
});

test("an interrupted vector write retains cached embeddings and pending work for a fresh process", async (t) => {
  const { db, make } = batchFixture(t, 12);
  const interrupted = make();
  interrupted.embedder.embed = async (texts) => texts.map(() => [1, 0, 0, 0]);
  interrupted.open = async () => {
    throw new Error("simulated interrupted vector write");
  };
  await assert.rejects(interrupted.drain(), /simulated interrupted/);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM vector_ready").get()!.n, 0);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM vector_queue").get()!.n, 12);

  const resumed = make();
  resumed.embedder.embed = async () => {
    throw new Error("resume must use saved cache");
  };
  const result = await resumed.drain();
  assert.equal(result.cached, 12);
  assert.equal(result.embedded, 0);
  assert.equal(result.written, 12);
  assert.equal(result.writeBatches, 1);
  assert.equal(db.db.prepare("SELECT count(*) AS n FROM vector_queue").get()!.n, 0);
});

test("LanceDB round trip, content cache, restart-safe queue and stale-vector checks", async (t) => {
  const dir = useTempDir(t, "session-vectors-");
  let requests = 0;
  const server = await startMockEmbedServer(t, async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/tags") {
      res.end(JSON.stringify({ models: [{ name: "test", digest: "immutable-test-digest" }] }));
      return;
    }
    const data = await readJsonBody(req);
    assert.equal(data.truncate, false);
    requests++;
    res.end(JSON.stringify({ embeddings: data.input.map(() => [1, 0, 0, 0]) }));
  });
  const cfg = config({
    dataDir: dir,
    embedding: { enabled: true, baseUrl: server.url, model: "test", revision: "test", queryInstruction: "retrieve", batchTokens: 6000 },
  });
  const db = new Store(dir);
  const vectors = new Vectors(db, cfg);
  t.after(() => {
    vectors.close();
    db.close();
  });

  const make = (id: string, text = "same conversation") =>
    makeTranscript(
      id,
      [makeMessage(1, text, { nativeId: "m", locator: "m", ts: 1 })],
      { cwd: "/test", createdAt: 0, updatedAt: 1, stamp: text },
      { capabilities: { toolCalls: false, toolResults: false, branches: false } },
    );
  for (const id of ["a", "b"]) {
    const tr = make(id);
    tr.info.agent = id;
    db.put(tr, segmentTranscript(tr), "");
  }
  const first = await vectors.drain();
  assert.equal(first.embedded, 1);
  assert.equal(first.written, 2);
  assert.equal(requests, 1);
  assert.equal((await vectors.search("conversation", { cwd: "/test" })).length, 2);
  assert.equal((await vectors.search("conversation", { cwd: "/wrong" })).length, 0);
  assert.deepEqual((await vectors.search("conversation", { agent: "b" })).map((h) => h.segment.sessionId), ["pi:b"]);
  assert.deepEqual(await vectors.search("conversation", { agent: "missing" }), []);

  db.put(make("a", "updated conversation"), segmentTranscript(make("a", "updated conversation")), "");
  assert.equal((await vectors.search("conversation", { cwd: "/test" })).length, 1);
  const fresh = new Vectors(db, cfg);
  t.after(() => fresh.close());
  const again = await fresh.drain();
  assert.equal(again.embedded, 1);
  assert.equal(again.written, 1);
  assert.equal((await vectors.search("conversation", { cwd: "/test" })).length, 2);
  await vectors.optimize();
});
