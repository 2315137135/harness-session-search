import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import packageInfo from "../package.json" with { type: "json" };
import type { Config } from "./config.js";
import { getDict, listDict } from "./dict.js";
import {
  dictGetParameters, dictListParameters, grepParameters, infoParameters,
  listParameters, readParameters, searchParameters,
} from "./parameters.js";
import { resultText } from "./presentation.js";
import { SessionService, type Result } from "./service.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false };

export async function serve(cfg: Config): Promise<void> {
  const service = new SessionService(cfg);
  const server = new McpServer({ name: "session-search", version: packageInfo.version });
  const wrap = <T extends { text: string }>(run: () => Promise<T>, fmt: (r: T) => string) =>
    run()
      .then((r) => ({ content: [{ type: "text" as const, text: fmt(r) }], structuredContent: { ...r } }))
      .catch((e) => ({ content: [{ type: "text" as const, text: (e as Error).message }], isError: true }));
  const asResult = (run: () => Promise<Result>) => wrap(run, resultText);
  const asPlain = (run: () => Promise<{ text: string } & Record<string, unknown>>) => wrap(run, (r) => r.text);

  const tools: [string, string, Record<string, any>, (o: any) => Promise<any>][] = [
    [
      "list_sessions",
      "List indexed sessions by most recently updated, without a query. Filter by agent name or self. Default: current cwd, limit=10 (max 50). scope=all lists all projects; filter by cwd, sources, after/before (inclusive updatedAt), exclude (full IDs or current; errors if unbound). Returns session IDs for read_session. First page tries to refresh the bound current session unless refresh=false. latestImportAt is the latest individual import, not proof of complete coverage. Continue with cursor and the same arguments; concurrent index updates may skip or repeat entries, so restart for a complete view.",
      listParameters,
      (o) => asResult(() => service.list(o)),
    ],
    [
      "search_sessions",
      "Find past sessions by terms and meaning. Filter by agent name or self, exclude current to recall prior work. Default: current cwd, indexed dialogue. scope=all searches all projects; ops=true adds indexed tool/skill/directory clues. in=[tool_calls] or [tool_results] scans source payloads literally (case-insensitive, indexed sessions only, slower, up to 3 hits/session); coverage reports unreadable sources. Verify hits with read_session on a returned ref.",
      searchParameters,
      (o) => asResult(() => service.search(o)),
    ],
    [
      "read_session",
      "Read a timeline, message or ref. Position: tail, ref, message (#N), or from/to (inclusive). Without session or ref, use bound current. view: preview (default), raw (verbatim), tools (compact/paired records with refs). in selects content parts (dialogue, tool_calls, tool_results, or aliases tools/all). Tool reads also support last (last N records/pairs in range), tool (name filter), errorsOnly, and context on a tool-call ref. limit caps page items; a merged tool block counts as one. Continue with cursor and the same arguments.",
      readParameters,
      (o) => asResult(() => service.read(o)),
    ],
    [
      "search_session",
      "Search one session by JavaScript regex (default; a|b for OR) or match=literal. Defaults: dialogue, context=1 line. Optional from/to restrict the inclusive message number range. Overlapping contexts merge; limit counts windows. in selects dialogue, tool_calls, tool_results, or aliases tools/all. Read returned refs with read_session; tool refs encode their content part. Continue with cursor and the same arguments.",
      grepParameters,
      (o) => asResult(() => service.grep(o)),
    ],
    [
      "session_info",
      "Read source metadata, native ID, source file, branches, index timestamp and a copyable resume command. Never resumes or starts a session. Accepts a session ID, current, Pi path or ref; unavailable sources return cached metadata with warnings.",
      infoParameters,
      (o) => asResult(() => service.info(o.session, o.refresh)),
    ],
    [
      "list_dict",
      "List the compact cross-session navigation dictionary (global + shared git local scope by default). Shows one-line summaries and optional target directories for project jargon and active topics, ordered by most recently updated. Use get_dict to inspect one card.",
      dictListParameters,
      (o) => asPlain(async () => ({ ...(await listDict(cfg.dataDir, o)) })),
    ],
    [
      "get_dict",
      "Read one navigation dictionary card: concise summary, bounded body, target directory, suggested search terms, and auto-recorded recent editing sessions. Checks local (shared by git root) then global unless scope is specified.",
      dictGetParameters,
      (o) => asPlain(async () => ({ ...(await getDict(cfg.dataDir, o)) })),
    ],
  ];
  for (const [name, description, inputSchema, handler] of tools)
    server.registerTool(name, { description, inputSchema, annotations: READ_ONLY }, handler);

  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void server.close().finally(() => service.close());
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  process.stdin.once("end", close);
  await server.connect(new StdioServerTransport());
}
