import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { operationArguments } from "../operations.js";
import type {
  Adapter, Message, Part, RawMessage, SessionInfo, ToolCall, Transcript,
} from "../types.js";

export type ObjectValue = Record<string, any>;
export const record = (value: unknown): ObjectValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectValue)
    : undefined;
export const object = (value: unknown): ObjectValue => record(value) ?? {};
export const text = (value: unknown): string =>
  typeof value === "string" ? value : "";
export const json = (value: unknown): string => JSON.stringify(value) ?? "null";

export function timestamp(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : 0;
  return Number.isFinite(n) ? n : 0;
}
export function formatStamp(s: Stats): string {
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
}
export async function fileStamp(path: string): Promise<string> {
  return formatStamp(await stat(path));
}
export function matchesIds(nativeId: string, ids?: readonly string[]): boolean {
  return !ids || ids.some((fragment) => nativeId.includes(fragment));
}
export async function lookupByDiscover(
  adapter: Pick<Adapter, "discover">,
  id: string,
  root?: string,
): Promise<SessionInfo | undefined> {
  for await (const info of adapter.discover({ root, ids: [id] }))
    if (info.nativeId === id) return info;
}
export function assertPageSize(value: number | undefined, name: string): number {
  const size = value ?? 100;
  if (!Number.isSafeInteger(size) || size < 1)
    throw new Error(`${name} pageSize must be a positive integer`);
  return size;
}
export function extractText(content: unknown, separator = "\n"): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "", has = false;
  for (const item of content) {
    const block = record(item);
    if (block?.type === "text" && typeof block.text === "string") {
      if (has && separator) out += separator;
      out += block.text;
      has = true;
    }
  }
  return out;
}
export const isFinalChannel = (channel: string): boolean =>
  channel === "final" || channel === "final_answer";

export function inferToolStatus(
  obj: Record<string, unknown>,
  hasError = false,
): { exitCode?: number; isError?: boolean } {
  const exitCode = typeof obj.exitCode === "number" ? obj.exitCode : undefined;
  const isError =
    hasError || obj.isError === true || obj.is_error === true ||
    obj.success === false || (exitCode !== undefined && exitCode !== 0)
      ? true
      : obj.isError === false || obj.is_error === false ||
          obj.success === true || exitCode === 0
        ? false
        : undefined;
  return { exitCode, isError };
}
export function* filterRaw(
  rows: Iterable<RawMessage>,
  parts: readonly Part[],
): Iterable<RawMessage> {
  const selected = new Set(parts);
  for (const row of rows) if (selected.has(row.part)) yield row;
}
export class MissingLocalSource extends Error {
  readonly code = "SESS_SOURCE_MISSING";
}
export function argumentsValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export class LocalTranscript {
  readonly messages: Message[] = [];
  readonly calls: ToolCall[] = [];
  readonly raw: RawMessage[] = [];
  private seq = 0;
  private hasToolResults = false;
  active = true;
  injected = false;
  constructor(readonly info: SessionInfo, private readonly includeRaw = true) {}
  private branch(): string {
    return this.active ? this.info.nativeId : `${this.info.nativeId}/history`;
  }
  dialogue(
    id: string,
    role: "user" | "assistant",
    value: string,
    ts: number,
    final = false,
  ): void {
    if (!value) return;
    const seq = ++this.seq;
    this.messages.push({
      nativeId: id, seq, role, text: value, ts, final,
      active: this.active, injected: this.injected, branch: this.branch(),
      tools: [], locator: `${this.info.locator}#message=${encodeURIComponent(id)}`,
    });
    if (this.includeRaw)
      this.raw.push({ nativeId: id, seq, role, text: value, ts, part: "dialogue" });
  }
  call(id: string, name: string, args: unknown, ts: number): void {
    const seq = this.seq || 1, parsed = argumentsValue(args);
    this.calls.push({
      name, arguments: operationArguments(parsed), nativeId: id, seq, ts,
      active: this.active, injected: this.injected, branch: this.branch(),
    });
    const message = this.messages.at(-1);
    if (message?.role === "assistant" && !message.tools.includes(name))
      message.tools.push(name);
    if (this.includeRaw)
      this.raw.push({
        nativeId: id, seq, role: "assistant",
        text: JSON.stringify({ id, name, arguments: parsed }), ts,
        part: "tool_calls", callId: id || undefined, toolName: name || undefined,
      });
  }
  markResult(): void {
    this.hasToolResults = true;
  }
  result(id: string, value: unknown, ts: number): void {
    this.hasToolResults = true;
    if (!this.includeRaw) return;
    const obj = object(value), { exitCode, isError } = inferToolStatus(obj);
    this.raw.push({
      nativeId: `${id}/result`, seq: this.seq || 1, role: "tool",
      text: JSON.stringify(value), ts, part: "tool_results",
      callId: id || undefined, toolName: text(obj.toolName) || text(obj.name) || undefined,
      isError, exitCode,
    });
  }
  transcript(branches = false): Transcript {
    return {
      info: this.info, messages: this.messages, calls: this.calls,
      capabilities: {
        toolCalls: true,
        toolResults: this.hasToolResults || this.raw.some((r) => r.part === "tool_results"),
        branches,
      },
    };
  }
}
