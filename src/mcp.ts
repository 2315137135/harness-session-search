import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Config } from "./config.js";
import { SessionService, type Result } from "./service.js";
import { resultText } from "./presentation.js";

const part = z.enum(["dialogue", "tool_calls", "tool_results"]);
const role = z.enum(["user", "assistant", "tool"]).optional();
const not = z.array(z.string().min(1).max(2000)).max(100).optional();
const branches = z.enum(["active", "all"]).optional();
export async function serve(cfg: Config): Promise<void> {
  const service = new SessionService(cfg);
  const server = new McpServer({ name: "session-search", version: "0.1.0" });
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
  server.registerTool(
    "search_sessions",
    {
      description:
        "Find past Pi/Codex/Claude conversations by meaning and exact terms. Set ops=true when remembering tools, skills or accessed directories; this also searches operation clues. Default scope is this server's cwd. Results collapse identical dialogue passages across sessions, preferring source-reported active or latest and showing related alternatives with lengths. These are short leads; use read_session on a returned ref to verify. Pass scope=all when the project is unknown.",
      inputSchema: {
        query: z.string().min(1).max(4000),
        ops: z.boolean().optional(),
        scope: z.enum(["cwd", "all"]).optional(),
        cwd: z.string().optional(),
        sources: z.array(z.enum(["pi", "codex", "claude"])).optional(),
        limit: z.number().int().min(1).max(20).optional(),
        cursor: z.string().optional(),
        branches,
        before: z
          .number()
          .describe(
            "Segments starting at or before this timestamp (epoch milliseconds)",
          )
          .optional(),
        after: z
          .number()
          .describe(
            "Segments ending at or after this timestamp (epoch milliseconds)",
          )
          .optional(),
        not: not.describe(
          'Exclude matching segments containing any literal text, case-insensitive; query also accepts -word and -"phrase"',
        ),
        exclude: z
          .array(z.string())
          .describe("Full source:session IDs to exclude")
          .optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.search(o)),
  );
  server.registerTool(
    "read_session",
    {
      description:
        "Read a session timeline (tail/from select a range), or a message using ref/turn. session=current requires explicit host environment binding. Default preview preserves Markdown section headings and clips bodies with per-section refs. Use view=raw for verbatim text, including timelines; raw pages continue within messages with cursor and same arguments. Explicit include on a ref/turn expands tools; omitted include reads dialogue only. Tool-only messages and blocks provide tool expansion commands.",
      inputSchema: {
        session: z.string().optional(),
        ref: z.string().optional(),
        view: z.enum(["preview", "raw"]).optional(),
        turn: z.number().int().positive().optional(),
        count: z
          .number()
          .int()
          .positive()
          .max(100)
          .describe("Timeline display items; a merged tool block counts as one")
          .optional(),
        role,
        textOnly: z.boolean().optional(),
        mergeTools: z
          .boolean()
          .describe("Merge consecutive tool-only messages, default true")
          .optional(),
        tail: z
          .number()
          .int()
          .positive()
          .max(100)
          .describe(
            "Last N text messages, excluding tool-only messages and injected context",
          )
          .optional(),
        from: z.number().int().positive().optional(),
        cursor: z.string().optional(),
        maxChars: z.number().int().positive().max(40000).optional(),
        branches,
        include: z.array(part).optional(),
        refresh: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.read(o)),
  );
  server.registerTool(
    "search_session",
    {
      description:
        "Search inside one conversation for exact words, paths or errors. Default literal matching, dialogue only. Overlapping or adjacent contexts within a message merge into one window with all hit line numbers; limit counts windows. Use in=[tool_results] to inspect execution output when supported. Hits provide refs for read_session. Tool refs can be read directly; their content type is encoded in the ref. Continue with cursor and same arguments.",
      inputSchema: {
        session: z.string(),
        pattern: z.string().min(1).max(2000),
        role,
        not: not.describe(
          "Exclude messages containing any literal text, case-insensitive",
        ),
        match: z.enum(["literal", "regex"]).optional(),
        ignoreCase: z.boolean().optional(),
        in: z.array(part).optional(),
        context: z.number().int().min(0).max(10).optional(),
        limit: z.number().int().positive().max(100).optional(),
        cursor: z.string().optional(),
        branches,
        maxChars: z.number().int().positive().max(40000).optional(),
        refresh: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.grep(o)),
  );
  server.registerTool(
    "session_info",
    {
      description:
        "Read source metadata, native ID, source file, branches, index timestamp and a copyable resume command. Never resumes or starts a session. Accepts a session ID, current, Pi path or ref; unavailable sources return cached metadata with warnings.",
      inputSchema: {
        session: z.string().optional(),
        refresh: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (o) => wrap(() => service.info(o.session, o.refresh)),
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
