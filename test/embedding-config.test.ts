import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { config, saveEmbedding } from "../src/config.js";
import { segmentTranscript } from "../src/segments.js";
import { Store } from "../src/store.js";
import { Embedder, embeddingEndpoint, normalize, Vectors } from "../src/vectors.js";
import {
  cliJson,
  cliText,
  execCliInProc,
  makeMessage,
  makeTranscript,
  readJsonBody,
  startMockEmbedServer,
  useTempDir,
  withEnv,
} from "./helpers.js";

const cliEnv = {
  SESS_EMBED_API_KEY: "",
  SESS_EMBED_URL: "",
  SESS_SETUP_TEST_KEY: "setup-secret",
};

function setupFixture(t: test.TestContext) {
  const dir = useTempDir(t, "sess-setup-");
  const cli = (...args: string[]) => cliText(dir, ["--json", ...args], cliEnv);
  const cliObj = (...args: string[]) => cliJson(dir, args, cliEnv);
  return { dir, cli, cliObj };
}

async function mockApi(t: test.TestContext) {
  const requests: { path?: string; authorization?: string; body: any }[] = [];
  let mode = "valid";
  const server = await startMockEmbedServer(t, async (req, res) => {
    const data = await readJsonBody(req);
    requests.push({ path: req.url, authorization: req.headers.authorization, body: data });
    res.setHeader("Content-Type", "application/json");
    if (mode === "error" || mode === "invalid-json") {
      if (mode === "error") res.statusCode = 401;
      res.end("setup-secret indexed-private-text");
      return;
    }
    const rows = data.input.map((_: string, index: number) => ({ index, embedding: index ? [0, 4] : [3, 0] })).reverse();
    if (mode === "duplicate") rows[0].index = rows[1].index;
    if (mode === "dimensions") rows[0].embedding = [1, 2, 3];
    if (mode === "zero") rows[0].embedding = [0, 0];
    if (mode === "count") rows.pop();
    res.end(JSON.stringify({ data: rows }));
  });
  return { url: `${server.url}/v1`, requests, mode: (v: string) => { mode = v; } };
}

test("config embedding validates OpenAI-compatible API before saving, keeps key references private, and disables cleanly", async (t) => {
  const { dir, cli, cliObj } = setupFixture(t);
  const remote = await mockApi(t);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ roots: { pi: "/custom-history" }, extra: { retain: true } }));
  assert.equal(config({ dataDir: dir }).embedding.enabled, false);

  const result = await cli("config", "embedding", "--provider", "openai", "--url", remote.url, "--model", "test-embedding", "--api-key-env", "SESS_SETUP_TEST_KEY");
  const status = JSON.parse(result.stdout);
  assert.equal(status.enabled, true);
  assert.equal(status.dimension, 2);
  assert.equal(remote.requests.length, 2);
  for (const req of remote.requests) {
    assert.equal(req.path, "/v1/embeddings");
    assert.equal(req.authorization, "Bearer setup-secret");
    assert.equal(req.body.model, "test-embedding");
    assert.equal(req.body.encoding_format, "float");
  }
  assert.deepEqual(remote.requests[1]!.body.input, ["Find a previous conversation"]);

  const saved = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  assert.deepEqual(saved.roots, { pi: "/custom-history" });
  assert.deepEqual(saved.extra, { retain: true });
  assert.equal(saved.embedding.apiKeyEnv, "SESS_SETUP_TEST_KEY");
  assert.equal(saved.embedding.apiKey, undefined);
  assert.equal(statSync(join(dir, "config.json")).mode & 0o777, 0o600);
  assert.doesNotMatch(result.stdout + result.stderr + JSON.stringify(saved), /setup-secret/);

  assert.equal((await cliObj("config", "embedding", "--status")).credentials, "env:SESS_SETUP_TEST_KEY");
  assert.equal(remote.requests.length, 2);
  await cli("config", "embedding", "--disable");
  assert.equal(config({ dataDir: dir }).embedding.enabled, false);
  assert.equal(config({ dataDir: dir }).embedding.model, "test-embedding");
  const requestCount = remote.requests.length;
  await assert.rejects(cli("index", "--vectors"), /run sess config/);
  assert.equal((await cliObj("optimize")).optimized, false);
  assert.equal(remote.requests.length, requestCount);
});

