/** Compact tool records for navigation; refs retain access to the original payload. */
import type { RawMessage } from "./types.js";
import { clipWithCount } from "./presentation.js";

function object(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function safeEnd(text: string, limit: number): number {
  if (limit <= 0) return 0;
  if (limit >= text.length) return text.length;
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

function safeStart(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
}

function clipHeadTail(text: string, max: number, headRatio: number): string {
  if (text.length <= max) return text;
  if (max < 120) return clipWithCount(text, max);
  const headLen = safeEnd(text, Math.floor(max * headRatio));
  const tailStart = safeStart(text, text.length - Math.max(24, max - headLen));
  const omitted = tailStart - headLen;
  if (omitted <= 20) return clipWithCount(text, max);
  const head = text.slice(0, headLen).trimEnd();
  const tail = text.slice(tailStart).trimStart();
  return `${head} [omitted ${omitted} chars] ${tail}`;
}

export function toolCallId(raw: RawMessage): string | undefined {
  if (raw.callId) return raw.callId;
  const value = object(raw.text);
  if (raw.part === "tool_calls") {
    return (
      nonEmptyString(value.id) ??
      nonEmptyString(value.call_id) ??
      nonEmptyString(value.tool_call_id) ??
      nonEmptyString(value.toolCallId)
    );
  }
  if (raw.part === "tool_results") {
    return (
      nonEmptyString(value.tool_use_id) ??
      nonEmptyString(value.toolCallId) ??
      nonEmptyString(value.call_id) ??
      nonEmptyString(value.id)
    );
  }
  return undefined;
}

export function toolCallName(raw: RawMessage): string | undefined {
  if (raw.toolName) return raw.toolName;
  const value = object(raw.text);
  return (
    nonEmptyString(value.tool) ??
    nonEmptyString(value.name) ??
    nonEmptyString(value.toolName) ??
    nonEmptyString(value.type)
  );
}

export interface ToolStatus {
  status: "ok" | "error";
  exitCode?: number;
}

export function toolResultStatus(raw: RawMessage): ToolStatus | undefined {
  if (raw.part !== "tool_results") return undefined;
  const value = object(raw.text);
  const output =
    value.aggregatedOutput ?? value.output ?? value.result ?? value.content;
  const body = typeof output === "string" ? output : raw.text;
  let exitCode =
    typeof raw.exitCode === "number"
      ? raw.exitCode
      : typeof value.exitCode === "number"
        ? value.exitCode
        : undefined;
  if (exitCode === undefined) {
    const trailing = /(?:^|\r?\n)Command exited with code (\d+)\s*$/.exec(body);
    if (trailing) exitCode = Number(trailing[1]);
  }
  const isError =
    raw.isError !== undefined
      ? raw.isError
      : value.is_error === true ||
          value.isError === true ||
          value.success === false ||
          value.error !== undefined ||
          (exitCode !== undefined && exitCode !== 0)
        ? true
        : value.is_error === false ||
            value.isError === false ||
            value.success === true ||
            exitCode === 0
          ? false
          : undefined;
  if (isError === true || (exitCode !== undefined && exitCode !== 0))
    return { status: "error", ...(exitCode !== undefined ? { exitCode } : {}) };
  if (isError === false || exitCode === 0)
    return { status: "ok", ...(exitCode !== undefined ? { exitCode } : {}) };
  return undefined;
}

export function formatToolStatus(info?: ToolStatus): string {
  if (!info) return "";
  if (info.status === "error")
    return info.exitCode !== undefined ? `error · exit=${info.exitCode}` : "error";
  return info.exitCode !== undefined && info.exitCode !== 0
    ? `exit=${info.exitCode}`
    : "ok";
}

export function toolPreview(
  raw: RawMessage,
  max = 400,
  options: { includeStatus?: boolean } = {},
): string {
  const includeStatus = options.includeStatus ?? true;
  const value = object(raw.text);
  let text: string;
  if (raw.part === "tool_calls") {
    const args = object(value.arguments ?? value.input ?? value.parameters);
    const name = raw.toolName ?? value.tool ?? value.name ?? value.type ?? "tool";
    const command = value.command ?? args.command ?? args.cmd ?? args.code;
    const cwd = value.cwd ?? args.cwd ?? args.workdir;
    const path = args.path ?? args.file_path ?? args.filePath;
    text = `${name}${cwd ? ` cwd=${cwd}` : ""}: ${
      typeof command === "string"
        ? command
        : path !== undefined
          ? `${path}${args.offset !== undefined ? ` offset=${args.offset}` : ""}${args.limit !== undefined ? ` limit=${args.limit}` : ""}`
          : Object.keys(args).length
            ? JSON.stringify(args)
            : raw.text
    }`;
    const clean = text.replace(/\s+/g, " ").trim();
    return max >= 140 ? clipHeadTail(clean, max, 0.55) : clipWithCount(clean, max);
  }
  if (raw.part === "tool_results") {
    const output =
      value.aggregatedOutput ?? value.output ?? value.result ?? value.content;
    const info = includeStatus ? toolResultStatus(raw) : undefined;
    const status =
      includeStatus && info
        ? info.exitCode !== undefined
          ? `exit=${info.exitCode} `
          : info.status === "error"
            ? "error "
            : ""
        : "";
    text =
      status +
      (typeof output === "string"
        ? output
        : output !== undefined
          ? JSON.stringify(output)
          : raw.text);
    const clean = text.replace(/\s+/g, " ").trim();
    return max >= 120 ? clipHeadTail(clean, max, 0.45) : clipWithCount(clean, max);
  }
  return clipWithCount(raw.text.replace(/\s+/g, " ").trim(), max);
}
