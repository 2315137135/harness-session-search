import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  Message,
  Segment,
  SessionInfo,
  Source,
  Transcript,
} from "./types.js";
import { sessionId } from "./types.js";
import { PROJECTION_VERSION } from "./segments.js";
import { OPERATIONS_VERSION } from "./operations.js";
import { hash, parseRef, ref, type Ref } from "./util.js";

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const match of text
    .toLowerCase()
    .matchAll(
      /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[a-z0-9_./-]+/g,
    )) {
    const run = match[0];
    if (/[\u3040-\u9fff\uf900-\ufaff]/.test(run[0])) {
      for (let i = 0; i < run.length; i++) {
        out.push(run[i]);
        if (i + 1 < run.length) out.push(run.slice(i, i + 2));
      }
    } else {
      for (const part of [
        run,
        ...(run.length >= 4 ? run.split(/[./_-]+/) : []),
      ])
        if (part.length >= 2) out.push(part);
    }
  }
  return out;
}
const INDEX_VERSION = `${PROJECTION_VERSION}+${OPERATIONS_VERSION}`;
const term = (t: string): string => `t${Buffer.from(t).toString("hex")}`;
const AGENT_FILTER =
  "s.id IN (SELECT session_id FROM session_agents WHERE agent=?)";
export interface Filter {
  agent?: string;
  kind?: "dialogue" | "operations";
  sources?: Source[];
  cwd?: string;
  branches?: "active" | "all";
  before?: number;
  after?: number;
  exclude?: string[];
  not?: string[];
}
export interface SegmentRow extends Segment {
  info: SessionInfo;
  rowid: number;
  tokenCount: number;
}
export interface RankedSegment {
  segment: SegmentRow;
  score: number;
}
export interface ListedSession extends SessionInfo {
  indexedAt: number | null;
  size: { messages: number; chars: number };
}
export interface ListPosition {
  updatedAt: number;
  id: string;
}

