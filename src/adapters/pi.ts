import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import type {
  Adapter,
  DiscoverOptions,
  Message,
  Part,
  RawMessage,
  SessionInfo,
  Transcript,
} from "../types.js";
import { agentName } from "../types.js";
import { hash } from "../util.js";
import { operationArguments } from "../operations.js";

type SessionSdk = Pick<
  typeof import("./pi-sdk.js"),
  "parseSessionEntries" | "migrateSessionEntries" | "getAgentDir"
>;
type RecordValue = Record<string, unknown>;
type Entry = RecordValue & {
  type: string;
  id: string;
  parentId: string | null;
};
interface ReadSession {
  entries: Entry[];
  fileIds: (string | undefined)[];
  info: SessionInfo;
}
class InvalidSessionError extends Error {}

let sdkPromise: Promise<SessionSdk> | undefined;
function sdk(): Promise<SessionSdk> {
  return (sdkPromise ??= import("./pi-sdk.js"));
}

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

function time(value: unknown): number {
  const result =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Date.parse(value)
        : 0;
  return Number.isFinite(result) ? result : 0;
}

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(record)
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block!.text as string)
    .join("\n");
}

function calls(content: unknown): RecordValue[] {
  if (!Array.isArray(content)) return [];
  return content
    .map(record)
    .filter(
      (block): block is RecordValue =>
        block?.type === "toolCall" || block?.type === "tool_use",
    );
}

function toolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (
    Array.isArray(content) &&
    content.every((block) => {
      const item = record(block);
      return item?.type === "text" && typeof item.text === "string";
    })
  )
    return text(content);
  return JSON.stringify(content ?? null);
}

function parentContext(value: string): boolean {
  return /^(?:#\s*Parent Conversation Context\s*(?:\r?\n|$)|(?:The following is (?:the )?)?conversation history from the parent session\b)/i.test(
    value.trimStart(),
  );
}

function injected(
  entry: Entry,
  message: RecordValue,
  seq: number,
  value: string,
): boolean {
  return (
    entry.injected === true ||
    entry.synthetic === true ||
    message.injected === true ||
    message.synthetic === true ||
    message.isSynthetic === true ||
    (message.role === "user" && seq === 1 && parentContext(value))
  );
}

function fallbackSessionId(path: string): string {
  return `legacy-${hash(resolve(path)).slice(0, 32)}`;
}

function stamp(stats: Awaited<ReturnType<typeof stat>>): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

function title(entries: Entry[], fallback: string): string {
  let name = "";
  let first = "";
  let seq = 0;
  for (const entry of entries) {
    if (entry.type === "session_info")
      name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (entry.type !== "message") continue;
    const message = record(entry.message);
    if (message?.role !== "user" && message?.role !== "assistant") continue;
    seq++;
    const value = text(message.content);
    if (
      !first &&
      message.role === "user" &&
      !injected(entry, message, seq, value)
    )
      first = value;
  }
  return (name || first || fallback).replace(/\s+/g, " ").trim().slice(0, 120);
}

