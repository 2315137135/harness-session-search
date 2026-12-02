import { DatabaseSync, backup } from "node:sqlite";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  appendFileSync,
  statSync,
  readdirSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    stage: { type: "string", default: "prepare" },
    out: { type: "string", default: "eval/results/embedding-recall" },
    data: {
      type: "string",
      default: `${process.env.HOME}/.local/share/session-search`,
    },
    tasks: { type: "string", default: "eval/embedding-recall.tasks.json" },
    runtime: { type: "string", default: "/tmp/sess-embed-experiment" },
    model: { type: "string", default: "bge" },
    threads: { type: "string", default: "6" },
    limit: { type: "string" },
  },
});
const out = resolve(values.out);
mkdirSync(out, { recursive: true, mode: 0o700 });
const json = (name) => JSON.parse(readFileSync(join(out, name), "utf8"));
const save = (name, value) =>
  writeFileSync(join(out, name), JSON.stringify(value, null, 2));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const models = {
  bge: {
    repo: "Xenova/bge-small-zh-v1.5",
    dtype: "q8",
    pooling: "cls",
    prefix: "",
    queryPrefix: "为这个句子生成表示以用于检索相关文章：",
    window: 448,
    overlap: 64,
  },
  e5: {
    repo: "Xenova/multilingual-e5-small",
    dtype: "q8",
    pooling: "mean",
    prefix: "passage: ",
    queryPrefix: "query: ",
    window: 448,
    overlap: 64,
  },
  gemma: {
    repo: "onnx-community/embeddinggemma-300m-ONNX",
    dtype: "q4",
    pooling: "sentence_embedding",
    prefix: "title: none | text: ",
    queryPrefix: "task: search result | query: ",
    window: 1900,
    overlap: 128,
    maxLength: 2048,
    batch: 4,
  },
};

