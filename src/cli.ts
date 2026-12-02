#!/usr/bin/env node
import { Command } from "commander";
import { config } from "./config.js";
import type { SessionService, Result } from "./service.js";
import packageInfo from "../package.json" with { type: "json" };
import type { Source, Part, Role } from "./types.js";

import { resultText } from "./presentation.js";

const program = new Command()
  .name("sess")
  .description("Search, read and resume Pi, Codex and Claude sessions")
  .version(packageInfo.version)
  .option("--data-dir <path>", "Index directory (SESS_DATA_DIR)")
  .option("--json", "Machine-readable response");
const sources = (value?: string): Source[] | undefined => {
  if (!value) return undefined;
  const a = value.split(",");
  if (a.some((x) => !["pi", "codex", "claude"].includes(x)))
    throw new Error("Sources: pi,codex,claude");
  return a as Source[];
};
const parts = (value?: string): Part[] | undefined => {
  if (!value) return undefined;
  const a = value.split(",");
  if (a.some((x) => !["dialogue", "tool_calls", "tool_results"].includes(x)))
    throw new Error("Parts: dialogue,tool_calls,tool_results");
  return a as Part[];
};
const collect = (value: string, previous: string[] = []): string[] => [
  ...previous,
  value,
];
const role = (value?: string): Role | undefined => {
  if (value && !["user", "assistant", "tool"].includes(value))
    throw new Error("Role: user,assistant,tool");
  return value as Role | undefined;
};
const date = (s?: string): number | undefined => {
  if (!s) return undefined;
  const n = Date.parse(s);
  if (!Number.isFinite(n)) throw new Error(`Invalid date: ${s}`);
  return n;
};
const tuiConfig = () =>
  config(program.opts().dataDir ? { dataDir: program.opts().dataDir } : {});
const skill = program
  .command("skill")
  .description("Show or install the bundled agent skill");
skill
  .command("show")
  .description("Print the bundled SKILL.md")
  .action(async () => {
    const { showSkill } = await import("./skill.js");
    const text = showSkill();
    if (program.opts().json) console.log(JSON.stringify({ text }));
    else process.stdout.write(text);
  });
skill
  .command("install")
  .description("Copy the skill to ~/.agents/skills/sess")
  .option("--force", "Replace an existing skill with the bundled version")
  .action(async (options) => {
    const { installSkill } = await import("./skill.js");
    const result = installSkill(options);
    console.log(program.opts().json ? JSON.stringify(result) : result.text);
  });
program.action(async () => {
  if (!process.stdin.isTTY || !process.stdout.isTTY || program.opts().json) {
    program.outputHelp();
    return;
  }
  const { openTui } = await import("./tui/app.js");
  await openTui(tuiConfig());
});
program
  .command("tui")
  .description("Search, browse and resume sessions in an interactive terminal")
  .argument("[query]", "Initial search query", "")
  .option("--all", "Start with every project")
  .action(async (query, o) => {
    const { openTui } = await import("./tui/app.js");
    await openTui(tuiConfig(), query, o.all);
  });
async function run(
  task: (s: SessionService) => Promise<unknown>,
): Promise<void> {
  const cfg = config(
    program.opts().dataDir ? { dataDir: program.opts().dataDir } : {},
  );
  const { SessionService } = await import("./service.js");
  const service = new SessionService(cfg);
  const interrupted = () => {
    void service.close().finally(() => process.exit(130));
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    const result = await task(service);
    if (program.opts().json) console.log(JSON.stringify(result));
    else
      console.log(
        typeof (result as Result)?.text === "string"
          ? resultText(result as Result)
          : JSON.stringify(result, null, 2),
      );
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    await service.close();
  }
}
const settings = program
  .command("config")
  .description("Open the settings TUI")
  .action(async () => {
    const { openConfigTui } = await import("./tui/config.js");
    await openConfigTui(tuiConfig());
  });
