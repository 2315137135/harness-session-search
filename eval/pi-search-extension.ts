import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Parse a single CLI invocation without executing shell substitutions or pipelines. */
function words(command: string): string[] {
  const out: string[] = [];
  let word = "",
    quote = "",
    started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = "";
      else word += c;
    } else if (c === "\\") {
      if (i + 1 === command.length) throw new Error("Unfinished shell escape");
      word += command[++i];
      started = true;
    } else if (quote === '"') {
      if (c === '"') quote = "";
      else if (c === "$" || c === "`")
        throw new Error("Shell interpolation is unavailable");
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(word);
      word = "";
      started = false;
    } else if (/[|;&<>$`]/.test(c))
      throw new Error(
        "Use a single sess command, without pipes, redirection or substitution",
      );
    else {
      word += c;
      started = true;
    }
  }
  if (quote) throw new Error("Unclosed shell quote");
  if (started) out.push(word);
  return out;
}

export default function (pi: ExtensionAPI) {
  let calls = 0;
  pi.registerTool({
    name: "bash",
    label: "sess CLI",
    description:
      "Execute one read-only sess CLI command. search, read, grep, info and --help are available. No other programs, pipes, redirects or filesystem access. Output is returned verbatim. Historical cutoff and an isolated index are applied by the evaluator.",
    parameters: Type.Object({
      command: Type.String(),
      timeout: Type.Optional(Type.Number()),
    }),
    async execute(toolCallId, params, signal) {
      const started = Date.now();
      const record: Record<string, unknown> = {
        toolCallId,
        command: params.command,
        startedAt: new Date().toISOString(),
        call: ++calls,
      };
      let text: string,
        isError = false;
      try {
        if (calls > Number(process.env.SESS_PI_MAX_CALLS ?? 14))
          throw new Error(
            "Search call budget exhausted. Stop and report verified facts and remaining gaps.",
          );
        const argv = words(params.command);
        if (argv.shift() !== "sess")
          throw new Error(
            "Only sess CLI is available; start the command with sess",
          );
        if (argv.some((a) => a === "--data-dir" || a.startsWith("--data-dir=")))
          throw new Error("The evaluation data directory cannot be changed");
        const action = argv.find((a) =>
          ["search", "read", "grep", "info", "current", "help"].includes(a),
        );
        if (!action && !argv.includes("--help") && !argv.includes("-h"))
          throw new Error(
            "Read-only actions: search,read,grep,info,current,help",
          );
        if (action === "search")
          argv.push("--before", process.env.SESS_PI_CUTOFF!);
        if (["read", "grep", "info"].includes(action ?? ""))
          argv.push("--no-refresh");
        record.argv = argv;
        text = await new Promise<string>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              "--disable-warning=ExperimentalWarning",
              process.env.SESS_PI_CLI!,
              ...argv,
            ],
            {
              cwd: process.env.SESS_PI_CWD!,
              env: process.env,
              stdio: ["ignore", "pipe", "pipe"],
              signal,
            },
          );
          let stdout = "",
            stderr = "";
          child.stdout.setEncoding("utf8").on("data", (b) => {
            stdout += b;
          });
          child.stderr.setEncoding("utf8").on("data", (b) => {
            stderr += b;
          });
          const timer = setTimeout(() => child.kill("SIGTERM"), 60_000);
          child.on("error", (e) => {
            clearTimeout(timer);
            reject(e);
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            record.exitCode = code;
            isError = code !== 0;
            resolve(stdout + stderr);
          });
        });
      } catch (e) {
        text = (e as Error).message;
        isError = true;
      }
      Object.assign(record, {
        text,
        chars: text.length,
        bytes: Buffer.byteLength(text),
        elapsedMs: Date.now() - started,
        isError,
      });
      appendFileSync(process.env.SESS_PI_TRACE!, JSON.stringify(record) + "\n");
      return {
        content: [{ type: "text", text }],
        details: { chars: text.length, elapsedMs: record.elapsedMs },
        isError,
      };
    },
  });
}
