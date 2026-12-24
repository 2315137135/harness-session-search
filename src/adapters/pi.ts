import { createReadStream, type Dirent, type Stats } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import type {
  Adapter, DiscoverOptions, Message, Part, RawMessage, SessionInfo, ToolCall, Transcript,
} from "../types.js";
import { agentName } from "../types.js";
import { hash } from "../util.js";
import { operationArguments } from "../operations.js";
import {
  type ObjectValue, extractText, formatStamp, matchesIds, record, timestamp,
} from "./local.js";

type SessionSdk = Pick<
  typeof import("./pi-sdk.js"),
  "parseSessionEntries" | "migrateSessionEntries" | "getAgentDir"
>;
type Entry = ObjectValue & { type: string; id: string; parentId: string | null };
type RawDraft = {
  dialogue?: string;
  toolCalls?: { text: string; callId?: string; toolName?: string }[];
  toolResult?: { text: string; callId?: string; toolName?: string; isError?: boolean; exitCode?: number };
};
interface ReadSession {
  entries: Entry[];
  fileIds: (string | undefined)[];
  rawDrafts?: Map<number, RawDraft>;
  info: SessionInfo;
}
class InvalidSessionError extends Error {}

let sdkPromise: Promise<SessionSdk> | undefined;
function sdk(): Promise<SessionSdk> {
  if (!sdkPromise) sdkPromise = import("./pi-sdk.js");
  return sdkPromise;
}

const ENTRY_KEYS = [
  "type", "id", "parentId", "timestamp", "version", "cwd", "name",
  "firstKeptEntryIndex", "firstKeptEntryId", "targetId", "fromId", "injected", "synthetic",
] as const;
const MESSAGE_KEYS = [
  "role", "timestamp", "stopReason", "toolName", "injected", "synthetic", "isSynthetic",
] as const;
const LINK_KEYS = ["parentId", "firstKeptEntryId", "targetId", "fromId"] as const;

function calls(content: unknown): ObjectValue[] {
  if (!Array.isArray(content)) return [];
  const out: ObjectValue[] = [];
  for (const item of content) {
    const block = record(item);
    if (block?.type === "toolCall" || block?.type === "tool_use") out.push(block);
  }
  return out;
}
function toolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (
    Array.isArray(content) &&
    content.every((b) => {
      const item = record(b);
      return item?.type === "text" && typeof item.text === "string";
    })
  )
    return extractText(content);
  return JSON.stringify(content ?? null);
}
const parentContext = (value: string): boolean =>
  /^(?:#\s*Parent Conversation Context\s*(?:\r?\n|$)|(?:The following is (?:the )?)?conversation history from the parent session\b)/i.test(
    value.trimStart(),
  );
const isInjected = (entry: Entry, msg: ObjectValue, seq: number, value: string): boolean =>
  entry.injected === true || entry.synthetic === true ||
  msg.injected === true || msg.synthetic === true || msg.isSynthetic === true ||
  (msg.role === "user" && seq === 1 && parentContext(value));
const fallbackSessionId = (path: string): string =>
  `legacy-${hash(resolve(path)).slice(0, 32)}`;

function sessionInfo(
  path: string,
  header: ObjectValue,
  stats: Stats,
  extra?: { agent?: string; title?: string; updatedAt?: number },
): SessionInfo {
  const fullPath = resolve(path);
  const nativeId = typeof header.id === "string" && header.id ? header.id : fallbackSessionId(path);
  return {
    source: "pi", nativeId,
    ...(extra?.agent !== undefined ? { agent: extra.agent } : {}),
    title: extra?.title ?? basename(path, ".jsonl"),
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    createdAt: timestamp(header.timestamp) || stats.birthtimeMs,
    updatedAt: extra?.updatedAt || stats.mtimeMs,
    locator: fullPath, stamp: formatStamp(stats), native: { ...header, path: fullPath },
  };
}

