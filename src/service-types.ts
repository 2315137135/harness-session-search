import type { Config } from "./config.js";
import type { GrepOptions, ListOptions, ReadOptions, SearchOptions } from "./parameters.js";
import { clipWithCount, shellQuote, type Preview } from "./presentation.js";
import type { Store } from "./store.js";
import type { Adapter, Message, OperationEvidence, Part, SessionInfo, Source } from "./types.js";
import type { Vectors } from "./vectors.js";

export type { SearchOptions, ReadOptions, GrepOptions, ListOptions };

export class CursorMismatchError extends Error {
  readonly code = "SESS_CURSOR_MISMATCH";
  constructor(reason: string) {
    super(`${reason}. Continue with the original arguments, or drop --cursor to start a new query.`);
    this.name = "CursorMismatchError";
  }
}

export interface SessionSize { messages: number; chars: number }
export interface ToolReadInfo {
  command: string; from?: number; through: number; toolCount?: number; tools?: Record<string, number>;
}
export interface Result {
  text: string; nextCursor?: string; warnings?: string[]; metrics?: Record<string, number>;
  session?: string; agent?: string | null;
  scope?: { agent?: string; mode: "cwd" | "all"; cwd?: string; not?: string[]; excluded?: string[] };
  sessions?: ListedHit[]; latestImportAt?: number | null; results?: SearchHit[];
  messages?: TimelineItem[]; matches?: GrepHit[]; toolEntries?: ToolEntry[];
  coverage?: { parts: Part[]; indexedSessionsOnly: boolean; scanned: number; unavailable: number };
  raw?: {
    text: string; messageNumber?: number; role?: Message["role"];
    offset: number; end: number; totalChars?: number; remainingChars?: number; part: string; ref?: string;
  };
  toolRead?: ToolReadInfo; info?: SessionMetadata;
}
export interface ListedHit {
  agent?: string | null; sessionId: string; source: Source; title: string; cwd: string;
  createdAt: number; updatedAt: number; indexedAt: number | null;
  size: SessionSize; activity?: SessionInfo["activity"]; parentSessionId?: string;
}
export interface ToolEntry {
  messageNumber: number; part: Part; ref: string; text: string; originalChars: number;
  callId?: string; toolName?: string; status?: "ok" | "error"; exitCode?: number; pairedRef?: string;
  raw?: { offset: number; end: number; remainingChars: number };
}
export interface SearchHit {
  agent?: string | null; sessionId: string; title: string; cwd: string; updatedAt: number;
  size: SessionSize; firstSeq: number; lastSeq: number; messageNumber: number; role?: Message["role"];
  ref: string; excerpt: string; preview?: Preview; via: string[]; operations?: OperationEvidence[];
  request?: { messageNumber: number; text: string; ref: string };
  related: { agent?: string | null; sessionId: string; ref: string; size: SessionSize }[];
  relatedCount: number;
}
export interface TimelineItem {
  kind: "message" | "tools"; firstSeq: number; lastSeq: number; messageCount: number;
  toolCount: number; tools: Record<string, number>; active: boolean; branch: string;
  role: Message["role"]; ref: string; endRef: string; final: boolean; injected: boolean;
  text: string; preview?: Preview;
  raw?: { offset: number; end: number; totalChars: number; remainingChars: number };
  toolRead?: ToolReadInfo;
}
export interface GrepHit {
  messageNumber: number; role: Message["role"]; part: Part; line: number; lines: number[];
  startLine: number; endLine: number; ref: string; excerpt: string;
  originalChars: number; shownChars: number; omittedChars: number;
}
export interface SessionMetadata {
  agent?: string | null; sessionId: string; source: Source; nativeId: string; title: string;
  cwd: string; locator: string; sourceFile: string | null; sourceAvailable: boolean | null;
  sourceError?: string; createdAt: number; updatedAt: number; indexedAt: number | null;
  parentSessionId?: string; activity?: string; size: SessionSize;
  branches: { branch: string; active: boolean; messages: number }[];
  capabilities: Record<string, boolean>;
  resume: { cwd: string; argv: string[]; command: string } | null;
  resumeUnavailableReason?: string; native: Record<string, unknown>;
}
export interface ServiceHost {
  readonly cfg: Config;
  readonly store: Store;
  readonly vectors: Vectors;
  adapter(source: Source): Promise<Adapter>;
  resolveSession(value: string, snapshot?: boolean): Promise<string>;
  resolveFresh(value: string, refresh?: boolean): Promise<string>;
  resolveAgent(options: ListOptions | SearchOptions): Promise<string | undefined>;
}

export const formatChars = (chars: number): string =>
  chars >= 10000 ? `${(chars / 1000).toFixed(1)}k` : String(chars);

export function validateExclusions(terms: string[]): string[] {
  if (terms.length > 100 || terms.some((t) => !t.trim() || t.length > 2000))
    throw new Error("Exclusions need 1–2000 characters each, at most 100 terms");
  return [...new Set(terms.map((t) => t.toLowerCase()))];
}

export const expand = (ref: string): string => `\nExpand: sess read --ref ${shellQuote(ref)} --view raw`;

export const pageRange = (first: number, last: number, partial: boolean, more = false): string =>
  `Page: #${first}${first === last ? "" : `–#${last}; may have gaps`}${partial ? " · partial" : ""}${more ? " · more" : ""}`;

export function countTools(tools: string[]): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  for (const tool of tools) counts[tool] = (counts[tool] ?? 0) + 1;
  return counts;
}

export function turnToolsBlock(turnTools: ToolReadInfo): string {
  if (!turnTools.toolCount || !turnTools.tools) return `Tools: ${turnTools.command}`;
  const summary = clipWithCount(
    Object.entries(turnTools.tools)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tool, n]) => `${tool}×${n}`)
      .join(", "),
    160,
  );
  return `Turn tools: ${turnTools.toolCount} ${turnTools.toolCount === 1 ? "call" : "calls"} (${summary})\nTools: ${turnTools.command}`;
}

export const toolReadHint = (item: TimelineItem): string => (item.toolRead ? `Tools: ${item.toolRead.command}` : "");

export function toolReadCommand(
  sid: string,
  from: number,
  to: number,
  options: { includeResults?: boolean; branches?: "all" } = {},
): string {
  const parts = options.includeResults === false ? "tool_calls" : "tool_calls,tool_results";
  return `sess read ${shellQuote(sid)} --from ${from} --to ${to} --view tools --in ${parts}${options.branches === "all" ? " --branches all" : ""}`;
}

export function* messageRows(
  store: Store,
  sid: string,
  after: number,
  o: Pick<ReadOptions, "branches" | "textOnly" | "role" | "skipInjected" | "to">,
): Generator<Message> {
  let cursor = after;
  while (true) {
    const rows = store.messages(sid, {
      after: cursor, limit: 200, branches: o.branches, textOnly: o.textOnly, role: o.role, skipInjected: o.skipInjected,
    });
    if (!rows.length) return;
    for (const row of rows) {
      if (o.to !== undefined && row.seq > o.to) return;
      yield row;
    }
    cursor = rows.at(-1)!.seq;
  }
}
