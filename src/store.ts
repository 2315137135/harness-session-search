import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Message, Segment, SessionInfo, Source, Transcript } from "./types.js";
import { sessionId } from "./types.js";
import { PROJECTION_VERSION } from "./segments.js";
import { OPERATIONS_VERSION } from "./operations.js";
import { hash, parseRef, ref, type Ref } from "./util.js";

const SCHEMA_USER_VERSION = 2;
const INDEX_VERSION = `${PROJECTION_VERSION}+${OPERATIONS_VERSION}`;
const term = (t: string): string => `t${Buffer.from(t).toString("hex")}`;
const AGENT_FILTER = "s.id IN (SELECT session_id FROM session_agents WHERE agent=?)";
const SESSION_SELECT =
  "SELECT s.*,a.agent,r.parent_id,r.activity,n.native FROM sessions s LEFT JOIN session_agents a ON a.session_id=s.id LEFT JOIN session_relations r ON r.session_id=s.id LEFT JOIN session_metadata n ON n.session_id=s.id";
const SEGMENT_SELECT =
  "SELECT g.*,a.agent,s.source,s.native_id,s.title,s.cwd,s.created_at,s.updated_at,s.locator,s.stamp,r.parent_id,r.activity FROM segments g JOIN sessions s ON s.id=g.session_id LEFT JOIN session_agents a ON a.session_id=s.id LEFT JOIN session_relations r ON r.session_id=s.id";
export const HAS_TEXT_SQL = "trim(text, char(9,10,13,32)) != ''";

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const match of text
    .toLowerCase()
    .matchAll(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[a-z0-9_./-]+/g)) {
    const run = match[0];
    if (/[\u3040-\u9fff\uf900-\ufaff]/.test(run[0]!)) {
      for (let i = 0; i < run.length; i++) {
        out.push(run[i]!);
        if (i + 1 < run.length) out.push(run.slice(i, i + 2));
      }
    } else {
      for (const part of [run, ...(run.length >= 4 ? run.split(/[./_-]+/) : [])])
        if (part.length >= 2) out.push(part);
    }
  }
  return out;
}

