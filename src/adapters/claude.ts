import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { operationArguments } from "../operations.js";
import { hash } from "../util.js";
import { listSessions, getSessionInfo, getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import type {
  Adapter, DiscoverOptions, Message, Part, RawMessage, SessionInfo, Transcript, ToolCall,
} from "../types.js";
import {
  type ObjectValue, assertPageSize, isFinalChannel, json,
  lookupByDiscover, matchesIds, object, text, timestamp,
} from "./local.js";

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
  const url = new URL(`claude://session/${encodeURIComponent(session.sessionId)}`);
  if (dir) url.searchParams.set("dir", dir);
  // Local SDK metadata includes both milliseconds and size; backends without size lack a precise revision.
  const rev =
    session.fileSize === undefined ? randomUUID() : [session.lastModified, session.fileSize];
  return {
    source: "claude", nativeId: session.sessionId,
    title: session.customTitle ?? session.summary, cwd: session.cwd ?? dir ?? "",
    createdAt: session.createdAt ?? 0, updatedAt: session.lastModified,
    locator: url.toString(), native: { ...session },
    stamp: hash(json([rev, session.customTitle, session.summary, session.cwd, session.createdAt])),
  };
}
function directory(info: SessionInfo): string | undefined {
  try {
    return new URL(info.locator).searchParams.get("dir") ?? undefined;
  } catch {
    return undefined;
  }
}
function blockBucket(block: ObjectValue): string {
  const len =
    typeof block.text === "string" ? block.text.length
      : typeof block.content === "string" ? block.content.length
        : Array.isArray(block.content) ? block.content.length : -1;
  return `${text(block.type)}\0${text(block.id)}\0${text(block.tool_use_id)}\0${len}`;
}
function pushBucket<T>(map: Map<string, T[]>, key: string, item: T): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

type BucketState = { exact?: Map<string, number>; pending?: ObjectValue[][] };
type Entry = {
  id: string; role: "user" | "assistant"; payload: ObjectValue; envelope: ObjectValue;
  blocks: ObjectValue[]; seenBlocks?: Map<string, BucketState>; ts: number;
};

