import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { operationArguments } from "../operations.js";
import {
  listSessions,
  getSessionInfo,
  getSessionMessages,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  Adapter,
  DiscoverOptions,
  Message,
  Part,
  RawMessage,
  SessionInfo,
  Transcript,
  ToolCall,
} from "../types.js";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectValue)
    : {};
const string = (value: unknown): string =>
  typeof value === "string" ? value : "";
const json = (value: unknown): string => JSON.stringify(value) ?? "null";

export interface ClaudeHistorySdk {
  getSessionInfo?: typeof getSessionInfo;
  listSessions: typeof listSessions;
  getSessionMessages: typeof getSessionMessages;
}

export interface ClaudeAdapterOptions {
  sdk?: ClaudeHistorySdk;
  pageSize?: number;
  /** Set false for SDK backends that omit saved tool results. */
  toolResults?: boolean;
}

function sessionInfo(
  session: Awaited<ReturnType<typeof listSessions>>[number],
  dir?: string,
): SessionInfo {
  const url = new URL(
    `claude://session/${encodeURIComponent(session.sessionId)}`,
  );
  if (dir) url.searchParams.set("dir", dir);
  // Local SDK metadata includes both milliseconds and size; backends without size lack a precise revision.
  const revision =
    session.fileSize === undefined
      ? randomUUID()
      : [session.lastModified, session.fileSize];
  return {
    source: "claude",
    nativeId: session.sessionId,
    title: session.customTitle ?? session.summary,
    cwd: session.cwd ?? dir ?? "",
    createdAt: session.createdAt ?? 0,
    updatedAt: session.lastModified,
    locator: url.toString(),
    native: { ...session },
    stamp: createHash("sha256")
      .update(
        json([
          revision,
          session.customTitle,
          session.summary,
          session.cwd,
          session.createdAt,
        ]),
      )
      .digest("hex"),
  };
}

function directory(info: SessionInfo): string | undefined {
  try {
    return new URL(info.locator).searchParams.get("dir") ?? undefined;
  } catch {
    return undefined;
  }
}

function timestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

type Entry = {
  id: string;
  role: "user" | "assistant";
  payload: ObjectValue;
  envelope: ObjectValue;
  blocks: ObjectValue[];
  ts: number;
};

export class ClaudeAdapter implements Adapter {
  readonly source = "claude" as const;
  private readonly sdk: ClaudeHistorySdk;
  private readonly pageSize: number;
  private readonly toolResults: boolean;

