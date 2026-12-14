#!/usr/bin/env node
import { SOURCES } from "./types.js";
import { Command } from "commander";
import { config } from "./config.js";
import type { SessionService, Result } from "./service.js";
import packageInfo from "../package.json" with { type: "json" };
import { source, part, parseParameter } from "./parameters.js";

import { resultText } from "./presentation.js";

const program = new Command()
  .name("sess")
  .description("Browse, search, read and resume local coding sessions")
  .version(packageInfo.version)
  .addHelpText(
    "after",
    `
Start here:
  sess dict
  sess list -n 5
  sess search "auth retry" --all -n 3
  sess read --ref <ref> --view raw
  sess read --tail 8
  sess grep <session> "ECONNRESET" --in tool_results -C 1
`,
  )
  .option("--data-dir <path>", "Index directory (SESS_DATA_DIR)")
  .option("--json", "Machine-readable response");
const csv = (value: string): string[] => [
  ...new Set(value.split(",").map((item) => item.trim())),
];
const sources = (value?: string) =>
  value === undefined
    ? undefined
    : parseParameter("source", source.array().min(1), csv(value));
const parts = (value?: string) =>
  value === undefined
    ? undefined
    : parseParameter("parts", part.array().min(1), csv(value));
const collect = (value: string, previous: string[] = []): string[] => [
  ...previous,
  value,
];
const date = (s?: string): number | undefined => {
  if (s === undefined) return undefined;
  const n = Date.parse(s);
  if (!Number.isFinite(n)) throw new Error(`Invalid date: ${s}`);
  return n;
};
const tuiConfig = () =>
  config(program.opts().dataDir ? { dataDir: program.opts().dataDir } : {});
program.action(async () => {
  if (!process.stdin.isTTY || !process.stdout.isTTY || program.opts().json) {
    program.outputHelp();
    return;
  }
  const { openTui } = await import("./tui/app.js");
  await openTui(tuiConfig());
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
          ? resultText(result as Result, "cli")
          : JSON.stringify(result, null, 2),
      );
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    await service.close();
  }
}
program
  .command("list")
  .helpGroup("Search & read:")
  .description(
    "List indexed sessions by most recently updated, without a query",
  )
  .option("--all", "List every project; default is current cwd")
  .option("--cwd <path>", "Exact originating directory")
  .option(
    "--source <sources>",
    `Sources: ${SOURCES.join(",")} (comma-separated)`,
  )
  .option("--after <date>", "Updated at or after this date (inclusive)")
  .option("--before <date>", "Updated at or before this date (inclusive)")
  .option("--exclude <ids>", "Comma-separated full session IDs or current")
  .option("-n, --limit <n>", "Sessions per page (1-50, default: 10)", Number)
  .option("--cursor <cursor>", "Continue a page with the same arguments")
  .addHelpText(
    "after",
    `
Examples:
  sess list --all --source codex -n 5
  sess list --exclude current -n 1

Indexed metadata only; run sess index for newer histories.
Paging is stable while the index is unchanged; restart after concurrent imports.
`,
  )
  .action(async (o) =>
    run((s) =>
      s.list({
        scope: o.all ? "all" : "cwd",
        cwd: o.cwd,
        sources: sources(o.source),
        after: date(o.after),
        before: date(o.before),
        exclude: o.exclude === undefined ? undefined : csv(o.exclude),
        limit: o.limit,
        cursor: o.cursor,
      }),
    ),
  );
