import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const dirs = process.argv.slice(2).map((p) => resolve(p));
if (!dirs.length)
  throw new Error(
    "Usage: pi-search-summary.ts <result-directory> [...directories]",
  );
interface Metrics {
  run: string;
  directory: string;
  model: string;
  provider: string;
  attempts: number;
  executed: number;
  errors: number;
  requests: number;
  toolChars: number;
  cumulativePromptTokens: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  lastPromptTokens: number;
  estimatedCost: number;
  providerCostReported: boolean;
  firstPromptTokens: number;
  elapsedMs: number;
  unmatchedToolEvents: number;
  timelineRawIgnored: number;
  timelineRawRequests: number;
  emptyToolDialogueReads: number;
  searchCalls: number;
}
const rows: Metrics[] = [];
for (const dir of dirs) {
  const summaries = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  for (const summary of summaries) {
    const trace = readFileSync(join(dir, `${summary.id}.trace.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.call - b.call);
    const events = JSON.parse(
      readFileSync(join(dir, `${summary.id}.events.json`), "utf8"),
    );
    const ends = new Map(
      events
        .filter((e: any) => e.type === "tool_execution_end")
        .map((e: any) => [e.toolCallId, e]),
    );
    const messages = events
      .filter(
        (e: any) => e.type === "message_end" && e.message.role === "assistant",
      )
      .map((e: any) => e.message);
    const attempts = messages.flatMap((message: any, i: number) =>
      message.content
        .filter((b: any) => b.type === "toolCall")
        .map((b: any) => ({ ...b, request: i + 1 })),
    );
    const requestForCall = new Map(attempts.map((a: any) => [a.id, a.request]));
    const timeline = [
      `# ${summary.id} 搜索轨迹`,
      "",
      `题目：${summary.question}`,
      "",
      "每个请求的 token 来自 Pi 已完成的 assistant message usage；输入含缓存读写。",
      "",
    ];
    for (const [i, usage] of summary.usage.entries()) {
      const prompt =
        (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      timeline.push(
        `## 模型请求 ${i + 1}`,
        "",
        `输入 ${prompt}（新输入 ${usage.input ?? 0}，缓存读取 ${usage.cacheRead ?? 0}，缓存写入 ${usage.cacheWrite ?? 0}）；输出 ${usage.output ?? 0}。`,
        "",
      );
      for (const call of trace.filter(
        (c) => requestForCall.get(c.toolCallId) === i + 1,
      )) {
        timeline.push(
          `### 调用 ${call.call}`,
          "",
          "```sh",
          call.command,
          "```",
          "",
          `${call.chars} 字符；${call.elapsedMs} ms；${call.isError ? "错误/拒绝" : "成功"}。`,
          "",
          "```text",
          call.text.replace(/```/g, "~~~"),
          "```",
          "",
        );
      }
    }
    timeline.push("## 最终回答", "", summary.answer);
    writeFileSync(
      join(dir, `${summary.id}.trajectory.md`),
      timeline.join("\n"),
    );
    rows.push({
      run: summary.id,
      directory: basename(dir),
      model: summary.usage[0]?.model,
      provider: summary.usage[0]?.provider,
      attempts: trace.length,
      executed: trace.filter((c) => c.exitCode !== undefined).length,
      errors: trace.filter((c) => c.isError).length,
      requests: summary.requests,
      toolChars: summary.toolChars,
      cumulativePromptTokens: summary.cumulativePromptTokens,
      freshInputTokens: summary.totals.input,
      cacheReadTokens: summary.totals.cacheRead,
      outputTokens: summary.totals.output,
      lastPromptTokens: summary.lastPromptTokens,
      estimatedCost: summary.usage.reduce(
        (n: number, u: any) => n + (u.cost?.total ?? 0),
        0,
      ),
      providerCostReported: summary.usage.every(
        (u: any) => u.cost?.totalFromProvider === true,
      ),
      firstPromptTokens:
        summary.usage[0].input +
        summary.usage[0].cacheRead +
        summary.usage[0].cacheWrite,
      elapsedMs: summary.elapsedMs,
      unmatchedToolEvents: attempts.filter((a: any) => !ends.has(a.id)).length,
      timelineRawIgnored: trace.filter(
        (c) =>
          /--(?:from|tail)\b/.test(c.command) &&
          /--view(?:=|\s+)raw/.test(c.command) &&
          /\[preview(?: clipped)?\]/.test(c.text),
      ).length,
      timelineRawRequests: trace.filter(
        (c) =>
          /--(?:from|tail)\b/.test(c.command) &&
          /--view(?:=|\s+)raw/.test(c.command),
      ).length,
      emptyToolDialogueReads: trace.filter(
        (c) =>
          /original chars 0-0\/0/.test(c.text) &&
          !/tool data not included/.test(c.text),
      ).length,
      searchCalls: trace.filter((c) => /^sess search /.test(c.command)).length,
    });
  }
}
const basics = rows.filter((row) => /^creation-[ab]$/.test(row.run));
const guided = rows.filter((row) => row.run.startsWith("creation-guided"));
const avg = (group: typeof rows, key: keyof (typeof rows)[number]) =>
  group.reduce((n, row) => n + Number(row[key]), 0) / group.length;
const comparison =
  basics.length && guided.length
    ? Object.fromEntries(
        [
          "attempts",
          "toolChars",
          "cumulativePromptTokens",
          "outputTokens",
          "lastPromptTokens",
        ].map((key) => {
          const base = avg(basics, key as keyof (typeof rows)[number]),
            after = avg(guided, key as keyof (typeof rows)[number]);
          return [
            key,
            {
              baselineMean: base,
              guidedMean: after,
              reduction: 1 - after / base,
            },
          ];
        }),
      )
    : null;
writeFileSync(
  join(dirs[0]!, "combined-metrics.json"),
  JSON.stringify({ rows, comparison }, null, 2),
);
console.log(JSON.stringify({ rows, comparison }, null, 2));
