import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import {
  sessionFormatCatalog,
  createSessionFormatCatalogWithChildren,
} from "@deepseek-ai/dsh-session-format-catalog";
import { currentSessionMessageProjections } from "@deepseek-ai/dsh-session-format-catalog/message-projections";
import {
  deriveEventMessage,
  foldSurface,
} from "@deepseek-ai/dsh-session/surface";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type {
  Adapter,
  DiscoverOptions,
  Part,
  RawMessage,
  SessionInfo,
  Transcript,
} from "../types.js";
import {
  LocalTranscript,
  MissingLocalSource,
  fileStamp,
  object,
  text,
} from "./local.js";

const emptyChildCatalog = createSessionFormatCatalogWithChildren([]);

/** Each durable append is an independent Zstd frame; Node's one-shot decoder stops after the first. */
export function zstdFrameEnd(
  buffer: Buffer,
  start: number,
): number | undefined {
  let offset = start;
  if (buffer.length - offset < 5) return;
  if (buffer.readUInt32LE(offset) !== 0xfd2fb528)
    throw new Error(`Invalid dsh Zstandard frame at byte ${offset}`);
  offset += 4;
  const descriptor = buffer[offset++];
  if (descriptor & 24) throw new Error("Invalid dsh Zstandard frame header");
  const single = !!(descriptor & 32),
    flag = descriptor >>> 6,
    dictionary = descriptor & 3;
  offset +=
    (single ? 0 : 1) +
    (dictionary === 3 ? 4 : dictionary) +
    (flag === 0 ? (single ? 1 : 0) : 1 << flag);
  if (offset > buffer.length) return;
  for (;;) {
    if (offset + 3 > buffer.length) return;
    const header = buffer.readUIntLE(offset, 3);
    offset += 3;
    const type = (header >>> 1) & 3;
    if (type === 3) throw new Error("Invalid dsh Zstandard block type");
    offset += type === 1 ? 1 : header >>> 3;
    if (offset > buffer.length) return;
    if (header & 1) break;
  }
  if (descriptor & 4) offset += 4;
  return offset <= buffer.length ? offset : undefined;
}
function frame(buffer: Buffer, start: number, end: number): Buffer {
  return zstdDecompressSync(buffer.subarray(start, end), {
    maxOutputLength: 128 * 1024 * 1024,
  });
}
async function header(path: string): Promise<Record<string, any>> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const data = buffer.subarray(0, bytesRead),
      end = zstdFrameEnd(data, 0);
    if (end === undefined)
      throw new Error(`Missing or oversized dsh header: ${path}`);
    const lines = frame(data, 0, end).toString("utf8").trim().split("\n");
    const value = object(JSON.parse(lines[0]));
    const result = sessionFormatCatalog.readHeader(value);
    if (result.status !== "current" && result.status !== "migration-required")
      throw new Error(`Cannot read dsh header: ${JSON.stringify(result)}`);
    return { ...result.header, storedVersion: value.version };
  } finally {
    await handle.close();
  }
}
function rootPath(root?: string): string {
  return resolve(root ?? join(homedir(), ".dsh", "sessions"));
}
function version(name: string): number | undefined {
  const match = /^session(?:\.v(\d+))?\.jsonl\.zstd$/.exec(name);
  return match ? Number(match[1] ?? 0) : undefined;
}
export class DshAdapter implements Adapter {
  readonly source = "dsh" as const;
  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    const root = rootPath(options.root);
    let entries: string[];
    try {
      entries = await readdir(root, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !options.root)
        throw new MissingLocalSource("dsh history is not installed");
      throw error;
    }
    const selected = new Map<string, { path: string; version: number }>();
    for (const entry of entries) {
      const v = version(basename(entry));
      if (v === undefined) continue;
      if (v > sessionFormatCatalog.currentVersion)
        throw new Error(`Unsupported dsh session format v${v}: ${entry}`);
      const path = join(root, entry),
        key = dirname(path);
      if (!selected.has(key) || selected.get(key)!.version < v)
        selected.set(key, { path, version: v });
    }
    for (const { path } of selected.values()) {
      const cached = options.cached?.get(path),
        stamp = await fileStamp(path);
      if (cached?.stamp === stamp) {
        if (
          !options.ids ||
          options.ids.some((id) => cached.nativeId.includes(id))
        )
          yield cached;
        continue;
      }
      const meta = await header(path);
      if (typeof meta.id !== "string" || !meta.id || /\s/.test(meta.id))
        throw new Error(`Invalid dsh session id: ${path}`);
      if (options.ids && !options.ids.some((id) => meta.id.includes(id)))
        continue;
      const s = await stat(path);
      yield {
        source: this.source,
        nativeId: meta.id,
        title: text(cached?.title) || "",
        cwd: text(meta.cwd),
        createdAt: Number(meta.createdAt) || 0,
        updatedAt: s.mtimeMs,
        locator: path,
        stamp,
        parentSessionId: text(meta.parentSession) || undefined,
        native: { path, root, version: meta.storedVersion },
      };
    }
  }
  async lookup(id: string, root?: string): Promise<SessionInfo | undefined> {
    for await (const info of this.discover({ root, ids: [id] }))
      if (info.nativeId === id) return info;
  }
  async inspect(info: SessionInfo): Promise<SessionInfo> {
    let path = info.locator,
      selected = -1;
    for (const name of await readdir(dirname(path))) {
      const v = version(name);
      if (v === undefined || v <= selected) continue;
      if (v > sessionFormatCatalog.currentVersion)
        throw new Error(`Unsupported dsh session format v${v}`);
      selected = v;
      path = join(dirname(info.locator), name);
    }
    const meta = path !== info.locator ? await header(path) : undefined;
    if (meta && meta.id !== info.nativeId)
      throw new Error("dsh generation identity changed");
    return {
      ...info,
      locator: path,
      stamp: await fileStamp(path),
      updatedAt: (await stat(path)).mtimeMs,
      native: {
        ...info.native,
        path,
        ...(meta ? { version: meta.storedVersion } : {}),
      },
    };
  }
  private async artifact(info: SessionInfo, catalog = emptyChildCatalog) {
    const fresh = await this.inspect(info),
      buffer = await readFile(fresh.locator);
    fresh.native = { ...fresh.native };
    delete fresh.native.readWarning;
    let restore:
        | ReturnType<typeof sessionFormatCatalog.createRestore>
        | undefined,
      offset = 0;
    while (offset < buffer.length) {
      const end = zstdFrameEnd(buffer, offset);
      if (end === undefined) {
        fresh.native = {
          ...fresh.native,
          readWarning:
            "Incomplete final Zstandard frame; showing complete prefix",
        };
        break;
      }
      const decoded = frame(buffer, offset, end).toString("utf8");
      if (!decoded.endsWith("\n"))
        throw new Error("dsh committed frame has an incomplete JSONL record");
      for (const line of decoded.split("\n")) {
        if (!line) continue;
        const row = JSON.parse(line);
        if (!restore)
          restore = catalog.createRestore(row, {
            recovery: "strict",
            validation: "transformed",
          });
        else restore.decodeRow(row);
      }
      offset = end;
    }
    if (!restore) throw new Error("dsh session has no complete header");
    const artifact = restore.finish();
    if (artifact.header.id !== info.nativeId)
      throw new Error("dsh header identity changed");
    if (fresh.stamp !== (await fileStamp(fresh.locator)))
      throw new Error("dsh session changed while reading; retry indexing");
    return { fresh, artifact };
  }
  private async read(info: SessionInfo): Promise<LocalTranscript> {
    const children: Record<string, any>[] = [];
    if (Number(info.native?.version) < 4) {
      for await (const child of this.discover({
        root: text(info.native?.root),
      })) {
        if (child.parentSessionId !== info.nativeId) continue;
        const { artifact } = await this.artifact(child);
        const descriptors = artifact.events.filter(
          (e) =>
            e.type === "subagent/descriptor" &&
            e.seq >= artifact.inheritedEventCount,
        );
        children.push({
          childId: child.nativeId,
          childCreatedAt: child.createdAt,
          descriptorCount: descriptors.length,
          descriptor: descriptors[0]?.data ?? null,
        });
      }
    }
    const { fresh, artifact } = await this.artifact(
      info,
      createSessionFormatCatalogWithChildren(children),
    );
    const events = artifact.events as unknown as SessionEvent[];
    const folded = foldSurface(events, currentSessionMessageProjections);
    const output = new LocalTranscript(fresh),
      seenCalls = new Set<string>();
    for (const event of events) {
      const data = object(event.data),
        id = `event:${event.seq}`,
        ts = event.time;
      if ((event.type as string) === "session/title")
        output.info.title = text(data.title);
      // Compaction replacements describe model context, not new dialogue the user saw.
      if (typeof (event as any).surfaceOp === "object") continue;
      const message = object(
        deriveEventMessage(event, folded.projectedMessages),
      );
      const content = Array.isArray(message.content) ? message.content : [];
      if (event.type === "user/message" || event.type === "assistant/message") {
        const role = event.type === "user/message" ? "user" : "assistant";
        output.injected =
          event.seq < artifact.inheritedEventCount ||
          (role === "user" && object(message.source).kind !== "user");
        const value = content
          .map(object)
          .filter((b) => b.type === "text")
          .map((b) => text(b.text))
          .join("\n");
        output.dialogue(
          id,
          role,
          value,
          ts,
          role === "assistant" &&
            !content.some((b) => object(b).type === "tool-call"),
        );
        for (const block of content.map(object))
          if (block.type === "tool-call") {
            const callId = text(block.id) || `${id}/call`;
            if (!seenCalls.has(callId)) {
              seenCalls.add(callId);
              output.call(callId, text(block.name), block.arguments, ts);
            }
          }
      } else if (event.type === "tool/call") {
        const callId = text(data.callId) || `${id}/call`;
        if (!seenCalls.has(callId)) {
          seenCalls.add(callId);
          output.call(callId, text(data.name), data.arguments, ts);
        }
      } else if (event.type === "tool/result")
        output.result(text(message.toolCallId) || id, message, ts);
    }
    if (!output.info.title)
      output.info.title =
        output.messages
          .find((m) => m.role === "user" && !m.injected)
          ?.text.slice(0, 160) ?? "";
    if (fresh.stamp !== (await fileStamp(fresh.locator)))
      throw new Error("dsh session changed while reading; retry indexing");
    return output;
  }
  async load(info: SessionInfo): Promise<Transcript> {
    return (await this.read(info)).transcript();
  }
  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    for (const row of (await this.read(info)).raw)
      if (parts.includes(row.part)) yield row;
  }
  async close(): Promise<void> {}
}
