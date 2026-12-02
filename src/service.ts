import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { resolve, isAbsolute } from "node:path";
import type { Config } from "./config.js";
import type {
  Adapter,
  Message,
  Part,
  Source,
  SessionInfo,
  OperationEvidence,
} from "./types.js";
import { sessionId } from "./types.js";
import {
  Store,
  type Filter,
  type RankedSegment,
  type SegmentRow,
} from "./store.js";
import { operationSegments } from "./operations.js";
import { segmentTranscript } from "./segments.js";
import { Vectors } from "./vectors.js";
import { bounded, hash, parseRef, short } from "./util.js";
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
  scope?: { mode: "cwd" | "all"; cwd?: string; not: string[] };
  results?: SearchHit[];
  messages?: TimelineItem[];
  matches?: GrepHit[];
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
  native: Record<string, unknown>;
}
export interface SearchOptions extends Filter {
  signal?: AbortSignal;
  ops?: boolean;
  query: string;
  scope?: "cwd" | "all";
  limit?: number;
  cursor?: string;
  lexicalOnly?: boolean;
  exact?: boolean;
}
export interface ReadOptions {
  tail?: number;
  from?: number;
  view?: "preview" | "raw";
  session?: string;
  ref?: string;
  turn?: number;
  count?: number;
  cursor?: string;
  maxChars?: number;
  branches?: "active" | "all";
  include?: Part[];
  refresh?: boolean;
  role?: Message["role"];
  textOnly?: boolean;
  mergeTools?: boolean;
  skipInjected?: boolean;
}
export interface GrepOptions {
  session: string;
  pattern: string;
  match?: "literal" | "regex";
  ignoreCase?: boolean;
  in?: Part[];
  context?: number;
  limit?: number;
  cursor?: string;
  branches?: "active" | "all";
  maxChars?: number;
  refresh?: boolean;
  role?: Message["role"];
  not?: string[];
}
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
      for (const source of opts.sources ?? ["pi", "codex", "claude"]) {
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
            ...(source === "pi" && !opts.force
              ? {
                  cached: new Map(
                    (
                      this.store.db
                        .prepare("SELECT id FROM sessions WHERE source='pi'")
                        .all() as { id: string }[]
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
    let target = value;
    if (target === "current") {
      const explicit = process.env.SESS_SESSION_ID;
      if (explicit) {
        if (!/^(pi|codex|claude):[^\s]+$/.test(explicit))
          throw new Error("SESS_SESSION_ID must be a full source:session-id");
        target = explicit;
      } else if (process.env.CODEX_THREAD_ID) {
        if (process.env.PI_SESSION_FILE || process.env.PI_SESSION_ID)
          throw new Error(
            "Conflicting current session bindings: CODEX_THREAD_ID and PI_SESSION_FILE/PI_SESSION_ID. Set SESS_SESSION_ID=source:session-id explicitly.",
          );
        if (!/^[^\s:]+$/.test(process.env.CODEX_THREAD_ID))
          throw new Error("CODEX_THREAD_ID must be a native thread ID");
        target = `codex:${process.env.CODEX_THREAD_ID}`;
      } else if (process.env.PI_SESSION_FILE)
        target = resolve(process.env.PI_SESSION_FILE);
      else if (process.env.PI_SESSION_ID)
        target = `pi:${process.env.PI_SESSION_ID}`;
      else
        throw new Error(
          "Current session is not bound. Set SESS_SESSION_ID=source:session-id, use Codex CODEX_THREAD_ID or Pi PI_SESSION_FILE/PI_SESSION_ID, or pass a full session ID / Pi JSONL path; newest-file guessing is disabled.",
        );
    }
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
    if (/^(pi|codex|claude):/.test(target) && !this.store.getInfo(target)) {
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
    const target = /^(r\.|ss1\.)/.test(value)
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
    const resume =
      sourceAvailable === false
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
      native,
    };
    return {
      text: `[${sid}] ${info.title}\ncwd=${info.cwd}\nsource=${info.source} native-id=${info.nativeId}\nlocator=${info.locator}\nsource-file=${sourceFile ?? "not exposed by source"}\nsource-available=${sourceAvailable ?? "unknown"}\ncreated=${new Date(info.createdAt).toISOString()} updated=${new Date(info.updatedAt).toISOString()}\nindexed=${metadata ? new Date(metadata.indexed_at).toISOString() : "unknown"}\n${data.size.messages} msgs / ${data.size.chars} chars\nbranches=${JSON.stringify(data.branches)}\ncapabilities=${JSON.stringify(data.capabilities)}${info.parentSessionId ? `\nparent=${info.parentSessionId}` : ""}${info.activity ? `\nactivity=${info.activity}` : ""}\nresume=${resume?.command ?? "unavailable; source cannot be accessed"}\nnative=${JSON.stringify(native, null, 2)}`,
      session: sid,
      info: data,
      warnings: sourceError
        ? [`Source unavailable; showing indexed metadata: ${sourceError}`]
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
  async search(o: SearchOptions): Promise<Result> {
    o.signal?.throwIfAborted();
    const started = Date.now();
    if (!o.query.trim() || o.query.length > 4000)
      throw new Error("Query must contain 1–4000 characters");
    const parsed = parseSearchQuery(o.query);
    if (!parsed.query)
      throw new Error(
        "Query needs positive search terms in addition to exclusions",
      );
    const query = parsed.query;
    const not = validateExclusions([...(o.not ?? []), ...parsed.not]);
    const limit = bounded(o.limit, 5, 20);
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
      `scope=${scope.mode}${f.cwd ? ` cwd=${f.cwd} (exact)` : " (all projects)"}${o.ops ? " · dialogue+operations" : ""}${not.length ? ` · excluding segments containing ${JSON.stringify(not)}` : ""}`,
    ];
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
          : "No matching sessions in this directory. Use scope=all to search other projects.",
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
  async read(o: ReadOptions): Promise<Result> {
    if (o.tail !== undefined && o.from !== undefined)
      throw new Error("Use tail or from, not both");
    if (
      (o.ref || o.turn !== undefined) &&
      (o.tail !== undefined || o.from !== undefined)
    )
      throw new Error(
        "tail/from apply to timelines, not message refs or turn reads",
      );
    validateRole(o.role);
    const tail = o.tail === undefined ? undefined : bounded(o.tail, 12, 100);
    const from =
      o.from === undefined
        ? undefined
        : bounded(o.from, 1, Number.MAX_SAFE_INTEGER);
    const max = bounded(o.maxChars, o.view === "raw" ? 4000 : 1200, 40_000);
    if (o.view && !["preview", "raw"].includes(o.view))
      throw new Error("View must be preview or raw");
    if (
      !o.ref &&
      o.turn === undefined &&
      o.include?.some((p) => p !== "dialogue")
    )
      throw new Error(
        "Timeline include requires a message: use --turn N --include tool_calls,tool_results or a tool ref",
      );
    const r = o.ref ? this.store.parseReference(o.ref) : undefined;
    const sid = await this.resolveFresh(
      r?.session ?? o.session ?? "",
      o.refresh !== false,
    );
    const info = this.store.getInfo(sid)!;
    const size = this.store.sessionSize(sid);
    const header = `[${sid}] ${short(info.title, 80)}\ncwd=${info.cwd} · ${size.messages} msgs / ${formatChars(size.chars)} chars${info.parentSessionId ? ` · forked-from=${info.parentSessionId}` : ""}\n`;
    if (r?.part && r.part !== "dialogue")
      return this.readRawReference(info, r, o, max, header);
    if (r || o.turn !== undefined) {
      const m = r
        ? this.store.message(sid, r.message)
        : this.store
            .messages(sid, { after: o.turn! - 1, limit: 1, branches: "all" })
            .find((m) => m.seq === o.turn);
      if (!m)
        throw new Error(
          "Message not found; history may have changed or been removed",
        );
      if (o.include?.some((p) => p !== "dialogue"))
        return this.readRaw(info, m, o, max, header);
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
              .join(
                "\n\n",
              )}\nRead a ref with view=raw for original text; turn=${m.seq} view=raw starts at message beginning.`,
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
    const count = tail ?? bounded(o.count, 12, 100);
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
            command: `sess read ${shellQuote(sid)} --turn ${m.seq} --include tool_calls,tool_results`,
            through: m.seq,
          }
        : undefined,
    };
  }
  private *messageRows(
    sid: string,
    after: number,
    o: Pick<ReadOptions, "branches" | "textOnly" | "role" | "skipInjected">,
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
      yield* rows;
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
        pending.endRef = this.store.reference(sid, m.nativeId);
        pending.messageCount++;
        pending.toolCount += m.tools.length;
        for (const tool of m.tools)
          pending.tools[tool] = (pending.tools[tool] ?? 0) + 1;
      }
    }
    if (pending) yield pending;
  }
  private async readRawReference(
    info: SessionInfo,
    r: ReturnType<typeof parseRef>,
    o: ReadOptions,
    max: number,
    header: string,
  ): Promise<Result> {
    let offset = r.offset;
    if (o.cursor) {
      const c = this.store.parseCursor<{
        sid: string;
        mid: string;
        offset: number;
      }>(o.cursor);
      if (
        c.sid !== r.session ||
        c.mid !== r.message ||
        !Number.isSafeInteger(c.offset) ||
        c.offset < 0
      )
        throw new Error("Cursor does not match raw message");
      offset = c.offset;
    }
    for await (const raw of (await this.adapter(info.source)).raw(info, [
      r.part as Part,
    ])) {
      if (raw.nativeId !== r.message) continue;
      if (offset > raw.text.length)
        throw new Error("Raw message changed; repeat the search");
      const text = raw.text.slice(offset, offset + max);
      const next =
        offset + text.length < raw.text.length
          ? this.store.cursor({
              sid: r.session,
              mid: r.message,
              offset: offset + text.length,
            })
          : undefined;
      return {
        session: sessionId(info),
        raw: {
          text,
          messageNumber: raw.seq,
          role: raw.role,
          offset,
          end: offset + text.length,
          totalChars: raw.text.length,
          remainingChars: raw.text.length - offset - text.length,
          part: raw.part,
          ref: o.ref,
        },
        text: `${header}#${raw.seq} ${raw.role} [${raw.part}] [original chars ${offset}-${offset + text.length}/${raw.text.length}]\n${text}${next ? `\n[Raw content continues; ${raw.text.length - offset - text.length} chars remaining]` : ""}`,
        nextCursor: next,
      };
    }
    throw new Error("Raw message no longer available");
  }
  private async readRaw(
    info: SessionInfo,
    m: Message,
    o: ReadOptions,
    max: number,
    header: string,
  ): Promise<Result> {
    const sid = sessionId(info),
      parts = o.include ?? ["dialogue"];
    const signature = hash(JSON.stringify([sid, m.nativeId, parts]));
    const page = o.cursor
      ? this.store.parseCursor<{ sig: string; offset: number }>(o.cursor)
      : { sig: signature, offset: 0 };
    if (
      page.sig !== signature ||
      !Number.isSafeInteger(page.offset) ||
      page.offset < 0
    )
      throw new Error("Cursor does not match raw read");
    let skipped = 0,
      text = "",
      more = false;
    for await (const raw of (await this.adapter(info.source)).raw(
      info,
      parts,
    )) {
      if (raw.seq !== m.seq) continue;
      const chunk = `#${raw.seq} ${raw.role} [${raw.part}]\n${raw.text}\n`;
      if (skipped + chunk.length <= page.offset) {
        skipped += chunk.length;
        continue;
      }
      const piece = chunk.slice(Math.max(0, page.offset - skipped));
      const take = piece.slice(0, max - text.length);
      text += take;
      skipped += chunk.length;
      if (take.length < piece.length) more = true;
    }
    if (page.offset > skipped)
      throw new Error("Read offset exceeds raw message length");
    const next = more
      ? this.store.cursor({ sig: signature, offset: page.offset + text.length })
      : undefined;
    return {
      session: sid,
      raw: {
        text,
        messageNumber: m.seq,
        offset: page.offset,
        end: page.offset + text.length,
        totalChars: skipped,
        remainingChars: Math.max(0, skipped - page.offset - text.length),
        part: parts.join(","),
      },
      text: `${header}${text}${next ? `\n[Raw content continues; ${skipped - page.offset - text.length} chars remaining]` : ""}`,
      nextCursor: next,
    };
  }
  async grep(o: GrepOptions): Promise<Result> {
    if (!o.pattern || o.pattern.length > 2000)
      throw new Error("Pattern must contain 1–2000 characters");
    validateRole(o.role);
    const not = validateExclusions(o.not ?? []);
    const sid = await this.resolveFresh(o.session, o.refresh !== false);
    const info = this.store.getInfo(sid)!;
    const parts = o.in ?? ["dialogue"];
    const max = bounded(o.maxChars, 8000, 40_000),
      limit = bounded(o.limit, 12, 100);
    const context = o.context ?? 1;
    if (!Number.isSafeInteger(context) || context < 0 || context > 10)
      throw new Error("Context must be 0–10 lines");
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
      text: `[${sid}]\n${out.join("\n\n")}`,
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

function validateRole(role?: string): void {
  if (role && !["user", "assistant", "tool"].includes(role))
    throw new Error("Role: user,assistant,tool");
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
  return item.toolRead
    ? `Tools: ${item.toolRead.command}${item.toolRead.through > item.firstSeq ? `\nRepeat --turn for messages through #${item.toolRead.through}.` : ""}`
    : "";
}