test("failed embedding configuration never overwrites configuration or echoes API error bodies", async (t) => {
  const { dir, cli } = setupFixture(t);
  const remote = await mockApi(t);
  const previous = JSON.stringify({ roots: { pi: "/keep" }, embedding: { enabled: false, apiKey: "saved-secret" } });
  writeFileSync(join(dir, "config.json"), previous);
  for (const mode of ["error", "invalid-json", "duplicate", "dimensions", "zero", "count"]) {
    remote.mode(mode);
    await assert.rejects(
      cli("config", "embedding", "--provider", "openai", "--url", remote.url, "--model", "test", "--api-key-env", "SESS_SETUP_TEST_KEY"),
      (error: any) => {
        assert.doesNotMatch(error.stderr, /setup-secret|indexed-private-text|saved-secret/);
        return true;
      },
    );
    assert.equal(readFileSync(join(dir, "config.json"), "utf8"), previous);
  }
  const before = remote.requests.length;
  await assert.rejects(
    cli("config", "embedding", "--provider", "openai", "--url", remote.url, "--model", "test", "--api-key-env", "SESS_UNSET_EMBED_KEY"),
    /not set/,
  );
  assert.equal(remote.requests.length, before);
  assert.doesNotMatch((await cli("config", "embedding", "--status")).stdout, /saved-secret/);
});

test("fresh CLI indexing respects optional embeddings, including Commander --no-embed defaults", async (t) => {
  const { dir, cliObj } = setupFixture(t);
  const remote = await mockApi(t);
  const histories = join(dir, "histories");
  mkdirSync(histories);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ roots: { pi: histories }, embedding: { enabled: false, provider: "openai", baseUrl: remote.url, model: "test" } }),
  );
  const indexed = await cliObj("index", "--source", "pi");
  assert.equal(indexed.vectors, undefined);
  assert.deepEqual(indexed.errors, []);
  assert.equal(remote.requests.length, 0);
  assert.deepEqual((await cliObj("search", "hello", "--all")).results, []);
  assert.equal(remote.requests.length, 0);
});

test("OpenAI vectors preserve response ordering, isolate endpoints/revisions, and survive LanceDB writes", async (t) => {
  const { dir } = setupFixture(t);
  const remote = await mockApi(t);
  const cfg = config({ dataDir: dir });
  cfg.embedding = { ...cfg.embedding, enabled: true, provider: "openai", baseUrl: remote.url, model: "test", queryInstruction: "", apiKey: "direct-secret" };
  const embedder = new Embedder(cfg.embedding);
  assert.deepEqual(await embedder.embed(["first", "second"]), [[1, 0], [0, 1]]);
  assert.equal(remote.requests[0]!.authorization, "Bearer direct-secret");
  const identity = await embedder.identity();
  assert.notEqual(identity, await new Embedder({ ...cfg.embedding, revision: "replacement" }).identity());
  assert.notEqual(identity, await new Embedder({ ...cfg.embedding, baseUrl: `${remote.url}/other` }).identity());
  assert.doesNotMatch(identity, /direct-secret/);
  assert.equal(embeddingEndpoint({ ...cfg.embedding, baseUrl: `${remote.url}/embeddings/` }), `${remote.url}/embeddings`);
  for (const baseUrl of ["file:///tmp", "https://user:password@example.com/v1", "https://example.com?api_key=secret", "relative"])
    assert.throws(() => embeddingEndpoint({ ...cfg.embedding, baseUrl }));

  const store = new Store(dir);
  const vectors = new Vectors(store, cfg);
  t.after(() => {
    vectors.close();
    store.close();
  });
  const tr = makeTranscript(
    "api-fixture",
    [makeMessage(1, "search fixture", { role: "user", ts: 1 })],
    { title: "api", cwd: "/fixture", createdAt: 1, updatedAt: 1, stamp: "1", locator: "fixture" },
    { capabilities: { toolCalls: false, toolResults: false, branches: false } },
  );
  store.put(tr, segmentTranscript(tr), "");
  assert.equal((await vectors.drain()).written, 1);
  assert.equal((await vectors.search("fixture", { cwd: "/fixture" }))[0]!.segment.sessionId, "pi:api-fixture");
  saveEmbedding(dir, { ...cfg.embedding, enabled: false });
  assert.equal(config({ dataDir: dir }).embedding.enabled, false);
});

