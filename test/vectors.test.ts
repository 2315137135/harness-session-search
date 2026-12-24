import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { Store } from "../src/store.js";
import { Vectors } from "../src/vectors.js";
import { segmentTranscript } from "../src/segments.js";
import type { Transcript } from "../src/types.js";

function batchFixture(t: test.TestContext, count: number) {
  const dir = mkdtempSync(join(tmpdir(), "session-vector-batches-"));
  const cfg = config({
    dataDir: dir,
    embedding: {
      enabled: true,
      baseUrl: "",
      model: "batch-test",
      revision: "1",
      queryInstruction: "",
      batchTokens: 8,
    },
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
    const tr: Transcript = {
      info: {
        source: "pi",
        nativeId: `session-${i}`,
        title: "batch",
        cwd: "/test",
        createdAt: 0,
        updatedAt: 1,
        stamp: "1",
        locator: `session-${i}`,
      },
      messages: [
        {
          nativeId: "m",
          seq: 1,
          role: "assistant",
          text: `unique content for vector ${i}`,
          ts: 1,
          final: true,
          active: true,
          injected: false,
          branch: "main",
          tools: [],
          locator: "m",
        },
      ],
      capabilities: { toolCalls: false, toolResults: false, branches: false },
    };
    db.put(tr, segmentTranscript(tr), "");
  }
  t.after(() => {
    for (const v of instances) v.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, make };
}

test("embedding token batches and 256-row vector writes are independent, including cache hits and limits", async (t) => {
  const { db, make } = batchFixture(t, 300);
  const vectors = make();
  let requests = 0;
  vectors.embedder.embed = async (texts) => {
    requests++;
    assert.equal(texts.length, 1);
    return texts.map(() => [1, 0, 0, 0]);
  };
  const first = await vectors.drain(undefined, 270);
  assert.equal(first.written, 270);
  assert.equal(first.embedded, 270);
  assert.equal(first.embeddingBatches, 270);
  assert.equal(first.writeBatches, 2);
  assert.equal(requests, 270);
  assert.equal((await vectors.drain()).written, 30);
  assert.equal(await (await vectors.open())!.countRows(), 300);
  db.db.exec("DELETE FROM vector_ready");
  vectors.embedder.embed = async () => {
    throw new Error("cached vectors must not invoke the model");
  };
  const cached = await vectors.drain();
  assert.equal(cached.embedded, 0);
  assert.equal(cached.cached, 300);
  assert.equal(cached.writeBatches, 2);
  assert.equal(cached.embeddingBatches, 0);
  assert.equal(await (await vectors.open())!.countRows(), 300);
  assert.equal((await vectors.drain()).written, 0);
});

test("an interrupted vector write retains cached embeddings and pending work for a fresh process", async (t) => {
  const { db, make } = batchFixture(t, 40);
  const interrupted = make();
  interrupted.embedder.embed = async (texts) => texts.map(() => [1, 0, 0, 0]);
  interrupted.open = async () => {
    throw new Error("simulated interrupted vector write");
  };
  await assert.rejects(interrupted.drain(), /simulated interrupted/);
  assert.equal(
    db.db.prepare("SELECT count(*) AS n FROM vector_ready").get()!.n,
    0,
  );
  assert.equal(
    db.db.prepare("SELECT count(*) AS n FROM vector_queue").get()!.n,
    40,
  );
  const resumed = make();
  resumed.embedder.embed = async () => {
    throw new Error("resume must use saved cache");
  };
  const result = await resumed.drain();
  assert.equal(result.cached, 40);
  assert.equal(result.embedded, 0);
  assert.equal(result.written, 40);
  assert.equal(result.writeBatches, 1);
  assert.equal(
    db.db.prepare("SELECT count(*) AS n FROM vector_queue").get()!.n,
    0,
  );
});

test("LanceDB round trip, content cache, restart-safe queue and stale-vector checks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-vectors-"));
  let requests = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/tags") {
      res.end(
        JSON.stringify({
          models: [{ name: "test", digest: "immutable-test-digest" }],
        }),
      );
      return;
    }
    let text = "";
    for await (const chunk of req) text += chunk;
    const data = JSON.parse(text);
    assert.equal(data.truncate, false);
    requests++;
    res.end(JSON.stringify({ embeddings: data.input.map(() => [1, 0, 0, 0]) }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  const cfg = config({
    dataDir: dir,
    embedding: {
      enabled: true,
      baseUrl: `http://127.0.0.1:${addr.port}`,
      model: "test",
      revision: "test",
      queryInstruction: "retrieve",
      batchTokens: 6000,
    },
  });
  const db = new Store(dir),
    vectors = new Vectors(db, cfg);
  t.after(async () => {
    db.close();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  const make = (id: string, text = "same conversation"): Transcript => ({
    info: {
      source: "pi",
      nativeId: id,
      title: id,
      cwd: "/test",
      createdAt: 0,
      updatedAt: 1,
      stamp: text,
      locator: id,
    },
    capabilities: { toolCalls: false, toolResults: false, branches: false },
    messages: [
      {
        nativeId: "m",
        seq: 1,
        role: "assistant",
        text,
        ts: 1,
        final: true,
        active: true,
        injected: false,
        branch: "main",
        tools: [],
        locator: "m",
      },
    ],
  });
  for (const id of ["a", "b"]) {
    const tr = make(id);
    tr.info.agent = id;
    db.put(tr, segmentTranscript(tr), "");
  }
  const first = await vectors.drain();
  assert.equal(first.embedded, 1);
  assert.equal(first.written, 2);
  assert.equal(requests, 1);
  assert.equal(
    (await vectors.search("conversation", { cwd: "/test" })).length,
    2,
  );
  assert.equal(
    (await vectors.search("conversation", { cwd: "/wrong" })).length,
    0,
  );
  assert.deepEqual(
    (await vectors.search("conversation", { agent: "b" })).map(
      (hit) => hit.segment.sessionId,
    ),
    ["pi:b"],
  );
  assert.deepEqual(
    await vectors.search("conversation", { agent: "missing" }),
    [],
  );
  const tr = make("a", "updated conversation");
  db.put(tr, segmentTranscript(tr), "");
  assert.equal(
    (await vectors.search("conversation", { cwd: "/test" })).length,
    1,
  );
  const again = await new Vectors(db, cfg).drain();
  assert.equal(again.embedded, 1);
  assert.equal(again.written, 1);
  assert.equal(
    (await vectors.search("conversation", { cwd: "/test" })).length,
    2,
  );
  await vectors.optimize();
});
