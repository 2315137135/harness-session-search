import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "../util.js";
import type {
  Adapter,
  DiscoverOptions,
  Part,
  RawMessage,
  SessionInfo,
  Transcript,
} from "../types.js";
import { LocalTranscript, MissingLocalSource, text } from "./local.js";
import {
  sqliteRevision as revision,
  sqliteSnapshot,
} from "./sqlite-snapshot.js";
import {
  bytes,
  integer,
  protobufFields,
  stepPayload,
} from "./antigravity-proto.js";

function defaultRoots(): string[] {
  return ["antigravity", "antigravity-cli"].map((name) =>
    join(homedir(), ".gemini", name),
  );
}
function storageRoot(summaryRoot: string, value: unknown): string {
  const directory = text(value);
  if (!directory) return summaryRoot;
  if (isAbsolute(directory)) return resolve(directory);
  if (directory === "." || directory === ".." || /[/\\]/.test(directory))
    throw new Error(`Invalid Antigravity app_data_dir: ${directory}`);
  return resolve(dirname(summaryRoot), directory);
}
function workspace(value: unknown): string {
  const raw = text(value).trim();
  if (!raw) return "";
  let values: unknown;
  try {
    values = JSON.parse(raw);
  } catch {
    throw new Error("Invalid Antigravity workspace_uris");
  }
  const uri = Array.isArray(values) ? values[0] : undefined;
  if (typeof uri !== "string") return "";
  return uri.startsWith("file:") ? fileURLToPath(uri) : uri;
}
function milliseconds(value: unknown): number {
  const parsed = Date.parse(text(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

export class AntigravityAdapter implements Adapter {
  readonly source = "antigravity" as const;
  private readonly roots: string[];
  constructor(options: { roots?: readonly string[] } = {}) {
    this.roots = [
      ...new Set(
        (options.roots ?? defaultRoots()).map((root) => resolve(root)),
      ),
    ];
  }
  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    yield* this.discoverRoots(
      options.root ? [resolve(options.root)] : this.roots,
      options.ids,
      !!options.root,
    );
  }
  private async *discoverRoots(
    roots: string[],
    ids?: string[],
    required = false,
  ): AsyncIterable<SessionInfo> {
    const sessions = new Map<string, SessionInfo>();
    const stamps = new Map<string, string>();
    let found = false;
    for (const summaryRoot of roots) {
      const path = join(summaryRoot, "conversation_summaries.db");
      try {
        await access(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !required)
          continue;
        throw error;
      }
      found = true;
      const rows = await sqliteSnapshot(path, (db) =>
        ids?.length === 1
          ? db
              .prepare(
                "SELECT * FROM conversation_summaries WHERE conversation_id LIKE ? ORDER BY last_modified_time DESC",
              )
              .all(`%${ids[0]}%`)
          : db
              .prepare(
                "SELECT * FROM conversation_summaries ORDER BY last_modified_time DESC",
              )
              .all(),
      );
      for (const row of rows) {
        const id = text(row.conversation_id);
        if (ids && !ids.some((fragment) => id.includes(fragment))) continue;
        if (!id || id.includes("/") || id.includes("\\") || id === "..")
          throw new Error("Invalid Antigravity conversation ID");
        const root = storageRoot(summaryRoot, row.app_data_dir);
        const file = join(root, "conversations", `${id}.db`);
        let stamp = stamps.get(file);
        if (stamp === undefined) {
          try {
            stamp = await revision(file);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            stamp = "missing";
          }
          stamps.set(file, stamp);
        }
        const updatedAt = milliseconds(row.last_modified_time);
        const prior = sessions.get(id);
        // A mirrored summary can outlive its transcript; prefer a readable copy before comparing dates.
        if (prior) {
          const priorMissing = stamps.get(prior.locator) === "missing";
          const missing = stamp === "missing";
          if (
            (!priorMissing && missing) ||
            (priorMissing === missing && prior.updatedAt >= updatedAt)
          )
            continue;
        }
        sessions.set(id, {
          source: this.source,
          nativeId: id,
          title: text(row.title),
          cwd: workspace(row.workspace_uris),
          createdAt: 0,
          updatedAt,
          locator: file,
          parentSessionId: text(row.parent_conversation_id) || undefined,
          activity: row.not_fully_idle ? "active" : "idle",
          stamp: hash(
            JSON.stringify([
              stamp,
              row.title,
              row.workspace_uris,
              row.last_modified_time,
              row.parent_conversation_id,
              row.not_fully_idle,
              file,
            ]),
          ),
          native: {
            path: file,
            root,
            summaryRoot,
            discoveryRoots: roots,
            surface:
              basename(root) === "antigravity"
                ? "app"
                : basename(root) === "antigravity-ide"
                  ? "ide"
                  : "cli",
            stepCount: row.step_count,
          },
        });
      }
    }
    if (!found)
      throw new MissingLocalSource("Antigravity history is not installed");
    yield* [...sessions.values()].sort(
      (a, b) =>
        b.updatedAt - a.updatedAt || a.nativeId.localeCompare(b.nativeId),
    );
  }
  async lookup(id: string, root?: string): Promise<SessionInfo | undefined> {
    for await (const info of this.discover({ root, ids: [id] }))
      if (info.nativeId === id) return info;
  }
  async inspect(info: SessionInfo): Promise<SessionInfo> {
    const storedRoots = info.native?.discoveryRoots;
    const oldRoot = text(info.native?.root);
    const roots =
      Array.isArray(storedRoots) &&
      storedRoots.length &&
      storedRoots.every((r) => typeof r === "string")
        ? (storedRoots as string[])
        : oldRoot && !defaultRoots().includes(oldRoot)
          ? [oldRoot]
          : this.roots;
    for await (const fresh of this.discoverRoots(roots, [info.nativeId]))
      if (fresh.nativeId === info.nativeId) return fresh;
    throw new Error(`Antigravity session not found: ${info.nativeId}`);
  }
  private async read(info: SessionInfo): Promise<LocalTranscript> {
    const before = await revision(info.locator);
    const output = new LocalTranscript({ ...info });
    const calls = new Set<string>();
    await sqliteSnapshot(info.locator, (db) => {
      const rows = db
        .prepare(
          "SELECT idx,step_type,status,step_format,step_payload FROM steps ORDER BY idx",
        )
        .all();
      for (const row of rows) {
        if (row.step_format !== 0)
          throw new Error(
            `Unsupported Antigravity step format ${row.step_format}`,
          );
        if (!(row.step_payload instanceof Uint8Array))
          throw new Error("Missing Antigravity step payload");
        const fields = protobufFields(Buffer.from(row.step_payload));
        const metadata = protobufFields(bytes(fields, 5) ?? Buffer.alloc(0));
        const timestamp = protobufFields(bytes(metadata, 1) ?? Buffer.alloc(0));
        const ts = integer(timestamp, 1) * 1000 + integer(timestamp, 2) / 1e6;
        if (!output.info.createdAt && ts) output.info.createdAt = ts;
        const id = `step:${row.idx}`,
          type = Number(row.step_type);
        const payloads = fields.filter(
          (f) => f.wire === 2 && ![5, 158].includes(f.number),
        );
        let payload =
          type === 14
            ? bytes(fields, 19)
            : type === 15
              ? bytes(fields, 20)
              : type === 132
                ? bytes(fields, 140)
                : payloads.length === 1
                  ? (payloads[0].value as Buffer)
                  : undefined;
        // Status 5 can retain only metadata for checkpoints, system messages and tool calls.
        if (
          row.status === 5 &&
          payloads.length === 0 &&
          metadata.length > 0 &&
          [23, 101, 132].includes(type)
        )
          payload = Buffer.alloc(0);
        if (!payload)
          throw new Error(
            `Unsupported Antigravity step layout at ${row.idx} (type ${type})`,
          );
        const value = stepPayload(type, payload);
        const call = (buffer: Buffer) => {
          const f = protobufFields(buffer),
            callId = bytes(f, 1)?.toString() || `${id}/call`;
          if (calls.has(callId)) return;
          calls.add(callId);
          output.call(
            callId,
            bytes(f, 2)?.toString() || "unknown",
            bytes(f, 3)?.toString() || "",
            ts,
          );
        };
        if (type === 14)
          output.dialogue(
            id,
            "user",
            text(value.user_response) || text(value.query),
            ts,
          );
        else if (type === 15) {
          if (
            !text(value.modified_response) &&
            !text(value.response) &&
            bytes(protobufFields(payload), 21)
          )
            throw new Error(
              "Unsupported Antigravity structured planner response; no legacy text is available",
            );
          output.dialogue(
            id,
            "assistant",
            text(value.modified_response) || text(value.response),
            ts,
            !value.tool_calls?.length && row.status === 3,
          );
          for (const field of protobufFields(payload))
            if (field.number === 7 && field.wire === 2)
              call(field.value as Buffer);
        } else {
          const tool = bytes(metadata, 29) ?? bytes(metadata, 4);
          if (tool) {
            call(tool);
            const callId =
              bytes(protobufFields(tool), 1)?.toString() || `${id}/call`;
            if (row.status === 3 || row.status === 4)
              output.result(callId, value, ts);
          }
          // System and checkpoint steps carry injected context, not user dialogue.
        }
      }
    });
    if (before !== (await revision(info.locator)))
      throw new Error(
        "Antigravity session changed while reading; retry indexing",
      );
    return output;
  }
  async load(info: SessionInfo): Promise<Transcript> {
    return (await this.read(await this.inspect(info))).transcript();
  }
  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    const data = await this.read(await this.inspect(info));
    for (const row of data.raw) if (parts.includes(row.part)) yield row;
  }
  async close(): Promise<void> {}
}