  constructor(options: ClaudeAdapterOptions = {}) {
    this.sdk = options.sdk ?? {
      listSessions,
      getSessionInfo,
      getSessionMessages,
    };
    this.pageSize = options.pageSize ?? 100;
    this.toolResults = options.toolResults ?? true;
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize < 1)
      throw new Error("Claude pageSize must be a positive integer");
  }

  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    if (options.ids?.length === 0) return;
    const dir = options.root ? resolve(options.root) : undefined;
    const ids = options.ids;
    const seen = new Set<string>();
    for (let offset = 0; ; offset += this.pageSize) {
      const page = await this.sdk.listSessions({
        ...(dir ? { dir } : {}),
        limit: this.pageSize,
        offset,
        includeProgrammatic: true,
      });
      let added = 0;
      for (const session of page) {
        if (seen.has(session.sessionId)) continue;
        seen.add(session.sessionId);
        added++;
        if (
          ids &&
          !ids.some((fragment) => session.sessionId.includes(fragment))
        )
          continue;
        yield sessionInfo(session, dir);
      }
      if (page.length < this.pageSize) break;
      if (!added) throw new Error("Claude SDK repeated a session page");
    }
  }

  private async entries(info: SessionInfo): Promise<Entry[]> {
    const dir = directory(info);
    const byId = new Map<string, Entry>();
    const seenUuid = new Set<string>();
    const blockCounts = new Map<string, Map<string, number>>();
    for (let offset = 0; ; offset += this.pageSize) {
      const page = await this.sdk.getSessionMessages(info.nativeId, {
        ...(dir ? { dir } : {}),
        limit: this.pageSize,
        offset,
      });
      let added = 0;
      for (const source of page) {
        if (source.type !== "user" && source.type !== "assistant") continue;
        if (source.session_id !== info.nativeId)
          throw new Error("Claude SDK returned a different session");
        if (!source.uuid)
          throw new Error("Claude SDK message has no stable UUID");
        if (seenUuid.has(source.uuid)) continue;
        seenUuid.add(source.uuid);
        added++;
        const envelope = object(source),
          payload = object(source.message);
        const apiId =
          source.type === "assistant" && string(payload.id)
            ? string(payload.id)
            : source.uuid;
        const channel =
          string(payload.channel) ||
          string(envelope.channel) ||
          string(payload.phase) ||
          string(envelope.phase);
        const id = channel ? `${apiId}/${channel}` : apiId;
        const key = `${source.type}:${id}`;
        const blocks =
          typeof payload.content === "string"
            ? [{ type: "text", text: payload.content }]
            : Array.isArray(payload.content)
              ? payload.content.map(object)
              : [];
        let entry = byId.get(key);
        if (!entry) {
          entry = {
            id,
            role: source.type,
            payload,
            envelope,
            blocks: [],
            ts:
              timestamp(envelope.timestamp) ||
              timestamp(payload.timestamp) ||
              info.createdAt,
          };
          byId.set(key, entry);
          blockCounts.set(key, new Map());
        }
        // One API message can be persisted as several UUID events, including repeated cumulative blocks.
        const occurrence = new Map<string, number>();
        const counts = blockCounts.get(key)!;
        for (const block of blocks) {
          const blockKey = json(block);
          const n = (occurrence.get(blockKey) ?? 0) + 1;
          occurrence.set(blockKey, n);
          if (n > (counts.get(blockKey) ?? 0)) entry.blocks.push(block);
        }
        for (const [blockKey, count] of occurrence)
          counts.set(blockKey, Math.max(counts.get(blockKey) ?? 0, count));
        entry.payload = { ...entry.payload, ...payload };
        entry.envelope = { ...entry.envelope, ...envelope };
      }
      if (page.length < this.pageSize) break;
      if (!added) throw new Error("Claude SDK repeated a message page");
    }
    return [...byId.values()];
  }

  private normalize(
    info: SessionInfo,
    entries: Entry[],
  ): {
    messages: Message[];
    raw: RawMessage[];
    toolResults: boolean;
    outputError?: string;
    calls: ToolCall[];
  } {
    const messages: Message[] = [],
      raw: RawMessage[] = [],
      operationCalls: ToolCall[] = [];
    const callIds = new Set<string>(),
      resultIds = new Set<string>();
    let unidentifiedCall = false;
    let seq = 0;
    for (const entry of entries) {
      const { id: nativeId, ts, role, payload, envelope, blocks } = entry;
      const text = blocks
        .filter((block) => block.type === "text")
        .map((block) => string(block.text))
        .join("");
      const calls = blocks.filter(
        (block) =>
          block.type === "tool_use" || block.type === "server_tool_use",
      );
      const results = blocks.filter(
        (block) =>
          block.type === "tool_result" ||
          string(block.type).endsWith("_tool_result"),
      );
      for (const call of calls) {
        if (string(call.id)) callIds.add(string(call.id));
        else unidentifiedCall = true;
      }
      for (const result of results)
        if (string(result.tool_use_id))
          resultIds.add(string(result.tool_use_id));
      if (text) {
        const channel =
          string(payload.channel) ||
          string(envelope.channel) ||
          string(payload.phase) ||
          string(envelope.phase);
        const final =
          role === "assistant" &&
          (channel
            ? channel === "final" || channel === "final_answer"
            : payload.stop_reason === "end_turn" ||
              payload.stop_reason === "stop_sequence");
        messages.push({
          nativeId,
          seq: ++seq,
          role,
          text,
          ts,
          final,
          injected:
            envelope.is_meta === true ||
            envelope.isMeta === true ||
            envelope.isCompactSummary === true,
          active: true,
          branch: info.nativeId,
          tools: calls.map((call) => string(call.name)).filter(Boolean),
          locator: `${info.locator}#message=${encodeURIComponent(nativeId)}`,
        });
        raw.push({ nativeId, seq, role, text, ts, part: "dialogue" });
      }
      for (const [index, call] of calls.entries())
        operationCalls.push({
          name: string(call.name),
          arguments: operationArguments(call.input),
          nativeId: `${nativeId}/tool_call/${index}`,
          seq,
          ts,
          active: true,
          branch: info.nativeId,
          injected:
            envelope.is_meta === true ||
            envelope.isMeta === true ||
            envelope.isCompactSummary === true,
        });
      for (const [index, call] of calls.entries())
        raw.push({
          nativeId: `${nativeId}/tool_call/${index}`,
          seq,
          role: "assistant",
          text: json(call),
          ts,
          part: "tool_calls",
          callId: string(call.id) || undefined,
          toolName: string(call.name) || undefined,
        });
      if (this.toolResults)
        for (const [index, result] of results.entries())
          raw.push({
            nativeId: `${nativeId}/tool_result/${index}`,
            seq,
            role: "tool",
            text: json(result),
            ts,
            part: "tool_results",
            callId: string(result.tool_use_id) || undefined,
            isError:
              typeof result.is_error === "boolean"
                ? result.is_error
                : undefined,
          });
    }
    // Coverage is limited to blocks returned for the SDK's selected conversation chain.
    const missing = [...callIds].filter((id) => !resultIds.has(id));
    const outputError = !this.toolResults
      ? "Claude SDK backend does not expose saved tool results through its public history API"
      : missing.length || unidentifiedCall
        ? `Claude public history API has no saved result for exposed tool calls: ${[...missing, ...(unidentifiedCall ? ["call without ID"] : [])].join(", ")}; calls may still be running or their results may be omitted`
        : undefined;
    return {
      messages,
      raw,
      toolResults:
        !outputError && raw.some((message) => message.part === "tool_results"),
      outputError,
      calls: operationCalls,
    };
  }

  async lookup(
    nativeId: string,
    root?: string,
  ): Promise<SessionInfo | undefined> {
    if (this.sdk.getSessionInfo) {
      const dir = root ? resolve(root) : undefined;
      const session = await this.sdk.getSessionInfo(nativeId, { dir });
      if (session?.sessionId === nativeId) return sessionInfo(session, dir);
      return;
    }
    for await (const candidate of this.discover({ root, ids: [nativeId] }))
      if (candidate.nativeId === nativeId) return candidate;
  }

  async inspect(info: SessionInfo): Promise<SessionInfo> {
    const fresh = await this.lookup(info.nativeId, directory(info));
    if (fresh) return fresh;
    throw new Error(
      `Claude session is no longer available through the public SDK: ${info.nativeId}`,
    );
  }

  async load(info: SessionInfo): Promise<Transcript> {
    const fresh = await this.inspect(info);
    const normalized = this.normalize(fresh, await this.entries(fresh));
    return {
      info: fresh,
      messages: normalized.messages,
      calls: normalized.calls,
      capabilities: {
        toolCalls: true,
        toolResults: normalized.toolResults,
        branches: false,
      },
    };
  }

  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    if (!parts.length) return;
    const requested = new Set(parts);
    const normalized = this.normalize(info, await this.entries(info));
    if (requested.has("tool_results") && normalized.outputError)
      throw new Error(normalized.outputError);
    for (const message of normalized.raw)
      if (requested.has(message.part)) yield message;
  }

  async close(): Promise<void> {}
}
