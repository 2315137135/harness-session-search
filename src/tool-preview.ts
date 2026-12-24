/** Compact tool records for navigation; refs retain access to the original payload. */
import type { RawMessage } from "./types.js";
import { clipWithCount } from "./presentation.js";

export interface ToolStatus { status: "ok" | "error"; exitCode?: number }
export interface InspectedToolRecord {
  value: Record<string, unknown>; callId?: string; toolName?: string; status?: ToolStatus;
}

const cache = new WeakMap<RawMessage, InspectedToolRecord>();

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

function clipHeadTail(text: string, max: number, headRatio: number): string {
  if (text.length <= max) return text;
  if (max < 120) return clipWithCount(text, max);
  let headLen = Math.min(text.length, Math.max(0, Math.floor(max * headRatio)));
  if (headLen > 0 && text.charCodeAt(headLen - 1) >= 0xd800 && text.charCodeAt(headLen - 1) <= 0xdbff) headLen--;
  let tailStart = Math.max(0, text.length - Math.max(24, max - headLen));
  if (tailStart < text.length && text.charCodeAt(tailStart) >= 0xdc00 && text.charCodeAt(tailStart) <= 0xdfff) tailStart++;
  const omitted = tailStart - headLen;
  if (omitted <= 20) return clipWithCount(text, max);
  return `${text.slice(0, headLen).trimEnd()} [omitted ${omitted} chars] ${text.slice(tailStart).trimStart()}`;
}

function computeStatus(raw: RawMessage, value: Record<string, unknown>): ToolStatus | undefined {
  if (raw.part !== "tool_results") return undefined;
  const output = value.aggregatedOutput ?? value.output ?? value.result ?? value.content;
  const body = typeof output === "string" ? output : raw.text;
  let exitCode = typeof raw.exitCode === "number" ? raw.exitCode : typeof value.exitCode === "number" ? value.exitCode : undefined;
  if (exitCode === undefined) {
    const trailing = /(?:^|\r?\n)Command exited with code (\d+)\s*$/.exec(body);
    if (trailing) exitCode = Number(trailing[1]);
  }
  const isError =
    raw.isError !== undefined
      ? raw.isError
      : value.is_error === true || value.isError === true || value.success === false || value.error !== undefined || (exitCode !== undefined && exitCode !== 0)
        ? true
        : value.is_error === false || value.isError === false || value.success === true || exitCode === 0
          ? false
          : undefined;
  if (isError === true || (exitCode !== undefined && exitCode !== 0))
    return { status: "error", ...(exitCode !== undefined ? { exitCode } : {}) };
  if (isError === false || exitCode === 0)
    return { status: "ok", ...(exitCode !== undefined ? { exitCode } : {}) };
  return undefined;
}

export function inspectToolRecord(raw: RawMessage): InspectedToolRecord {
  const cached = cache.get(raw);
  if (cached) return cached;
  const value = asObject(raw.text);
  const callId =
    raw.callId ??
    (raw.part === "tool_calls"
      ? (nonEmpty(value.id) ?? nonEmpty(value.call_id) ?? nonEmpty(value.tool_call_id) ?? nonEmpty(value.toolCallId))
      : raw.part === "tool_results"
        ? (nonEmpty(value.tool_use_id) ?? nonEmpty(value.toolCallId) ?? nonEmpty(value.call_id) ?? nonEmpty(value.id))
        : undefined);
  const toolName =
    raw.toolName ?? nonEmpty(value.tool) ?? nonEmpty(value.name) ?? nonEmpty(value.toolName) ?? nonEmpty(value.type);
  const info: InspectedToolRecord = { value, callId, toolName, status: computeStatus(raw, value) };
  cache.set(raw, info);
  return info;
}

export const toolCallId = (raw: RawMessage): string | undefined => inspectToolRecord(raw).callId;
export const toolCallName = (raw: RawMessage): string | undefined => inspectToolRecord(raw).toolName;
export const toolResultStatus = (raw: RawMessage): ToolStatus | undefined => inspectToolRecord(raw).status;

export function formatToolStatus(info?: ToolStatus): string {
  if (!info) return "";
  if (info.status === "error") return info.exitCode !== undefined ? `error · exit=${info.exitCode}` : "error";
  return info.exitCode !== undefined && info.exitCode !== 0 ? `exit=${info.exitCode}` : "ok";
}

export function toolPreview(raw: RawMessage, max = 400, options: { includeStatus?: boolean } = {}): string {
  const includeStatus = options.includeStatus ?? true;
  const { value, status: info } = inspectToolRecord(raw);
  if (raw.part === "tool_calls") {
    const args = asObject(value.arguments ?? value.input ?? value.parameters);
    const name = raw.toolName ?? value.tool ?? value.name ?? value.type ?? "tool";
    const command = value.command ?? args.command ?? args.cmd ?? args.code;
    const cwd = value.cwd ?? args.cwd ?? args.workdir;
    const path = args.path ?? args.file_path ?? args.filePath;
    const body =
      typeof command === "string"
        ? command
        : path !== undefined
          ? `${path}${args.offset !== undefined ? ` offset=${args.offset}` : ""}${args.limit !== undefined ? ` limit=${args.limit}` : ""}`
          : Object.keys(args).length ? JSON.stringify(args) : raw.text;
    const clean = `${name}${cwd ? ` cwd=${cwd}` : ""}: ${body}`.replace(/\s+/g, " ").trim();
    return max >= 140 ? clipHeadTail(clean, max, 0.55) : clipWithCount(clean, max);
  }
  if (raw.part === "tool_results") {
    const output = value.aggregatedOutput ?? value.output ?? value.result ?? value.content;
    const prefix = includeStatus && info ? (info.exitCode !== undefined ? `exit=${info.exitCode} ` : info.status === "error" ? "error " : "") : "";
    const text = prefix + (typeof output === "string" ? output : output !== undefined ? JSON.stringify(output) : raw.text);
    const clean = text.replace(/\s+/g, " ").trim();
    return max >= 120 ? clipHeadTail(clean, max, 0.45) : clipWithCount(clean, max);
  }
  return clipWithCount(raw.text.replace(/\s+/g, " ").trim(), max);
}
