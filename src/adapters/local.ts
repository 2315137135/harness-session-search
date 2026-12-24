import { stat } from "node:fs/promises";
import { operationArguments } from "../operations.js";
import type {
  Message,
  RawMessage,
  SessionInfo,
  ToolCall,
  Transcript,
} from "../types.js";

export const object = (value: unknown): Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
export const text = (value: unknown): string =>
  typeof value === "string" ? value : "";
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
export async function fileStamp(path: string): Promise<string> {
  const s = await stat(path);
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
}
export class LocalTranscript {
  readonly messages: Message[] = [];
  readonly calls: ToolCall[] = [];
  readonly raw: RawMessage[] = [];
  private seq = 0;
  active = true;
  injected = false;
  constructor(readonly info: SessionInfo) {}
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
      nativeId: id,
      seq,
      role,
      text: value,
      ts,
      final,
      active: this.active,
      injected: this.injected,
      branch: this.active
        ? this.info.nativeId
        : `${this.info.nativeId}/history`,
      tools: [],
      locator: `${this.info.locator}#message=${encodeURIComponent(id)}`,
    });
    this.raw.push({
      nativeId: id,
      seq,
      role,
      text: value,
      ts,
      part: "dialogue",
    });
  }
  call(id: string, name: string, args: unknown, ts: number): void {
    const seq = this.seq || 1;
    this.calls.push({
      name,
      arguments: operationArguments(argumentsValue(args)),
      nativeId: id,
      seq,
      ts,
      active: this.active,
      injected: this.injected,
      branch: this.active
        ? this.info.nativeId
        : `${this.info.nativeId}/history`,
    });
    const message = this.messages.at(-1);
    if (message?.role === "assistant" && !message.tools.includes(name))
      message.tools.push(name);
    this.raw.push({
      nativeId: id,
      seq,
      role: "assistant",
      text: JSON.stringify({ id, name, arguments: argumentsValue(args) }),
      ts,
      part: "tool_calls",
      callId: id || undefined,
      toolName: name || undefined,
    });
  }
  result(id: string, value: unknown, ts: number): void {
    const obj = object(value);
    const exitCode =
      typeof obj.exitCode === "number" ? obj.exitCode : undefined;
    const isError =
      obj.isError === true ||
      obj.is_error === true ||
      obj.success === false ||
      (exitCode !== undefined && exitCode !== 0)
        ? true
        : obj.isError === false ||
            obj.is_error === false ||
            obj.success === true ||
            exitCode === 0
          ? false
          : undefined;
    this.raw.push({
      nativeId: `${id}/result`,
      seq: this.seq || 1,
      role: "tool",
      text: JSON.stringify(value),
      ts,
      part: "tool_results",
      callId: id || undefined,
      toolName: text(obj.toolName) || text(obj.name) || undefined,
      isError,
      exitCode,
    });
  }
  transcript(branches = false): Transcript {
    return {
      info: this.info,
      messages: this.messages,
      calls: this.calls,
      capabilities: {
        toolCalls: true,
        toolResults: this.raw.some((r) => r.part === "tool_results"),
        branches,
      },
    };
  }
}
