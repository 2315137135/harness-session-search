export const SOURCES = ["pi", "codex", "claude", "antigravity", "dsh"] as const;
export type Source = (typeof SOURCES)[number];
export const SESSION_ID = new RegExp(`^(?:${SOURCES.join("|")}):[^\\s]+$`);
export type Role = "user" | "assistant" | "tool";
export type Part = "dialogue" | "tool_calls" | "tool_results";

export function agentName(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const name = value.trim().normalize("NFC");
  if (["self", "bind", "匿名"].includes(name)) return;
  if (/^[\p{L}\p{N}_-]{1,32}$/u.test(name)) return name;
}

export interface SessionInfo {
  agent?: string;
  source: Source;
  nativeId: string;
  title: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  locator: string;
  parentSessionId?: string;
  /** Source-reported session state; message.active describes a different, intra-session branch. */
  activity?: "active" | "idle" | "archived";
  /** Opaque adapter change token; equal tokens permit skipping an import. */
  stamp: string;
  /** Source metadata only; conversation payloads stay in messages. */
  native?: Record<string, unknown>;
}

export interface Message {
  nativeId: string;
  /** 1-based dialogue position; tool results may share the preceding position. */
  seq: number;
  role: Role;
  text: string;
  ts: number;
  final: boolean;
  injected: boolean;
  active: boolean;
  /** Changes when the file-order stream jumps between branches. */
  branch: string;
  tools: string[];
  locator: string;
}

export interface Transcript {
  info: SessionInfo;
  messages: Message[];
  calls?: ToolCall[];
  capabilities: { toolCalls: boolean; toolResults: boolean; branches: boolean };
}

/** Transient call parameters; tool results are never needed for operation indexing. */
export interface ToolCall {
  name: string;
  arguments: unknown;
  nativeId: string;
  seq: number;
  ts: number;
  active: boolean;
  branch: string;
  injected: boolean;
}

export interface OperationEvidence {
  kind: "skill" | "command" | "directory" | "tool";
  name: string;
  count: number;
  description?: string;
  external?: boolean;
  seq: number;
  ref: string;
}

export interface RawMessage {
  nativeId: string;
  seq: number;
  role: Role;
  text: string;
  part: Part;
  ts: number;
  callId?: string;
  toolName?: string;
  isError?: boolean;
  exitCode?: number;
}

export interface DiscoverOptions {
  root?: string;
  /** Previously indexed file metadata, keyed by absolute locator. */
  cached?: ReadonlyMap<string, SessionInfo>;
  /** A read-only list restricted to these native IDs, when supported. */
  ids?: string[];
}

export interface Adapter {
  source: Source;
  discover(options?: DiscoverOptions): AsyncIterable<SessionInfo>;
  /** Exact native ID lookup without loading unrelated transcripts. */
  lookup?(nativeId: string, root?: string): Promise<SessionInfo | undefined>;
  /** Metadata-only change check; must not read the full transcript. */
  inspect?(info: SessionInfo): Promise<SessionInfo>;
  load(info: SessionInfo): Promise<Transcript>;
  raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage>;
  close(): Promise<void>;
}

export interface Segment {
  id: string;
  sessionId: string;
  ordinal: number;
  text: string;
  hash: string;
  firstSeq: number;
  lastSeq: number;
  startAt: number;
  endAt: number;
  active: boolean;
  branch: string;
  refs: string[];
  kind?: "dialogue" | "operations";
  evidence?: OperationEvidence[];
}

export function sessionId(
  info: Pick<SessionInfo, "source" | "nativeId">,
): string {
  return `${info.source}:${info.nativeId}`;
}
