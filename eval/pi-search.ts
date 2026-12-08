import { spawn, execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  existsSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { createHash } from "node:crypto";
import { config } from "../src/config.js";
import { homedir } from "node:os";
const evalCwd = process.env.SESS_EVAL_CWD ?? homedir();

const root = resolve(import.meta.dirname, "..");
const baselineFlag = process.argv.indexOf("--baseline");
const baselineDir =
  baselineFlag < 0 ? undefined : process.argv[baselineFlag + 1];
if (baselineFlag >= 0 && (!baselineDir || baselineDir.startsWith("--")))
  throw new Error(
    "--baseline requires a result directory with manifest.json and index/",
  );
if (baselineDir && process.argv.includes("--guided"))
  throw new Error(
    "--baseline reuses the recorded prompt; do not combine with --guided",
  );
const baseline = baselineDir
  ? JSON.parse(
      readFileSync(join(resolve(baselineDir), "manifest.json"), "utf8"),
    )
  : undefined;
const output = resolve(
  process.argv[2] ??
    join(
      root,
      "eval/results",
      `pi-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    ),
);
mkdirSync(output, { recursive: true });
const snapshot = join(output, "index");
if (existsSync(join(snapshot, "sessions.sqlite")))
  throw new Error(
    "Result directory already contains an index; choose a fresh directory",
  );
mkdirSync(snapshot, { recursive: true });
const source = baselineDir
  ? join(resolve(baselineDir), "index")
  : config().dataDir;
const db = new DatabaseSync(join(source, "sessions.sqlite"), {
  readOnly: true,
});
try {
  await backup(db, join(snapshot, "sessions.sqlite"));
} finally {
  db.close();
}
if (existsSync(join(source, "config.json")))
  copyFileSync(join(source, "config.json"), join(snapshot, "config.json"));
execFileSync("cp", [
  "-a",
  "--reflink=auto",
  join(source, "vectors"),
  join(snapshot, "vectors"),
]);
const skill = readFileSync(join(root, "skills/sess/SKILL.md"), "utf8").replace(
  /^---[\s\S]*?---\s*/,
  "",
);
const guided = process.argv.includes("--guided");
const system =
  baseline?.system ??
  `你是只读历史检索评测员。你没有主代理历史或标准答案。只用 bash 中的 sess 查证；不读源码，不访问网络，不执行恢复命令。
关键事实必须读取原文确认。每题最多 14 次工具调用；得出足够证据就停止，找不到则如实报告。不可猜测或把助手建议当作用户决定。
最后用中文给出答案、原始会话 ID/消息号、调用次数，以及使用工具时最明显的卡点。不要为了评测功能而额外调用命令。
以下是当前 sess 技能说明（操作参考中的外部文件在本评测不可读取，用 sess --help 或 sess <命令> --help）：\n${skill}${
    guided
      ? `
补充操作约定：
- 历史检索不需要先执行 current。第一次 search 先取 3 条；命中目标会话后优先 grep 或读取返回的 ref，避免反复扩大全局搜索。
- --from/--tail --view raw 可以逐字读取时间线；只核对第 N 条消息时，使用 --message N --view raw 或 read --ref REF --view raw。
- 题目要求的原话、首版范围和恢复命令都有证据后即可结束；不需要额外证明工具名称首次出现的时间或追溯整段设计史。`
      : ""
  }`;
const allCases = [
  {
    id: "creation-a",
    cutoff: "2026-11-29T23:59:59+08:00",
    question:
      "帮我找最初创建 sess 这个独立会话检索 CLI 的那个会话。给出当时用户让它开始实现的原话、首版支持哪些 harness，以及能重新打开那场 Pi 会话的命令。注意区分较早的 pisess 讨论和后来 sess 的实现。",
  },
  {
    id: "creation-b",
    cutoff: "2026-11-29T23:59:59+08:00",
    question:
      "帮我找最初创建 sess 这个独立会话检索 CLI 的那个会话。给出当时用户让它开始实现的原话、首版支持哪些 harness，以及能重新打开那场 Pi 会话的命令。注意区分较早的 pisess 讨论和后来 sess 的实现。",
  },
  {
    id: "vla",
    cutoff: "2026-11-27T23:59:59+08:00",
    question:
      "之前在 L40 上部署 VLA 的那台服务器怎么连？请找 SSH 别名、登录地址和部署目录，并引用原始会话证据。我们讨论过几台 GPU 机器，注意别混淆。",
  },
  {
    id: "nodepicker",
    cutoff: "2026-11-27T23:59:59+08:00",
    question:
      "之前 FunSim 蓝图里，空白处右键创建节点和拖线落空创建节点原本是两套入口，后来统一成什么？请找旧入口函数名、统一后的模块或文件，以及关联任务号，引用原始会话证据。",
  },
];
const cases: typeof allCases =
  baseline?.cases ??
  (guided
    ? allCases
        .slice(0, 2)
        .map((c, i) => ({ ...c, id: `creation-guided-${i + 1}` }))
    : allCases);
writeFileSync(
  join(output, "manifest.json"),
  JSON.stringify(
    {
      createdAt: new Date().toISOString(),
      mode: "pi --no-session",
      guided,
      cwd: evalCwd,
      system,
      cases,
      snapshot,
      source,
      baseline: baselineDir ? resolve(baselineDir) : undefined,
      toolChecksums: Object.fromEntries(
        [
          "dist/src/cli.js",
          "dist/src/service.js",
          "dist/src/presentation.js",
          "dist/src/store.js",
          "skills/sess/SKILL.md",
          "eval/pi-search-extension.ts",
        ].map((file) => [
          file,
          createHash("sha256")
            .update(readFileSync(join(root, file)))
            .digest("hex"),
        ]),
      ),
    },
    null,
    2,
  ),
);
console.log(`Results: ${output}`);
async function run(c: (typeof cases)[number]) {
  const started = Date.now();
  const trace = join(output, `${c.id}.trace.jsonl`);
  const events: any[] = [];
  let buffer = "",
    stderr = "";
  const env = {
    ...process.env,
    SESS_DATA_DIR: snapshot,
    SESS_PI_TRACE: trace,
    SESS_PI_CLI: join(root, "dist/src/cli.js"),
    SESS_PI_CWD: evalCwd,
    SESS_PI_CUTOFF: c.cutoff,
  };
  for (const key of [
    "SESS_SESSION_ID",
    "PI_SESSION_FILE",
    "PI_SESSION_ID",
    "CODEX_THREAD_ID",
  ])
    delete env[key as keyof typeof env];
  const child = spawn(
    "pi",
    [
      "--no-session",
      "--mode",
      "json",
      "--print",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-themes",
      "--tools",
      "bash",
      "--extension",
      join(root, "eval/pi-search-extension.ts"),
      "--system-prompt",
      system,
      "--",
      c.question,
    ],
    { cwd: evalCwd, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.setEncoding("utf8").on("data", (data) => {
    buffer += data;
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        // Completed messages are sufficient for usage/trajectory; streaming thinking deltas are not retained.
        if (
          [
            "session",
            "message_end",
            "tool_execution_start",
            "tool_execution_end",
            "agent_settled",
            "auto_retry_start",
            "auto_retry_end",
            "compaction_start",
            "compaction_end",
          ].includes(event.type)
        ) {
          if (
            event.type === "message_end" &&
            event.message.role === "assistant"
          )
            event.message.content = event.message.content.filter(
              (b: any) => b.type !== "thinking",
            );
          events.push(event);
          writeFileSync(
            join(output, `${c.id}.events.json`),
            JSON.stringify(events, null, 2),
          );
          if (event.type === "tool_execution_start")
            console.log(`[${c.id}] ${event.args?.command}`);
        }
      } catch {
        stderr += `Non-JSON stdout: ${line}\n`;
      }
    }
  });
  child.stderr.setEncoding("utf8").on("data", (data) => {
    stderr += data;
  });
  const timer = setTimeout(() => child.kill("SIGTERM"), 12 * 60_000);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  clearTimeout(timer);
  writeFileSync(join(output, `${c.id}.stderr.txt`), stderr);
  const assistants = events
    .filter((e) => e.type === "message_end" && e.message.role === "assistant")
    .map((e) => e.message);
  const calls = existsSync(trace)
    ? readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s))
    : [];
  const usage = assistants.map((m, i) => ({
    request: i + 1,
    model: m.model,
    provider: m.provider,
    stopReason: m.stopReason,
    errorMessage: m.errorMessage,
    ...m.usage,
  }));
  const totals = usage.reduce(
    (a, u) => {
      for (const k of [
        "input",
        "output",
        "cacheRead",
        "cacheWrite",
        "totalTokens",
      ])
        a[k] = (a[k] ?? 0) + (u[k] ?? 0);
      return a;
    },
    {} as Record<string, number>,
  );
  const last = usage.at(-1);
  const answer =
    assistants
      .at(-1)
      ?.content.filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("\n") ?? "";
  const summary = {
    ...c,
    exitCode: code,
    elapsedMs: Date.now() - started,
    requests: usage.length,
    tools: calls.length,
    toolChars: calls.reduce((n, call) => n + call.chars, 0),
    toolBytes: calls.reduce((n, call) => n + call.bytes, 0),
    cumulativePromptTokens: totals.input + totals.cacheRead + totals.cacheWrite,
    totals,
    lastPromptTokens: last
      ? last.input + last.cacheRead + last.cacheWrite
      : null,
    usage,
    commands: calls
      .sort((a, b) => a.call - b.call)
      .map((call) => ({
        command: call.command,
        chars: call.chars,
        elapsedMs: call.elapsedMs,
        isError: call.isError,
      })),
    answer,
  };
  writeFileSync(
    join(output, `${c.id}.summary.json`),
    JSON.stringify(summary, null, 2),
  );
  writeFileSync(join(output, `${c.id}.answer.md`), answer);
  console.log(
    `[${c.id}] done: exit=${code} calls=${calls.length} requests=${usage.length} prompt=${summary.cumulativePromptTokens} output=${totals.output}`,
  );
  return summary;
}
const results = [];
for (let i = 0; i < cases.length; i += 3)
  results.push(...(await Promise.all(cases.slice(i, i + 3).map(run))));
writeFileSync(join(output, "summary.json"), JSON.stringify(results, null, 2));
console.log(`Complete: ${output}`);
