import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "../util.js";
import type {
  Adapter, DiscoverOptions, Part, RawMessage, SessionInfo, Transcript,
} from "../types.js";
import {
  LocalTranscript, MissingLocalSource, type ObjectValue,
  filterRaw, matchesIds, text, timestamp,
} from "./local.js";
import { sqliteRevision as revision, sqliteSnapshot } from "./sqlite-snapshot.js";
import { bytes, integer, protobufFields, stepPayload } from "./antigravity-proto.js";

const REVISION_CONCURRENCY = 16;
const defaultRoots = (): string[] =>
  ["antigravity", "antigravity-cli"].map((name) => join(homedir(), ".gemini", name));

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
  return typeof uri !== "string" ? "" : uri.startsWith("file:") ? fileURLToPath(uri) : uri;
}
function summaryStamp(stamp: string, row: ObjectValue, file: string): string {
  return hash(JSON.stringify([
    stamp, row.title, row.workspace_uris, row.last_modified_time,
    row.parent_conversation_id, row.not_fully_idle, file,
  ]));
}
const toBuffer = (data: Uint8Array): Buffer =>
  Buffer.from(data.buffer, data.byteOffset, data.byteLength);

async function computeRevisions(files: string[]): Promise<Map<string, string>> {
  const stamps = new Map<string, string>();
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      try {
        stamps.set(file, await revision(file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        stamps.set(file, "missing");
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(REVISION_CONCURRENCY, files.length) }, worker),
  );
  return stamps;
}

type SummaryCache = { rev: string; rows: ObjectValue[]; byId: Map<string, ObjectValue> };
type Candidate = {
  id: string; row: ObjectValue; summaryRoot: string; root: string; file: string; updatedAt: number;
};

