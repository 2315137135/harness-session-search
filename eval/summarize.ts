import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

interface Call {
  action: string;
  chars: number;
  bytes: number;
  elapsedMs: number;
  args: Record<string, unknown>;
}
const summaries = Object.fromEntries(
  ["baseline", "new"].map((name) => {
    const calls = readFileSync(`eval/results/${name}.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s) as Call);
    const second = calls.findIndex((c, i) => i > 0 && c.action === "search");
    return [
      name,
      {
        calls: calls.length,
        chars: calls.reduce((n, c) => n + c.chars, 0),
        bytes: calls.reduce((n, c) => n + c.bytes, 0),
        toolWallMs: calls.reduce((n, c) => n + c.elapsedMs, 0),
        perQuestion: [second, calls.length - second],
      },
    ];
  }),
);
let provenance: Record<string, unknown> = {};
try {
  provenance = JSON.parse(readFileSync("eval/results/provenance.json", "utf8"));
} catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
}
const report = { ...provenance, summaries };
mkdirSync("eval/results", { recursive: true });
writeFileSync(
  "eval/results/agent-comparison.json",
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
