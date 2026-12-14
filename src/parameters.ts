import { z } from "zod";
import { SOURCES, SESSION_ID } from "./types.js";

export const source = z.enum(SOURCES);
export const part = z.enum(["dialogue", "tool_calls", "tool_results"]);
export const role = z.enum(["user", "assistant", "tool"]);
const branches = z.enum(["active", "all"]).optional();
const positive = (max = Number.MAX_SAFE_INTEGER) =>
  z.number().int().min(1).max(max);
const text = z.string().refine((value) => !!value.trim(), "Must not be blank");
const parts = z
  .array(part)
  .min(1)
  .transform((values) => [...new Set(values)]);
const not = z.array(text.max(2000)).max(100).optional();
const cursor = text.optional();
const context = z.number().int().min(0).max(10).optional();
const maxChars = positive(40000)
  .describe("Text budget per page in characters")
  .optional();
const timestamp = z
  .union([z.number(), text])
  .transform((value) => (typeof value === "string" ? Date.parse(value) : value))
  .refine(Number.isFinite, "Expected a date or epoch milliseconds")
  .optional();
export const searchParameters = {
  query: text.max(4000),
  ops: z.boolean().optional(),
  in: parts
    .describe(
      "Content to search; dialogue uses the index, tool parts scan source records",
    )
    .optional(),
  scope: z.enum(["cwd", "all"]).optional(),
  cwd: text.optional(),
  sources: z.array(source).min(1).optional(),
  limit: positive(20).describe("Sessions per page; default 5").optional(),
  cursor,
  branches,
  before: timestamp.describe(
    "Include records at or before this date (or epoch milliseconds)",
  ),
  after: timestamp.describe(
    "Include records at or after this date (or epoch milliseconds)",
  ),
  not: not.describe(
    "Exclude literal text, case-insensitive; indexed search also accepts -word",
  ),
  exclude: z
    .array(text)
    .describe("Full source:session IDs to exclude")
    .optional(),
  lexicalOnly: z.boolean().describe("Use keyword search only").optional(),
  exact: z.boolean().describe("Bypass the approximate vector index").optional(),
};

export const listParameters = {
  scope: searchParameters.scope,
  cwd: searchParameters.cwd,
  sources: searchParameters.sources,
  after: timestamp.describe("Include sessions updated at or after this date"),
  before: timestamp.describe("Include sessions updated at or before this date"),
  exclude: z
    .array(
      text.regex(
        new RegExp(`^(?:current|${SESSION_ID.source.slice(1, -1)})$`),
        "Expected current or a full source:session-id",
      ),
    )
    .describe(
      "Full source:session IDs or current; current requires a host binding",
    )
    .optional(),
  limit: positive(50).describe("Sessions per page; default 10").optional(),
  cursor,
};

export const readParameters = {
  session: text
    .describe(
      "Session ID, current, or absolute Pi JSONL path; defaults to current",
    )
    .optional(),
  ref: text.optional(),
  view: z.enum(["preview", "raw", "tools"]).optional(),
  message: positive()
    .describe("One message number (1-based), not a question/answer pair")
    .optional(),
  limit: positive(100)
    .describe(
      "Display items per page; default 12; a merged tool block counts as one",
    )
    .optional(),
  in: parts
    .describe(
      "Content to read; defaults to dialogue, or tool_calls with view=tools",
    )
    .optional(),
  from: positive().describe("First message number, inclusive").optional(),
  to: positive().describe("Last message number, inclusive").optional(),
  tail: positive(100)
    .describe("Last N text messages; replaces limit; skips injected context")
    .optional(),
  role: role.optional(),
  textOnly: z.boolean().optional(),
  mergeTools: z
    .boolean()
    .describe("Merge consecutive tool-only messages; default true")
    .optional(),
  context: context.describe(
    "Calls before/after a tool-call ref with view=tools; default 3",
  ),
  cursor,
  maxChars: maxChars.describe(
    "Page text budget; default 1200 preview, 4000 raw/tools",
  ),
  branches,
  refresh: z
    .boolean()
    .describe("Check source for updates; default true")
    .optional(),
};

export const grepParameters = {
  session: text,
  pattern: z.string().min(1).max(2000),
  role: role.optional(),
  not,
  match: z.enum(["literal", "regex"]).optional(),
  ignoreCase: z.boolean().optional(),
  in: parts.describe("Content to search; defaults to dialogue").optional(),
  context: context.describe("Lines before/after each match; default 1"),
  limit: positive(100)
    .describe("Merged match windows per page; default 12")
    .optional(),
  cursor,
  branches,
  maxChars: maxChars.describe("Page text budget; default 8000"),
  refresh: readParameters.refresh,
};

export const infoParameters = {
  session: text
    .describe("Session ID, current, Pi JSONL path, or ref; defaults to current")
    .optional(),
  refresh: readParameters.refresh,
};

export const dictListParameters = {
  scope: z
    .enum(["default", "local", "global", "all"])
    .describe(
      "default (global + current local git root), local, global, or all projects",
    )
    .optional(),
  cwd: text
    .describe("Directory used to resolve the shared git local scope")
    .optional(),
  query: text
    .max(200)
    .describe("Case-insensitive substring filter across card fields")
    .optional(),
  names: z
    .boolean()
    .describe("Return grouped term names only for ultra-compact recall")
    .optional(),
};

export const dictGetParameters = {
  name: text.max(80).describe("Dictionary term name"),
  scope: z
    .enum(["local", "global"])
    .describe("Restrict lookup to local or global; default checks local then global")
    .optional(),
  cwd: dictListParameters.cwd,
};

export function parseParameter<T extends z.ZodType>(
  name: string,
  schema: T,
  value: unknown,
): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      `${name}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  return parsed.data;
}

export function parseParameters<T>(shape: z.ZodRawShape, options: T): T {
  const parsed = z.object(shape).safeParse(options);
  if (!parsed.success)
    throw new Error(
      parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    );
  // Internal callers also carry cancellation signals and timeline-only controls.
  return { ...options, ...parsed.data };
}

export type SearchOptions = z.output<z.ZodObject<typeof searchParameters>> & {
  signal?: AbortSignal;
};
export type ReadOptions = z.output<z.ZodObject<typeof readParameters>> & {
  skipInjected?: boolean;
};
export type GrepOptions = z.output<z.ZodObject<typeof grepParameters>>;
export type ListOptions = z.output<z.ZodObject<typeof listParameters>>;