async function* readEntries(path: string): AsyncIterable<RecordValue> {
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

function compactEntry(entry: RecordValue): RecordValue {
  const result: RecordValue = {};
  for (const key of [
    "type",
    "id",
    "parentId",
    "timestamp",
    "version",
    "cwd",
    "name",
    "firstKeptEntryIndex",
    "firstKeptEntryId",
    "targetId",
    "fromId",
    "injected",
    "synthetic",
  ]) {
    if (key in entry) result[key] = entry[key];
  }
  const message = record(entry.message);
  if (entry.type === "message" && message) {
    const slim: RecordValue = {};
    for (const key of [
      "role",
      "timestamp",
      "stopReason",
      "toolName",
      "injected",
      "synthetic",
      "isSynthetic",
    ]) {
      if (key in message) slim[key] = message[key];
    }
    if (message.role === "user" || message.role === "assistant") {
      slim.content =
        typeof message.content === "string"
          ? message.content
          : Array.isArray(message.content)
            ? message.content.flatMap((value): RecordValue[] => {
                const block = record(value);
                if (block?.type === "text" && typeof block.text === "string")
                  return [{ type: "text", text: block.text }];
                if (block?.type === "toolCall" || block?.type === "tool_use")
                  return [
                    {
                      type: block.type,
                      name: block.name,
                      arguments: operationArguments(
                        block.arguments ?? block.input,
                      ),
                    },
                  ];
                return [];
              })
            : [];
    }
    result.message = slim;
  }
  return result;
}

async function readHeader(path: string): Promise<RecordValue> {
  for await (const entry of readEntries(path)) {
    if (entry.type === "session") return compactEntry(entry);
  }
  throw new InvalidSessionError(`Invalid Pi session: ${path}`);
}

async function readSession(path: string): Promise<ReadSession> {
  const api = await sdk();
  // A pre-read stamp ensures an append during the read is visible to the next import.
  const stats = await stat(path);
  const header = await readHeader(path);
  const nativeId =
    typeof header.id === "string" && header.id
      ? header.id
      : fallbackSessionId(path);
  const legacy = Number(header.version ?? 1) < 2;
  const parsed: RecordValue[] = [];
  const stableIds: unknown[] = [];
  let agent: string | undefined;
  for await (const entry of readEntries(path)) {
    // Legacy references depend on the original payload, before tools and thinking are pruned.
    stableIds.push(
      entry.type !== "session" && (legacy || !entry.id)
        ? `legacy-${hash(`${nativeId}:${parsed.length}:${JSON.stringify(entry)}`).slice(0, 32)}`
        : entry.id,
    );
    const compact = compactEntry(entry);
    if (entry.type === "custom" && entry.customType === "sess.agent") {
      // Preserve tree links, but assigning an old session is not new dialogue.
      delete compact.timestamp;
      const data = record(entry.data);
      if (data?.v === 1 && data.sessionId === nativeId) {
        const name = agentName(data.name);
        if (name || data.name === null) agent = name;
      }
    }
    parsed.push(compact);
  }

  // SDK v1 migration assigns random IDs; remap the entire tree and compaction links in memory.
  api.migrateSessionEntries(parsed as unknown as FileEntry[]);
  const replacements = new Map<string, string>();
  parsed.forEach((entry, index) => {
    if (
      entry.type !== "session" &&
      typeof entry.id === "string" &&
      typeof stableIds[index] === "string"
    ) {
      replacements.set(entry.id, stableIds[index]);
    }
  });
  const entries = parsed.filter(
    (entry) => entry.type !== "session",
  ) as unknown as Entry[];
  for (const entry of entries) {
    entry.id = replacements.get(entry.id) ?? entry.id;
    for (const key of ["parentId", "firstKeptEntryId", "targetId", "fromId"]) {
      if (typeof entry[key] === "string")
        entry[key] = replacements.get(entry[key] as string) ?? entry[key];
    }
  }
  // Missing IDs in otherwise versioned files still have a stable file-order fallback.
  parsed.forEach((entry, index) => {
    if (entry.type !== "session" && !entry.id) entry.id = stableIds[index]!;
  });
  const updatedAt = entries.reduce(
    (latest, entry) =>
      Math.max(
        latest,
        time(entry.timestamp) || time(record(entry.message)?.timestamp),
      ),
    time(header.timestamp),
  );
  return {
    entries,
    fileIds: parsed.map((entry) =>
      entry.type === "session" ? undefined : (entry.id as string),
    ),
    info: {
      source: "pi",
      nativeId,
      agent,
      title: title(entries, basename(path, ".jsonl")),
      cwd: typeof header.cwd === "string" ? header.cwd : "",
      createdAt: time(header.timestamp) || stats.birthtimeMs,
      updatedAt: updatedAt || stats.mtimeMs,
      locator: resolve(path),
      stamp: stamp(stats),
      native: { ...header, path: resolve(path) },
    },
  };
}

function rows(session: ReadSession): Message[] {
  const { entries, info } = session;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const active = new Set<string>();
  let leaf = entries.at(-1);
  // Compaction changes model context, not the historical ancestry of the active branch.
  while (leaf && !active.has(leaf.id)) {
    active.add(leaf.id);
    leaf = leaf.parentId === null ? undefined : byId.get(leaf.parentId);
  }
  const result: Message[] = [];
  const positions = new Map<string, number>();
  let seq = 0;
  let previous: string | null = null;
  let branch = entries[0]?.id ?? "root";
  for (const entry of entries) {
    if (entry.parentId !== previous) branch = entry.id;
    previous = entry.id;
    const parentSeq =
      entry.parentId === null ? 0 : (positions.get(entry.parentId) ?? 0);
    positions.set(entry.id, parentSeq);
    if (entry.type !== "message") continue;
    const message = record(entry.message);
    const role = message?.role;
    if (
      !message ||
      (role !== "user" && role !== "assistant" && role !== "toolResult")
    )
      continue;
    const dialogue = role !== "toolResult";
    if (dialogue) positions.set(entry.id, ++seq);
    const toolCalls = calls(message.content);
    const value = text(message.content);
    const tools = dialogue
      ? toolCalls.map((call) =>
          typeof call.name === "string" ? call.name : "?",
        )
      : typeof message.toolName === "string"
        ? [message.toolName]
        : [];
    result.push({
      nativeId: entry.id,
      seq: dialogue ? seq : parentSeq,
      role: dialogue ? role : "tool",
      text: value,
      ts: time(entry.timestamp) || time(message.timestamp),
      final:
        role === "assistant" &&
        toolCalls.length === 0 &&
        !["error", "aborted", "length"].includes(String(message.stopReason)),
      injected: injected(entry, message, dialogue ? seq : parentSeq, value),
      active: active.has(entry.id),
      branch,
      tools,
      locator: `${info.locator}#${encodeURIComponent(entry.id)}`,
    });
  }
  return result;
}

async function* sessionFiles(
  root: string,
  directories = new Set<string>(),
  files = new Set<string>(),
): AsyncIterable<string> {
  let children;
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
    (a, b) =>
      Number(a.isSymbolicLink()) - Number(b.isSymbolicLink()) ||
      a.name.localeCompare(b.name),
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

  async lookup(
    nativeId: string,
    root?: string,
  ): Promise<SessionInfo | undefined> {
    const api = await sdk();
    const paths: string[] = [];
    for await (const path of sessionFiles(
      resolve(root ?? join(api.getAgentDir(), "sessions")),
    ))
      paths.push(path);
    paths.sort(
      (a, b) =>
        Number(basename(b).includes(nativeId)) -
        Number(basename(a).includes(nativeId)),
    );
    for (const path of paths) {
      try {
        const header = await readHeader(path);
        const id =
          typeof header.id === "string" && header.id
            ? header.id
            : fallbackSessionId(path);
        if (id !== nativeId) continue;
        const stats = await stat(path);
        return {
          source: "pi",
          nativeId: id,
          title: basename(path, ".jsonl"),
          cwd: typeof header.cwd === "string" ? header.cwd : "",
          createdAt: time(header.timestamp) || stats.birthtimeMs,
          updatedAt: stats.mtimeMs,
          locator: resolve(path),
          stamp: stamp(stats),
          native: { ...header, path: resolve(path) },
        };
      } catch (error) {
        if (
          !(error instanceof InvalidSessionError) &&
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        )
          throw error;
      }
    }
  }

  async inspect(info: SessionInfo): Promise<SessionInfo> {
    return { ...info, stamp: stamp(await stat(info.locator)) };
  }

  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    const api = await sdk();
    const root = resolve(options.root ?? join(api.getAgentDir(), "sessions"));
    for await (const path of sessionFiles(root)) {
      try {
        const cached = options.cached?.get(resolve(path));
        // The fourth field of existing file stamps is the modification time.
        const unchanged =
          cached &&
          Number(cached.stamp.split(":")[3]) === (await stat(path)).mtimeMs;
        const info = unchanged ? cached : (await readSession(path)).info;
        if (
          !options.ids ||
          options.ids.some((id) => info.nativeId.includes(id))
        )
          yield info;
      } catch (error) {
        if (
          !(error instanceof InvalidSessionError) &&
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        )
          throw error;
      }
    }
  }

  async load(info: SessionInfo): Promise<Transcript> {
    const session = await readSession(info.locator);
    const messages = rows(session);
    const byId = new Map(messages.map((m) => [m.nativeId, m]));
    return {
      info: session.info,
      messages,
      calls: session.entries.flatMap((entry) => {
        const m = byId.get(entry.id);
        if (!m || m.role !== "assistant") return [];
        return calls(record(entry.message)?.content).map((call, index) => ({
          name: typeof call.name === "string" ? call.name : "?",
          arguments: call.arguments ?? call.input,
          nativeId: `${m.nativeId}/call/${index}`,
          seq: m.seq,
          ts: m.ts,
          active: m.active,
          branch: m.branch,
          injected: m.injected,
        }));
      }),
      capabilities: { toolCalls: true, toolResults: true, branches: true },
    };
  }

  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    const selected = new Set(parts);
    if (!selected.size) return;
    const session = await readSession(info.locator);
    const byId = new Map(
      rows(session).map((message) => [message.nativeId, message]),
    );
    let index = 0;
    // Only the current raw record retains tool payloads; topology comes from the SDK migration.
    for await (const entry of readEntries(info.locator)) {
      const id = session.fileIds[index++];
      const row = id === undefined ? undefined : byId.get(id);
      const message = record(entry.message);
      if (!row || row.injected || !message) continue;
      const { nativeId, seq, role, ts } = row;
      if (role !== "tool" && selected.has("dialogue")) {
        yield {
          nativeId,
          seq,
          role,
          ts,
          part: "dialogue",
          text: text(message.content),
        };
      }
      if (selected.has("tool_calls"))
        for (const [index, call] of calls(message.content).entries()) {
          yield {
            nativeId: `${nativeId}/call/${index}`,
            seq,
            role,
            ts,
            part: "tool_calls",
            text: JSON.stringify(call),
            callId:
              typeof call.id === "string" && call.id ? call.id : undefined,
            toolName:
              typeof call.name === "string" && call.name
                ? call.name
                : undefined,
          };
        }
      if (role === "tool" && selected.has("tool_results")) {
        const details = record(message.details);
        const exitCode =
          typeof message.exitCode === "number"
            ? message.exitCode
            : typeof details?.exitCode === "number"
              ? details.exitCode
              : undefined;
        yield {
          nativeId,
          seq,
          role,
          ts,
          part: "tool_results",
          text: toolResult(message.content),
          callId:
            typeof message.toolCallId === "string" && message.toolCallId
              ? message.toolCallId
              : undefined,
          toolName:
            typeof message.toolName === "string" && message.toolName
              ? message.toolName
              : undefined,
          isError:
            typeof message.isError === "boolean" ? message.isError : undefined,
          exitCode,
        };
      }
    }
  }

  async close(): Promise<void> {}
}
