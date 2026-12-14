import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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

function rootPath(root?: string): string {
  return resolve(root ?? join(homedir(), ".gemini", "antigravity-cli"));
}
function workspace(value: unknown): string {
  let values: unknown;
  try {
    values = JSON.parse(text(value));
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
  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    const root = rootPath(options.root),
      path = join(root, "conversation_summaries.db");
    try {
      await access(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !options.root)
        throw new MissingLocalSource("Antigravity history is not installed");
      throw error;
    }
    const rows = await sqliteSnapshot(path, (db) =>
      options.ids?.length === 1
        ? db
            .prepare(
              "SELECT * FROM conversation_summaries WHERE conversation_id LIKE ? ORDER BY last_modified_time DESC",
            )
            .all(`%${options.ids[0]}%`)
        : db
            .prepare(
              "SELECT * FROM conversation_summaries ORDER BY last_modified_time DESC",
            )
            .all(),
    );
    for (const row of rows) {
      const id = text(row.conversation_id);
      if (options.ids && !options.ids.some((fragment) => id.includes(fragment)))
        continue;
      // Missing transcript files remain discoverable so an existing index is not pruned.
      const file = join(root, "conversations", `${id}.db`);
      if (!id || id.includes("/") || id.includes("\\") || id === "..")
        throw new Error("Invalid Antigravity conversation ID");
      let stamp: string;
      try {
        stamp = await revision(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        stamp = "missing";
      }
      const updatedAt = milliseconds(row.last_modified_time);
      yield {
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
          ]),
        ),
        native: { path: file, root, stepCount: row.step_count },
      };
    }
  }
  async lookup(id: string, root?: string): Promise<SessionInfo | undefined> {
    for await (const info of this.discover({ root, ids: [id] }))
      if (info.nativeId === id) return info;
  }
  async inspect(info: SessionInfo): Promise<SessionInfo> {
    const fresh = await this.lookup(info.nativeId, text(info.native?.root));
    if (!fresh)
      throw new Error(`Antigravity session not found: ${info.nativeId}`);
    return fresh;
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
        const payload =
          type === 14
            ? bytes(fields, 19)
            : type === 15
              ? bytes(fields, 20)
              : type === 132
                ? bytes(fields, 140)
                : payloads.length === 1
                  ? (payloads[0].value as Buffer)
                  : undefined;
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
    const data = await this.read(info);
    for (const row of data.raw) if (parts.includes(row.part)) yield row;
  }
  async close(): Promise<void> {}
}
