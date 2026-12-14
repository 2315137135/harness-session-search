import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { sessionIdentity, sessionTarget } from "./session-target.js";
import type { Config } from "./config.js";
import type {
  Adapter,
  Message,
  Part,
  Source,
  SessionInfo,
  OperationEvidence,
  RawMessage,
} from "./types.js";
import { toolPreview } from "./tool-preview.js";
import {
  parseParameters,
  readParameters,
  type SearchOptions,
  type ReadOptions,
  type GrepOptions,
  searchParameters,
  grepParameters,
  infoParameters,
  listParameters,
  type ListOptions,
} from "./parameters.js";
import { sessionId, SOURCES, SESSION_ID } from "./types.js";
import {
  Store,
  type Filter,
  type RankedSegment,
  type SegmentRow,
} from "./store.js";
import { operationSegments } from "./operations.js";
import { segmentTranscript } from "./segments.js";
import { Vectors } from "./vectors.js";
import { hash, parseRef, short } from "./util.js";
import { writerLock } from "./lock.js";
import { RegexMatcher } from "./regex.js";
import {
  searchResultBlock,
  searchTimeline,
  type SearchTimelineEntry,
  markdownPreview,
  queryTerms,
  relevantOffset,
  sections,
  previewText,
  renderedPreviewPieces,
  parseSearchQuery,
  clipWithCount,
  type Preview,
} from "./presentation.js";

export interface Result {
  text: string;
  nextCursor?: string;
  warnings?: string[];
  metrics?: Record<string, number>;
  session?: string;
  scope?: {
    mode: "cwd" | "all";
    cwd?: string;
    not?: string[];
    excluded?: string[];
  };
  sessions?: ListedHit[];
  latestImportAt?: number | null;
  results?: SearchHit[];
  messages?: TimelineItem[];
  matches?: GrepHit[];
  toolEntries?: ToolEntry[];
  coverage?: {
    parts: Part[];
    indexedSessionsOnly: boolean;
    scanned: number;
    unavailable: number;
  };
  raw?: {
    text: string;
    messageNumber?: number;
    role?: Message["role"];
    offset: number;
    end: number;
    totalChars?: number;
    remainingChars?: number;
    part: string;
    ref?: string;
  };
  info?: SessionMetadata;
}
export interface ListedHit {
  sessionId: string;
  source: Source;
  title: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  indexedAt: number | null;
  size: { messages: number; chars: number };
  activity?: SessionInfo["activity"];
  parentSessionId?: string;
}
export interface ToolEntry {
  messageNumber: number;
  part: Part;
  ref: string;
  text: string;
  originalChars: number;
  raw?: { offset: number; end: number; remainingChars: number };
}
export interface SearchHit {
  sessionId: string;
  title: string;
  cwd: string;
  updatedAt: number;
  size: { messages: number; chars: number };
  firstSeq: number;
  lastSeq: number;
  messageNumber: number;
  role?: Message["role"];
  ref: string;
  excerpt: string;
  preview?: Preview;
  via: string[];
  operations?: OperationEvidence[];
  request?: { messageNumber: number; text: string; ref: string };
  related: {
    sessionId: string;
    ref: string;
    size: { messages: number; chars: number };
  }[];
  relatedCount: number;
}
export interface TimelineItem {
  kind: "message" | "tools";
  firstSeq: number;
  lastSeq: number;
  messageCount: number;
  toolCount: number;
  tools: Record<string, number>;
  active: boolean;
  branch: string;
  role: Message["role"];
  ref: string;
  endRef: string;
  final: boolean;
  injected: boolean;
  text: string;
  preview?: Preview;
  raw?: {
    offset: number;
    end: number;
    totalChars: number;
    remainingChars: number;
  };
  toolRead?: { command: string; through: number };
}
export interface GrepHit {
  messageNumber: number;
  role: Message["role"];
  part: Part;
  line: number;
  lines: number[];
  startLine: number;
  endLine: number;
  ref: string;
  excerpt: string;
  originalChars: number;
  shownChars: number;
  omittedChars: number;
}
export interface SessionMetadata {
  sessionId: string;
  source: Source;
  nativeId: string;
  title: string;
  cwd: string;
  locator: string;
  sourceFile: string | null;
  sourceAvailable: boolean | null;
  sourceError?: string;
  createdAt: number;
  updatedAt: number;
  indexedAt: number | null;
  parentSessionId?: string;
  activity?: string;
  size: { messages: number; chars: number };
  branches: { branch: string; active: boolean; messages: number }[];
  capabilities: Record<string, boolean>;
  resume: { cwd: string; argv: string[]; command: string } | null;
  resumeUnavailableReason?: string;
  native: Record<string, unknown>;
}
export type {
  SearchOptions,
  ReadOptions,
  GrepOptions,
  ListOptions,
} from "./parameters.js";
interface Fused {
  s: SegmentRow;
  score: number;
  via: Set<string>;
  vector?: number;
  alternatives: SegmentRow[];
  alternativeCount: number;
}