const isWordChar = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 46 || c === 47 || c === 45;
const isAlnum = (c: number) => (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
const isCjkTerm = (t: string) => {
  const c = t.charCodeAt(0);
  return (c >= 0x3040 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff);
};

function countTermFreq(lower: string, t: string): number {
  let count = 0;
  let idx = lower.indexOf(t);
  if (isCjkTerm(t)) {
    while (idx !== -1) {
      count++;
      idx = lower.indexOf(t, idx + 1);
    }
    return count;
  }
  const hasSep = /[./_-]/.test(t);
  const len = t.length;
  while (idx !== -1) {
    const end = idx + len;
    const leftWord = idx > 0 && isWordChar(lower.charCodeAt(idx - 1));
    const rightWord = end < lower.length && isWordChar(lower.charCodeAt(end));
    if (!leftWord && !rightWord) {
      count += len >= 4 && !hasSep ? 2 : 1;
    } else if (!hasSep) {
      const leftAlnum = idx > 0 && isAlnum(lower.charCodeAt(idx - 1));
      const rightAlnum = end < lower.length && isAlnum(lower.charCodeAt(end));
      if (!leftAlnum && !rightAlnum) {
        let start = idx;
        while (start > 0 && isWordChar(lower.charCodeAt(start - 1))) start--;
        let finish = end;
        while (finish < lower.length && isWordChar(lower.charCodeAt(finish))) finish++;
        if (finish - start >= 4) count++;
      }
    }
    idx = lower.indexOf(t, idx + 1);
  }
  return count;
}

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
export interface SegmentRow extends Segment { info: SessionInfo; rowid: number; tokenCount: number }
export interface RankedSegment { segment: SegmentRow; score: number }
export interface ListedSession extends SessionInfo { indexedAt: number | null; size: { messages: number; chars: number } }
export interface ListPosition { updatedAt: number; id: string }

function sessionClauses(
  f: Pick<Filter, "agent" | "sources" | "cwd" | "exclude">,
  idExpr = "s.id",
): { clauses: string[]; params: (string | number)[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (f.agent !== undefined) { clauses.push(AGENT_FILTER); params.push(f.agent); }
  if (f.sources?.length) { clauses.push(`s.source IN (${f.sources.map(() => "?").join(",")})`); params.push(...f.sources); }
  if (f.cwd !== undefined) { clauses.push("s.cwd=?"); params.push(f.cwd); }
  if (f.exclude?.length) { clauses.push(`${idExpr} NOT IN (${f.exclude.map(() => "?").join(",")})`); params.push(...f.exclude); }
  return { clauses, params };
}

export class Store {
  readonly db: DatabaseSync;
  private stmtGetInfo: StatementSync;
  private stmtMessage: StatementSync;
  private stmtRefGet: StatementSync;
  private stmtRefIns: StatementSync;
  private stmtCursorGet: StatementSync;
  private stmtCursorIns: StatementSync;
  private stmtUnchanged: StatementSync;
  private stmtSessionSize: StatementSync;
  private stmtInactiveMsgs: StatementSync;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "sessions.sqlite"));
    this.db.function("sess_contains", { deterministic: true }, (text, needle) =>
      String(text).toLowerCase().includes(String(needle).toLowerCase()) ? 1 : 0,
    );
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    const { user_version: uv } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    const upToDate =
      uv === SCHEMA_USER_VERSION &&
      (
        this.db
          .prepare(
            "SELECT count(*) n FROM sqlite_master WHERE (type='table' AND name='session_relations') OR (type='index' AND name='segments_hash_kind_active_session')",
          )
          .get() as { n: number }
      ).n === 2 &&
      this.hasKindColumn();
    if (!upToDate) this.initSchema();
    this.stmtGetInfo = this.db.prepare(`${SESSION_SELECT} WHERE s.id=?`);
    this.stmtMessage = this.db.prepare("SELECT * FROM messages WHERE session_id=? AND native_id=?");
    this.stmtRefGet = this.db.prepare("SELECT target FROM read_refs WHERE id=?");
    this.stmtRefIns = this.db.prepare("INSERT OR IGNORE INTO read_refs(id,session_id,target) VALUES(?,?,?)");
    this.stmtCursorGet = this.db.prepare("SELECT payload FROM navigation_cursors WHERE id=?");
    this.stmtCursorIns = this.db.prepare("INSERT OR IGNORE INTO navigation_cursors VALUES(?,?)");
    this.stmtUnchanged = this.db.prepare(
      "SELECT s.stamp,s.projection,s.updated_at,a.agent,r.parent_id,r.activity,n.native FROM sessions s LEFT JOIN session_agents a ON a.session_id=s.id LEFT JOIN session_relations r ON r.session_id=s.id LEFT JOIN session_metadata n ON n.session_id=s.id WHERE s.id=?",
    );
    this.stmtSessionSize = this.db.prepare(
      "SELECT message_count messages,text_chars chars FROM session_relations WHERE session_id=?",
    );
    this.stmtInactiveMsgs = this.db.prepare("SELECT native_id,seq FROM messages WHERE session_id=? AND active=0");
  }

  private hasKindColumn(): boolean {
    return this.db.prepare("PRAGMA table_info(segments)").all().some((c) => c.name === "kind");
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL);
      INSERT INTO schema_version SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM schema_version);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, source TEXT NOT NULL, native_id TEXT NOT NULL,
        title TEXT NOT NULL, cwd TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL,
        locator TEXT NOT NULL, stamp TEXT NOT NULL, projection TEXT NOT NULL, capabilities TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_source_cwd ON sessions(source,cwd);
      CREATE INDEX IF NOT EXISTS sessions_updated_id ON sessions(updated_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS sessions_cwd_updated_id ON sessions(cwd,updated_at DESC,id DESC);
      CREATE TABLE IF NOT EXISTS session_agents(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, agent TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS session_agents_by_agent ON session_agents(agent,session_id);
      CREATE TABLE IF NOT EXISTS session_metadata(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, native TEXT NOT NULL, indexed_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS session_relations(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, parent_id TEXT, activity TEXT, message_count INTEGER NOT NULL, text_chars INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS session_relations_parent ON session_relations(parent_id);
      CREATE TABLE IF NOT EXISTS read_refs(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, target TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS read_refs_session ON read_refs(session_id);
      CREATE TABLE IF NOT EXISTS navigation_cursors(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages(session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        native_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, ts REAL NOT NULL,
        final INTEGER NOT NULL, injected INTEGER NOT NULL, active INTEGER NOT NULL, branch TEXT NOT NULL,
        tools TEXT NOT NULL, locator TEXT NOT NULL, PRIMARY KEY(session_id,native_id));
      CREATE INDEX IF NOT EXISTS messages_seq ON messages(session_id,seq);
      CREATE INDEX IF NOT EXISTS messages_session_active_seq ON messages(session_id,active,seq);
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
      CREATE TABLE IF NOT EXISTS vector_cache(model TEXT NOT NULL, hash TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(model,hash));
      CREATE TABLE IF NOT EXISTS vector_queue(segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE, model TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(segment_id,model));
      CREATE TABLE IF NOT EXISTS vector_ready(segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE, model TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(segment_id,model));
    `);
    if (!this.hasKindColumn()) {
      this.transaction(() => {
        if (!this.hasKindColumn())
          this.db.exec(
            "ALTER TABLE segments ADD COLUMN kind TEXT NOT NULL DEFAULT 'dialogue'; ALTER TABLE segments ADD COLUMN evidence TEXT NOT NULL DEFAULT '[]'; CREATE INDEX IF NOT EXISTS segments_kind ON segments(kind)",
          );
      });
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS segments_hash_kind_active_session ON segments(hash,kind,active,session_id)");
    const missing = this.db
      .prepare("SELECT 1 FROM sessions s LEFT JOIN session_relations r ON r.session_id=s.id WHERE r.session_id IS NULL LIMIT 1")
      .get();
    if (missing)
      this.db.exec(
        "INSERT OR IGNORE INTO session_relations(session_id,message_count,text_chars) SELECT session_id,count(*),coalesce(sum(length(text)),0) FROM messages WHERE session_id NOT IN (SELECT session_id FROM session_relations) GROUP BY session_id;",
      );
    const v = this.db.prepare("SELECT version FROM schema_version").get() as { version: number };
    if (v.version !== 1) throw new Error(`Unsupported database schema ${v.version}`);
    this.db.exec(`PRAGMA user_version = ${SCHEMA_USER_VERSION}`);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  close(): void { this.db.close(); }

  getInfo(id: string): SessionInfo | undefined {
    const r = this.stmtGetInfo.get(id);
    return r ? infoFrom(r) : undefined;
  }

  cachedBySource(source: Source): Map<string, SessionInfo> {
    const map = new Map<string, SessionInfo>();
    for (const row of this.db.prepare(`${SESSION_SELECT} WHERE s.source=?`).all(source)) {
      const info = infoFrom(row);
      map.set(info.locator, info);
    }
    return map;
  }

  inactiveMessageChecker(sid: string): (raw: { nativeId: string; seq: number }) => boolean {
    const rows = this.stmtInactiveMsgs.all(sid) as { native_id: string; seq: number }[];
    if (!rows.length) return () => false;
    const inactiveIds = new Set(rows.map((r) => r.native_id));
    const inactiveSeqs = new Set(rows.map((r) => r.seq));
    const seqList = [...inactiveSeqs];
    const activeRows = this.db
      .prepare(`SELECT native_id,seq FROM messages WHERE session_id=? AND active=1 AND seq IN (${seqList.map(() => "?").join(",")})`)
      .all(sid, ...seqList) as { native_id: string; seq: number }[];
    const activeIds = new Set(activeRows.map((r) => r.native_id));
    const activeSeqs = new Set(activeRows.map((r) => r.seq));
    const seqActive = new Map<number, boolean>();
    return (raw) => {
      if (inactiveIds.has(raw.nativeId)) return true;
      if (activeIds.has(raw.nativeId)) return false;
      if (!inactiveSeqs.has(raw.seq)) return false;
      if (!activeSeqs.has(raw.seq)) return true;
      let firstActive = seqActive.get(raw.seq);
      if (firstActive === undefined) {
        const first = this.db
          .prepare("SELECT active FROM messages WHERE session_id=? AND seq=? LIMIT 1")
          .get(sid, raw.seq) as { active: number } | undefined;
        firstActive = first ? !!first.active : true;
        seqActive.set(raw.seq, firstActive);
      }
      return !firstActive;
    };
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
      .all() as { name: string; title: string; updatedAt: number; sessions: number }[];
  }

  recent(
    f: Pick<Filter, "agent" | "sources" | "cwd" | "before" | "after" | "exclude">,
    limit = 60,
    position?: ListPosition,
  ): ListedSession[] {
    const { clauses, params } = sessionClauses(f);
    if (f.after !== undefined) { clauses.push("s.updated_at>=?"); params.push(f.after); }
    if (f.before !== undefined) { clauses.push("s.updated_at<=?"); params.push(f.before); }
    if (position) {
      clauses.push("(s.updated_at<? OR (s.updated_at=? AND s.id<?))");
      params.push(position.updatedAt, position.updatedAt, position.id);
    }
    return this.db
      .prepare(
        `SELECT s.*,a.agent,r.parent_id,r.activity,r.message_count,r.text_chars,n.indexed_at
         FROM sessions s LEFT JOIN session_agents a ON a.session_id=s.id LEFT JOIN session_relations r ON r.session_id=s.id
         LEFT JOIN session_metadata n ON n.session_id=s.id
         ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
         ORDER BY s.updated_at DESC,s.id DESC LIMIT ?`,
      )
      .all(...params, Math.max(1, Math.min(100, limit)))
      .map((r) => ({
        ...infoFrom(r),
        indexedAt: r.indexed_at == null ? null : Number(r.indexed_at),
        size: { messages: Number(r.message_count ?? 0), chars: Number(r.text_chars ?? 0) },
      }));
  }

  *scanSessions(f: Pick<Filter, "agent" | "sources" | "cwd" | "exclude">): Generator<SessionInfo> {
    const { clauses, params } = sessionClauses(f);
    for (const row of this.db
      .prepare(`${SESSION_SELECT} ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY s.created_at DESC,s.id`)
      .all(...params))
      yield infoFrom(row);
  }

  resolve(value: string): string {
    if (!value.trim()) throw new Error("Provide a session ID or a ref returned by search");
    if (value === "current") throw new Error("Current session is not bound; pass an explicit source:session-id");
    if (this.getInfo(value)) return value;
    const rows = this.db
      .prepare("SELECT id FROM sessions WHERE instr(id,?)>0 OR instr(title,?)>0 LIMIT 3")
      .all(value, value) as { id: string }[];
    if (rows.length !== 1)
      throw new Error(rows.length ? `Ambiguous session: ${rows.map((r) => r.id).join(", ")}` : `Session not indexed: ${value}`);
    return rows[0]!.id;
  }

  private shortId(prefix: string, payload: string): string {
    return `${prefix}.${Buffer.from(hash(payload).slice(0, 24), "hex").toString("base64url")}`;
  }

  reference(session: string, message: string, offset = 0, part?: string): string {
    const target = ref(session, message, offset, part);
    const id = this.shortId("r", target);
    let stored = this.stmtRefGet.get(id) as { target: string } | undefined;
    if (!stored) {
      this.stmtRefIns.run(id, session, target);
      stored = this.stmtRefGet.get(id) as { target: string };
    }
    if (stored.target !== target) throw new Error("Reference hash collision; no ambiguous ref was issued");
    return id;
  }

  parseReference(value: string): Ref {
    const row = this.stmtRefGet.get(value) as { target: string } | undefined;
    if (!row) throw new Error("Reference not found in this index; search again or use the original data directory");
    return parseRef(row.target);
  }

  cursor(value: unknown): string {
    const payload = JSON.stringify(value);
    const id = this.shortId("c", payload);
    this.stmtCursorIns.run(id, payload);
    const stored = this.stmtCursorGet.get(id) as { payload: string };
    if (stored.payload !== payload) throw new Error("Cursor hash collision; no ambiguous cursor was issued");
    return id;
  }

  parseCursor<T>(value: string): T {
    const row = this.stmtCursorGet.get(value) as { payload: string } | undefined;
    if (!row) throw new Error("Cursor not found in this index; repeat the request without cursor or use the original data directory");
    return JSON.parse(row.payload);
  }

  unchanged(info: SessionInfo, fromListing = false): boolean {
    const r = this.stmtUnchanged.get(sessionId(info)) as
      | { stamp: string; projection: string; updated_at: number; agent: string | null; parent_id: string | null; activity: string | null; native: string | null }
      | undefined;
    if (r?.projection !== INDEX_VERSION) return false;
    if (info.source === "codex")
      return fromListing ? Number(r.stamp) === info.updatedAt : r.updated_at === info.updatedAt;
    return (
      r.stamp === info.stamp &&
      (r.parent_id ?? undefined) === info.parentSessionId &&
      (r.activity ?? undefined) === info.activity &&
      (r.agent ?? undefined) === info.agent &&
      (r.native ?? "{}") === JSON.stringify(info.native ?? {})
    );
  }

  put(t: Transcript, segments: Segment[], model = "", listedAt?: number): void {
    const sid = sessionId(t.info);
    this.transaction(() => {
      const i = t.info;
      const priorInfo = this.getInfo(sid);
      this.db
        .prepare(
          `INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,cwd=excluded.cwd,updated_at=excluded.updated_at,locator=excluded.locator,
        stamp=excluded.stamp,projection=excluded.projection,capabilities=excluded.capabilities`,
        )
        .run(
          sid, i.source, i.nativeId, i.title, i.cwd, i.createdAt, i.updatedAt, i.locator,
          i.source === "codex" ? String(listedAt ?? (priorInfo ? Number(priorInfo.stamp) : i.updatedAt)) : i.stamp,
          INDEX_VERSION, JSON.stringify(t.capabilities),
        );
      if (i.agent)
        this.db.prepare("INSERT INTO session_agents(session_id,agent) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET agent=excluded.agent").run(sid, i.agent);
      else if (priorInfo?.agent)
        this.db.prepare("DELETE FROM session_agents WHERE session_id=?").run(sid);
      const dialogue = t.messages.filter((m) => m.role !== "tool");
      this.db
        .prepare("INSERT INTO session_metadata VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET native=excluded.native,indexed_at=excluded.indexed_at")
        .run(sid, JSON.stringify(i.native ?? {}), Date.now());
      this.db
        .prepare(
          `INSERT INTO session_relations VALUES(?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
        parent_id=excluded.parent_id,activity=excluded.activity,message_count=excluded.message_count,text_chars=excluded.text_chars`,
        )
        .run(sid, i.parentSessionId ?? null, i.activity ?? null, dialogue.length, dialogue.reduce((n, m) => n + m.text.length, 0));
      this.db.prepare("DELETE FROM messages WHERE session_id=?").run(sid);
      const insMsg = this.db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
      for (const m of dialogue)
        insMsg.run(sid, m.nativeId, m.seq, m.role, m.text, m.ts, +m.final, +m.injected, +m.active, m.branch, JSON.stringify(m.tools), m.locator);
      const wanted = new Set(segments.map((s) => s.id));
      const delSegFts = this.db.prepare("DELETE FROM segment_fts WHERE rowid=?");
      const delOpsFts = this.db.prepare("DELETE FROM operation_fts WHERE rowid=?");
      const delSeg = this.db.prepare("DELETE FROM segments WHERE id=?");
      for (const old of this.db.prepare("SELECT rowid,id,kind FROM segments WHERE session_id=?").all(sid) as { rowid: number; id: string; kind: string }[]) {
        if (!wanted.has(old.id)) {
          (old.kind === "operations" ? delOpsFts : delSegFts).run(old.rowid);
          delSeg.run(old.id);
        }
      }
      const selOld = this.db.prepare("SELECT rowid,hash,active,start_at,end_at,kind FROM segments WHERE id=?");
      const upsert = this.db.prepare(
        `INSERT INTO segments(id,session_id,ordinal,text,hash,first_seq,last_seq,start_at,end_at,active,branch,refs,token_count,kind,evidence)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ordinal=excluded.ordinal,text=excluded.text,
        hash=excluded.hash,first_seq=excluded.first_seq,last_seq=excluded.last_seq,start_at=excluded.start_at,
        end_at=excluded.end_at,active=excluded.active,branch=excluded.branch,refs=excluded.refs,token_count=excluded.token_count,kind=excluded.kind,evidence=excluded.evidence
        RETURNING rowid`,
      );
      const insSegFts = this.db.prepare("INSERT INTO segment_fts(rowid,tokens) VALUES(?,?)");
      const insOpsFts = this.db.prepare("INSERT INTO operation_fts(rowid,tokens) VALUES(?,?)");
      const delReady = this.db.prepare("DELETE FROM vector_ready WHERE segment_id=?");
      const selReady = model ? this.db.prepare("SELECT hash FROM vector_ready WHERE segment_id=? AND model=?") : undefined;
      const insQueue = model ? this.db.prepare("INSERT OR REPLACE INTO vector_queue VALUES(?,?,?)") : undefined;
      for (const s of segments) {
        const old = selOld.get(s.id) as any;
        const tokens = tokenize(s.text);
        const { rowid } = upsert.get(
          s.id, sid, s.ordinal, s.text, s.hash, s.firstSeq, s.lastSeq, s.startAt, s.endAt,
          +s.active, s.branch, JSON.stringify(s.refs), tokens.length, s.kind ?? "dialogue", JSON.stringify(s.evidence ?? []),
        ) as { rowid: number };
        if (!old || old.hash !== s.hash) {
          const isOps = s.kind === "operations";
          (isOps ? delOpsFts : delSegFts).run(rowid);
          (isOps ? insOpsFts : insSegFts).run(rowid, tokens.map(term).join(" "));
        }
        if (old && (old.active !== +s.active || old.start_at !== s.startAt || old.end_at !== s.endAt || priorInfo?.cwd !== i.cwd))
          delReady.run(s.id);
        if (model && selReady && insQueue) {
          const ready = selReady.get(s.id, model) as any;
          if (ready?.hash !== s.hash) insQueue.run(s.id, model, s.hash);
        }
      }
    });
  }

  removeSession(sid: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM segment_fts WHERE rowid IN (SELECT rowid FROM segments WHERE session_id=?)").run(sid);
      this.db.prepare("DELETE FROM operation_fts WHERE rowid IN (SELECT rowid FROM segments WHERE session_id=?)").run(sid);
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(sid);
    });
  }

  enqueueMissing(model: string): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO vector_queue SELECT s.id,?,s.hash FROM segments s LEFT JOIN vector_ready v ON v.segment_id=s.id AND v.model=? WHERE v.hash IS NULL OR v.hash!=s.hash",
      )
      .run(model, model);
  }

  message(sid: string, mid: string): Message | undefined {
    const row = this.stmtMessage.get(sid, mid);
    return row ? messageFrom(row) : undefined;
  }

  messages(
    sid: string,
    filter: { after?: number; limit?: number; branches?: "active" | "all"; textOnly?: boolean; skipInjected?: boolean; role?: Message["role"] } = {},
  ): Message[] {
    return this.db
      .prepare(
        `SELECT * FROM messages WHERE session_id=? AND seq>? ${filter.branches === "all" ? "" : "AND active=1"} ${filter.textOnly ? `AND ${HAS_TEXT_SQL} AND injected=0` : ""} ${filter.skipInjected ? "AND injected=0" : ""} ${filter.role ? "AND role=? AND injected=0" : ""} ORDER BY seq LIMIT ?`,
      )
      .all(sid, filter.after ?? 0, ...(filter.role ? [filter.role] : []), filter.limit ?? 40)
      .map(messageFrom);
  }

  segment(id: string, f: Filter = {}): SegmentRow | undefined {
    const { sql, params } = where(f);
    const r = this.db.prepare(`${SEGMENT_SELECT} WHERE g.id=? ${sql}`).get(id, ...params);
    return r ? segmentFrom(r) : undefined;
  }

  equivalentSegments(contentHash: string, filter: Filter): { rows: SegmentRow[]; total: number } {
    const { sql, params } = where(filter);
    const total = (
      this.db
        .prepare(`SELECT count(DISTINCT g.session_id) total FROM segments g JOIN sessions s ON s.id=g.session_id WHERE g.hash=? ${sql}`)
        .get(contentHash, ...params) as { total: number }
    ).total;
    const rows = this.db
      .prepare(
        `WITH matching AS (
      SELECT g.id,row_number() OVER(PARTITION BY g.session_id ORDER BY g.active DESC,g.ordinal,g.id) occurrence
      FROM segments g JOIN sessions s ON s.id=g.session_id WHERE g.hash=? ${sql}
    ) ${SEGMENT_SELECT} JOIN matching m ON m.id=g.id WHERE m.occurrence=1
      ORDER BY CASE WHEN r.activity='active' THEN 1 ELSE 0 END DESC,s.updated_at DESC,s.created_at DESC,g.active DESC,g.session_id,g.ordinal LIMIT 4`,
      )
      .all(contentHash, ...params)
      .map(segmentFrom);
    return { rows, total };
  }

  sessionSize(sid: string): { messages: number; chars: number } {
    const row = this.stmtSessionSize.get(sid) as { messages: number; chars: number } | undefined;
    return { messages: row?.messages ?? 0, chars: row?.chars ?? 0 };
  }

  lexical(query: string, filter: Filter, limit = 200): RankedSegment[] {
    const ts = [...new Set(tokenize(query))].slice(0, 256);
    if (!ts.length) return [];
    const operations = filter.kind === "operations";
    const fts = operations ? "operation_fts" : "segment_fts";
    const stats = this.db
      .prepare("SELECT count(*) n,avg(token_count) avg FROM segments WHERE kind=?")
      .get(filter.kind ?? "dialogue") as { n: number; avg: number | null };
    const dfs = new Map<string, number>();
    const vocab = this.db.prepare(`SELECT doc FROM ${operations ? "operation_vocab" : "segment_vocab"} WHERE term=?`);
    let evidence = 0;
    for (const t of ts) {
      const doc = (vocab.get(term(t)) as { doc: number } | undefined)?.doc;
      if (!doc) continue;
      const idf = Math.log(1 + (stats.n - doc + 0.5) / (doc + 0.5));
      dfs.set(t, idf);
      if (t.length >= 2) evidence += idf;
    }
    if (!dfs.size) return [];
    const { sql, params } = where(filter);
    const candidates = new Map<string, any>();
    const matchExpr = [...dfs.keys()].map((t) => `"${term(t)}"`).join(" OR ");
    const candidateStmt = this.db.prepare(
      `WITH candidates AS MATERIALIZED (
        SELECT g.id,bm25(${fts}) score FROM segments g JOIN sessions s ON s.id=g.session_id
        JOIN ${fts} ON ${fts}.rowid=g.rowid WHERE ${fts} MATCH ? ${sql}
        ORDER BY score,g.id LIMIT 2000 OFFSET ?
      ) ${SEGMENT_SELECT} JOIN candidates c ON c.id=g.id ORDER BY c.score,g.id`,
    );
    let offset = 0;
    while (candidates.size < 2000) {
      const rows = candidateStmt.all(matchExpr, ...params, offset) as any[];
      for (const row of rows) {
        const key = operations ? row.id : row.hash;
        if (!candidates.has(key)) candidates.set(key, row);
        if (candidates.size >= 2000) break;
      }
      if (rows.length < 2000) break;
      offset += rows.length;
    }
    const avgLen = stats.avg || 1;
    const scored: { row: any; score: number }[] = [];
    for (const row of candidates.values()) {
      const lower = String(row.text).toLowerCase();
      if (evidence) {
        let possible = 0;
        for (const [t, idf] of dfs) if (t.length >= 2 && lower.includes(t)) possible += idf;
        if (possible / evidence + Number.EPSILON * dfs.size < 0.4) continue;
      }
      let score = 0;
      let matched = 0;
      const norm = 1.2 * (0.25 + (0.75 * row.token_count) / avgLen);
      for (const [t, idf] of dfs) {
        const freq = countTermFreq(lower, t);
        if (!freq) continue;
        score += (idf * (freq * 2.2)) / (freq + norm);
        if (t.length >= 2) matched += idf;
      }
      if (!evidence || matched / evidence >= 0.4) scored.push({ row, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const floor = (scored[0]?.score ?? 0) * 0.3;
    const distinct = new Set<string>();
    const out: RankedSegment[] = [];
    for (const item of scored) {
      if (item.score < floor) break;
      const key = operations ? item.row.id : item.row.hash;
      if (distinct.has(key)) continue;
      distinct.add(key);
      out.push({ segment: segmentFrom(item.row), score: item.score });
      if (out.length >= limit) break;
    }
    return out;
  }

  stats(): Record<string, unknown> {
    return {
      sources: this.db.prepare("SELECT source,count(*) sessions FROM sessions GROUP BY source").all(),
      messages: (this.db.prepare("SELECT count(*) n FROM messages").get() as any).n,
      segments: (this.db.prepare("SELECT count(*) n FROM segments").get() as any).n,
      pending: this.db.prepare("SELECT model,count(*) segments FROM vector_queue GROUP BY model").all(),
      ready: this.db
        .prepare(
          "SELECT v.model,count(*) segments,(SELECT count(*) FROM segments)-count(*) missing FROM vector_ready v JOIN segments g ON g.id=v.segment_id AND g.hash=v.hash GROUP BY v.model",
        )
        .all(),
    };
  }
}

export function where(f: Filter): { sql: string; params: (string | number)[] } {
  const base = sessionClauses(f, "g.session_id");
  const clauses: string[] = ["g.kind=?", ...base.clauses];
  const params: (string | number)[] = [f.kind ?? "dialogue", ...base.params];
  if (f.branches !== "all") clauses.push("g.active=1");
  if (f.after !== undefined) { clauses.push("g.end_at>=?"); params.push(f.after); }
  if (f.before !== undefined) { clauses.push("g.start_at<=?"); params.push(f.before); }
  for (const needle of f.not ?? []) { clauses.push("sess_contains(g.text,?)=0"); params.push(needle); }
  return { sql: clauses.length ? `AND ${clauses.join(" AND ")}` : "", params };
}

function infoFrom(r: any): SessionInfo {
  return {
    source: r.source, nativeId: r.native_id, agent: r.agent ?? undefined, title: r.title, cwd: r.cwd,
    createdAt: r.created_at, updatedAt: r.updated_at, locator: r.locator,
    parentSessionId: r.parent_id ?? undefined, activity: r.activity ?? undefined, stamp: r.stamp,
    native: r.native ? JSON.parse(r.native) : undefined,
  };
}

function messageFrom(r: any): Message {
  return {
    nativeId: r.native_id, seq: r.seq, role: r.role, text: r.text, ts: r.ts,
    final: !!r.final, injected: !!r.injected, active: !!r.active, branch: r.branch,
    tools: JSON.parse(r.tools), locator: r.locator,
  };
}

function segmentFrom(r: any): SegmentRow {
  return {
    id: r.id, rowid: r.rowid, sessionId: r.session_id, ordinal: r.ordinal, text: r.text, hash: r.hash,
    firstSeq: r.first_seq, lastSeq: r.last_seq, startAt: r.start_at, endAt: r.end_at, active: !!r.active,
    branch: r.branch, refs: JSON.parse(r.refs), kind: r.kind, evidence: JSON.parse(r.evidence),
    tokenCount: r.token_count, info: infoFrom(r),
  };
}
