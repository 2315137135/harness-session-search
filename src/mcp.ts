import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import packageInfo from "../package.json" with { type: "json" };
import {
  searchParameters,
  readParameters,
  grepParameters,
  infoParameters,
  listParameters,
  dictListParameters,
  dictGetParameters,
} from "./parameters.js";
import type { Config } from "./config.js";
import { SessionService, type Result } from "./service.js";
import { resultText } from "./presentation.js";
import { getDict, listDict } from "./dict.js";

export async function serve(cfg: Config): Promise<void> {
  const service = new SessionService(cfg);
  const server = new McpServer({
    name: "session-search",
    version: packageInfo.version,
  });
  const wrap = (run: () => Promise<Result>) =>
    run()
      .then((r) => ({
        content: [{ type: "text" as const, text: resultText(r) }],
        structuredContent: { ...r },
      }))
      .catch((e) => ({
        content: [{ type: "text" as const, text: (e as Error).message }],
        isError: true,
      }));
  const wrapPlain = (
    run: () => Promise<{ text: string } & Record<string, unknown>>,
  ) =>
    run()
      .then((r) => ({
        content: [{ type: "text" as const, text: r.text }],
        structuredContent: { ...r },
      }))
      .catch((e) => ({
        content: [{ type: "text" as const, text: (e as Error).message }],
        isError: true,
      }));
  server.registerTool(
    "list_sessions",
    {
      description:
        "List indexed sessions by most recently updated, without a query. Filter by agent name or self. Default: current cwd, limit=10 (max 50). scope=all lists all projects; filter by cwd, sources, after/before (inclusive updatedAt), exclude (full IDs or current; errors if unbound). Returns session IDs for read_session. First page tries to refresh the bound current session unless refresh=false. latestImportAt is the latest individual import, not proof of complete coverage. Continue with cursor and the same arguments; concurrent index updates may skip or repeat entries, so restart for a complete view.",
      inputSchema: listParameters,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.list(o)),
  );
  server.registerTool(
    "search_sessions",
    {
      description:
        "Find past sessions by terms and meaning. Filter by agent name or self, exclude current to recall prior work. Default: current cwd, indexed dialogue. scope=all searches all projects; ops=true adds indexed tool/skill/directory clues. in=[tool_calls] or [tool_results] scans source payloads literally (case-insensitive, indexed sessions only, slower, up to 3 hits/session); coverage reports unreadable sources. Verify hits with read_session on a returned ref.",
      inputSchema: searchParameters,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.search(o)),
  );
  server.registerTool(
    "read_session",
    {
      description:
        "Read a timeline, message or ref. Position: tail, ref, message (#N), or from/to (inclusive). Without session or ref, use bound current. view: preview (default), raw (verbatim), tools (compact/paired records with refs). in selects content parts (dialogue, tool_calls, tool_results, or aliases tools/all). Tool reads also support last (last N records/pairs in range), tool (name filter), errorsOnly, and context on a tool-call ref. limit caps page items; a merged tool block counts as one. Continue with cursor and the same arguments.",
      inputSchema: readParameters,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.read(o)),
  );
  server.registerTool(
    "search_session",
    {
      description:
        "Search one session by JavaScript regex (default; a|b for OR) or match=literal. Defaults: dialogue, context=1 line. Optional from/to restrict the inclusive message number range. Overlapping contexts merge; limit counts windows. in selects dialogue, tool_calls, tool_results, or aliases tools/all. Read returned refs with read_session; tool refs encode their content part. Continue with cursor and the same arguments.",
      inputSchema: grepParameters,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.grep(o)),
  );
  server.registerTool(
    "session_info",
    {
      description:
        "Read source metadata, native ID, source file, branches, index timestamp and a copyable resume command. Never resumes or starts a session. Accepts a session ID, current, Pi path or ref; unavailable sources return cached metadata with warnings.",
      inputSchema: infoParameters,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.info(o.session, o.refresh)),
  );
  server.registerTool(
    "list_dict",
    {
      description:
        "List the compact cross-session navigation dictionary (global + shared git local scope by default). Shows one-line summaries and optional target directories for project jargon and active topics, ordered by most recently updated. Use get_dict to inspect one card.",
      inputSchema: dictListParameters,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) =>
      wrapPlain(async () => ({ ...(await listDict(cfg.dataDir, o)) })),
  );
  server.registerTool(
    "get_dict",
    {
      description:
        "Read one navigation dictionary card: concise summary, bounded body, target directory, suggested search terms, and auto-recorded recent editing sessions. Checks local (shared by git root) then global unless scope is specified.",
      inputSchema: dictGetParameters,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) =>
      wrapPlain(async () => ({ ...(await getDict(cfg.dataDir, o)) })),
  );
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await server.close();
    await service.close();
  };
  process.once("SIGINT", () => {
    void close();
  });
  process.once("SIGTERM", () => {
    void close();
  });
  process.stdin.once("end", () => {
    void close();
  });
  await server.connect(new StdioServerTransport());
}