export class AntigravityAdapter implements Adapter {
  readonly source = "antigravity" as const;
  private readonly roots: string[];
  private readonly summaries = new Map<string, SummaryCache>();
  constructor(options: { roots?: readonly string[] } = {}) {
    this.roots = [...new Set((options.roots ?? defaultRoots()).map((r) => resolve(r)))];
  }
  private async summaryRows(
    summaryRoot: string,
    ids: string[] | undefined,
    exact: boolean,
    required: boolean,
  ): Promise<ObjectValue[] | undefined> {
    const path = join(summaryRoot, "conversation_summaries.db");
    let rev: string;
    try {
      rev = await revision(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !required) return;
      throw error;
    }
    const cached = this.summaries.get(summaryRoot);
    if (cached?.rev === rev) {
      if (exact && ids?.length === 1) {
        const hit = cached.byId.get(ids[0]);
        return hit ? [hit] : [];
      }
      return cached.rows;
    }
    if (ids?.length === 1) {
      const sql = exact
        ? "SELECT * FROM conversation_summaries WHERE conversation_id = ?"
        : "SELECT * FROM conversation_summaries WHERE conversation_id LIKE ? ORDER BY last_modified_time DESC";
      const param = exact ? ids[0] : `%${ids[0]}%`;
      return sqliteSnapshot(path, (db) => db.prepare(sql).all(param) as ObjectValue[]);
    }
    const { rows, snapshotRev } = await sqliteSnapshot(path, (db, snapshotRev) => ({
      rows: db.prepare("SELECT * FROM conversation_summaries ORDER BY last_modified_time DESC").all() as ObjectValue[],
      snapshotRev,
    }));
    const byId = new Map<string, ObjectValue>();
    for (const row of rows) {
      const id = text(row.conversation_id);
      if (id) byId.set(id, row);
    }
    this.summaries.set(summaryRoot, { rev: snapshotRev, rows, byId });
    return rows;
  }
  private buildSession(c: Candidate, stamp: string, roots: string[]): SessionInfo {
    const base = basename(c.root);
    return {
      source: this.source, nativeId: c.id, title: text(c.row.title),
      cwd: workspace(c.row.workspace_uris), createdAt: 0, updatedAt: c.updatedAt,
      locator: c.file, parentSessionId: text(c.row.parent_conversation_id) || undefined,
      activity: c.row.not_fully_idle ? "active" : "idle",
      stamp: summaryStamp(stamp, c.row, c.file),
      native: {
        path: c.file, root: c.root, summaryRoot: c.summaryRoot, discoveryRoots: roots,
        surface: base === "antigravity" ? "app" : base === "antigravity-ide" ? "ide" : "cli",
        stepCount: c.row.step_count,
      },
    };
  }
  private async collectCandidates(
    roots: string[],
    ids?: string[],
    required = false,
    exact = false,
  ): Promise<Candidate[]> {
    const candidates: Candidate[] = [];
    let found = false;
    for (const summaryRoot of roots) {
      const rows = await this.summaryRows(summaryRoot, ids, exact, required);
      if (!rows) continue;
      found = true;
      for (const row of rows) {
        const id = text(row.conversation_id);
        if (exact ? ids?.[0] !== id : !matchesIds(id, ids)) continue;
        if (!id || id.includes("/") || id.includes("\\") || id === "..")
          throw new Error("Invalid Antigravity conversation ID");
        const root = storageRoot(summaryRoot, row.app_data_dir);
        candidates.push({
          id, row, summaryRoot, root,
          file: join(root, "conversations", `${id}.db`),
          updatedAt: timestamp(text(row.last_modified_time)),
        });
      }
    }
    if (!found) throw new MissingLocalSource("Antigravity history is not installed");
    return candidates;
  }
  private selectBest(candidates: Candidate[], stamps: Map<string, string>): Map<string, Candidate> {
    const chosen = new Map<string, Candidate>();
    for (const c of candidates) {
      const prior = chosen.get(c.id);
      if (prior) {
        // A mirrored summary can outlive its transcript; prefer a readable copy before comparing dates.
        const priorMissing = stamps.get(prior.file) === "missing";
        const missing = stamps.get(c.file) === "missing";
        if ((!priorMissing && missing) || (priorMissing === missing && prior.updatedAt >= c.updatedAt))
          continue;
      }
      chosen.set(c.id, c);
    }
    return chosen;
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
    exact = false,
  ): AsyncIterable<SessionInfo> {
    const candidates = await this.collectCandidates(roots, ids, required, exact);
    const stamps = await computeRevisions([...new Set(candidates.map((c) => c.file))]);
    const list = [...this.selectBest(candidates, stamps).values()]
      .map((c) => this.buildSession(c, stamps.get(c.file) ?? "missing", roots))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.nativeId.localeCompare(b.nativeId));
    yield* list;
  }
  private rootsFor(info: SessionInfo): string[] {
    const stored = info.native?.discoveryRoots, oldRoot = text(info.native?.root);
    return Array.isArray(stored) && stored.length && stored.every((r) => typeof r === "string")
      ? (stored as string[])
      : oldRoot && !defaultRoots().includes(oldRoot)
        ? [oldRoot]
        : this.roots;
  }
  async lookup(id: string, root?: string): Promise<SessionInfo | undefined> {
    for await (const info of this.discoverRoots(
      root ? [resolve(root)] : this.roots, [id], !!root, true,
    ))
      return info;
  }
  async inspect(info: SessionInfo): Promise<SessionInfo> {
    for await (const fresh of this.discoverRoots(this.rootsFor(info), [info.nativeId], false, true))
      return fresh;
    throw new Error(`Antigravity session not found: ${info.nativeId}`);
  }
  private async read(info: SessionInfo, includeRaw: boolean): Promise<LocalTranscript> {
    const roots = this.rootsFor(info);
    const candidates = await this.collectCandidates(roots, [info.nativeId], false, true);
    if (!candidates.length)
      throw new Error(`Antigravity session not found: ${info.nativeId}`);
    const candidate =
      candidates.length === 1
        ? candidates[0]
        : this.selectBest(
            candidates,
            await computeRevisions([...new Set(candidates.map((c) => c.file))]),
          ).get(info.nativeId)!;
    const output = new LocalTranscript(this.buildSession(candidate, "", roots), includeRaw);
    const calls = new Set<string>();
    const fileRev = await sqliteSnapshot(candidate.file, (db, snapshotRev) => {
      const rows = db
        .prepare("SELECT idx,step_type,status,step_format,step_payload FROM steps ORDER BY idx")
        .all();
      for (const row of rows) {
        if (row.step_format !== 0)
          throw new Error(`Unsupported Antigravity step format ${row.step_format}`);
        if (!(row.step_payload instanceof Uint8Array))
          throw new Error("Missing Antigravity step payload");
        const fields = protobufFields(toBuffer(row.step_payload));
        const metaBytes = bytes(fields, 5);
        const metadata = metaBytes ? protobufFields(metaBytes) : [];
        const tsBytes = bytes(metadata, 1);
        const tsFields = tsBytes ? protobufFields(tsBytes) : [];
        const ts = integer(tsFields, 1) * 1000 + integer(tsFields, 2) / 1e6;
        if (!output.info.createdAt && ts) output.info.createdAt = ts;
        const id = `step:${row.idx}`, type = Number(row.step_type);
        const payloads = fields.filter((f) => f.wire === 2 && f.number !== 5 && f.number !== 158);
        let payload =
          type === 14 ? bytes(fields, 19)
            : type === 15 ? bytes(fields, 20)
              : type === 132 ? bytes(fields, 140)
                : payloads.length === 1 ? (payloads[0].value as Buffer) : undefined;
        // Status 5 can retain only metadata for checkpoints, system messages and tool calls.
        if (
          row.status === 5 && payloads.length === 0 && metadata.length > 0 &&
          (type === 23 || type === 101 || type === 132)
        )
          payload = Buffer.alloc(0);
        if (!payload)
          throw new Error(`Unsupported Antigravity step layout at ${row.idx} (type ${type})`);
        const recordCall = (buffer: Buffer): string => {
          const f = protobufFields(buffer);
          const callId = bytes(f, 1)?.toString() || `${id}/call`;
          if (!calls.has(callId)) {
            calls.add(callId);
            output.call(callId, bytes(f, 2)?.toString() || "unknown", bytes(f, 3)?.toString() || "", ts);
          }
          return callId;
        };
        if (type === 14) {
          let query = "", userResponse = "";
          for (const f of protobufFields(payload)) {
            if (f.wire !== 2) continue;
            if (f.number === 1) query = (f.value as Buffer).toString("utf8");
            else if (f.number === 2) userResponse = (f.value as Buffer).toString("utf8");
          }
          output.dialogue(id, "user", userResponse || query, ts);
        } else if (type === 15) {
          let response = "", modifiedResponse = "", hasSteps = false;
          const toolCalls: Buffer[] = [];
          for (const f of protobufFields(payload)) {
            if (f.wire !== 2) continue;
            if (f.number === 1) response = (f.value as Buffer).toString("utf8");
            else if (f.number === 7) toolCalls.push(f.value as Buffer);
            else if (f.number === 8) modifiedResponse = (f.value as Buffer).toString("utf8");
            else if (f.number === 21) hasSteps = true;
          }
          const reply = modifiedResponse || response;
          if (!reply && hasSteps)
            throw new Error("Unsupported Antigravity structured planner response; no legacy text is available");
          output.dialogue(id, "assistant", reply, ts, !toolCalls.length && row.status === 3);
          for (const tc of toolCalls) recordCall(tc);
        } else {
          const tool = bytes(metadata, 29) ?? bytes(metadata, 4);
          if (tool) {
            const callId = recordCall(tool);
            if (row.status === 3 || row.status === 4) {
              if (includeRaw) output.result(callId, stepPayload(type, payload), ts);
              else output.markResult();
            }
          }
          // System and checkpoint steps carry injected context, not user dialogue.
        }
      }
      return snapshotRev;
    });
    output.info.stamp = summaryStamp(fileRev, candidate.row, candidate.file);
    return output;
  }
  async load(info: SessionInfo): Promise<Transcript> {
    return (await this.read(info, false)).transcript();
  }
  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    if (!parts.length) return;
    yield* filterRaw((await this.read(info, true)).raw, parts);
  }
  async close(): Promise<void> {}
}