function mergeBlocks(entry: Entry, blocks: ObjectValue[]): void {
  if (!entry.seenBlocks) {
    const initial = new Map<string, ObjectValue[]>();
    for (const b of entry.blocks) pushBucket(initial, blockBucket(b), b);
    entry.seenBlocks = new Map([...initial].map(([bk, list]) => [bk, { pending: [list] }]));
  }
  const added = new Map<string, ObjectValue[]>();
  const occByBucket = new Map<string, Map<string, number>>();
  for (const block of blocks) {
    const bk = blockBucket(block);
    const state = entry.seenBlocks.get(bk);
    if (!state) {
      entry.blocks.push(block);
      pushBucket(added, bk, block);
      continue;
    }
    if (!state.exact) {
      const exact = new Map<string, number>();
      for (const group of state.pending ?? []) {
        const counts = new Map<string, number>();
        for (const item of group) {
          const k = json(item);
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        for (const [k, c] of counts) exact.set(k, Math.max(exact.get(k) ?? 0, c));
      }
      state.exact = exact;
      state.pending = undefined;
    }
    let occ = occByBucket.get(bk);
    if (!occ) {
      occ = new Map();
      occByBucket.set(bk, occ);
    }
    const blockKey = json(block), n = (occ.get(blockKey) ?? 0) + 1;
    occ.set(blockKey, n);
    if (n > (state.exact.get(blockKey) ?? 0)) entry.blocks.push(block);
  }
  for (const [bk, list] of added) entry.seenBlocks.set(bk, { pending: [list] });
  for (const [bk, occ] of occByBucket) {
    const exact = entry.seenBlocks.get(bk)!.exact!;
    for (const [k, c] of occ) exact.set(k, Math.max(exact.get(k) ?? 0, c));
  }
}

export class ClaudeAdapter implements Adapter {
  readonly source = "claude" as const;
  private readonly sdk: ClaudeHistorySdk;
  private readonly pageSize: number;
  private readonly toolResults: boolean;

  constructor(options: ClaudeAdapterOptions = {}) {
    this.sdk = options.sdk ?? { listSessions, getSessionInfo, getSessionMessages };
    this.pageSize = assertPageSize(options.pageSize, "Claude");
    this.toolResults = options.toolResults ?? true;
  }

  private async *pages<T>(fetch: (offset: number) => Promise<T[]>): AsyncIterable<T[]> {
    for (let offset = 0; ; offset += this.pageSize) {
      const page = await fetch(offset);
      yield page;
      if (page.length < this.pageSize) break;
    }
  }

  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    if (options.ids?.length === 0) return;
    const dir = options.root ? resolve(options.root) : undefined;
    const seen = new Set<string>();
    for await (const page of this.pages((offset) =>
      this.sdk.listSessions({
        ...(dir ? { dir } : {}), limit: this.pageSize, offset, includeProgrammatic: true,
      }),
    )) {
      let added = 0;
      for (const session of page) {
        if (seen.has(session.sessionId)) continue;
        seen.add(session.sessionId);
        added++;
        if (matchesIds(session.sessionId, options.ids)) yield sessionInfo(session, dir);
      }
      if (page.length >= this.pageSize && !added)
        throw new Error("Claude SDK repeated a session page");
    }
  }

  private async entries(info: SessionInfo): Promise<Entry[]> {
    const dir = directory(info);
    const byId = new Map<string, Entry>(), seenUuid = new Set<string>();
    for await (const page of this.pages((offset) =>
      this.sdk.getSessionMessages(info.nativeId, {
        ...(dir ? { dir } : {}), limit: this.pageSize, offset,
      }),
    )) {
      let added = 0;
      for (const source of page) {
        if (source.type !== "user" && source.type !== "assistant") continue;
        if (source.session_id !== info.nativeId)
          throw new Error("Claude SDK returned a different session");
        if (!source.uuid) throw new Error("Claude SDK message has no stable UUID");
        if (seenUuid.has(source.uuid)) continue;
        seenUuid.add(source.uuid);
        added++;
        const envelope = object(source), payload = object(source.message);
        const apiId = source.type === "assistant" && text(payload.id) ? text(payload.id) : source.uuid;
        const channel =
          text(payload.channel) || text(envelope.channel) || text(payload.phase) || text(envelope.phase);
        const id = channel ? `${apiId}/${channel}` : apiId;
        const key = `${source.type}:${id}`;
        const blocks =
          typeof payload.content === "string"
            ? [{ type: "text", text: payload.content }]
            : Array.isArray(payload.content) ? payload.content.map(object) : [];
        const existing = byId.get(key);
        if (!existing) {
          byId.set(key, {
            id, role: source.type, payload, envelope, blocks,
            ts: timestamp(envelope.timestamp) || timestamp(payload.timestamp) || info.createdAt,
          });
        } else {
          // One API message can be persisted as several UUID events, including repeated cumulative blocks.
          mergeBlocks(existing, blocks);
          existing.payload = { ...existing.payload, ...payload };
          existing.envelope = { ...existing.envelope, ...envelope };
        }
      }
      if (page.length >= this.pageSize && !added)
        throw new Error("Claude SDK repeated a message page");
    }
    return [...byId.values()];
  }

  private normalize(info: SessionInfo, entries: Entry[], requested?: ReadonlySet<Part>) {
    const messages: Message[] = [], raw: RawMessage[] = [], operationCalls: ToolCall[] = [];
    const callIds = new Set<string>(), resultIds = new Set<string>();
    const wantDialogue = requested?.has("dialogue") ?? false;
    const wantCalls = requested?.has("tool_calls") ?? false;
    const wantResults = this.toolResults && (requested?.has("tool_results") ?? false);
    let unidentifiedCall = false, hasResults = false, seq = 0;
    for (const { id: nativeId, ts, role, payload, envelope, blocks } of entries) {
      let body = "";
      const calls: ObjectValue[] = [], results: ObjectValue[] = [], toolNames: string[] = [];
      for (const block of blocks) {
        const type = text(block.type);
        if (type === "text") body += text(block.text);
        else if (type === "tool_use" || type === "server_tool_use") {
          calls.push(block);
          const cid = text(block.id);
          if (cid) callIds.add(cid);
          else unidentifiedCall = true;
          const name = text(block.name);
          if (name) toolNames.push(name);
        } else if (type === "tool_result" || type.endsWith("_tool_result")) {
          results.push(block);
          hasResults = true;
          const tid = text(block.tool_use_id);
          if (tid) resultIds.add(tid);
        }
      }
      const injected =
        envelope.is_meta === true || envelope.isMeta === true || envelope.isCompactSummary === true;
      if (body) {
        const channel =
          text(payload.channel) || text(envelope.channel) || text(payload.phase) || text(envelope.phase);
        const final =
          role === "assistant" &&
          (channel ? isFinalChannel(channel) : payload.stop_reason === "end_turn" || payload.stop_reason === "stop_sequence");
        messages.push({
          nativeId, seq: ++seq, role, text: body, ts, final, injected,
          active: true, branch: info.nativeId, tools: toolNames,
          locator: `${info.locator}#message=${encodeURIComponent(nativeId)}`,
        });
        if (wantDialogue) raw.push({ nativeId, seq, role, text: body, ts, part: "dialogue" });
      }
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i], callNativeId = `${nativeId}/tool_call/${i}`, name = text(call.name);
        if (!requested)
          operationCalls.push({
            name, arguments: operationArguments(call.input), nativeId: callNativeId,
            seq, ts, active: true, branch: info.nativeId, injected,
          });
        if (wantCalls)
          raw.push({
            nativeId: callNativeId, seq, role: "assistant", text: json(call), ts,
            part: "tool_calls", callId: text(call.id) || undefined, toolName: name || undefined,
          });
      }
      if (wantResults)
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          raw.push({
            nativeId: `${nativeId}/tool_result/${i}`, seq, role: "tool", text: json(r), ts,
            part: "tool_results", callId: text(r.tool_use_id) || undefined,
            isError: typeof r.is_error === "boolean" ? r.is_error : undefined,
          });
        }
    }
    // Coverage is limited to blocks returned for the SDK's selected conversation chain.
    const missing = [...callIds].filter((id) => !resultIds.has(id));
    const outputError = !this.toolResults
      ? "Claude SDK backend does not expose saved tool results through its public history API"
      : missing.length || unidentifiedCall
        ? `Claude public history API has no saved result for exposed tool calls: ${[...missing, ...(unidentifiedCall ? ["call without ID"] : [])].join(", ")}; calls may still be running or their results may be omitted`
        : undefined;
    return {
      messages, raw, toolResults: !outputError && this.toolResults && hasResults,
      outputError, calls: operationCalls,
    };
  }

  async lookup(nativeId: string, root?: string): Promise<SessionInfo | undefined> {
    if (this.sdk.getSessionInfo) {
      const dir = root ? resolve(root) : undefined;
      const session = await this.sdk.getSessionInfo(nativeId, { dir });
      return session?.sessionId === nativeId ? sessionInfo(session, dir) : undefined;
    }
    return lookupByDiscover(this, nativeId, root);
  }

  async inspect(info: SessionInfo): Promise<SessionInfo> {
    const fresh = await this.lookup(info.nativeId, directory(info));
    if (fresh) return fresh;
    throw new Error(`Claude session is no longer available through the public SDK: ${info.nativeId}`);
  }

  async load(info: SessionInfo): Promise<Transcript> {
    const fresh = await this.inspect(info);
    const { messages, calls, toolResults } = this.normalize(fresh, await this.entries(fresh));
    return { info: fresh, messages, calls, capabilities: { toolCalls: true, toolResults, branches: false } };
  }

  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    if (!parts.length) return;
    const requested = new Set(parts);
    const { raw, outputError } = this.normalize(info, await this.entries(info), requested);
    if (requested.has("tool_results") && outputError) throw new Error(outputError);
    yield* raw;
  }

  async close(): Promise<void> {}
}