export class SessionService {
  readonly store: Store;
  readonly vectors: Vectors;
  private adapters = new Map<Source, Adapter>();
  private closeTask?: Promise<void>;
  constructor(readonly cfg: Config) {
    this.store = new Store(cfg.dataDir);
    this.vectors = new Vectors(this.store, cfg);
  }
  async adapter(source: Source): Promise<Adapter> {
    let a = this.adapters.get(source);
    if (!a) {
      if (source === "pi") {
        const { PiAdapter } = await import("./adapters/pi.js");
        a = new PiAdapter();
      } else if (source === "codex") {
        const { CodexAdapter } = await import("./adapters/codex.js");
        a = new CodexAdapter();
      } else if (source === "antigravity") {
        const { AntigravityAdapter } = await import(
          "./adapters/antigravity.js"
        );
        a = new AntigravityAdapter();
      } else if (source === "dsh") {
        const { DshAdapter } = await import("./adapters/dsh.js");
        a = new DshAdapter();
      } else {
        const { ClaudeAdapter } = await import("./adapters/claude.js");
        a = new ClaudeAdapter();
      }
      this.adapters.set(source, a);
    }
    return a;
  }
  close(): Promise<void> {
    return (this.closeTask ??= (async () => {
      await Promise.allSettled(
        [...this.adapters.values()].map((a) => a.close()),
      );
      this.vectors.close();
      this.store.close();
    })());
  }
  async index(
    opts: {
      sources?: Source[];
      force?: boolean;
      ids?: string[];
      embed?: boolean;
      limit?: number;
      log?: (s: string) => void;
    } = {},
  ): Promise<Record<string, unknown>> {
    const log = opts.log ?? (() => {});
    return writerLock(this.cfg.dataDir, async () => {
      let imported = 0,
        created = 0,
        updated = 0,
        skipped = 0,
        removed = 0;
      const errors: string[] = [];
      for (const source of opts.sources ?? SOURCES) {
        const counts = {
          created: 0,
          updated: 0,
          skipped: 0,
          read: 0,
        };
        const progress = () =>
          log(
            `${source}: new ${counts.created} · updated ${counts.updated} · skipped ${counts.skipped}`,
          );
        if (
          opts.limit !== undefined &&
          (!Number.isSafeInteger(opts.limit) || opts.limit <= 0)
        )
          throw new Error("Index limit must be a positive integer");
        if (opts.limit && imported >= opts.limit) break;
        const a = await this.adapter(source);
        const seen = new Set<string>();
        try {
          for await (const info of a.discover({
            root: this.cfg.roots[source],
            ids: opts.ids,
            ...(["pi", "dsh"].includes(source) && !opts.force
              ? {
                  cached: new Map(
                    (
                      this.store.db
                        .prepare("SELECT id FROM sessions WHERE source=?")
                        .all(source) as { id: string }[]
                    ).map(({ id }) => {
                      const info = this.store.getInfo(id)!;
                      return [info.locator, info] as const;
                    }),
                  ),
                }
              : {}),
          })) {
            seen.add(sessionId(info));
            if (
              opts.ids?.length &&
              !opts.ids.some((id) => info.nativeId.includes(id))
            )
              continue;
            if (!opts.force && this.store.unchanged(info, true)) {
              skipped++;
              counts.skipped++;
              continue;
            }
            try {
              const t = await a.load(info);
              if (typeof t.info.native?.readWarning === "string")
                log(`${sessionId(t.info)}: ${t.info.native.readWarning}`);
              counts.read++;
              const exists = !!this.store.getInfo(sessionId(t.info));
              this.store.put(
                t,
                [...segmentTranscript(t), ...(await operationSegments(t))],
                "",
                info.updatedAt,
              );
              imported++;
              if (exists) {
                updated++;
                counts.updated++;
              } else {
                created++;
                counts.created++;
              }
              if (counts.read % 20 === 0) progress();
            } catch (e) {
              errors.push(`${sessionId(info)}: ${(e as Error).message}`);
            }
            if (opts.limit && imported >= opts.limit) break;
          }
          if (!opts.ids && !opts.limit && !this.cfg.roots[source]) {
            for (const row of this.store.db
              .prepare("SELECT id FROM sessions WHERE source=?")
              .all(source) as { id: string }[]) {
              if (!seen.has(row.id)) {
                this.store.removeSession(row.id);
                removed++;
              }
            }
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "SESS_SOURCE_MISSING")
            errors.push(`${source}: ${(e as Error).message}`);
        }
        progress();
      }
      let vectors;
      if (opts.embed ?? this.cfg.embedding.enabled)
        vectors = await this.vectors.drain(log);
      return {
        imported,
        created,
        updated,
        skipped,
        removed,
        errors,
        vectors,
        ...this.store.stats(),
      };
    });
  }
  async resolveSession(value: string, snapshot = false): Promise<string> {
    return (await this.resolveTarget(value, snapshot)).sid;
  }
  private async resolveTarget(
    value: string,
    snapshot = false,
  ): Promise<{ sid: string; loaded: boolean }> {
    const target = sessionTarget(value);
    if (isAbsolute(target) && target.endsWith(".jsonl")) {
      const cached = this.store.db
        .prepare("SELECT id FROM sessions WHERE source='pi' AND locator=?")
        .get(target) as { id: string } | undefined;
      if (snapshot && cached) return { sid: cached.id, loaded: false };
      const adapter = await this.adapter("pi");
      if (
        cached &&
        adapter.inspect &&
        this.store.unchanged(
          await adapter.inspect(this.store.getInfo(cached.id)!),
        )
      )
        return { sid: cached.id, loaded: true };
      const transcript = await adapter.load({
        source: "pi",
        nativeId: "",
        title: "",
        cwd: "",
        createdAt: 0,
        updatedAt: 0,
        locator: target,
        stamp: "",
      });
      if (!this.store.unchanged(transcript.info))
        await writerLock(this.cfg.dataDir, async () => {
          this.store.put(
            transcript,
            [
              ...segmentTranscript(transcript),
              ...(await operationSegments(transcript)),
            ],
            "",
          );
        });
      return { sid: sessionId(transcript.info), loaded: true };
    }
    if (SESSION_ID.test(target) && !this.store.getInfo(target)) {
      const [source, ...rest] = target.split(":");
      const nativeId = rest.join(":");
      const adapter = await this.adapter(source as Source);
      let found = false;
      const root = this.cfg.roots[source as Source];
      const candidates = adapter.lookup
        ? [await adapter.lookup(nativeId, root)].filter(
            (info): info is SessionInfo => !!info,
          )
        : adapter.discover({ root, ids: [nativeId] });
      for await (const info of candidates) {
        if (sessionId(info) !== target) continue;
        const transcript = await adapter.load(info);
        await writerLock(this.cfg.dataDir, async () => {
          this.store.put(
            transcript,
            [
              ...segmentTranscript(transcript),
              ...(await operationSegments(transcript)),
            ],
            "",
            info.updatedAt,
          );
        });
        found = true;
        break;
      }
      if (!found) throw new Error(`Session not found at source: ${target}`);
      return { sid: target, loaded: true };
    }
    return { sid: this.store.resolve(target), loaded: false };
  }
  private async resolveFresh(value: string, refresh = true): Promise<string> {
    const { sid, loaded } = await this.resolveTarget(value, !refresh);
    if (refresh && !loaded) await this.refresh(sid);
    return sid;
  }
  async current(): Promise<Record<string, unknown>> {
    const id = await this.resolveFresh("current");
    const info = this.store.getInfo(id)!;
    const counts = this.store.db
      .prepare(
        "SELECT count(*) messages,max(seq) lastMessage FROM messages WHERE session_id=? AND active=1",
      )
      .get(id);
    return { session: id, cwd: info.cwd, title: info.title, ...counts };
  }
  async info(value = "current", refresh = true): Promise<Result> {
    parseParameters(infoParameters, { session: value, refresh });
    const target = value.startsWith("r.")
      ? this.store.parseReference(value).session
      : value;
    const { sid, loaded } = await this.resolveTarget(target, !refresh);
    let sourceError: string | undefined;
    if (refresh && !loaded) {
      try {
        await this.refresh(sid);
      } catch (error) {
        sourceError = (error as Error).message;
      }
    }
    const info = this.store.getInfo(sid)!;
    const native = info.native ?? {};
    const sourceFile =
      info.source === "pi"
        ? info.locator
        : typeof native.path === "string" && isAbsolute(native.path)
          ? native.path
          : null;
    let sourceAvailable: boolean | null = sourceError
      ? false
      : refresh
        ? true
        : null;
    if (sourceFile) {
      try {
        await access(sourceFile, constants.R_OK);
        if (!sourceError) sourceAvailable = true;
      } catch {
        sourceAvailable = false;
      }
    }
    const argv =
      info.source === "pi"
        ? ["pi", "--session", info.locator]
        : info.source === "codex"
          ? ["codex", "resume", info.nativeId]
          : info.source === "antigravity"
            ? ["agy", "--conversation", info.nativeId]
            : info.source === "dsh"
              ? ["dsh", "--profile", "tui", "--resume", info.nativeId]
              : ["claude", "--resume", info.nativeId];
    const metadata = this.store.db
      .prepare("SELECT indexed_at FROM session_metadata WHERE session_id=?")
      .get(sid) as { indexed_at: number } | undefined;
    const capabilities = this.store.db
      .prepare("SELECT capabilities FROM sessions WHERE id=?")
      .get(sid) as { capabilities: string };
    const branches = this.store.db
      .prepare(
        "SELECT branch,active,count(*) messages FROM messages WHERE session_id=? GROUP BY branch,active ORDER BY min(seq)",
      )
      .all(sid) as { branch: string; active: number; messages: number }[];
    const resumeUnavailableReason =
      sourceAvailable === false
        ? "Source cannot be accessed"
        : info.source === "antigravity" &&
            ["app", "ide"].includes(String(native.surface))
          ? `Automatic resume is unavailable for Antigravity ${native.surface === "app" ? "App" : "IDE"}; open the conversation in that application using native ID ${info.nativeId}`
          : undefined;
    const resume = resumeUnavailableReason
      ? null
      : {
          cwd: info.cwd,
          argv,
          command: `${info.cwd ? `cd ${shellQuote(info.cwd)} && ` : ""}${argv.map(shellQuote).join(" ")}`,
        };
    const data: SessionMetadata = {
      sessionId: sid,
      source: info.source,
      nativeId: info.nativeId,
      title: info.title,
      cwd: info.cwd,
      locator: info.locator,
      sourceFile,
      sourceAvailable,
      sourceError,
      createdAt: info.createdAt,
      updatedAt: info.updatedAt,
      indexedAt: metadata?.indexed_at ?? null,
      parentSessionId: info.parentSessionId,
      activity: info.activity,
      size: this.store.sessionSize(sid),
      branches: branches.map((b) => ({ ...b, active: !!b.active })),
      capabilities: JSON.parse(capabilities.capabilities),
      resume,
      ...(resumeUnavailableReason ? { resumeUnavailableReason } : {}),
      native,
    };
    return {
      text: `[${sid}] ${info.title}\ncwd=${info.cwd}\nsource=${info.source} native-id=${info.nativeId}\nlocator=${info.locator}\nsource-file=${sourceFile ?? "not exposed by source"}\nsource-available=${sourceAvailable ?? "unknown"}\ncreated=${new Date(info.createdAt).toISOString()} updated=${new Date(info.updatedAt).toISOString()}\nindexed=${metadata ? new Date(metadata.indexed_at).toISOString() : "unknown"}\n${data.size.messages} msgs / ${data.size.chars} chars\nbranches=${JSON.stringify(data.branches)}\ncapabilities=${JSON.stringify(data.capabilities)}${info.parentSessionId ? `\nparent=${info.parentSessionId}` : ""}${info.activity ? `\nactivity=${info.activity}` : ""}\nresume=${resume?.command ?? `unavailable; ${resumeUnavailableReason}`}\nnative=${JSON.stringify(native, null, 2)}`,
      session: sid,
      info: data,
      warnings: sourceError
        ? [`Source unavailable; showing indexed metadata: ${sourceError}`]
        : typeof native.readWarning === "string"
          ? [native.readWarning]
          : undefined,
    };
  }
  private async refresh(sid: string): Promise<void> {
    const info = this.store.getInfo(sid)!;
    const adapter = await this.adapter(info.source);
    if (adapter.inspect && this.store.unchanged(await adapter.inspect(info)))
      return;
    const t = await adapter.load(info);
    if (!this.store.unchanged(t.info))
      await writerLock(this.cfg.dataDir, async () => {
        this.store.put(
          t,
          [...segmentTranscript(t), ...(await operationSegments(t))],
          "",
        );
      });
  }
  async list(o: ListOptions = {}): Promise<Result> {
    o = parseParameters(listParameters, o);
    if (o.scope === "all" && o.cwd !== undefined)
      throw new Error("Use scope=all or cwd, not both");
    if (o.before !== undefined && o.after !== undefined && o.after > o.before)
      throw new Error("after must be at or before before");
    const started = performance.now();
    const mode = o.scope ?? "cwd";
    const cwd = mode === "all" ? undefined : (o.cwd ?? process.cwd());
    const exclude = [
      ...new Set(await Promise.all((o.exclude ?? []).map(sessionIdentity))),
    ].sort();
    const sources = o.sources ? [...new Set(o.sources)].sort() : undefined;
    const filter = { cwd, sources, exclude, before: o.before, after: o.after };
    const limit = o.limit ?? 10;
    const sig = hash(JSON.stringify({ kind: "list", ...filter, limit }));
    const position = o.cursor
      ? this.store.parseCursor<{ sig: string; updatedAt: number; id: string }>(
          o.cursor,
        )
      : undefined;
    if (
      position &&
      (position.sig !== sig ||
        !Number.isFinite(position.updatedAt) ||
        typeof position.id !== "string")
    )
      throw new Error("Cursor does not match list");
    const rows = this.store.recent(filter, limit + 1, position);
    const sessions = rows.slice(0, limit).map(
      (info): ListedHit => ({
        sessionId: sessionId(info),
        source: info.source,
        title: info.title,
        cwd: info.cwd,
        createdAt: info.createdAt,
        updatedAt: info.updatedAt,
        indexedAt: info.indexedAt,
        size: info.size,
        activity: info.activity,
        parentSessionId: info.parentSessionId,
      }),
    );
    const latestImportAt = this.store.db
      .prepare("SELECT max(indexed_at) AS latest FROM session_metadata")
      .get()!.latest as number | null;
    const populated = !!this.store.db
      .prepare("SELECT 1 FROM sessions LIMIT 1")
      .get();
    const last = sessions.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? this.store.cursor({
            sig,
            updatedAt: last.updatedAt,
            id: last.sessionId,
          })
        : undefined;
    const time = (value: number) => new Date(value).toISOString();
    const body = sessions.length
      ? sessions
          .map(
            (s, i) =>
              `${i + 1}. [${s.sessionId}] ${short(s.title.replace(/\s+/g, " "), 120)}\n   updated ${time(s.updatedAt)} · created ${time(s.createdAt)} · ${s.size.messages} msgs / ${s.size.chars} chars${s.activity ? ` [${s.activity}]` : ""}${mode === "all" ? ` · cwd=${s.cwd}` : ""}`,
          )
          .join("\n")
      : populated
        ? "No indexed sessions match these filters. Try --all or adjust filters; run sess index for newer histories."
        : "No indexed sessions yet. Run sess index to import local histories.";
    return {
      text: `scope=${mode}${cwd ? ` (${cwd})` : ""} · indexed only${latestImportAt !== null ? ` · latest indexed record ${time(latestImportAt)}` : ""} · showing ${sessions.length}\n\n${body}${sessions.length ? "\n\nRead one: sess read <session> --tail 8" : ""}`,
      scope: { mode, cwd, excluded: exclude },
      latestImportAt,
      sessions,
      nextCursor,
      metrics: {
        elapsedMs: Math.round(performance.now() - started),
        sessions: sessions.length,
      },
    };
  }
  async search(o: SearchOptions): Promise<Result> {
    o = parseParameters(searchParameters, o);
    if (o.scope === "all" && o.cwd !== undefined)
      throw new Error("Use scope=all or cwd, not both");
    if (o.before !== undefined && o.after !== undefined && o.after > o.before)
      throw new Error("after must be at or before before");
    if (o.in?.some((p) => p !== "dialogue") && (o.lexicalOnly || o.exact))
      throw new Error(
        "lexicalOnly/exact apply to indexed search, not source payload scans",
      );
    o.signal?.throwIfAborted();
    const started = Date.now();
    if (o.in?.length && o.ops)
      throw new Error(
        "Use in for literal payload search or ops for indexed operation clues, not both",
      );
    if (o.in?.some((p) => p !== "dialogue")) return this.searchRaw(o);
    const parsed = parseSearchQuery(o.query);
    if (!parsed.query)
      throw new Error(
        "Query needs positive search terms in addition to exclusions",
      );
    const query = parsed.query;
    const not = validateExclusions([...(o.not ?? []), ...parsed.not]);
    const limit = o.limit ?? 5;
    const f: Filter = {
      sources: o.sources,
      cwd: o.scope === "all" ? undefined : (o.cwd ?? process.cwd()),
      branches: o.branches,
      before: o.before,
      after: o.after,
      exclude: o.exclude,
      not,
    };
    const lexical = this.store.lexical(query, f);
    let queryVector: Promise<number[]> | undefined;
    const queryEmbedding = () =>
      (queryVector ??= this.vectors.embedder.query(query, o.signal));
    let semantic: RankedSegment[] = [];
    const warnings: string[] = [];
    if (!o.lexicalOnly && this.cfg.embedding.enabled) {
      try {
        semantic = await this.vectors.search(
          query,
          f,
          200,
          o.exact,
          true,
          queryEmbedding,
          o.signal,
        );
      } catch (e) {
        o.signal?.throwIfAborted();
        warnings.push(
          `Semantic search unavailable; keyword-only results: ${(e as Error).message}`,
        );
      }
    }
    const fused = new Map<string, Fused>();
    const equivalents = new Map<
      string,
      { rows: SegmentRow[]; total: number }
    >();
    const add = (h: RankedSegment, i: number, via: string) => {
      if (
        not.some((term) =>
          h.segment.text.toLowerCase().includes(term.toLowerCase()),
        )
      )
        return;
      const key =
        h.segment.kind === "operations" ? h.segment.id : h.segment.hash;
      let occurrences = equivalents.get(key);
      if (!occurrences) {
        occurrences =
          h.segment.kind === "operations"
            ? { rows: [h.segment], total: 1 }
            : this.store.equivalentSegments(h.segment.hash, f);
        occurrences.rows.sort(preferSession);
        equivalents.set(key, occurrences);
      }
      if (!occurrences.rows.length) return;
      const v = fused.get(key) ?? {
        s: occurrences.rows[0]!,
        score: 0,
        via: new Set<string>(),
        alternatives: occurrences.rows.slice(1),
        alternativeCount: occurrences.total - 1,
      };
      if (v.via.has(via)) return;
      v.score += 1 / (60 + i + 1);
      v.via.add(via);
      if (via === "vector") v.vector = h.score;
      fused.set(key, v);
    };
    lexical.forEach((h, i) => add(h, i, "keyword"));
    const lexicalIds = new Set(lexical.map((h) => h.segment.hash));
    const kept = semantic.filter(
      (h) => h.score >= (lexicalIds.has(h.segment.hash) ? 0.45 : 0.58),
    );
    const relative = (kept[0]?.score ?? 0) * (lexicalIds.size ? 0.75 : 0.9);
    let vectorHits = kept.filter((h) => h.score >= relative);
    if (!lexicalIds.size) vectorHits = vectorHits.slice(0, 4);
    vectorHits.forEach((h, i) => add(h, i, "vector"));
    const operationFilter: Filter = { ...f, kind: "operations" };
    let operationLexical: RankedSegment[] = [],
      operationVectors: RankedSegment[] = [];
    if (o.ops) {
      operationLexical = this.store.lexical(query, operationFilter, 30);
      operationLexical.forEach((h, i) => add(h, i, "operations-keyword"));
      if (!o.lexicalOnly && this.cfg.embedding.enabled) {
        try {
          operationVectors = (
            await this.vectors.search(
              query,
              operationFilter,
              200,
              o.exact,
              true,
              queryEmbedding,
              o.signal,
            )
          )
            .filter((h) => h.score >= 0.5)
            .slice(0, 30);
          operationVectors.forEach((h, i) => add(h, i, "operations-vector"));
        } catch (e) {
          o.signal?.throwIfAborted();
          warnings.push(
            `Operation semantic search unavailable; keyword-only clues: ${(e as Error).message}`,
          );
        }
      }
    }
    o.signal?.throwIfAborted();
    const sessions = new Map<string, Fused[]>();
    for (const hit of fused.values()) {
      const current = this.store.segment(
        hit.s.id,
        hit.s.kind === "operations" ? operationFilter : f,
      );
      if (!current || current.hash !== hit.s.hash) continue;
      hit.s = current;
      const a = sessions.get(hit.s.sessionId) ?? [];
      a.push(hit);
      sessions.set(hit.s.sessionId, a);
    }
    const rank = (operations: boolean) =>
      [...sessions]
        .flatMap(([sid, rows]) => {
          const selected = rows
            .filter((r) => (r.s.kind === "operations") === operations)
            .sort((a, b) => b.score - a.score);
          if (!selected.length) return [];
          return [
            {
              sid,
              rows: selected,
              score:
                selected[0]!.score +
                selected.slice(1, 4).reduce((n, r) => n + r.score * 0.1, 0),
            },
          ];
        })
        .sort((a, b) => b.score - a.score || a.sid.localeCompare(b.sid));
    const dialogueHits = rank(false);
    let hits = dialogueHits;
    if (o.ops) {
      const combined = new Map<string, (typeof dialogueHits)[number]>();
      for (const list of [dialogueHits, rank(true)]) {
        list.forEach((hit, i) => {
          const entry = combined.get(hit.sid) ?? {
            sid: hit.sid,
            rows: [],
            score: 0,
          };
          entry.score += 1 / (60 + i + 1);
          entry.rows.push(...hit.rows);
          combined.set(hit.sid, entry);
        });
      }
      hits = [...combined.values()].sort(
        (a, b) => b.score - a.score || a.sid.localeCompare(b.sid),
      );
    }
    const signature = hash(
      JSON.stringify([
        "grouped-v1",
        o.query,
        f,
        limit,
        !!o.lexicalOnly,
        !!o.exact,
        !!o.ops,
      ]),
    );
    const page = o.cursor
      ? this.store.parseCursor<{ sig: string; offset: number }>(o.cursor)
      : { sig: signature, offset: 0 };
    if (
      page.sig !== signature ||
      !Number.isSafeInteger(page.offset) ||
      page.offset < 0
    )
      throw new Error("Cursor does not match query");
    const scope: NonNullable<Result["scope"]> = {
      mode: o.scope === "all" ? "all" : "cwd",
      cwd: f.cwd,
      not,
    };
    const lines: string[] = [
      `scope=${scope.mode}${f.cwd ? ` cwd=${f.cwd} (exact)` : " (all projects)"} · ${o.ops ? "dialogue + indexed operation clues (not full tool payloads)" : "dialogue"}${not.length ? ` · excluding segments containing ${JSON.stringify(not)}` : ""}`,
    ];
    if (o.ops)
      lines.push(
        "For commands or output text: search --in tool_calls/tool_results; within a known session: grep SESSION PATTERN --in tool_calls/tool_results.",
      );
    const results: SearchHit[] = [];
    const slice = hits.slice(page.offset, page.offset + limit);
    for (const [i, h] of slice.entries()) {
      const info = h.rows[0].s.info;
      const size = this.store.sessionSize(h.sid);
      const shared = h.rows.find((row) => row.alternativeCount > 0);
      const duplicate = !!shared;
      for (const r of h.rows.slice(0, 1)) {
        const picked = pickExcerpt(this.store, r.s, query);
        const body: string[] = [];
        const timeline: SearchTimelineEntry[] = [];
        if (r.s.kind !== "operations")
          timeline.push({
            seq: picked.messageNumber,
            role: picked.role ?? "message",
            ref: picked.ref,
            text: picked.text,
            hit: true,
          });
        const request = r.s.refs
          .map((value) => this.store.message(h.sid, parseRef(value).message))
          .find(
            (message) =>
              message?.role === "user" &&
              !message.injected &&
              message.branch === r.s.branch,
          );
        const requestHit =
          request && request.seq <= r.s.lastSeq
            ? {
                messageNumber: request.seq,
                text: clipWithCount(request.text, 180),
                ref: this.store.reference(h.sid, request.nativeId),
              }
            : undefined;
        if (requestHit && requestHit.messageNumber !== picked.messageNumber)
          timeline.push({
            seq: requestHit.messageNumber,
            role: "user",
            ref: requestHit.ref,
            text: requestHit.text,
          });
        const operations = h.rows.find((row) => row.s.kind === "operations")?.s
          .evidence;
        if (operations?.length) {
          const terms = queryTerms(query);
          const clues = [...operations]
            .sort((a, b) => {
              const score = (e: OperationEvidence) =>
                terms.reduce(
                  (n, term) =>
                    n +
                    (e.name.toLowerCase().includes(term)
                      ? 2
                      : (e.description ?? "").toLowerCase().includes(term)
                        ? 1
                        : 0),
                  0,
                );
              return score(b) - score(a);
            })
            .slice(0, 3);
          const calls = new Map<string, SearchTimelineEntry>();
          for (const e of clues) {
            const ref = this.store.reference(
              h.sid,
              parseRef(e.ref).message,
              0,
              "tool_calls",
            );
            const call = calls.get(ref) ?? {
              seq: e.seq,
              role: "tool · 操作线索",
              ref,
              text: "调用记录，不代表成功：",
              hit: true,
            };
            call.text += `${call.text.endsWith("：") ? "" : "；"}${e.kind}=${e.name} ×${e.count}`;
            calls.set(ref, call);
          }
          timeline.push(...calls.values());
        }
        body.push(searchTimeline(timeline));
        const entry: SearchHit = {
          sessionId: h.sid,
          title: info.title,
          cwd: info.cwd,
          updatedAt: info.updatedAt,
          size,
          firstSeq: r.s.firstSeq,
          lastSeq: r.s.lastSeq,
          messageNumber: picked.messageNumber,
          role: picked.role,
          ref: picked.ref,
          excerpt: picked.text,
          preview: picked.preview,
          via: [...new Set(h.rows.flatMap((row) => [...row.via]))],
          operations: operations?.map((e) => ({
            ...e,
            ref: this.store.reference(
              h.sid,
              parseRef(e.ref).message,
              0,
              "tool_calls",
            ),
          })),
          request: requestHit,
          related: [],
          relatedCount: 0,
        };
        results.push(entry);
        const relatedHit = r.alternativeCount ? r : shared;
        const alternatives = [
          ...new Map(
            (relatedHit?.alternatives ?? [])
              .filter((a) => a.sessionId !== h.sid)
              .map((a) => [a.sessionId, a]),
          ).values(),
        ];
        entry.relatedCount = relatedHit?.alternativeCount ?? 0;
        for (const alt of alternatives.slice(0, 3)) {
          const size = this.store.sessionSize(alt.sessionId);
          const picked = pickExcerpt(this.store, alt, query);
          entry.related.push({
            sessionId: alt.sessionId,
            ref: picked.ref,
            size,
          });
          body.push(
            `related [${alt.sessionId}] · ${size.messages} msgs / ${formatChars(size.chars)} chars · updated=${new Date(alt.info.updatedAt).toISOString().slice(0, 16)}Z${alt.info.activity ? ` [${alt.info.activity}]` : ""} · ${relatedHit === r ? "same hit" : "shared history hit"} ref="${picked.ref}"`,
          );
        }
        if ((relatedHit?.alternativeCount ?? 0) > alternatives.length)
          body.push(
            `+${relatedHit!.alternativeCount - alternatives.length} related sessions with identical hit (not counted toward limit)`,
          );

        if (i > 0) lines.push("");
        lines.push(
          searchResultBlock(
            {
              rank: page.offset + i + 1,
              session: h.sid,
              title: info.title,
              cwd: info.cwd,
              updated: new Date(info.updatedAt).toISOString(),
              messages: size.messages,
              chars: size.chars,
              hit: [
                ...new Set(
                  h.rows.map((row) =>
                    row.s.kind === "operations" ? "operations" : "dialogue",
                  ),
                ),
              ].join("+"),
              main: duplicate
                ? info.activity === "active"
                  ? "active"
                  : "latest"
                : undefined,
              activity: info.activity,
              branch: r.s.active ? undefined : "historical",
            },
            body.join("\n\n"),
          ),
        );
      }
    }
    if (!slice.length)
      lines.push(
        o.scope === "all"
          ? "No matching sessions."
          : "No matching sessions in this directory. Search all projects with --all (MCP: scope=all).",
      );
    const next =
      page.offset + slice.length < hits.length
        ? this.store.cursor({
            sig: signature,
            offset: page.offset + slice.length,
          })
        : undefined;
    return {
      text: lines.join("\n"),
      nextCursor: next,
      warnings,
      scope,
      results,
      metrics: {
        elapsedMs: Date.now() - started,
        sessions: slice.length,
        lexicalCandidates: lexical.length,
        vectorCandidates: vectorHits.length,
        ...(o.ops
          ? {
              operationLexicalCandidates: operationLexical.length,
              operationVectorCandidates: operationVectors.length,
            }
          : {}),
        duplicatesCollapsed: [...fused.values()].reduce(
          (n, h) => n + h.alternativeCount,
          0,
        ),
      },
    };
  }
  private async searchRaw(o: SearchOptions): Promise<Result> {
    const parts = o.in!;
    const not = validateExclusions(o.not ?? []);
    const cwd = o.scope === "all" ? undefined : (o.cwd ?? process.cwd());
    const signature = hash(
      JSON.stringify([
        o.query,
        parts,
        cwd,
        o.sources,
        o.branches,
        o.before,
        o.after,
        o.exclude,
        not,
      ]),
    );
    const page = o.cursor
      ? this.store.parseCursor<{ sig: string; after: string }>(o.cursor)
      : undefined;
    if (page && page.sig !== signature)
      throw new Error("Cursor does not match payload search");
    const results: SearchHit[] = [];
    const warnings: string[] = [];
    const limit = o.limit ?? 5;
    const needle = o.query.toLowerCase();
    let scanned = 0,
      unavailable = 0,
      skipping = !!page,
      next: string | undefined;
    let last = "";
    for (const info of this.store.scanSessions({
      cwd,
      sources: o.sources,
      exclude: o.exclude,
    })) {
      o.signal?.throwIfAborted();
      const sid = sessionId(info);
      if (skipping) {
        if (sid === page!.after) skipping = false;
        continue;
      }
      if (results.length >= limit) {
        next = this.store.cursor({ sig: signature, after: last });
        break;
      }
      last = sid;
      scanned++;
      const found: { raw: RawMessage; ref: string; excerpt: string }[] = [];
      try {
        await this.resolveFresh(sid, true);
        const fresh = this.store.getInfo(sid)!;
        for await (const raw of (await this.adapter(info.source)).raw(
          fresh,
          parts,
        )) {
          o.signal?.throwIfAborted();
          if (
            (o.before !== undefined && raw.ts > o.before) ||
            (o.after !== undefined && raw.ts < o.after)
          )
            continue;
          const indexed =
            this.store.message(sid, raw.nativeId) ??
            this.store
              .messages(sid, { after: raw.seq - 1, limit: 1, branches: "all" })
              .find((m) => m.seq === raw.seq);
          if (o.branches !== "all" && indexed && !indexed.active) continue;
          const lower = raw.text.toLowerCase();
          const offset = lower.indexOf(needle);
          if (
            offset < 0 ||
            not.some((term) => lower.includes(term.toLowerCase()))
          )
            continue;
          found.push({
            raw,
            ref: this.store.reference(sid, raw.nativeId, offset, raw.part),
            excerpt: clipWithCount(
              raw.text.slice(Math.max(0, offset - 100)),
              600,
            ),
          });
          if (found.length >= 3) break;
        }
      } catch (error) {
        o.signal?.throwIfAborted();
        unavailable++;
        if (warnings.length < 3)
          warnings.push(`${sid}: ${(error as Error).message}`);
      }
      if (!found.length) continue;
      const first = found[0]!;
      results.push({
        sessionId: sid,
        title: info.title,
        cwd: info.cwd,
        updatedAt: info.updatedAt,
        size: this.store.sessionSize(sid),
        firstSeq: first.raw.seq,
        lastSeq: found.at(-1)!.raw.seq,
        messageNumber: first.raw.seq,
        role: first.raw.role,
        ref: first.ref,
        excerpt: found
          .map(
            (hit) =>
              `#${hit.raw.seq} ${hit.raw.role} [${hit.raw.part}]\n${hit.excerpt}\nref=${hit.ref}`,
          )
          .join("\n\n"),
        via: [...new Set(found.map((hit) => hit.raw.part))],
        related: [],
        relatedCount: 0,
      });
    }
    if (skipping)
      throw new Error(
        "Payload search cursor session is no longer indexed; repeat the search",
      );
    const scope: NonNullable<Result["scope"]> = {
      mode: cwd === undefined ? "all" : "cwd",
      cwd,
      not,
    };
    const text = [
      `scope=${scope.mode}${cwd ? ` cwd=${cwd} (exact)` : " (all projects)"} · ${parts.join(",")} · literal, case-insensitive`,
      `Reading source payloads of indexed sessions only; up to 3 hits/session. Scanned ${scanned}; unavailable ${unavailable}.${next ? " More sessions remain; continue with cursor." : ""}`,
      ...results.map((hit, i) =>
        searchResultBlock(
          {
            rank: i + 1,
            session: hit.sessionId,
            title: hit.title,
            cwd: hit.cwd,
            hit: hit.via.join(","),
          },
          hit.excerpt,
        ),
      ),
      ...(results.length
        ? []
        : ["No matching source payloads in scanned sessions."]),
    ].join("\n\n");
    return {
      text,
      scope,
      results,
      warnings,
      nextCursor: next,
      coverage: { parts, indexedSessionsOnly: true, scanned, unavailable },
      metrics: { scannedSessions: scanned, unavailableSessions: unavailable },
    };
  }
  async read(o: ReadOptions): Promise<Result> {
    return this.sourceWarnings(await this.readResult(o));
  }
  private sourceWarnings(result: Result): Result {
    const warning = result.session
      ? this.store.getInfo(result.session)?.native?.readWarning
      : undefined;
    return typeof warning === "string"
      ? { ...result, warnings: [...(result.warnings ?? []), warning] }
      : result;
  }
  private async readResult(o: ReadOptions): Promise<Result> {
    o = parseParameters(readParameters, o);
    if (o.ref && o.message !== undefined)
      throw new Error("Use ref or message, not both");
    if (o.tail !== undefined && o.limit !== undefined)
      throw new Error(
        "Use tail or limit, not both; tail already sets the message count",
      );
    if (o.tail !== undefined && o.mergeTools === false)
      throw new Error("tail reads text messages only; omit mergeTools");
    if (o.tail !== undefined && (o.from !== undefined || o.to !== undefined))
      throw new Error("Use tail or from/to, not both");
    if (
      (o.ref || o.message !== undefined) &&
      (o.tail !== undefined || o.from !== undefined || o.to !== undefined)
    )
      throw new Error(
        "tail/from/to apply to timelines, not message refs or message reads",
      );
    const tail = o.tail;
    const from = o.from;
    const r = o.ref ? this.store.parseReference(o.ref) : undefined;
    if (
      r?.part &&
      r.part !== "dialogue" &&
      o.in?.some((part) => part !== r.part)
    )
      throw new Error(
        "ref selects one content part; use message or from/to with in to read other parts",
      );
    const toolTimeline =
      o.view === "tools" ||
      (r?.part && r.part !== "dialogue") ||
      o.in?.some((part) => part !== "dialogue");
    if (r?.part && r.part !== "dialogue" && o.view === undefined)
      o = { ...o, view: "raw" };
    if (
      !toolTimeline &&
      (o.ref || o.message !== undefined) &&
      (o.limit !== undefined ||
        o.role !== undefined ||
        o.textOnly !== undefined ||
        o.mergeTools === false)
    )
      throw new Error(
        "limit/role/textOnly/mergeTools apply to timelines, not single-message reads",
      );
    const max = o.maxChars ?? (o.view === "raw" || toolTimeline ? 4000 : 1200);
    if (
      o.to !== undefined &&
      (!Number.isSafeInteger(o.to) || o.to < (from ?? 1))
    )
      throw new Error("to must be a message number at or after from");
    if (o.context !== undefined && (o.view !== "tools" || !o.ref))
      throw new Error("context requires --view tools with a tool ref");
    if (o.context !== undefined && r?.part !== "tool_calls")
      throw new Error(
        "context requires a tool-call ref; use from/to for message ranges",
      );
    if (
      toolTimeline &&
      (o.tail !== undefined || o.textOnly || o.mergeTools === false)
    )
      throw new Error(
        "Tool reads use from/to or a tool ref, not tail/text-only/no-merge-tools",
      );
    const sid = await this.resolveFresh(
      r?.session ?? o.session ?? "current",
      o.refresh !== false,
    );
    if (
      r &&
      o.session !== undefined &&
      (await this.resolveSession(o.session, true)) !== sid
    )
      throw new Error("session and ref refer to different sessions");
    const info = this.store.getInfo(sid)!;
    const size = this.store.sessionSize(sid);
    const header = `[${sid}] ${short(info.title, 80)}\ncwd=${info.cwd} · ${size.messages} msgs / ${formatChars(size.chars)} chars${info.parentSessionId ? ` · forked-from=${info.parentSessionId}` : ""}\n`;
    if (toolTimeline) {
      return this.readToolTimeline(info, o, max, header);
    }
    if (r || o.message !== undefined) {
      const m = r
        ? this.store.message(sid, r.message)
        : this.store
            .messages(sid, { after: o.message! - 1, limit: 1, branches: "all" })
            .find((m) => m.seq === o.message);
      if (!m)
        throw new Error(
          "Message not found; history may have changed or been removed",
        );
      let offset = r?.offset ?? 0;
      if (o.cursor) {
        const c = this.store.parseCursor<{
          sid: string;
          mid: string;
          offset: number;
        }>(o.cursor);
        if (
          c.sid !== sid ||
          c.mid !== m.nativeId ||
          !Number.isSafeInteger(c.offset) ||
          c.offset < 0
        )
          throw new Error("Cursor does not match message");
        offset = c.offset;
      }
      if (offset > m.text.length)
        throw new Error("Read offset exceeds message length");
      const label = `#${m.seq} ${m.role}${m.final ? " [final]" : ""}${m.active ? "" : " [historical branch]"}`;
      const toolItem =
        !m.text.trim() && m.tools.length
          ? this.timelineMessage(sid, m)
          : undefined;
      if (o.view !== "raw" && !o.cursor && !toolItem) {
        const preview = markdownPreview(m.text, max, { focus: r?.offset });
        for (const piece of preview.pieces)
          piece.ref = this.store.reference(sid, m.nativeId, piece.offset);
        if (preview.clipped) {
          return {
            session: sid,
            messages: [
              {
                ...this.timelineMessage(sid, m),
                preview,
                text: previewText(preview),
              },
            ],
            text: `${header}${label} [preview clipped; ${preview.pieces.length}/${sections(m.text).length} sections]\n${renderedPreviewPieces(
              preview,
            )
              .map((p) => `${p.text}\nref=${p.ref}`)
              .join("\n\n")}\nVerbatim: sess read --ref <ref> --view raw
From start: sess read ${shellQuote(sid)} --message ${m.seq} --view raw`,
          };
        }
      }
      const text = m.text.slice(offset, offset + max);
      const next =
        offset + text.length < m.text.length
          ? this.store.cursor({
              sid,
              mid: m.nativeId,
              offset: offset + text.length,
            })
          : undefined;
      return {
        session: sid,
        messages: toolItem ? [toolItem] : undefined,
        raw: {
          text,
          messageNumber: m.seq,
          role: m.role,
          offset,
          end: offset + text.length,
          totalChars: m.text.length,
          remainingChars: m.text.length - offset - text.length,
          part: "dialogue",
          ref: this.store.reference(sid, m.nativeId, offset),
        },
        text: `${header}${label} [original chars ${offset}-${offset + text.length}/${m.text.length}]${toolItem ? " [no dialogue text; tool data not included]" : ""}\n${text}${toolItem ? `\ntools: ${clipWithCount(m.tools.join(", "), 180)}\n${toolReadHint(toolItem)}` : ""}${next ? `\n[Message continues; ${m.text.length - offset - text.length} chars remaining]` : ""}`,
        nextCursor: next,
      };
    }
    const tailRows = tail
      ? (this.store.db
          .prepare(
            `SELECT seq FROM messages WHERE session_id=? ${o.branches === "all" ? "" : "AND active=1"} AND sess_has_text(text)=1 AND injected=0 ${o.role ? "AND role=?" : ""} ORDER BY seq DESC LIMIT ?`,
          )
          .all(sid, ...(o.role ? [o.role] : []), tail) as { seq: number }[])
      : [];
    const start = tailRows.length ? tailRows.at(-1)!.seq - 1 : (from ?? 1) - 1;
    const signature = hash(
      JSON.stringify([
        sid,
        o.branches ?? "active",
        !!(o.textOnly || tail),
        o.role,
        o.mergeTools !== false,
        o.view ?? "preview",
        ...(o.to !== undefined ? [o.to] : []),
        ...(o.skipInjected ? [true] : []),
      ]),
    );
    const after = o.cursor
      ? this.store.parseCursor<{
          sid: string;
          after: number;
          sig: string;
          offset?: number;
          mid?: string;
        }>(o.cursor)
      : { sid, after: start, sig: signature, offset: 0 };
    if (
      after.sid !== sid ||
      after.sig !== signature ||
      !Number.isSafeInteger(after.after) ||
      after.after < 0 ||
      (after.offset !== undefined &&
        (!Number.isSafeInteger(after.offset) || after.offset < 0))
    )
      throw new Error("Cursor does not match session or timeline filters");
    const count = tail ?? o.limit ?? 12;
    const lines = [header];
    const items: TimelineItem[] = [];
    let next: string | undefined;
    let remaining = max;
    for (const item of this.timeline(sid, after.after, {
      ...o,
      textOnly: o.textOnly || tail !== undefined,
    })) {
      if (
        !items.length &&
        after.mid &&
        this.store.parseReference(item.ref).message !== after.mid
      )
        throw new Error("Timeline message changed; repeat the read");
      if (items.length >= count || (o.view === "raw" && remaining === 0)) {
        next = this.store.cursor({
          sid,
          after: items.at(-1)!.lastSeq,
          sig: signature,
        });
        break;
      }
      if (o.view === "raw" && item.kind === "message") {
        const offset = items.length ? 0 : (after.offset ?? 0);
        if (offset > item.text.length)
          throw new Error(
            "Read offset exceeds message length; repeat the read",
          );
        const totalChars = item.text.length;
        item.text = item.text.slice(offset, offset + remaining);
        item.raw = {
          offset,
          end: offset + item.text.length,
          totalChars,
          remainingChars: totalChars - offset - item.text.length,
        };
        item.ref = this.store.reference(
          sid,
          this.store.parseReference(item.ref).message,
          offset,
        );
        remaining -= item.text.length;
      }
      const line =
        item.kind === "tools"
          ? `#${item.firstSeq}${item.lastSeq !== item.firstSeq ? `~#${item.lastSeq}` : ""} tool ×${item.toolCount}${item.active ? "" : " [historical branch]"} · ${clipWithCount(
              Object.entries(item.tools)
                .map(([tool, n]) => `${tool}×${n}`)
                .join(", "),
              180,
            )} · ${item.messageCount} msgs\n${toolReadHint(item)}`
          : `#${item.firstSeq} ${item.role}${item.final ? " [final]" : ""}${item.active ? "" : " [historical branch]"} ${item.raw ? `[original chars ${item.raw.offset}-${item.raw.end}/${item.raw.totalChars}]` : `[preview${item.preview?.clipped ? " clipped" : ""}]`}\n${item.text}\n  ref=${item.ref}${item.toolRead ? `\n${toolReadHint(item)}` : ""}`;
      if (
        o.view !== "raw" &&
        items.length &&
        lines.join("\n").length + line.length > max
      ) {
        next = this.store.cursor({
          sid,
          after: items.at(-1)!.lastSeq,
          sig: signature,
        });
        break;
      }
      items.push(item);
      lines.push(line);
      if (item.raw?.remainingChars) {
        next = this.store.cursor({
          sid,
          after: item.firstSeq - 1,
          sig: signature,
          offset: item.raw.end,
          mid: this.store.parseReference(item.ref).message,
        });
        lines.push(
          `[Message continues; ${item.raw.remainingChars} chars remaining]`,
        );
        break;
      }
    }
    if (after.mid && !items.length)
      throw new Error("Timeline message changed; repeat the read");
    return {
      text: lines.join("\n"),
      session: sid,
      messages: items,
      nextCursor: next,
    };
  }
  private timelineMessage(
    sid: string,
    m: Message,
    view: ReadOptions["view"] = "preview",
  ): TimelineItem {
    const preview =
      view !== "raw" && m.text && !m.injected
        ? markdownPreview(m.text, 300)
        : undefined;
    for (const piece of preview?.pieces ?? [])
      piece.ref = this.store.reference(sid, m.nativeId, piece.offset);
    return {
      kind: "message",
      firstSeq: m.seq,
      lastSeq: m.seq,
      messageCount: 1,
      toolCount: m.tools.length,
      tools: countTools(m.tools),
      active: m.active,
      branch: m.branch,
      role: m.role,
      ref: this.store.reference(sid, m.nativeId),
      endRef: this.store.reference(sid, m.nativeId),
      final: m.final,
      injected: m.injected,
      text:
        view === "raw"
          ? m.text
          : m.injected
            ? "[injected context]"
            : preview
              ? previewText(preview)
              : m.tools.length
                ? `tools: ${clipWithCount(m.tools.join(", "), 180)}`
                : "[no text]",
      preview: m.injected ? undefined : preview,
      toolRead: m.tools.length
        ? {
            command: toolReadCommand(sid, m.seq, m.seq),
            through: m.seq,
          }
        : undefined,
    };
  }
  private *messageRows(
    sid: string,
    after: number,
    o: Pick<
      ReadOptions,
      "branches" | "textOnly" | "role" | "skipInjected" | "to"
    >,
  ): Generator<Message> {
    while (true) {
      const rows = this.store.messages(sid, {
        after,
        limit: 200,
        branches: o.branches,
        textOnly: o.textOnly,
        role: o.role,
        skipInjected: o.skipInjected,
      });
      if (!rows.length) return;
      for (const row of rows) {
        if (o.to !== undefined && row.seq > o.to) return;
        yield row;
      }
      after = rows.at(-1)!.seq;
    }
  }
  private *timeline(
    sid: string,
    after: number,
    o: ReadOptions,
  ): Generator<TimelineItem> {
    let pending: TimelineItem | undefined;
    for (const m of this.messageRows(sid, after, o)) {
      const toolOnly =
        o.mergeTools !== false &&
        !m.injected &&
        !m.text.trim() &&
        m.tools.length > 0;
      if (
        pending &&
        (!toolOnly ||
          pending.branch !== m.branch ||
          pending.active !== m.active ||
          pending.lastSeq + 1 !== m.seq)
      ) {
        yield pending;
        pending = undefined;
      }
      if (!toolOnly) {
        yield this.timelineMessage(sid, m, o.view);
        continue;
      }
      if (!pending)
        pending = { ...this.timelineMessage(sid, m), kind: "tools", text: "" };
      else {
        pending.lastSeq = m.seq;
        pending.toolRead!.through = m.seq;
        pending.toolRead!.command = toolReadCommand(
          sid,
          pending.firstSeq,
          m.seq,
        );
        pending.endRef = this.store.reference(sid, m.nativeId);
        pending.messageCount++;
        pending.toolCount += m.tools.length;
        for (const tool of m.tools)
          pending.tools[tool] = (pending.tools[tool] ?? 0) + 1;
      }
    }
    if (pending) yield pending;
  }
  private async readToolTimeline(
    info: SessionInfo,
    o: ReadOptions,
    max: number,
    header: string,
  ): Promise<Result> {
    const sid = sessionId(info);
    const reference = o.ref ? this.store.parseReference(o.ref) : undefined;
    const parts: Part[] = o.in ?? [
      reference?.part && reference.part !== "dialogue"
        ? (reference.part as Part)
        : "tool_calls",
    ];
    const context =
      o.view === "tools" && reference?.part === "tool_calls"
        ? (o.context ?? 3)
        : 0;
    if (context && (parts.length !== 1 || parts[0] !== "tool_calls"))
      throw new Error("Tool context reads tool_calls only; omit in");
    const message =
      reference && (!reference.part || reference.part === "dialogue")
        ? this.store.message(sid, reference.message)
        : o.message !== undefined
          ? this.store
              .messages(sid, {
                after: o.message - 1,
                limit: 1,
                branches: "all",
              })
              .find((m) => m.seq === o.message)
          : undefined;
    if (
      ((reference && (!reference.part || reference.part === "dialogue")) ||
        o.message !== undefined) &&
      !message
    )
      throw new Error("Message not found");
    const from = o.message ?? message?.seq ?? o.from ?? 1;
    const to = o.message ?? message?.seq ?? o.to;
    const signature = hash(
      JSON.stringify([
        sid,
        from,
        to,
        parts,
        o.ref,
        context,
        o.view,
        o.branches,
        o.role,
      ]),
    );
    const page = o.cursor
      ? this.store.parseCursor<{ sig: string; index: number; offset: number }>(
          o.cursor,
        )
      : {
          sig: signature,
          index: 0,
          offset: o.view === "raw" ? (reference?.offset ?? 0) : 0,
        };
    if (
      page.sig !== signature ||
      !Number.isSafeInteger(page.index) ||
      page.index < 0 ||
      !Number.isSafeInteger(page.offset) ||
      page.offset < 0
    )
      throw new Error("Cursor does not match tool timeline");
    const adapter = await this.adapter(info.source);
    const service = this;
    async function* selected(): AsyncGenerator<RawMessage> {
      const before: RawMessage[] = [];
      let found = false,
        following = 0;
      for await (const raw of adapter.raw(info, parts)) {
        const indexed =
          service.store.message(sid, raw.nativeId) ??
          service.store
            .messages(sid, { after: raw.seq - 1, limit: 1, branches: "all" })
            .find((m) => m.seq === raw.seq);
        if (
          o.branches !== "all" &&
          indexed &&
          !indexed.active &&
          !(reference?.part && o.view === "raw")
        )
          continue;
        if (o.role && raw.role !== o.role) continue;
        if (reference?.part && reference.part !== "dialogue") {
          if (!found) {
            if (raw.nativeId !== reference.message) {
              before.push(raw);
              if (before.length > context) before.shift();
              continue;
            }
            found = true;
            yield* before;
            yield raw;
            if (!context) return;
          } else {
            yield raw;
            if (++following >= context) return;
          }
        } else {
          if (raw.seq < from) continue;
          if (to !== undefined && raw.seq > to) continue;
          yield raw;
        }
      }
      if (reference?.part && reference.part !== "dialogue" && !found)
        throw new Error("Raw message no longer available");
    }
    const entries: ToolEntry[] = [];
    const lines = [
      header,
      o.view === "raw"
        ? "[tool records · verbatim]"
        : "[tool preview · clipped; read refs with --view raw for original payloads]",
    ];
    const limit = o.limit ?? 12;
    let index = 0,
      remaining = max,
      next: string | undefined;
    for await (const raw of selected()) {
      const current = index++;
      if (current < page.index) continue;
      if (entries.length >= limit || remaining === 0) {
        next = this.store.cursor({ sig: signature, index: current, offset: 0 });
        break;
      }
      const offset = current === page.index ? page.offset : 0;
      const original = o.view === "raw";
      const chunk = original
        ? raw.text.slice(offset, offset + remaining)
        : toolPreview(raw, Math.min(400, remaining));
      if (original && offset > raw.text.length)
        throw new Error("Tool record changed; repeat the read");
      const ref = this.store.reference(
        sid,
        raw.nativeId,
        original ? offset : 0,
        raw.part,
      );
      entries.push({
        messageNumber: raw.seq,
        part: raw.part,
        ref,
        text: chunk,
        originalChars: raw.text.length,
        ...(original
          ? {
              raw: {
                offset,
                end: offset + chunk.length,
                remainingChars: raw.text.length - offset - chunk.length,
              },
            }
          : {}),
      });
      lines.push(
        `#${raw.seq} ${raw.role} [${raw.part}]${raw.nativeId === reference?.message ? " [anchor]" : ""}\n${chunk}\nref=${ref}`,
      );
      remaining = Math.max(0, remaining - chunk.length);
      if (original && offset + chunk.length < raw.text.length) {
        next = this.store.cursor({
          sig: signature,
          index: current,
          offset: offset + chunk.length,
        });
        lines.push(
          `[Record continues; ${raw.text.length - offset - chunk.length} chars remaining]`,
        );
        break;
      }
    }
    if (!entries.length) lines.push("No matching records in this range.");
    return {
      session: sid,
      toolEntries: entries,
      text: lines.join("\n"),
      nextCursor: next,
    };
  }
  async grep(o: GrepOptions): Promise<Result> {
    return this.sourceWarnings(await this.grepResult(o));
  }
  private async grepResult(o: GrepOptions): Promise<Result> {
    o = parseParameters(grepParameters, o);
    const not = validateExclusions(o.not ?? []);
    const sid = await this.resolveFresh(o.session, o.refresh !== false);
    const info = this.store.getInfo(sid)!;
    const parts = o.in ?? ["dialogue"];
    const max = o.maxChars ?? 8000,
      limit = o.limit ?? 12;
    const context = o.context ?? 1;
    const signature = hash(
      JSON.stringify([
        sid,
        o.pattern,
        o.match,
        o.ignoreCase,
        parts,
        context,
        o.branches,
        o.role,
        not,
        "grep-windows-v1",
      ]),
    );
    const page = o.cursor
      ? this.store.parseCursor<{ sig: string; offset: number }>(o.cursor)
      : { sig: signature, offset: 0 };
    if (
      page.sig !== signature ||
      !Number.isSafeInteger(page.offset) ||
      page.offset < 0
    )
      throw new Error("Cursor does not match search");
    const pattern = o.ignoreCase ? o.pattern.toLowerCase() : o.pattern;
    const matches = (line: string) =>
      o.ignoreCase
        ? line.toLowerCase().includes(pattern)
        : line.includes(pattern);
    let ordinal = 0,
      count = 0,
      length = 0,
      next: string | undefined;
    const out: string[] = [];
    const hits: GrepHit[] = [];
    const raw = parts.some((p) => p !== "dialogue");
    const adapter = raw ? await this.adapter(info.source) : undefined;
    const stream = adapter
      ? adapter.raw(info, parts)
      : this.dialogueRows(sid, o.branches);
    const matcher =
      o.match === "regex"
        ? new RegexMatcher(o.pattern, !!o.ignoreCase)
        : undefined;
    try {
      for await (const m of stream) {
        const indexed = raw
          ? (this.store.message(sid, m.nativeId) ??
            this.store
              .messages(sid, { after: m.seq - 1, limit: 1, branches: "all" })
              .find((v) => v.seq === m.seq))
          : undefined;
        if (o.branches !== "all" && indexed && !indexed.active) continue;
        if (o.role && m.role !== o.role) continue;
        if (
          not.some((term) => m.text.toLowerCase().includes(term.toLowerCase()))
        )
          continue;
        const lines = m.text.split("\n");
        const offsets: number[] = [];
        let offset = 0;
        for (const line of lines) {
          offsets.push(offset);
          offset += line.length + 1;
        }
        const regexLines = matcher ? await matcher.match(lines) : undefined;
        for (const window of matchWindows(
          lines,
          (i) => (regexLines ? regexLines.has(i) : matches(lines[i]!)),
          context,
        )) {
          if (ordinal++ < page.offset) continue;
          const contextPreview = shortContext(
            lines,
            window,
            Math.max(0, max - length),
          );
          const excerpt = contextPreview.text;
          const reference = this.store.reference(
            sid,
            m.nativeId,
            Math.min(offsets[window.hits[0]!]!, Math.max(0, m.text.length - 1)),
            m.part,
          );
          const hitLines = window.hits.map((i) => i + 1);
          const line = `#${m.seq} ${m.role} [${m.part}] hit line${hitLines.length > 1 ? "s" : ""} ${clipWithCount(hitLines.join(","), 160)} · context ${window.start + 1}-${window.end + 1}\n${excerpt}\nref=${reference}`;
          if (count >= limit || (count > 0 && length + line.length > max)) {
            next = this.store.cursor({ sig: signature, offset: ordinal - 1 });
            break;
          }
          out.push(line);
          hits.push({
            messageNumber: m.seq,
            role: m.role,
            part: m.part,
            line: hitLines[0]!,
            lines: hitLines,
            startLine: window.start + 1,
            endLine: window.end + 1,
            ref: reference,
            excerpt,
            originalChars: contextPreview.originalChars,
            shownChars: contextPreview.shownChars,
            omittedChars: contextPreview.omittedChars,
          });
          length += line.length;
          count++;
        }
        if (next) break;
      }
    } finally {
      await matcher?.close();
    }
    if (!out.length) out.push("No matches.");
    return {
      text: `[${sid}] · searched ${parts.join(",")} ${raw ? "source payloads" : "indexed dialogue"}\n${out.join("\n\n")}${parts.includes("tool_calls") && hits.length ? "\n\nNearby calls: sess read --ref '<hit ref>' --view tools -C 3" : ""}`,
      nextCursor: next,
      session: sid,
      matches: hits,
      metrics: {
        matches: count,
        matchingLines: hits.reduce((n, hit) => n + hit.lines.length, 0),
      },
    };
  }
  private async *dialogueRows(sid: string, branches?: "active" | "all") {
    let after = 0;
    while (true) {
      const messages = this.store.messages(sid, {
        after,
        limit: 100,
        branches,
      });
      if (!messages.length) return;
      for (const m of messages)
        if (!m.injected) yield { ...m, part: "dialogue" as const };
      after = messages[messages.length - 1].seq;
    }
  }
}
function formatChars(chars: number): string {
  return chars >= 10000 ? `${(chars / 1000).toFixed(1)}k` : String(chars);
}
function preferSession(a: SegmentRow, b: SegmentRow): number {
  return (
    Number(b.info.activity === "active") -
      Number(a.info.activity === "active") ||
    b.info.updatedAt - a.info.updatedAt ||
    b.info.createdAt - a.info.createdAt ||
    Number(b.active) - Number(a.active) ||
    a.sessionId.localeCompare(b.sessionId) ||
    a.ordinal - b.ordinal
  );
}