async function* readEntries(path: string): AsyncIterable<ObjectValue> {
  const api = await sdk();
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      for (const value of api.parseSessionEntries(line)) {
        const item = record(value);
        if (item && typeof item.type === "string") yield item;
      }
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

function compactEntry(entry: ObjectValue): ObjectValue {
  const result: ObjectValue = {};
  for (const key of ENTRY_KEYS) if (key in entry) result[key] = entry[key];
  const message = record(entry.message);
  if (entry.type === "message" && message) {
    const slim: ObjectValue = {};
    for (const key of MESSAGE_KEYS) if (key in message) slim[key] = message[key];
    if (message.role === "user" || message.role === "assistant") {
      if (typeof message.content === "string") slim.content = message.content;
      else if (Array.isArray(message.content)) {
        const blocks: ObjectValue[] = [];
        for (const value of message.content) {
          const block = record(value);
          if (block?.type === "text" && typeof block.text === "string")
            blocks.push({ type: "text", text: block.text });
          else if (block?.type === "toolCall" || block?.type === "tool_use")
            blocks.push({
              type: block.type, name: block.name,
              arguments: operationArguments(block.arguments ?? block.input),
            });
        }
        slim.content = blocks;
      } else slim.content = [];
    }
    result.message = slim;
  }
  return result;
}

function extractRawDraft(entry: ObjectValue, selected: ReadonlySet<Part>): RawDraft | undefined {
  if (entry.type !== "message") return;
  const message = record(entry.message);
  if (!message) return;
  const draft: RawDraft = {};
  let has = false;
  if (message.role !== "toolResult" && selected.has("dialogue")) {
    draft.dialogue = extractText(message.content);
    has = true;
  }
  if (selected.has("tool_calls")) {
    const list = calls(message.content);
    if (list.length) {
      draft.toolCalls = list.map((c) => ({
        text: JSON.stringify(c),
        callId: typeof c.id === "string" && c.id ? c.id : undefined,
        toolName: typeof c.name === "string" && c.name ? c.name : undefined,
      }));
      has = true;
    }
  }
  if (message.role === "toolResult" && selected.has("tool_results")) {
    const details = record(message.details);
    draft.toolResult = {
      text: toolResult(message.content),
      callId: typeof message.toolCallId === "string" && message.toolCallId ? message.toolCallId : undefined,
      toolName: typeof message.toolName === "string" && message.toolName ? message.toolName : undefined,
      isError: typeof message.isError === "boolean" ? message.isError : undefined,
      exitCode:
        typeof message.exitCode === "number" ? message.exitCode
          : typeof details?.exitCode === "number" ? details.exitCode : undefined,
    };
    has = true;
  }
  return has ? draft : undefined;
}

async function readHeader(path: string): Promise<ObjectValue> {
  for await (const entry of readEntries(path))
    if (entry.type === "session") return compactEntry(entry);
  throw new InvalidSessionError(`Invalid Pi session: ${path}`);
}

async function readSession(
  path: string,
  options?: { stats?: Stats; selected?: ReadonlySet<Part>; ids?: readonly string[] },
): Promise<ReadSession | undefined> {
  const api = await sdk();
  // A pre-read stamp ensures an append during the read is visible to the next import.
  const stats = options?.stats ?? (await stat(path));
  const selected = options?.selected;
  const parsed: ObjectValue[] = [], stableIds: unknown[] = [];
  const rawDrafts = selected ? new Map<number, RawDraft>() : undefined;
  const beforeHeader: { index: number; raw: ObjectValue }[] = [];
  let header: ObjectValue | undefined, nativeId = "", legacy = false, agent: string | undefined;

  const stableId = (entry: ObjectValue, index: number) =>
    entry.type !== "session" && (legacy || !entry.id)
      ? `legacy-${hash(`${nativeId}:${index}:${JSON.stringify(entry)}`).slice(0, 32)}`
      : entry.id;
  const checkAgent = (entry: ObjectValue, compact: ObjectValue) => {
    if (entry.type !== "custom" || entry.customType !== "sess.agent") return;
    // Preserve tree links, but assigning an old session is not new dialogue.
    delete compact.timestamp;
    const data = record(entry.data);
    if (data?.v === 1 && data.sessionId === nativeId) {
      const name = agentName(data.name);
      if (name || data.name === null) agent = name;
    }
  };

  for await (const entry of readEntries(path)) {
    const index = parsed.length, compact = compactEntry(entry);
    if (!header && entry.type === "session") {
      header = compact;
      nativeId = typeof header.id === "string" && header.id ? header.id : fallbackSessionId(path);
      if (options?.ids && !matchesIds(nativeId, options.ids)) return undefined;
      legacy = Number(header.version ?? 1) < 2;
      for (const prev of beforeHeader) {
        stableIds[prev.index] = stableId(prev.raw, prev.index);
        checkAgent(prev.raw, parsed[prev.index]);
      }
      beforeHeader.length = 0;
      stableIds.push(entry.id);
    } else if (!header) {
      beforeHeader.push({ index, raw: entry });
      stableIds.push(undefined);
    } else {
      // Legacy references depend on the original payload, before tools and thinking are pruned.
      stableIds.push(stableId(entry, index));
      checkAgent(entry, compact);
    }
    if (selected) {
      const draft = extractRawDraft(entry, selected);
      if (draft) rawDrafts!.set(index, draft);
    }
    parsed.push(compact);
  }
  if (!header) throw new InvalidSessionError(`Invalid Pi session: ${path}`);

  // SDK v1 migration assigns random IDs; remap the entire tree and compaction links in memory.
  api.migrateSessionEntries(parsed as unknown as FileEntry[]);
  const replacements = new Map<string, string>(), entries: Entry[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (entry.type === "session") continue;
    if (typeof entry.id === "string" && typeof stableIds[i] === "string")
      replacements.set(entry.id, stableIds[i] as string);
    // Missing IDs in otherwise versioned files still have a stable file-order fallback.
    if (!entry.id) entry.id = stableIds[i];
    entries.push(entry as unknown as Entry);
  }
  let updatedAt = timestamp(header.timestamp), customName = "", firstUser = "", titleSeq = 0;
  for (const entry of entries) {
    entry.id = replacements.get(entry.id) ?? entry.id;
    for (const key of LINK_KEYS)
      if (typeof entry[key] === "string")
        entry[key] = replacements.get(entry[key] as string) ?? entry[key];
    const ts = timestamp(entry.timestamp) || timestamp(record(entry.message)?.timestamp);
    if (ts > updatedAt) updatedAt = ts;
    if (entry.type === "session_info")
      customName = typeof entry.name === "string" ? entry.name.trim() : "";
    if (entry.type === "message") {
      const msg = record(entry.message);
      if (msg?.role === "user" || msg?.role === "assistant") {
        titleSeq++;
        if (!firstUser && msg.role === "user") {
          const val = extractText(msg.content);
          if (!isInjected(entry, msg, titleSeq, val)) firstUser = val;
        }
      }
    }
  }
  const title = (customName || firstUser || basename(path, ".jsonl"))
    .replace(/\s+/g, " ").trim().slice(0, 120);
  return {
    entries,
    fileIds: parsed.map((e) => (e.type === "session" ? undefined : (e.id as string))),
    rawDrafts,
    info: sessionInfo(path, header, stats, { agent, title, updatedAt }),
  };
}

function buildRows(session: ReadSession, collectCalls = false): { messages: Message[]; calls: ToolCall[] } {
  const { entries, info } = session;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const active = new Set<string>();
  let leaf = entries.at(-1);
  // Compaction changes model context, not the historical ancestry of the active branch.
  while (leaf && !active.has(leaf.id)) {
    active.add(leaf.id);
    leaf = leaf.parentId === null ? undefined : byId.get(leaf.parentId);
  }
  const messages: Message[] = [], toolCallsOut: ToolCall[] = [];
  const positions = new Map<string, number>();
  let seq = 0, previous: string | null = null, branch = entries[0]?.id ?? "root";
  for (const entry of entries) {
    if (entry.parentId !== previous) branch = entry.id;
    previous = entry.id;
    const parentSeq = entry.parentId === null ? 0 : (positions.get(entry.parentId) ?? 0);
    positions.set(entry.id, parentSeq);
    if (entry.type !== "message") continue;
    const msg = record(entry.message), role = msg?.role;
    if (!msg || (role !== "user" && role !== "assistant" && role !== "toolResult")) continue;
    const dialogue = role !== "toolResult";
    if (dialogue) positions.set(entry.id, ++seq);
    const msgSeq = dialogue ? seq : parentSeq;
    const toolCalls = calls(msg.content), value = extractText(msg.content);
    const tools = dialogue
      ? toolCalls.map((c) => (typeof c.name === "string" ? c.name : "?"))
      : typeof msg.toolName === "string" ? [msg.toolName] : [];
    const ts = timestamp(entry.timestamp) || timestamp(msg.timestamp);
    const msgInjected = isInjected(entry, msg, msgSeq, value), isActive = active.has(entry.id);
    messages.push({
      nativeId: entry.id, seq: msgSeq, role: dialogue ? role : "tool", text: value, ts,
      final: role === "assistant" && !toolCalls.length && !["error", "aborted", "length"].includes(String(msg.stopReason)),
      injected: msgInjected, active: isActive, branch, tools,
      locator: `${info.locator}#${encodeURIComponent(entry.id)}`,
    });
    if (collectCalls && role === "assistant")
      for (let i = 0; i < toolCalls.length; i++) {
        const c = toolCalls[i];
        toolCallsOut.push({
          name: typeof c.name === "string" ? c.name : "?",
          arguments: c.arguments ?? c.input, nativeId: `${entry.id}/call/${i}`,
          seq: msgSeq, ts, active: isActive, branch, injected: msgInjected,
        });
      }
  }
  return { messages, calls: toolCallsOut };
}

async function* sessionFiles(
  root: string,
  directories = new Set<string>(),
  files = new Set<string>(),
): AsyncIterable<string> {
  let children: Dirent[];
  try {
    const canonical = await realpath(root);
    if (directories.has(canonical)) return;
    directories.add(canonical);
    children = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  children.sort(
    (a, b) => Number(a.isSymbolicLink()) - Number(b.isSymbolicLink()) || a.name.localeCompare(b.name),
  );
  for (const child of children) {
    try {
      const path = join(root, child.name);
      const stats = child.isSymbolicLink() ? await stat(path) : child;
      if (stats.isDirectory()) yield* sessionFiles(path, directories, files);
      else if (stats.isFile() && child.name.endsWith(".jsonl")) {
        const canonicalFile = await realpath(path);
        if (!files.has(canonicalFile)) {
          files.add(canonicalFile);
          yield path;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export class PiAdapter implements Adapter {
  readonly source = "pi" as const;

  async lookup(nativeId: string, root?: string): Promise<SessionInfo | undefined> {
    const api = await sdk(), paths: string[] = [];
    for await (const path of sessionFiles(resolve(root ?? join(api.getAgentDir(), "sessions"))))
      paths.push(path);
    paths.sort((a, b) => Number(basename(b).includes(nativeId)) - Number(basename(a).includes(nativeId)));
    for (const path of paths) {
      try {
        const header = await readHeader(path);
        const id = typeof header.id === "string" && header.id ? header.id : fallbackSessionId(path);
        if (id === nativeId) return sessionInfo(path, header, await stat(path));
      } catch (error) {
        if (!(error instanceof InvalidSessionError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
          throw error;
      }
    }
  }

  async inspect(info: SessionInfo): Promise<SessionInfo> {
    return { ...info, stamp: formatStamp(await stat(info.locator)) };
  }

  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    if (options.ids?.length === 0) return;
    const api = await sdk();
    const root = resolve(options.root ?? join(api.getAgentDir(), "sessions"));
    for await (const path of sessionFiles(root)) {
      try {
        const cached = options.cached?.get(resolve(path)), stats = await stat(path);
        // The fourth field of existing file stamps is the modification time.
        if (cached && Number(cached.stamp.split(":")[3]) === stats.mtimeMs) {
          if (matchesIds(cached.nativeId, options.ids)) yield cached;
          continue;
        }
        const session = await readSession(path, { stats, ids: options.ids });
        if (session) yield session.info;
      } catch (error) {
        if (!(error instanceof InvalidSessionError) && (error as NodeJS.ErrnoException).code !== "ENOENT")
          throw error;
      }
    }
  }

  async load(info: SessionInfo): Promise<Transcript> {
    const session = (await readSession(info.locator))!;
    const { messages, calls: toolCalls } = buildRows(session, true);
    return {
      info: session.info, messages, calls: toolCalls,
      capabilities: { toolCalls: true, toolResults: true, branches: true },
    };
  }

  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    const selected = new Set(parts);
    if (!selected.size) return;
    const session = (await readSession(info.locator, { selected }))!;
    const byId = new Map(buildRows(session).messages.map((m) => [m.nativeId, m]));
    const drafts = session.rawDrafts!;
    for (let i = 0; i < session.fileIds.length; i++) {
      const id = session.fileIds[i];
      const row = id === undefined ? undefined : byId.get(id);
      const draft = drafts.get(i);
      if (!row || row.injected || !draft) continue;
      const { nativeId, seq, role, ts } = row;
      if (role !== "tool" && draft.dialogue !== undefined)
        yield { nativeId, seq, role, ts, part: "dialogue", text: draft.dialogue };
      if (draft.toolCalls)
        for (let j = 0; j < draft.toolCalls.length; j++)
          yield { nativeId: `${nativeId}/call/${j}`, seq, role, ts, part: "tool_calls", ...draft.toolCalls[j] };
      if (role === "tool" && draft.toolResult)
        yield { nativeId, seq, role, ts, part: "tool_results", ...draft.toolResult };
    }
  }

  async close(): Promise<void> {}
}