settings
  .command("embedding")
  .description("Edit optional semantic search settings")
  .option("--provider <provider>", "openai (compatible API) or ollama")
  .option("--url <url>", "API base URL, including /v1 if required")
  .option("--model <model>", "Embedding model ID")
  .option(
    "--api-key-env <name>",
    "Read the API key from this environment variable",
  )
  .option(
    "--revision <revision>",
    "Cache revision; change when replacing model weights",
  )
  .option("--query-instruction <text>", "Optional Qwen-style query instruction")
  .option("--status", "Show configuration without revealing credentials")
  .option("--disable", "Disable semantic search and preserve settings")
  .action(async (o) => {
    if (!Object.keys(o).length) {
      const { openConfigTui } = await import("./tui/config.js");
      await openConfigTui(tuiConfig(), "embedding");
    } else {
      const { configureEmbedding } = await import("./embedding-config.js");
      const result = await configureEmbedding(tuiConfig(), o);
      console.log(program.opts().json ? JSON.stringify(result) : result.text);
    }
  });
program
  .command("index")
  .description("Incrementally import histories; never starts an agent turn")
  .option("--source <sources>", "Comma-separated sources")
  .option("--ids <ids>", "Comma-separated native ID fragments")
  .option(
    "--limit <n>",
    "Maximum changed sessions, or segments with --vectors",
    Number,
  )
  .option("--vectors", "Only fill embeddings for already indexed sessions")
  .option("--no-embed", "Import keyword index only")
  .option("--force", "Re-read histories and rebuild dialogue projection")
  .action(async (o) => {
    if (o.vectors && (o.source || o.ids || o.force || o.embed === false))
      throw new Error(
        "--vectors cannot be combined with --source, --ids, --force or --no-embed",
      );
    await run(async (s) => {
      if (o.vectors) {
        if (!s.cfg.embedding.enabled)
          throw new Error(
            "Semantic search is disabled; run sess config to configure embedding",
          );
        return (await import("./lock.js")).writerLock(s.cfg.dataDir, () =>
          s.vectors.drain((t) => console.error(t), o.limit),
        );
      }
      return s.index({
        sources: sources(o.source),
        ids: o.ids?.split(","),
        force: o.force,
        embed: o.embed === false ? false : undefined,
        limit: o.limit,
        log: (t) => console.error(t),
      });
    });
  });
program
  .command("search")
  .description(
    'Search dialogue; query accepts -word and -"literal phrase" exclusions',
  )
  .argument("<query>")
  .option("--all", "Search every project; default is current cwd")
  .option("--ops", "Also search operation clues: tools, skills and directories")
  .option("--cwd <path>", "Exact originating directory")
  .option("--source <sources>")
  .option("-n, --limit <n>", "Sessions to return", Number)
  .option("--cursor <cursor>")
  .option("--branches <scope>", "active or all", "active")
  .option("--before <date>")
  .option("--after <date>")
  .option("--exclude <ids>", "Comma-separated full session IDs")
  .option(
    "--not <text>",
    "Exclude segments containing literal text (case-insensitive; repeatable)",
    collect,
  )
  .option("--lexical-only")
  .option("--exact", "Bypass approximate vector index")
  .action(async (query, o) =>
    run((s) =>
      s.search({
        query,
        ops: o.ops,
        scope: o.all ? "all" : "cwd",
        cwd: o.cwd,
        sources: sources(o.source),
        limit: o.limit,
        cursor: o.cursor,
        branches: branch(o.branches),
        before: date(o.before),
        after: date(o.after),
        exclude: o.exclude?.split(","),
        not: o.not,
        lexicalOnly: o.lexicalOnly,
        exact: o.exact,
      }),
    ),
  );