export class Store {
  readonly db: DatabaseSync;
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "sessions.sqlite"));
    this.db.function("sess_contains", { deterministic: true }, (text, term) =>
      String(text).toLowerCase().includes(String(term).toLowerCase()) ? 1 : 0,
    );
    this.db.function("sess_has_text", { deterministic: true }, (text) =>
      String(text).trim().length > 0 ? 1 : 0,
    );
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL);
      INSERT INTO schema_version SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM schema_version);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, source TEXT NOT NULL, native_id TEXT NOT NULL,
        title TEXT NOT NULL, cwd TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL,
        locator TEXT NOT NULL, stamp TEXT NOT NULL, projection TEXT NOT NULL, capabilities TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_source_cwd ON sessions(source,cwd);
      CREATE INDEX IF NOT EXISTS sessions_updated_id ON sessions(updated_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS sessions_cwd_updated_id ON sessions(cwd,updated_at DESC,id DESC);
      CREATE TABLE IF NOT EXISTS session_agents(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        agent TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS session_agents_by_agent ON session_agents(agent,session_id);
      CREATE TABLE IF NOT EXISTS session_metadata(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        native TEXT NOT NULL, indexed_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS session_relations(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        parent_id TEXT, activity TEXT, message_count INTEGER NOT NULL, text_chars INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS session_relations_parent ON session_relations(parent_id);
      CREATE TABLE IF NOT EXISTS read_refs(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        target TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS read_refs_session ON read_refs(session_id);
      CREATE TABLE IF NOT EXISTS navigation_cursors(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        native_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, ts REAL NOT NULL,
        final INTEGER NOT NULL, injected INTEGER NOT NULL, active INTEGER NOT NULL, branch TEXT NOT NULL,
        tools TEXT NOT NULL, locator TEXT NOT NULL, PRIMARY KEY(session_id,native_id));
      CREATE INDEX IF NOT EXISTS messages_seq ON messages(session_id,seq);
      CREATE TABLE IF NOT EXISTS segments(rowid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL,
        text TEXT NOT NULL, hash TEXT NOT NULL, first_seq INTEGER NOT NULL,last_seq INTEGER NOT NULL,
        start_at REAL NOT NULL,end_at REAL NOT NULL,active INTEGER NOT NULL,branch TEXT NOT NULL,
        refs TEXT NOT NULL,token_count INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS segments_session ON segments(session_id,ordinal);
      CREATE INDEX IF NOT EXISTS segments_hash ON segments(hash);
      CREATE VIRTUAL TABLE IF NOT EXISTS segment_fts USING fts5(tokens);
      CREATE VIRTUAL TABLE IF NOT EXISTS segment_vocab USING fts5vocab(segment_fts,'row');
      CREATE VIRTUAL TABLE IF NOT EXISTS operation_fts USING fts5(tokens);
      CREATE VIRTUAL TABLE IF NOT EXISTS operation_vocab USING fts5vocab(operation_fts,'row');
      CREATE TABLE IF NOT EXISTS vector_cache(model TEXT NOT NULL, hash TEXT NOT NULL, dim INTEGER NOT NULL,
        vector BLOB NOT NULL, PRIMARY KEY(model,hash));
      CREATE TABLE IF NOT EXISTS vector_queue(segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
        model TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(segment_id,model));
      CREATE TABLE IF NOT EXISTS vector_ready(segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
        model TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(segment_id,model));
    `);
    const hasKind = () =>
      this.db
        .prepare("PRAGMA table_info(segments)")
        .all()
        .some((column) => column.name === "kind");
    if (!hasKind()) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (!hasKind())
          this.db.exec(
            "ALTER TABLE segments ADD COLUMN kind TEXT NOT NULL DEFAULT 'dialogue'; ALTER TABLE segments ADD COLUMN evidence TEXT NOT NULL DEFAULT '[]'; CREATE INDEX segments_kind ON segments(kind)",
          );
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    // Hash lookups must stay selective even before SQLite has planner statistics.
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS segments_hash_kind_active_session ON segments(hash,kind,active,session_id)",
    );
    const missingRelations = this.db
      .prepare(
        "SELECT 1 FROM sessions s LEFT JOIN session_relations r ON r.session_id=s.id WHERE r.session_id IS NULL LIMIT 1",
      )
      .get();
    if (missingRelations)
      this.db
        .exec(`INSERT OR IGNORE INTO session_relations(session_id,message_count,text_chars)
      SELECT session_id,count(*),coalesce(sum(length(text)),0) FROM messages WHERE session_id NOT IN (SELECT session_id FROM session_relations) GROUP BY session_id;`);
    const v = this.db.prepare("SELECT version FROM schema_version").get() as {
      version: number;
    };
    if (v.version !== 1)
      throw new Error(`Unsupported database schema ${v.version}`);
  }
  close(): void {
    this.db.close();
  }
  getInfo(id: string): SessionInfo | undefined {
    const r = this.db
      .prepare(
        "SELECT s.*,a.agent,r.parent_id,r.activity,n.native FROM sessions s LEFT JOIN session_agents a ON a.session_id=s.id LEFT JOIN session_relations r ON r.session_id=s.id LEFT JOIN session_metadata n ON n.session_id=s.id WHERE s.id=?",
      )
      .get(id);
    return r ? infoFrom(r) : undefined;
  }
  agents() {
    return this.db
      .prepare(
        `WITH ranked AS (
        SELECT a.agent AS name,s.title,s.updated_at AS updatedAt,
          count(*) OVER (PARTITION BY a.agent) AS sessions,
          row_number() OVER (PARTITION BY a.agent ORDER BY s.updated_at DESC,s.id DESC) AS rank
        FROM session_agents a JOIN sessions s ON s.id=a.session_id
      ) SELECT name,title,updatedAt,sessions FROM ranked WHERE rank=1 ORDER BY updatedAt DESC,name`,
      )
      .all() as {
      name: string;
      title: string;
      updatedAt: number;
      sessions: number;
    }[];
  }
  recent(
    f: Pick<
      Filter,
      "agent" | "sources" | "cwd" | "before" | "after" | "exclude"
    >,
    limit = 60,
    position?: ListPosition,
  ): ListedSession[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (f.agent !== undefined) {
      where.push(AGENT_FILTER);
      args.push(f.agent);
    }
    if (f.cwd !== undefined) {
      where.push("s.cwd=?");
      args.push(f.cwd);
    }
    if (f.sources?.length) {
      where.push(`s.source IN (${f.sources.map(() => "?").join(",")})`);
      args.push(...f.sources);
    }
    if (f.after !== undefined) {
      where.push("s.updated_at>=?");
      args.push(f.after);
    }
    if (f.before !== undefined) {
      where.push("s.updated_at<=?");
      args.push(f.before);
    }
    if (f.exclude?.length) {
      where.push(`s.id NOT IN (${f.exclude.map(() => "?").join(",")})`);
      args.push(...f.exclude);
    }
    if (position) {
      where.push("(s.updated_at<? OR (s.updated_at=? AND s.id<?))");
      args.push(position.updatedAt, position.updatedAt, position.id);
    }
    return this.db
      .prepare(
        `SELECT s.*,a.agent,r.parent_id,r.activity,r.message_count,r.text_chars,n.indexed_at
         FROM sessions s LEFT JOIN session_agents a ON a.session_id=s.id LEFT JOIN session_relations r ON r.session_id=s.id
         LEFT JOIN session_metadata n ON n.session_id=s.id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY s.updated_at DESC,s.id DESC LIMIT ?`,
      )
      .all(...args, Math.max(1, Math.min(100, limit)))
      .map((r) => ({
        ...infoFrom(r),
        indexedAt: r.indexed_at == null ? null : Number(r.indexed_at),
        size: {
          messages: Number(r.message_count ?? 0),
          chars: Number(r.text_chars ?? 0),
        },
      }));
  }
  *scanSessions(
    f: Pick<Filter, "agent" | "sources" | "cwd" | "exclude">,
  ): Generator<SessionInfo> {
    const where: string[] = [];
    const args: string[] = [];
    if (f.agent !== undefined) {
      where.push(AGENT_FILTER);
      args.push(f.agent);
    }
    if (f.cwd !== undefined) {
      where.push("cwd=?");
      args.push(f.cwd);
    }
    if (f.sources?.length) {
      where.push(`source IN (${f.sources.map(() => "?").join(",")})`);
      args.push(...f.sources);
    }
    if (f.exclude?.length) {
      where.push(`id NOT IN (${f.exclude.map(() => "?").join(",")})`);
      args.push(...f.exclude);
    }
    for (const row of this.db
      .prepare(
        `SELECT id FROM sessions s ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC,id`,
      )
      .all(...args))
      yield this.getInfo(row.id as string)!;
  }
  resolve(value: string): string {
    if (!value.trim())
      throw new Error("Provide a session ID or a ref returned by search");
    if (value === "current")
      throw new Error(
        "Current session is not bound; pass an explicit source:session-id",
      );
    if (this.getInfo(value)) return value;
    const rows = this.db
      .prepare(
        "SELECT id FROM sessions WHERE instr(id,?)>0 OR instr(title,?)>0 LIMIT 3",
      )
      .all(value, value) as { id: string }[];
    if (rows.length !== 1)
      throw new Error(
        rows.length
          ? `Ambiguous session: ${rows.map((r) => r.id).join(", ")}`
          : `Session not indexed: ${value}`,
      );
    return rows[0].id;
  }
  reference(
    session: string,
    message: string,
    offset = 0,
    part?: string,
  ): string {
    const target = ref(session, message, offset, part);
    const id = `r.${Buffer.from(hash(target).slice(0, 24), "hex").toString("base64url")}`;
    const lookup = this.db.prepare("SELECT target FROM read_refs WHERE id=?");
    let stored = lookup.get(id) as { target: string } | undefined;
    if (!stored) {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO read_refs(id,session_id,target) VALUES(?,?,?)",
        )
        .run(id, session, target);
      stored = lookup.get(id) as { target: string };
    }
    if (stored.target !== target)
      throw new Error("Reference hash collision; no ambiguous ref was issued");
    return id;
  }
  parseReference(value: string): Ref {
    const row = this.db
      .prepare("SELECT target FROM read_refs WHERE id=?")
      .get(value) as { target: string } | undefined;
    if (!row)
      throw new Error(
        "Reference not found in this index; search again or use the original data directory",
      );
    return parseRef(row.target);
  }
  cursor(value: unknown): string {
    const payload = JSON.stringify(value);
    const id = `c.${Buffer.from(hash(payload).slice(0, 24), "hex").toString("base64url")}`;
    this.db
      .prepare("INSERT OR IGNORE INTO navigation_cursors VALUES(?,?)")
      .run(id, payload);
    const stored = this.db
      .prepare("SELECT payload FROM navigation_cursors WHERE id=?")
      .get(id) as { payload: string };
    if (stored.payload !== payload)
      throw new Error("Cursor hash collision; no ambiguous cursor was issued");
    return id;
  }
  parseCursor<T>(value: string): T {
    const row = this.db
      .prepare("SELECT payload FROM navigation_cursors WHERE id=?")
      .get(value) as { payload: string } | undefined;
    if (!row)
      throw new Error(
        "Cursor not found in this index; repeat the request without cursor or use the original data directory",
      );
    return JSON.parse(row.payload);
  }
  unchanged(info: SessionInfo, fromListing = false): boolean {
    const prior = this.getInfo(sessionId(info));

    const r = this.db
      .prepare("SELECT stamp,projection FROM sessions WHERE id=?")
      .get(sessionId(info)) as any;
    if (r?.projection !== INDEX_VERSION) return false;
    // Codex list and detail endpoints may report different clocks. Only listing time controls imports.
    if (info.source === "codex")
      return fromListing
        ? Number(r.stamp) === info.updatedAt
        : prior?.updatedAt === info.updatedAt;
    return (
      r?.stamp === info.stamp &&
      r?.projection === INDEX_VERSION &&
      prior?.parentSessionId === info.parentSessionId &&
      prior?.activity === info.activity &&
      prior?.agent === info.agent &&
      JSON.stringify(prior?.native ?? {}) === JSON.stringify(info.native ?? {})
    );
  }
  put(
    t: Transcript,
    segments: Segment[],
    model: string,
    listedAt?: number,
  ): void {
    const sid = sessionId(t.info);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const i = t.info;
      const priorInfo = this.getInfo(sid);
      this.db
        .prepare(
          `INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,cwd=excluded.cwd,updated_at=excluded.updated_at,locator=excluded.locator,
        stamp=excluded.stamp,projection=excluded.projection,capabilities=excluded.capabilities`,
        )
        .run(
          sid,
          i.source,
          i.nativeId,
          i.title,
          i.cwd,
          i.createdAt,
          i.updatedAt,
          i.locator,
          i.source === "codex"
            ? String(
                listedAt ?? (priorInfo ? Number(priorInfo.stamp) : i.updatedAt),
              )
            : i.stamp,
          INDEX_VERSION,
          JSON.stringify(t.capabilities),
        );
      if (i.agent) {
        this.db
          .prepare(
            "INSERT INTO session_agents(session_id,agent) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET agent=excluded.agent",
          )
          .run(sid, i.agent);
      } else if (priorInfo?.agent) {
        this.db
          .prepare("DELETE FROM session_agents WHERE session_id=?")
          .run(sid);
      }
      const dialogue = t.messages.filter((m) => m.role !== "tool");
      this.db
        .prepare(
          `INSERT INTO session_metadata VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET native=excluded.native,indexed_at=excluded.indexed_at`,
        )
        .run(sid, JSON.stringify(i.native ?? {}), Date.now());
      this.db
        .prepare(
          `INSERT INTO session_relations VALUES(?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
        parent_id=excluded.parent_id,activity=excluded.activity,message_count=excluded.message_count,text_chars=excluded.text_chars`,
        )
        .run(
          sid,
          i.parentSessionId ?? null,
          i.activity ?? null,
          dialogue.length,
          dialogue.reduce((n, m) => n + m.text.length, 0),
        );
      this.db.prepare("DELETE FROM messages WHERE session_id=?").run(sid);
      const ins = this.db.prepare(
        "INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      );
      for (const m of t.messages)
        if (m.role !== "tool")
          ins.run(
            sid,
            m.nativeId,
            m.seq,
            m.role,
            m.text,
            m.ts,
            +m.final,
            +m.injected,
            +m.active,
            m.branch,
            JSON.stringify(m.tools),
            m.locator,
          );
      const wanted = new Set(segments.map((s) => s.id));
      for (const old of this.db
        .prepare("SELECT rowid,id,kind FROM segments WHERE session_id=?")
        .all(sid) as any[]) {
        if (!wanted.has(old.id)) {
          this.db
            .prepare(
              `DELETE FROM ${old.kind === "operations" ? "operation_fts" : "segment_fts"} WHERE rowid=?`,
            )
            .run(old.rowid);
          this.db.prepare("DELETE FROM segments WHERE id=?").run(old.id);
        }
      }
      const upsert = this.db
        .prepare(`INSERT INTO segments(id,session_id,ordinal,text,hash,first_seq,last_seq,start_at,end_at,active,branch,refs,token_count,kind,evidence)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ordinal=excluded.ordinal,text=excluded.text,
        hash=excluded.hash,first_seq=excluded.first_seq,last_seq=excluded.last_seq,start_at=excluded.start_at,
        end_at=excluded.end_at,active=excluded.active,branch=excluded.branch,refs=excluded.refs,token_count=excluded.token_count,kind=excluded.kind,evidence=excluded.evidence`);
      for (const s of segments) {
        const old = this.db
          .prepare(
            "SELECT rowid,hash,active,start_at,end_at,kind FROM segments WHERE id=?",
          )
          .get(s.id) as any;
        const tokens = tokenize(s.text);
        upsert.run(
          s.id,
          sid,
          s.ordinal,
          s.text,
          s.hash,
          s.firstSeq,
          s.lastSeq,
          s.startAt,
          s.endAt,
          +s.active,
          s.branch,
          JSON.stringify(s.refs),
          tokens.length,
          s.kind ?? "dialogue",
          JSON.stringify(s.evidence ?? []),
        );
        const rowid = (
          this.db
            .prepare("SELECT rowid FROM segments WHERE id=?")
            .get(s.id) as any
        ).rowid;
        if (!old || old.hash !== s.hash) {
          const fts = s.kind === "operations" ? "operation_fts" : "segment_fts";
          this.db.prepare(`DELETE FROM ${fts} WHERE rowid=?`).run(rowid);
          this.db
            .prepare(`INSERT INTO ${fts}(rowid,tokens) VALUES(?,?)`)
            .run(rowid, tokens.map(term).join(" "));
        }
        if (
          old &&
          (old.active !== +s.active ||
            old.start_at !== s.startAt ||
            old.end_at !== s.endAt ||
            priorInfo?.cwd !== i.cwd)
        ) {
          this.db
            .prepare("DELETE FROM vector_ready WHERE segment_id=?")
            .run(s.id);
        }
        if (model) this.enqueue(s, model);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  removeSession(sid: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "DELETE FROM segment_fts WHERE rowid IN (SELECT rowid FROM segments WHERE session_id=?)",
        )
        .run(sid);
      this.db
        .prepare(
          "DELETE FROM operation_fts WHERE rowid IN (SELECT rowid FROM segments WHERE session_id=?)",
        )
        .run(sid);
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(sid);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  enqueue(s: Pick<Segment, "id" | "hash">, model: string): void {
    const ready = this.db
      .prepare("SELECT hash FROM vector_ready WHERE segment_id=? AND model=?")
      .get(s.id, model) as any;
    if (ready?.hash !== s.hash)
      this.db
        .prepare("INSERT OR REPLACE INTO vector_queue VALUES(?,?,?)")
        .run(s.id, model, s.hash);
  }
  enqueueMissing(model: string): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO vector_queue SELECT s.id,?,s.hash FROM segments s
      LEFT JOIN vector_ready v ON v.segment_id=s.id AND v.model=? WHERE v.hash IS NULL OR v.hash!=s.hash`,
      )
      .run(model, model);
  }
  message(sid: string, mid: string): Message | undefined {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE session_id=? AND native_id=?")
      .get(sid, mid);
    return row ? messageFrom(row) : undefined;
  }
  messages(
    sid: string,
    filter: {
      after?: number;
      limit?: number;
      branches?: "active" | "all";
      textOnly?: boolean;
      skipInjected?: boolean;
      role?: Message["role"];
    } = {},
  ): Message[] {
    return this.db
      .prepare(
        `SELECT * FROM messages WHERE session_id=? AND seq>? ${filter.branches === "all" ? "" : "AND active=1"} ${filter.textOnly ? "AND sess_has_text(text)=1 AND injected=0" : ""} ${filter.skipInjected ? "AND injected=0" : ""} ${filter.role ? "AND role=? AND injected=0" : ""} ORDER BY seq LIMIT ?`,
      )
      .all(
        sid,
        filter.after ?? 0,
        ...(filter.role ? [filter.role] : []),
        filter.limit ?? 40,
      )
      .map(messageFrom);
  }
  segment(id: string, f: Filter = {}): SegmentRow | undefined {
    const { sql, params } = where(f);
    const r = this.db
      .prepare(`${SELECT} WHERE g.id=? ${sql}`)
      .get(id, ...params);
    return r ? segmentFrom(r) : undefined;
  }
  equivalentSegments(
    contentHash: string,
    filter: Filter,
  ): { rows: SegmentRow[]; total: number } {
    const { sql, params } = where(filter);
    const total = (
      this.db
        .prepare(
          `SELECT count(DISTINCT g.session_id) total FROM segments g JOIN sessions s ON s.id=g.session_id WHERE g.hash=? ${sql}`,
        )
        .get(contentHash, ...params) as { total: number }
    ).total;
    const rows = this.db
      .prepare(
        `WITH matching AS (
      SELECT g.id,row_number() OVER(PARTITION BY g.session_id ORDER BY g.active DESC,g.ordinal,g.id) occurrence
      FROM segments g JOIN sessions s ON s.id=g.session_id WHERE g.hash=? ${sql}
    ) ${SELECT} JOIN matching m ON m.id=g.id WHERE m.occurrence=1
      ORDER BY CASE WHEN r.activity='active' THEN 1 ELSE 0 END DESC,s.updated_at DESC,s.created_at DESC,g.active DESC,g.session_id,g.ordinal LIMIT 4`,
      )
      .all(contentHash, ...params)
      .map(segmentFrom);
    return { rows, total };
  }
  sessionSize(sid: string): { messages: number; chars: number } {
    const row = this.db
      .prepare(
        "SELECT message_count messages,text_chars chars FROM session_relations WHERE session_id=?",
      )
      .get(sid) as { messages: number; chars: number } | undefined;
    return { messages: row?.messages ?? 0, chars: row?.chars ?? 0 };
  }
  lexical(query: string, filter: Filter, limit = 200): RankedSegment[] {
    const ts = [...new Set(tokenize(query))].slice(0, 256);
    if (!ts.length) return [];
    const operations = filter.kind === "operations";
    const fts = operations ? "operation_fts" : "segment_fts";
    const stats = this.db
      .prepare(
        "SELECT count(*) n,avg(token_count) avg FROM segments WHERE kind=?",
      )
      .get(filter.kind ?? "dialogue") as any;
    const dfs = new Map<string, number>();
    const vocab = this.db.prepare(
      `SELECT doc FROM ${operations ? "operation_vocab" : "segment_vocab"} WHERE term=?`,
    );
    let evidence = 0;
    for (const t of ts) {
      const doc = (vocab.get(term(t)) as any)?.doc;
      if (!doc) continue;
      const idf = Math.log(1 + (stats.n - doc + 0.5) / (doc + 0.5));
      dfs.set(t, idf);
      if (t.length >= 2) evidence += idf;
    }
    if (!dfs.size) return [];
    const { sql, params } = where(filter);
    const candidates = new Map<string, SegmentRow>();
    let offset = 0;
    while (candidates.size < 2000) {
      const rows = this.db
        .prepare(
          `WITH candidates AS MATERIALIZED (
          SELECT g.id,bm25(${fts}) score FROM segments g JOIN sessions s ON s.id=g.session_id
          JOIN ${fts} ON ${fts}.rowid=g.rowid WHERE ${fts} MATCH ? ${sql}
          ORDER BY score,g.id LIMIT 2000 OFFSET ?
        ) ${SELECT} JOIN candidates c ON c.id=g.id ORDER BY c.score,g.id`,
        )
        .all(
          [...dfs.keys()].map((t) => `"${term(t)}"`).join(" OR "),
          ...params,
          offset,
        );
      for (const row of rows) {
        const s = segmentFrom(row);
        const key = operations ? s.id : s.hash;
        if (!candidates.has(key)) candidates.set(key, s);
        if (candidates.size >= 2000) break;
      }
      if (rows.length < 2000) break;
      offset += rows.length;
    }
    const out: RankedSegment[] = [];
    for (const s of candidates.values()) {
      if (evidence) {
        const text = s.text.toLowerCase();
        let possible = 0;
        for (const [t, idf] of dfs)
          if (t.length >= 2 && text.includes(t)) possible += idf;
        // A substring match is an upper bound on token coverage, including ASCII word boundaries.
        if (possible / evidence + Number.EPSILON * dfs.size < 0.4) continue;
      }
      const counts = new Map<string, number>();
      for (const t of tokenize(s.text))
        if (dfs.has(t)) counts.set(t, (counts.get(t) ?? 0) + 1);
      let score = 0,
        matched = 0;
      for (const [t, freq] of counts) {
        const idf = dfs.get(t)!;
        score +=
          (idf * (freq * 2.2)) /
          (freq + 1.2 * (0.25 + (0.75 * s.tokenCount) / (stats.avg || 1)));
        if (t.length >= 2) matched += idf;
      }
      if (!evidence || matched / evidence >= 0.4)
        out.push({ segment: s, score });
    }
    out.sort((a, b) => b.score - a.score);
    const floor = (out[0]?.score ?? 0) * 0.3;
    const distinct = new Set<string>();
    return out
      .filter((r) => {
        const key = operations ? r.segment.id : r.segment.hash;
        if (r.score < floor || distinct.has(key)) return false;
        distinct.add(key);
        return true;
      })
      .slice(0, limit);
  }
  stats(): Record<string, unknown> {
    return {
      sources: this.db
        .prepare(
          "SELECT source,count(*) sessions FROM sessions GROUP BY source",
        )
        .all(),
      messages: (
        this.db.prepare("SELECT count(*) n FROM messages").get() as any
      ).n,
      segments: (
        this.db.prepare("SELECT count(*) n FROM segments").get() as any
      ).n,
      pending: this.db
        .prepare(
          "SELECT model,count(*) segments FROM vector_queue GROUP BY model",
        )
        .all(),
      ready: this.db
        .prepare(
          "SELECT v.model,count(*) segments,(SELECT count(*) FROM segments)-count(*) missing FROM vector_ready v JOIN segments g ON g.id=v.segment_id AND g.hash=v.hash GROUP BY v.model",
        )
        .all(),
    };
  }
}

const SELECT = `SELECT g.*,a.agent,s.source,s.native_id,s.title,s.cwd,s.created_at,s.updated_at,s.locator,s.stamp,r.parent_id,r.activity FROM segments g JOIN sessions s ON s.id=g.session_id LEFT JOIN session_agents a ON a.session_id=s.id LEFT JOIN session_relations r ON r.session_id=s.id`;
export function where(f: Filter): { sql: string; params: (string | number)[] } {
  const clauses: string[] = ["g.kind=?"];
  const params: (string | number)[] = [f.kind ?? "dialogue"];
  if (f.agent !== undefined) {
    clauses.push(AGENT_FILTER);
    params.push(f.agent);
  }
  if (f.sources?.length) {
    clauses.push(`s.source IN (${f.sources.map(() => "?").join(",")})`);
    params.push(...f.sources);
  }
  if (f.cwd !== undefined) {
    clauses.push("s.cwd=?");
    params.push(f.cwd);
  }
  if (f.branches !== "all") clauses.push("g.active=1");
  if (f.after !== undefined) {
    clauses.push("g.end_at>=?");
    params.push(f.after);
  }
  if (f.before !== undefined) {
    clauses.push("g.start_at<=?");
    params.push(f.before);
  }
  if (f.exclude?.length) {
    clauses.push(`g.session_id NOT IN (${f.exclude.map(() => "?").join(",")})`);
    params.push(...f.exclude);
  }
  for (const term of f.not ?? []) {
    clauses.push("sess_contains(g.text,?)=0");
    params.push(term);
  }
  return { sql: clauses.length ? `AND ${clauses.join(" AND ")}` : "", params };
}
function infoFrom(r: any): SessionInfo {
  return {
    source: r.source,
    nativeId: r.native_id,
    agent: r.agent ?? undefined,
    title: r.title,
    cwd: r.cwd,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    locator: r.locator,
    parentSessionId: r.parent_id ?? undefined,
    activity: r.activity ?? undefined,
    stamp: r.stamp,
    native: r.native ? JSON.parse(r.native) : undefined,
  };
}
function messageFrom(r: any): Message {
  return {
    nativeId: r.native_id,
    seq: r.seq,
    role: r.role,
    text: r.text,
    ts: r.ts,
    final: !!r.final,
    injected: !!r.injected,
    active: !!r.active,
    branch: r.branch,
    tools: JSON.parse(r.tools),
    locator: r.locator,
  };
}
function segmentFrom(r: any): SegmentRow {
  return {
    id: r.id,
    rowid: r.rowid,
    sessionId: r.session_id,
    ordinal: r.ordinal,
    text: r.text,
    hash: r.hash,
    firstSeq: r.first_seq,
    lastSeq: r.last_seq,
    startAt: r.start_at,
    endAt: r.end_at,
    active: !!r.active,
    branch: r.branch,
    refs: JSON.parse(r.refs),
    kind: r.kind,
    evidence: JSON.parse(r.evidence),
    tokenCount: r.token_count,
    info: infoFrom(r),
  };
}