if (values.stage === "prepare") {
  const source = new DatabaseSync(join(values.data, "sessions.sqlite"), {
    readOnly: true,
  });
  if (!existsSync(join(out, "sessions.sqlite")))
    await backup(source, join(out, "sessions.sqlite"));
  source.close();
  const db = new DatabaseSync(join(out, "sessions.sqlite"));
  // A fixed cutoff excludes later searches, reports, and this model experiment.
  const cutoff = Date.parse("2026-11-30T00:00:00+08:00");
  db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
  try {
    for (const table of ["segment_fts", "operation_fts"])
      db.prepare(
        `DELETE FROM ${table} WHERE rowid IN
      (SELECT g.rowid FROM segments g JOIN sessions s ON s.id=g.session_id WHERE s.updated_at>=?)`,
      ).run(cutoff);
    db.prepare("DELETE FROM sessions WHERE updated_at>=?").run(cutoff);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  const parents = db
    .prepare(
      `SELECT g.id,g.session_id AS sid,g.hash,g.text FROM segments g
    JOIN sessions s ON s.id=g.session_id WHERE g.kind='dialogue' AND g.active=1
    AND s.updated_at<? ORDER BY g.id`,
    )
    .all(cutoff);
  const tasks = JSON.parse(readFileSync(resolve(values.tasks), "utf8"));
  const queries = tasks.flatMap((t) => {
    const rows = db
      .prepare("SELECT id FROM sessions WHERE instr(id,?)>0 AND updated_at<?")
      .all(t.target, cutoff);
    if (rows.length !== 1 || !parents.some((p) => p.sid === rows[0].id))
      throw new Error(`Invalid target ${t.id}`);
    return t.queries.map((query, i) => ({
      id: `${t.id}-${i}`,
      topic: t.id,
      category: ["keyword", "paraphrase", "english"][i],
      query,
      targets: [rows[0].id],
    }));
  });
  const manifest = {
    createdAt: new Date().toISOString(),
    cutoff,
    sessions: new Set(parents.map((p) => p.sid)).size,
    parentSegments: parents.length,
    chars: parents.reduce((s, p) => s + p.text.length, 0),
    corpusHash: sha(JSON.stringify(parents.map((p) => [p.id, p.hash]))),
    topics: tasks.length,
    queries: queries.length,
    metric:
      "Strict target-session Hit@k, not exhaustive relevance recall; one independently specified original session per query",
    acceptance: { hybridHit5: 0.9, maxDropFromQwen: 0.05 },
  };
  save("corpus.json", parents);
  save("queries.json", queries);
  save("manifest.json", manifest);
  console.log(JSON.stringify(manifest, null, 2));
  db.close();
} else if (values.stage === "embed") {
  const m = models[values.model];
  if (!m) throw new Error("Expected --model bge, e5, or gemma");
  const { pipeline, env, AutoModel, AutoTokenizer } = await import(
    pathToFileURL(
      resolve(
        values.runtime,
        "node_modules/@huggingface/transformers/dist/transformers.node.mjs",
      ),
    ).href
  );
  env.cacheDir = resolve(values.runtime, "models");
  env.backends.onnx.numThreads = Number(values.threads);
  const loaded = performance.now();
  const modelOptions = {
    dtype: m.dtype,
    device: "cpu",
    session_options: {
      intraOpNumThreads: Number(values.threads),
      interOpNumThreads: 1,
    },
  };
  let extractor;
  if (m.pooling === "sentence_embedding") {
    const tokenizer = await AutoTokenizer.from_pretrained(m.repo);
    const model = await AutoModel.from_pretrained(m.repo, modelOptions);
    extractor = async (texts) => {
      const inputs = await tokenizer(texts, {
        padding: true,
        truncation: false,
      });
      const { sentence_embedding } = await model(inputs);
      if (!sentence_embedding)
        throw new Error("Missing sentence_embedding output");
      return sentence_embedding;
    };
    extractor.tokenizer = tokenizer;
    extractor.dispose = () => model.dispose();
  } else extractor = await pipeline("feature-extraction", m.repo, modelOptions);
  const loadMs = performance.now() - loaded;
  console.log(`${values.model}: loaded in ${Math.round(loadMs)} ms`);
  const parents = json("corpus.json");
  const chunksPath = `${values.model}.chunks.json`;
  let chunks;
  const tokenStart = performance.now();
  if (existsSync(join(out, chunksPath))) chunks = json(chunksPath);
  else {
    chunks = [];
    const tokenize = (text) =>
      extractor.tokenizer.encode(text, { add_special_tokens: false });
    for (let pi = 0; pi < parents.length; pi++) {
      const ids = tokenize(parents[pi].text);
      for (let pos = 0; pos < ids.length; ) {
        let end = Math.min(pos + m.window, ids.length);
        let text, tokens;
        do {
          text =
            m.prefix +
            extractor.tokenizer.decode(ids.slice(pos, end), {
              skip_special_tokens: true,
            });
          tokens = extractor.tokenizer.encode(text).length;
          if (tokens > (m.maxLength ?? 512))
            end -= Math.max(16, tokens - (m.maxLength ?? 512) + 12);
        } while (tokens > (m.maxLength ?? 512) && end > pos);
        if (end <= pos) throw new Error("Unable to fit token window");
        chunks.push({ parent: pi, start: pos, end, tokens, text });
        if (end === ids.length) break;
        pos = Math.max(pos + 1, end - m.overlap);
      }
      if (pi % 1000 === 0)
        console.log(`${values.model}: tokenized ${pi}/${parents.length}`);
    }
    save(chunksPath, chunks);
  }
  const tokenizationMs = performance.now() - tokenStart;
  const maxChunks = values.limit
    ? Math.min(Number(values.limit), chunks.length)
    : chunks.length;
  const binaryPath = join(out, `${values.model}.f32`);
  const statePath = `${values.model}.state.json`;
  let state = existsSync(join(out, statePath))
    ? json(statePath)
    : { count: 0, dimension: 0, embeddingMs: 0, batches: 0 };
  if (!state.count) writeFileSync(binaryPath, "");
  else if (statSync(binaryPath).size !== state.count * state.dimension * 4)
    throw new Error("Checkpoint size mismatch");
  for (let i = state.count; i < maxChunks; i += m.batch ?? 16) {
    const batch = chunks.slice(i, Math.min(i + (m.batch ?? 16), maxChunks));
    const start = performance.now();
    const result = await extractor(
      batch.map((c) => c.text),
      { pooling: m.pooling, normalize: true, truncation: false },
    );
    state.embeddingMs += performance.now() - start;
    state.dimension = result.dims[1];
    if (
      result.dims[0] !== batch.length ||
      result.data.some((v) => !Number.isFinite(v))
    )
      throw new Error("Invalid vectors");
    appendFileSync(
      binaryPath,
      Buffer.from(
        result.data.buffer,
        result.data.byteOffset,
        result.data.byteLength,
      ),
    );
    state.count += batch.length;
    state.batches++;
    save(statePath, state);
    if (state.batches % 32 === 0 || state.count === maxChunks)
      console.log(
        `${values.model}: embedded ${state.count}/${chunks.length}, ${(state.embeddingMs / state.count).toFixed(1)} ms/chunk`,
      );
  }
  const queries = json("queries.json");
  const queryVectors = [],
    queryMs = [];
  await extractor(m.queryPrefix + queries[0].query, {
    pooling: m.pooling,
    normalize: true,
  });
  for (const q of queries) {
    const start = performance.now();
    const result = await extractor(m.queryPrefix + q.query, {
      pooling: m.pooling,
      normalize: true,
    });
    queryMs.push(performance.now() - start);
    queryVectors.push(Array.from(result.data));
  }
  save(`${values.model}.queries.json`, queryVectors);
  const byTokens = [...chunks].sort((a, b) => a.tokens - b.tokens);
  save(
    `${values.model}.probe.json`,
    Array.from(
      { length: 32 },
      (_, i) => byTokens[Math.floor((i * (byTokens.length - 1)) / 31)].text,
    ),
  );
  const files = [];
  function walk(dir) {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, f.name);
      if (f.isDirectory()) walk(path);
      else files.push({ file: path, bytes: statSync(path).size });
    }
  }
  walk(join(env.cacheDir, m.repo));
  save(`${values.model}.performance.json`, {
    ...m,
    threads: Number(values.threads),
    runtime: "@huggingface/transformers 4.3.2 / ONNX CPU",
    loadMs,
    tokenizationMs,
    ...state,
    totalChunks: chunks.length,
    maxTokens: Math.max(...chunks.map((c) => c.tokens)),
    meanTokens: chunks.reduce((s, c) => s + c.tokens, 0) / chunks.length,
    queryMs,
    modelFiles: files,
    downloadBytes: files.reduce((s, f) => s + f.bytes, 0),
    maxRssKiB: process.resourceUsage().maxRSS,
  });
  await extractor.dispose();
} else if (values.stage === "score") {
  const { config } = await import("../dist/src/config.js");
  const { SessionService } = await import("../dist/src/service.js");
  const service = new SessionService(config({ dataDir: out }));
  const manifest = json("manifest.json"),
    parents = json("corpus.json"),
    queries = json("queries.json");
  const result = { manifest, models: {}, keyword: [] };
  for (const q of queries) {
    const r = await service.search({
      query: q.query,
      scope: "all",
      before: manifest.cutoff,
      lexicalOnly: true,
      limit: 20,
    });
    result.keyword.push({ id: q.id, ids: r.results.map((r) => r.sessionId) });
  }
  const gemmaComplete =
    existsSync(join(out, "gemma.performance.json")) &&
    json("gemma.performance.json").count ===
      json("gemma.performance.json").totalChunks;
  const candidates =
    values.model === "all"
      ? ["qwen", "bge", "e5", ...(gemmaComplete ? ["gemma"] : [])]
      : [values.model];
  for (const name of candidates) {
    console.log(`scoring ${name}`);
    let chunks, vectors, dimension, qvectors;
    if (name === "qwen") {
      const rows = service.store.db
        .prepare(
          "SELECT model,count(*) n FROM vector_cache GROUP BY model ORDER BY n DESC",
        )
        .all();
      const model = rows.find((r) =>
        r.model.startsWith("qwen3-embedding:0.6b@"),
      )?.model;
      if (!model) throw new Error("No baseline cache");
      const get = service.store.db.prepare(
        "SELECT dim,vector FROM vector_cache WHERE model=? AND hash=?",
      );
      const all = parents.map((p) => get.get(model, p.hash));
      if (all.some((r) => !r)) throw new Error("Baseline cache incomplete");
      dimension = all[0].dim;
      vectors = new Float32Array(parents.length * dimension);
      all.forEach((r, i) =>
        vectors.set(
          new Float32Array(
            r.vector.buffer.slice(
              r.vector.byteOffset,
              r.vector.byteOffset + r.vector.byteLength,
            ),
          ),
          i * dimension,
        ),
      );
      chunks = parents.map((_, i) => ({ parent: i }));
      if (existsSync(join(out, "qwen.queries.json")))
        qvectors = json("qwen.queries.json");
      else {
        const start = performance.now(),
          latency = [];
        qvectors = [];
        for (const q of queries) {
          const t = performance.now();
          qvectors.push(await service.vectors.embedder.query(q.query));
          latency.push(performance.now() - t);
        }
        save("qwen.queries.json", qvectors);
        save("qwen.performance.json", {
          backend: "existing Ollama Q8_0 cache",
          dimension,
          queryMs: latency,
          wallMs: performance.now() - start,
        });
      }
    } else {
      const state = json(`${name}.state.json`);
      chunks = json(`${name}.chunks.json`);
      if (state.count !== chunks.length)
        throw new Error(`${name}: incomplete embedding run`);
      const bytes = readFileSync(join(out, `${name}.f32`));
      vectors = new Float32Array(
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ),
      );
      dimension = state.dimension;
      qvectors = json(`${name}.queries.json`);
      const byTokens = [...chunks].sort((a, b) => a.tokens - b.tokens);
      save(
        `${name}.probe.json`,
        Array.from(
          { length: 32 },
          (_, i) => byTokens[Math.floor((i * (byTokens.length - 1)) / 31)].text,
        ),
      );
    }
    if (
      vectors.length !== chunks.length * dimension ||
      qvectors.length !== queries.length
    )
      throw new Error("Vector or query count mismatch");
    for (let ci = 0; ci < chunks.length; ci += 127) {
      let norm = 0;
      for (let k = 0; k < dimension; k++)
        norm += vectors[ci * dimension + k] ** 2;
      if (Math.abs(norm - 1) > 0.001)
        throw new Error(`Non-normalized vector ${name}:${ci}`);
    }
    const ranked = [];
    for (let qi = 0; qi < queries.length; qi++) {
      const scores = new Float64Array(parents.length).fill(-Infinity),
        v = qvectors[qi];
      const start = performance.now();
      if (v.length !== dimension) throw new Error("Query dimension mismatch");
      for (let ci = 0; ci < chunks.length; ci++) {
        let dot = 0;
        const offset = ci * dimension;
        for (let k = 0; k < dimension; k++) dot += vectors[offset + k] * v[k];
        const pi = chunks[ci].parent;
        if (dot > scores[pi]) scores[pi] = dot;
      }
      const ordered = Array.from(scores, (score, pi) => ({ pi, score })).sort(
        (a, b) => b.score - a.score,
      );
      const sessionOrder = [...new Set(ordered.map((r) => parents[r.pi].sid))];
      const parentRows = ordered.slice(0, 200).map((r) => ({
        segment: service.store.segment(parents[r.pi].id),
        score: r.score,
      }));
      // Invoke the production fusion, thresholds, de-duplication, and session ranking unchanged.
      service.vectors.search = async () => parentRows;
      const hybrid = await service.search({
        query: queries[qi].query,
        scope: "all",
        before: manifest.cutoff,
        limit: 20,
      });
      // Rank-preserving scores isolate the effect of Qwen-specific cosine gates.
      service.vectors.search = async () =>
        parentRows.map((r, i) => ({
          ...r,
          score: 0.99 - i * 0.000001,
        }));
      const rankOnlyHybrid = await service.search({
        query: queries[qi].query,
        scope: "all",
        before: manifest.cutoff,
        limit: 20,
      });
      const pureRrf = new Map();
      for (const [list, weight] of [
        [result.keyword[qi].ids, 1],
        [sessionOrder.slice(0, 200), 1],
      ])
        list.forEach((id, i) =>
          pureRrf.set(id, (pureRrf.get(id) ?? 0) + weight / (60 + i + 1)),
        );
      ranked.push({
        ...queries[qi],
        vectorIds: sessionOrder.slice(0, 20),
        hybridIds: hybrid.results.map((r) => r.sessionId),
        rankOnlyHybridIds: rankOnlyHybrid.results.map((r) => r.sessionId),
        hybridRelatedIds: hybrid.results.map((r) =>
          [r.sessionId, ...r.related.map((a) => a.sessionId)].some((id) =>
            queries[qi].targets.includes(id),
          )
            ? queries[qi].targets[0]
            : r.sessionId,
        ),
        rankRrfIds: [...pureRrf]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 20)
          .map(([id]) => id),
        targetVectorRank:
          sessionOrder.findIndex((id) => queries[qi].targets.includes(id)) + 1,
        targetCosine: Math.max(
          ...ordered
            .filter((r) => queries[qi].targets.includes(parents[r.pi].sid))
            .map((r) => r.score),
        ),
        searchMs: performance.now() - start,
      });
    }
    result.models[name] = ranked;
  }
  await service.close();
  const metrics = (rows, field) => {
    const ranks = rows.map((r) => {
      const n = r[field].findIndex((id) => r.targets.includes(id));
      return n < 0 ? Infinity : n + 1;
    });
    return {
      n: ranks.length,
      hit1: ranks.filter((r) => r <= 1).length / ranks.length,
      hit5: ranks.filter((r) => r <= 5).length / ranks.length,
      hit10: ranks.filter((r) => r <= 10).length / ranks.length,
      mrr20: ranks.reduce((s, r) => s + 1 / r, 0) / ranks.length,
    };
  };
  const summary = {};
  for (const [name, rows] of Object.entries(result.models)) {
    summary[name] = {};
    for (const category of ["all", "keyword", "paraphrase", "english"]) {
      const selected = rows.filter(
        (r) => category === "all" || r.category === category,
      );
      summary[name][category] = Object.fromEntries(
        [
          "vectorIds",
          "hybridIds",
          "hybridRelatedIds",
          "rankOnlyHybridIds",
          "rankRrfIds",
        ].map((f) => [f, metrics(selected, f)]),
      );
    }
  }
  summary.keyword = metrics(
    queries.map((q, i) => ({ ...q, ids: result.keyword[i].ids })),
    "ids",
  );
  save("results.json", result);
  save("summary.json", summary);
  console.log(JSON.stringify(summary, null, 2));
} else throw new Error("Unknown stage");