program
  .command("read")
  .argument(
    "[session]",
    "Session ID, current, or absolute Pi JSONL path",
    "current",
  )
  .option("--ref <ref>", "Read a message reference")
  .option(
    "--view <mode>",
    "preview (Markdown sections) or raw (verbatim)",
    "preview",
  )
  .option("--turn <n>", "1-based dialogue message number", Number)
  .option(
    "-n, --count <n>",
    "Timeline display items (a merged tool block counts as one)",
    Number,
  )
  .option(
    "--tail <n>",
    "Last N text messages (skips tool-only and injected context)",
    Number,
  )
  .option("--from <n>", "Start timeline at message N", Number)
  .option(
    "--text-only",
    "Timeline: skip tool-only messages and injected context",
  )
  .option("--role <role>", "Timeline: user,assistant,tool")
  .option(
    "--no-merge-tools",
    "Timeline: show each tool-only message separately",
  )
  .option("--cursor <cursor>")
  .option("--max-chars <n>", "Original text per page", Number)
  .option("--branches <scope>", "active or all", "active")
  .option("--include <parts>", "dialogue,tool_calls,tool_results")
  .option("--no-refresh", "Read indexed snapshot without contacting source")
  .action(async (session, o) =>
    run((s) =>
      s.read({
        session,
        ref: o.ref,
        view: o.view,
        turn: o.turn,
        count: o.count,
        tail: o.tail,
        from: o.from,
        textOnly: o.textOnly,
        role: role(o.role),
        mergeTools: o.mergeTools,
        cursor: o.cursor,
        maxChars: o.maxChars,
        branches: branch(o.branches),
        include: parts(o.include),
        refresh: o.refresh,
      }),
    ),
  );
program
  .command("grep")
  .argument("<session>")
  .argument("<pattern>")
  .option("--regex", "Regular expression (2-second per-message CPU limit)")
  .option("--role <role>", "Filter message role: user,assistant,tool")
  .option(
    "--not <text>",
    "Exclude messages containing literal text (case-insensitive; repeatable)",
    collect,
  )
  .option("-i, --ignore-case")
  .option("--in <parts>", "dialogue,tool_calls,tool_results")
  .option("-C, --context <n>", "Context lines", Number)
  .option("-n, --limit <n>", "Merged context windows to return", Number)
  .option("--cursor <cursor>")
  .option("--max-chars <n>", "Response text budget", Number)
  .option("--branches <scope>", "active or all", "active")
  .option("--no-refresh")
  .action(async (session, pattern, o) =>
    run((s) =>
      s.grep({
        session,
        pattern,
        role: role(o.role),
        not: o.not,
        match: o.regex ? "regex" : "literal",
        ignoreCase: o.ignoreCase,
        in: parts(o.in),
        context: o.context,
        limit: o.limit,
        cursor: o.cursor,
        maxChars: o.maxChars,
        branches: branch(o.branches),
        refresh: o.refresh,
      }),
    ),
  );
program
  .command("info")
  .description(
    "Show source metadata, file location and a resume command; never resumes a session",
  )
  .argument(
    "[session]",
    "Session ID, current, Pi JSONL path, or ref",
    "current",
  )
  .option("--no-refresh", "Use indexed metadata without loading source history")
  .action(async (session, o) => run((s) => s.info(session, o.refresh)));
program
  .command("current")
  .description("Show explicitly bound current session; never guesses latest")
  .action(async () => run((s) => s.current()));
program.command("stat").action(async () => run(async (s) => s.store.stats()));
program
  .command("optimize")
  .description("Clean deleted vectors and build ANN/scalar indexes")
  .action(async () =>
    run(async (s) =>
      (await import("./lock.js")).writerLock(s.cfg.dataDir, async () => {
        if (!s.cfg.embedding.enabled)
          return {
            optimized: false,
            reason:
              "Semantic search is disabled; run sess config to configure embedding",
          };
        await s.vectors.optimize();
        return { optimized: true };
      }),
    ),
  );
program
  .command("mcp")
  .description("Serve read-only retrieval and metadata tools over stdio")
  .action(async () => {
    const { serve } = await import("./mcp.js");
    await serve(
      config(program.opts().dataDir ? { dataDir: program.opts().dataDir } : {}),
    );
  });
function branch(v: string): "active" | "all" {
  if (v !== "active" && v !== "all") throw new Error("Branches: active or all");
  return v;
}
program.parseAsync().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