test("index --vectors only fills indexed segments, honors limits, and rejects import options", async (t) => {
  const { dir, cli, cliObj } = setupFixture(t);
  const remote = await mockApi(t);
  const cfg = config({ dataDir: dir });
  saveEmbedding(dir, { ...cfg.embedding, enabled: true, provider: "openai", baseUrl: remote.url, model: "fixture", queryInstruction: "" });
  const store = new Store(dir);
  for (const nativeId of ["first", "second"]) {
    const tr = makeTranscript(
      nativeId,
      [makeMessage(1, `unique ${nativeId}`, { role: "user", ts: 1 })],
      { cwd: "/fixture", createdAt: 1, updatedAt: 1, stamp: "1", locator: "/missing-history" },
      { capabilities: { toolCalls: false, toolResults: false, branches: false } },
    );
    store.put(tr, segmentTranscript(tr), "");
  }
  store.close();
  assert.equal((await cliObj("index", "--vectors", "--limit", "1")).written, 1);
  assert.equal(remote.requests.length, 1);
  assert.equal((await cliObj("index", "--vectors")).written, 1);
  const check = new Store(dir);
  assert.equal((check.stats().sources as { sessions: number }[])[0]!.sessions, 2);
  check.close();
  for (const options of [["--source", "pi"], ["--ids", "first"], ["--force"], ["--no-embed"]])
    await assert.rejects(cli("index", "--vectors", ...options), /cannot be combined/);
  await assert.rejects(cli("config"), /需要交互终端/);
  const help = (await execCliInProc(["--help"])).stdout;
  assert.match(help, /config/);
  assert.doesNotMatch(help, /setup|\n\s+vectors\b/);
});

test("malformed saved configuration errors never reveal contents or overwrite the file", async (t) => {
  const { dir, cli } = setupFixture(t);
  for (const text of [
    '{"embedding":{"apiKey":"private-config-secret",',
    "null",
    '{"embedding":{"enabled":"private-config-secret"}}',
    '{"embedding":{"batchTokens":0}}',
    '{"roots":[]}',
  ]) {
    writeFileSync(join(dir, "config.json"), text);
    await assert.rejects(cli("config", "embedding", "--status"), (error: any) => {
      assert.match(error.stderr, /Invalid (?:JSON|configuration)/);
      assert.doesNotMatch(error.stderr, /private-config-secret/);
      return true;
    });
    assert.throws(() => saveEmbedding(dir, config({ dataDir: dir }).embedding));
    assert.equal(readFileSync(join(dir, "config.json"), "utf8"), text);
  }
});

test("empty global credentials preserve saved keys, and extreme finite vectors stay normalized", async (t) => {
  const { dir } = setupFixture(t);
  const remote = await mockApi(t);
  withEnv(t, { SESS_EMBED_API_KEY: "" });
  const cfg = config({ dataDir: dir });
  await new Embedder({ ...cfg.embedding, provider: "openai", baseUrl: remote.url, apiKey: "saved-key" }).embed(["fixture"]);
  assert.equal(remote.requests[0]!.authorization, "Bearer saved-key");
  for (const magnitude of [1e308, 1e-308]) {
    const vector = normalize([magnitude, magnitude]);
    assert.ok(vector.every((v) => Number.isFinite(v) && Math.abs(v - Math.SQRT1_2) < 1e-12));
  }
});