function pickExcerpt(
  store: Store,
  s: SegmentRow,
  query: string,
): {
  text: string;
  ref: string;
  messageNumber: number;
  role?: Message["role"];
  preview?: Preview;
} {
  if (s.kind === "operations") {
    const terms = queryTerms(query);
    const evidence = [...(s.evidence ?? [])].sort((a, b) => {
      const score = (e: OperationEvidence) =>
        terms.reduce(
          (n, t) =>
            n +
            (e.name.toLowerCase().includes(t)
              ? 2
              : (e.description ?? "").toLowerCase().includes(t)
                ? 1
                : 0),
          0,
        );
      return score(b) - score(a);
    })[0]!;
    const target = parseRef(evidence.ref);
    return {
      text: clipWithCount(s.text, 300),
      messageNumber: evidence.seq,
      role: "assistant",
      ref: store.reference(target.session, target.message, 0, "tool_calls"),
    };
  }
  const terms = queryTerms(query);
  let best:
    | {
        text: string;
        ref: string;
        score: number;
        messageNumber: number;
        role: Message["role"];
        preview: Preview;
      }
    | undefined;
  for (const value of s.refs) {
    const r = parseRef(value),
      m = store.message(s.sessionId, r.message);
    if (!m || m.injected || !m.text) continue;
    const available = m.text.slice(r.offset);
    const label =
      m.role === "user"
        ? "User: "
        : m.final
          ? "Assistant (answer): "
          : "Assistant: ";
    const position = s.text.indexOf(
      label + available.slice(0, Math.min(100, available.length)),
    );
    if (position < 0) continue;
    const at = position + label.length;
    let length = 0;
    while (
      length < available.length &&
      at + length < s.text.length &&
      available[length] === s.text[at + length]
    )
      length++;
    const text = available.slice(0, Math.min(length, 5000));
    const score =
      terms.reduce((n, t) => n + (text.toLowerCase().includes(t) ? 2 : 0), 0) +
      (m.final ? 1 : 0);
    const pos = text.length > 220 ? relevantOffset(text, terms) : 0;
    const start =
      sections(text)
        .filter((s) => s.start <= pos)
        .at(-1)?.start ?? 0;
    const preview = markdownPreview(text.slice(start), 300, {
      query,
      focus: pos - start,
    });
    const base = r.offset + start;
    for (const piece of preview.pieces) {
      piece.offset += base;
      piece.ref = store.reference(s.sessionId, m.nativeId, piece.offset);
      piece.ranges = piece.ranges.map((range) => ({
        start: range.start + base,
        end: range.end + base,
      }));
    }
    preview.originalChars = m.text.length;
    preview.omittedChars = m.text.length - preview.shownChars;
    preview.clipped = preview.omittedChars > 0;
    const allSections = sections(m.text);
    preview.totalSections = allSections.length;
    preview.omittedSections = allSections.filter(
      (section) =>
        !preview.pieces.some((piece) =>
          piece.ranges.some(
            (range) => range.start < section.end && range.end > section.start,
          ),
        ),
    ).length;
    if (!best || score > best.score)
      best = {
        text: previewText(preview),
        messageNumber: m.seq,
        role: m.role,
        preview,
        ref: store.reference(s.sessionId, m.nativeId, r.offset + pos),
        score,
      };
  }
  if (best) return best;
  const fallback = parseRef(s.refs[0]!);
  return {
    text: clipWithCount(s.text, 220),
    messageNumber:
      store.message(s.sessionId, fallback.message)?.seq ?? s.firstSeq,
    ref: store.reference(
      fallback.session,
      fallback.message,
      fallback.offset,
      fallback.part,
    ),
  };
}

