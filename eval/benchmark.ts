import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { config } from "../src/config.js";
import { SessionService } from "../src/service.js";

const queries: { query: string; target: string }[] = JSON.parse(
  readFileSync(
    process.env.SESS_BENCHMARK_TASKS ??
      new URL("./benchmark.tasks.json", import.meta.url),
    "utf8",
  ),
);

const cutoff = Date.parse("2026-11-27T23:59:59+08:00");
const service = new SessionService(config());
const report: any = {
  createdAt: new Date().toISOString(),
  cutoff: new Date(cutoff).toISOString(),
  queries: [],
  ann: [],
  stats: service.store.stats(),
};
try {
  for (const q of queries) {
    const row: any = { ...q };
    for (const backend of ["baseline", "new"]) {
      const started = Date.now();
      const out = spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--import",
          "tsx",
          "eval/tool.ts",
          backend,
          "search",
          JSON.stringify({ query: q.query, limit: 5 }),
        ],
        {
          encoding: "utf8",
          env: { ...process.env, SESS_EVAL_LOG: "" },
          maxBuffer: 1024 * 1024,
        },
      );
      if (out.status !== 0) throw new Error(out.stderr);
      const ids = [...out.stdout.matchAll(/^\d+\. \[([^\]]+)\]/gm)].map(
        (m) => m[1],
      );
      row[backend] = {
        ids,
        rank: ids.findIndex((id) => id.includes(q.target)) + 1,
        chars: out.stdout.trimEnd().length,
        wallMs: Date.now() - started,
      };
    }
    report.queries.push(row);
    const filter = {
      sources: ["pi" as const],
      branches: "all" as const,
      before: cutoff,
    };
    const start = Date.now();
    const exact = await service.vectors.search(q.query, filter, 10, true);
    const exactMs = Date.now() - start;
    const annStart = Date.now();
    const approximate = await service.vectors.search(
      q.query,
      filter,
      10,
      false,
    );
    const ids = new Set(exact.map((h) => h.segment.id));
    report.ann.push({
      query: q.query,
      recallAt10:
        approximate.filter((h) => ids.has(h.segment.id)).length /
        Math.max(1, exact.length),
      exactMs,
      annMs: Date.now() - annStart,
    });
  }
  report.maxRssKiB = process.resourceUsage().maxRSS;
  mkdirSync("eval/results", { recursive: true });
  writeFileSync(
    "eval/results/retrieval-benchmark.json",
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report, null, 2));
} finally {
  await service.close();
}
