import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    out: { type: "string", default: "eval/results/embedding-recall-20261202" },
    runtime: { type: "string", default: "/tmp/sess-embed-experiment" },
    model: { type: "string", default: "bge" },
    threads: { type: "string", default: "6" },
  },
});
const out = resolve(values.out);
const read = (name) => JSON.parse(readFileSync(join(out, name), "utf8"));
const m = read(`${values.model}.performance.json`);
const queries = read("queries.json");
const documents = read(`${values.model}.probe.json`);
const start = performance.now();
const { pipeline, env, AutoModel, AutoTokenizer } = await import(
  pathToFileURL(
    resolve(
      values.runtime,
      "node_modules/@huggingface/transformers/dist/transformers.node.mjs",
    ),
  ).href
);
env.cacheDir = resolve(values.runtime, "models");
const options = {
  dtype: m.dtype,
  device: "cpu",
  session_options: {
    intraOpNumThreads: Number(values.threads),
    interOpNumThreads: 1,
  },
};
let embed, dispose;
if (m.pooling === "sentence_embedding") {
  const tokenizer = await AutoTokenizer.from_pretrained(m.repo);
  const model = await AutoModel.from_pretrained(m.repo, options);
  embed = async (texts) =>
    (await model(await tokenizer(texts, { padding: true, truncation: false })))
      .sentence_embedding;
  dispose = () => model.dispose();
} else {
  const p = await pipeline("feature-extraction", m.repo, options);
  embed = (texts) =>
    p(texts, { pooling: m.pooling, normalize: true, truncation: false });
  dispose = () => p.dispose();
}
const loadMs = performance.now() - start;
const loadedRssMiB = process.memoryUsage().rss / 1024 ** 2;
await embed(m.queryPrefix + queries[0].query);
const queryMs = [];
for (const q of queries) {
  const t = performance.now();
  await embed(m.queryPrefix + q.query);
  queryMs.push(performance.now() - t);
}
const afterQueriesRssMiB = process.memoryUsage().rss / 1024 ** 2;
const batchTimes = [];
const batchSize = m.batch ?? 16;
for (let i = 0; i < documents.length; i += batchSize) {
  const t = performance.now();
  await embed(documents.slice(i, i + batchSize));
  batchTimes.push(performance.now() - t);
}
const sorted = [...queryMs].sort((a, b) => a - b);
const result = {
  model: values.model,
  threads: Number(values.threads),
  loadMs,
  loadedRssMiB,
  afterQueriesRssMiB,
  peakRssMiB: process.resourceUsage().maxRSS / 1024,
  queryMs,
  queryP50Ms: sorted[Math.floor(sorted.length * 0.5)],
  queryP95Ms: sorted[Math.floor(sorted.length * 0.95)],
  batchSize,
  documents: documents.length,
  documentMs: batchTimes.reduce((a, b) => a + b, 0),
  note: "CPU-only, downloaded model cache, separate process; RSS includes Node.js and runtime. Load time excludes model download.",
};
writeFileSync(
  join(out, `${values.model}.probe-results.json`),
  JSON.stringify(result, null, 2),
);
console.log(JSON.stringify(result, null, 2));
await dispose();