interface MatchWindow {
  start: number;
  end: number;
  hits: number[];
}
function* matchWindows(
  lines: string[],
  matches: (index: number) => boolean,
  context: number,
): Generator<MatchWindow> {
  let window: MatchWindow | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (!matches(i)) continue;
    const start = Math.max(0, i - context);
    const end = Math.min(lines.length - 1, i + context);
    if (window && start <= window.end + 1) {
      window.end = end;
      window.hits.push(i);
    } else {
      if (window) yield window;
      window = { start, end, hits: [i] };
    }
  }
  if (window) yield window;
}
function shortContext(
  lines: string[],
  window: MatchWindow,
  budget: number,
): {
  text: string;
  originalChars: number;
  shownChars: number;
  omittedChars: number;
} {
  const selected = lines.slice(window.start, window.end + 1);
  const originalChars = selected.join("\n").length;
  let shownChars = selected.reduce(
    (sum, line) => sum + Math.min(line.length, 600),
    Math.max(0, selected.length - 1),
  );
  let text = selected
    .map((line) =>
      line.length > 600
        ? `${line.slice(0, 600)} [omitted ${line.length - 600} chars]`
        : line,
    )
    .join("\n");
  if (text.length > budget) {
    const target = lines[window.hits[0]!]!.slice(0, Math.max(0, budget - 80));
    shownChars = target.length;
    text = target;
  }
  const omittedChars = originalChars - shownChars;
  if (omittedChars)
    text += `\n[Context clipped; omitted ${omittedChars} chars; shown ${shownChars}/${originalChars} chars; read ref for original]`;
  return { text, originalChars, shownChars, omittedChars };
}

function validateExclusions(terms: string[]): string[] {
  if (terms.length > 100 || terms.some((t) => !t.trim() || t.length > 2000))
    throw new Error(
      "Exclusions need 1–2000 characters each, at most 100 terms",
    );
  return [...new Set(terms.map((t) => t.toLowerCase()))];
}
function shellQuote(value: string): string {
  return /^[a-zA-Z0-9_./:@=-]+$/.test(value)
    ? value
    : "'" + value.replace(/'/g, "'\"'\"'") + "'";
}
function countTools(tools: string[]): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  for (const tool of tools) counts[tool] = (counts[tool] ?? 0) + 1;
  return counts;
}
function toolReadHint(item: TimelineItem): string {
  return item.toolRead ? `Tools: ${item.toolRead.command}` : "";
}
function toolReadCommand(sid: string, from: number, to: number): string {
  return `sess read ${shellQuote(sid)} --from ${from} --to ${to} --view tools --in tool_calls,tool_results`;
}