program
  .command("search")
  .helpGroup("Search & read:")
  .description("Find sessions by terms, meaning or tool payloads")
  .argument("<query>")
  .option("--all", "Search every project; default is current cwd")
  .option(
    "--ops",
    "Also search indexed tools/skills/directories, not full commands or output",
  )
  .option(
    "--in <parts>",
    "Literal source payload scan: tool_calls,tool_results (indexed sessions only; may be slower)",
  )
  .option("--cwd <path>", "Exact originating directory")
  .option(
    "--source <sources>",
    `Sources: ${SOURCES.join(",")} (comma-separated)`,
  )
  .option("-n, --limit <n>", "Sessions per page (1-20, default: 5)", Number)
  .option("--cursor <cursor>", "Continue a page with the same arguments")
  .option("--branches <scope>", "active or all (default: active)")
  .option("--before <date>", "At or before this date (e.g. 2026-12-01)")
  .option("--after <date>", "At or after this date (e.g. 2026-12-01)")
  .option("--exclude <ids>", "Comma-separated full session IDs")
  .option(
    "--not <text>",
    "Exclude segments containing literal text (case-insensitive; repeatable)",
    collect,
  )
  .option("--lexical-only", "Use keyword search only")
  .option("--exact", "Bypass approximate vector index")
  .action(async (query, o) =>
    run((s) =>
      s.search({
        query,
        ops: o.ops,
        in: parts(o.in),
        scope: o.all ? "all" : "cwd",
        cwd: o.cwd,
        sources: sources(o.source),
        limit: o.limit,
        cursor: o.cursor,
        branches: o.branches,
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
  .helpGroup("Search & read:")
  .description("Read a timeline, message or ref (default: current)")
  .argument("[session]", "Session ID, current, or absolute Pi JSONL path")
  .optionsGroup("Position (ref, message, tail, or from/to):")
  .option(
    "--tail <n>",
    "Last N text messages, skipping tools and injected context (1-100)",
    Number,
  )
  .option("--ref <ref>", "Read a ref returned by search, grep or read")
  .option("--message <n>", "Read one message by its #N (1-based)", Number)
  .option("--from <n>", "Start at message #N, inclusive", Number)
  .option("--to <n>", "Stop at message #N, inclusive", Number)
  .optionsGroup("View & content:")
  .option(
    "--view <mode>",
    "preview, raw (verbatim), tools (compact calls); default: preview",
  )
  .option(
    "--in <parts>",
    "Select dialogue,tool_calls,tool_results; default: dialogue (tools view: tool_calls)",
  )
  .option(
    "-C, --context <n>",
    "Calls before/after a tool-call ref with --view tools (0-10, default: 3)",
    Number,
  )
  .optionsGroup("Pagination & budget:")
  .option(
    "-n, --limit <n>",
    "Items per page; a merged tool block counts as one (1-100, default: 12)",
    Number,
  )
  .option(
    "--max-chars <n>",
    "Page budget (1-40000; default: 1200 preview / 4000 raw,tools)",
    Number,
  )
  .option("--cursor <cursor>", "Continue a page with the same arguments")
  .optionsGroup("Timeline filters & source:")
  .option("--role <role>", "Filter by role: user,assistant,tool")
  .option("--text-only", "Skip tool-only messages and injected context")
  .option("--no-merge-tools", "Show each tool-only message separately")
  .option("--branches <scope>", "active or all (default: active)")
  .option("--no-refresh", "Read indexed snapshot without contacting source")
  .addHelpText(
    "after",
    `
Examples:
  sess read --tail 8
  sess read <session> --from 20 --to 25
  sess read --ref <ref> --view raw
  sess read <session> --from 20 --to 25 --view tools
  sess read --ref <tool-ref> --view tools -C 3
`,
  )
  .action(async (session, o) =>
    run((s) =>
      s.read({
        session,
        ref: o.ref,
        view: o.view,
        message: o.message,
        limit: o.limit,
        in: parts(o.in),
        tail: o.tail,
        from: o.from,
        to: o.to,
        context: o.context,
        textOnly: o.textOnly,
        role: o.role,
        mergeTools: o.mergeTools,
        cursor: o.cursor,
        maxChars: o.maxChars,
        branches: o.branches,
        refresh: o.refresh,
      }),
    ),
  );
program
  .command("grep")
  .helpGroup("Search & read:")
  .description("Find text or a regular expression inside one session")
  .argument("<session>")
  .argument("<pattern>")
  .option("--regex", "Regular expression (2-second per-message CPU limit)")
  .option("--role <role>", "Filter message role: user,assistant,tool")
  .option(
    "--not <text>",
    "Exclude messages containing literal text (case-insensitive; repeatable)",
    collect,
  )
  .option("-i, --ignore-case", "Match without case distinctions")
  .option("--in <parts>", "dialogue,tool_calls,tool_results")
  .option(
    "-C, --context <n>",
    "Lines before/after each match (0-10, default: 1)",
    Number,
  )
  .option(
    "-n, --limit <n>",
    "Merged match windows per page (1-100, default: 12)",
    Number,
  )
  .option("--cursor <cursor>", "Continue a page with the same arguments")
  .option(
    "--max-chars <n>",
    "Page text budget (1-40000, default: 8000)",
    Number,
  )
  .option("--branches <scope>", "active or all (default: active)")
  .option("--no-refresh", "Search indexed snapshot without contacting source")
  .action(async (session, pattern, o) =>
    run((s) =>
      s.grep({
        session,
        pattern,
        role: o.role,
        not: o.not,
        match: o.regex ? "regex" : "literal",
        ignoreCase: o.ignoreCase,
        in: parts(o.in),
        context: o.context,
        limit: o.limit,
        cursor: o.cursor,
        maxChars: o.maxChars,
        branches: o.branches,
        refresh: o.refresh,
      }),
    ),
  );
program
  .command("info")
  .helpGroup("Search & read:")
  .description("Show source metadata and a resume command")
  .argument(
    "[session]",
    "Session ID, current, Pi JSONL path, or ref",
    "current",
  )
  .option("--no-refresh", "Use indexed metadata without loading source history")
  .action(async (session, o) => run((s) => s.info(session, o.refresh)));
program
  .command("current")
  .helpGroup("Search & read:")
  .description("Show the explicitly bound current session")
  .action(async () => run((s) => s.current()));
const runDictList = async (o: {
  all?: boolean;
  scope?: string;
  cwd?: string;
  query?: string;
  names?: boolean;
}) => {
  if (o.all && o.scope)
    throw new Error("Specify either --all or --scope, not both");
  const scope = o.all ? "all" : (o.scope ?? "default");
  if (!["default", "local", "global", "all"].includes(scope))
    throw new Error("scope must be local, global, or all");
  const { listDict } = await import("./dict.js");
  const result = await listDict(tuiConfig().dataDir, {
    scope: scope as "default" | "local" | "global" | "all",
    cwd: o.cwd,
    query: o.query,
    names: o.names,
  });
  console.log(program.opts().json ? JSON.stringify(result) : result.text);
};
const dictScope = (o: { local?: boolean; global?: boolean }) => {
  if (o.local && o.global)
    throw new Error("Specify either --local or --global, not both");
  return o.global ? ("global" as const) : ("local" as const);
};
const dict = program
  .command("dict")
  .helpGroup("Search & read:")
  .description(
    "Cross-session navigation dictionary (global + shared git local scope)",
  )
  .addHelpText(
    "after",
    `
Examples:
  sess dict
  sess dict get "声呐成像"
  sess dict set "声呐成像" -s "旋转扫描距离场(RangeScan)" -d /repo/wt/chengdu -q RangeScan,水面模型
  sess dict set "成都项目" --global -s "管道水下小车仿真" -d /repo/wt/chengdu
  sess dict rm "声呐成像"

Local scope is shared across a git repository and its worktrees; entries can record a more specific --dir.
Edit history records the bound session ID automatically when available.
`,
  );
dict
  .command("list", { isDefault: true })
  .description("List dictionary entries (default: global + current git local)")
  .option("--all", "List global and every local project dictionary")
  .option("--scope <scope>", "Restrict list to local, global, or all")
  .option("--cwd <path>", "Directory used to resolve the shared git local scope")
  .option("-q, --query <text>", "Filter entries by keyword substring")
  .option("--names", "List grouped term names only (ultra-compact)")
  .action(runDictList);
dict
  .command("get")
  .description("Show one dictionary card (checks local then global)")
  .argument("<name>", "Term name")
  .option("--scope <scope>", "Restrict lookup to local or global")
  .option("--cwd <path>", "Directory used to resolve the shared git local scope")
  .action(async (name, o) => {
    if (o.scope && !["local", "global"].includes(o.scope))
      throw new Error("scope must be local or global");
    const { getDict } = await import("./dict.js");
    const result = await getDict(tuiConfig().dataDir, {
      name,
      scope: o.scope as "local" | "global" | undefined,
      cwd: o.cwd,
    });
    console.log(program.opts().json ? JSON.stringify(result) : result.text);
  });
dict
  .command("set")
  .description(
    "Create or partially update a dictionary entry (default scope: local)",
  )
  .argument("<name>", "Term name (max 80 chars)")
  .option("--local", "Store in current git repository local dictionary (default)")
  .option("--global", "Store in global dictionary")
  .option("--cwd <path>", "Directory used to resolve the shared git local scope")
  .option("-s, --summary <text>", "One-line directory summary (max 120 chars)")
  .option(
    "-b, --body <text>",
    "Concise body text (default max 300 chars; SESS_DICT_MAX_CHARS)",
  )
  .option("--stdin", "Read body text from stdin")
  .option("-d, --dir <path>", "Specific working directory or worktree path")
  .option(
    "-q, --query <terms>",
    "Search keywords/aliases (comma-separated or repeatable, max 8)",
    collect,
  )
  .option("--clear-body", "Clear body text on update")
  .option("--clear-dir", "Clear target directory on update")
  .option("--clear-queries", "Clear search keywords on update")
  .action(async (name, o) => {
    if (o.body !== undefined && o.stdin)
      throw new Error("Specify either --body or --stdin, not both");
    let body: string | undefined = o.body;
    if (o.stdin) {
      if (process.stdin.isTTY)
        throw new Error(
          "Read body from stdin (e.g. sess dict set <name> --stdin <<'EOF')",
        );
      process.stdin.setEncoding("utf8");
      body = "";
      for await (const chunk of process.stdin) body += chunk;
    }
    const queries =
      o.query && o.query.length
        ? (o.query as string[]).flatMap((item) => item.split(","))
        : undefined;
    const { setDict } = await import("./dict.js");
    const result = await setDict(tuiConfig().dataDir, {
      name,
      scope: dictScope(o),
      cwd: o.cwd,
      summary: o.summary,
      body,
      dir: o.dir,
      queries,
      clearBody: o.clearBody,
      clearDir: o.clearDir,
      clearQueries: o.clearQueries,
    });
    console.log(program.opts().json ? JSON.stringify(result) : result.text);
  });
dict
  .command("rm")
  .description("Remove a dictionary entry (default scope: local)")
  .argument("<name>", "Term name")
  .option("--local", "Remove from current git repository local dictionary (default)")
  .option("--global", "Remove from global dictionary")
  .option("--cwd <path>", "Directory used to resolve the shared git local scope")
  .action(async (name, o) => {
    const { removeDict } = await import("./dict.js");
    const result = await removeDict(tuiConfig().dataDir, {
      name,
      scope: dictScope(o),
      cwd: o.cwd,
    });
    console.log(program.opts().json ? JSON.stringify(result) : result.text);
  });
program
  .command("tui")
  .helpGroup("Interactive:")
  .description("Browse and resume sessions in a terminal")
  .argument("[query]", "Initial search query", "")
  .option("--all", "Start with every project")
  .action(async (query, o) => {
    const { openTui } = await import("./tui/app.js");
    await openTui(tuiConfig(), query, o.all);
  });
const settings = program
  .command("config")
  .helpGroup("Maintenance & integration:")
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
  .helpGroup("Maintenance & integration:")
  .description("Import new and changed histories")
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
    if (
      o.limit !== undefined &&
      (!Number.isSafeInteger(o.limit) || o.limit < 1)
    )
      throw new Error("limit must be a positive integer");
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
const skill = program
  .command("skill")
  .helpGroup("Maintenance & integration:")
  .description("Show or install a bundled agent skill");
skill
  .command("show")
  .description("Print the bundled SKILL.md")
  .argument("[name]", "sess or sess-dict", "sess")
  .action(async (name) => {
    const { showSkill } = await import("./skill.js");
    const text = showSkill(name);
    if (program.opts().json) console.log(JSON.stringify({ text }));
    else process.stdout.write(text);
  });
skill
  .command("install")
  .description("Copy a skill to ~/.agents/skills/<name>")
  .argument("[name]", "sess or sess-dict", "sess")
  .option("--force", "Replace an existing skill with the bundled version")
  .action(async (name, options) => {
    const { installSkill } = await import("./skill.js");
    const result = installSkill({ ...options, name });
    console.log(program.opts().json ? JSON.stringify(result) : result.text);
  });
program
  .command("stat")
  .helpGroup("Maintenance & integration:")
  .description("Show index statistics")
  .action(async () => run(async (s) => s.store.stats()));
program
  .command("optimize")
  .helpGroup("Maintenance & integration:")
  .description("Clean vectors and build search indexes")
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
  .helpGroup("Maintenance & integration:")
  .description("Serve read-only retrieval tools over stdio")
  .action(async () => {
    const { serve } = await import("./mcp.js");
    await serve(
      config(program.opts().dataDir ? { dataDir: program.opts().dataDir } : {}),
    );
  });
program.parseAsync().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
