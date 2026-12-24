import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Config } from "./config.js";
import {
  infoParameters, listParameters, parseParameters,
  type GrepOptions, type ListOptions, type ReadOptions, type SearchOptions,
} from "./parameters.js";
import { shellQuote } from "./presentation.js";
import {
  CursorMismatchError,
  type GrepHit, type ListedHit, type Result, type SearchHit,
  type ServiceHost, type SessionMetadata, type TimelineItem, type ToolEntry,
} from "./service-types.js";
import { sessionIdentity, sessionTarget } from "./session-target.js";
import { Store } from "./store.js";
import {
  agentName, SESSION_ID, sessionId, SOURCES,
  type Adapter, type SessionInfo, type Source, type Transcript,
} from "./types.js";
import { hash, short } from "./util.js";
import { Vectors } from "./vectors.js";

export {
  CursorMismatchError,
  type GrepHit, type GrepOptions, type ListedHit, type ListOptions, type ReadOptions,
  type Result, type SearchHit, type SearchOptions, type SessionMetadata, type TimelineItem, type ToolEntry,
};

const ADAPTER_LOADERS: Record<Source, () => Promise<Adapter>> = {
  pi: async () => new (await import("./adapters/pi.js")).PiAdapter(),
  codex: async () => new (await import("./adapters/codex.js")).CodexAdapter(),
  claude: async () => new (await import("./adapters/claude.js")).ClaudeAdapter(),
  antigravity: async () => new (await import("./adapters/antigravity.js")).AntigravityAdapter(),
  dsh: async () => new (await import("./adapters/dsh.js")).DshAdapter(),
};

const RESUME_ARGV: Record<Source, (info: SessionInfo) => string[]> = {
  pi: (i) => ["pi", "--session", i.locator],
  codex: (i) => ["codex", "resume", i.nativeId],
  claude: (i) => ["claude", "--resume", i.nativeId],
  antigravity: (i) => ["agy", "--conversation", i.nativeId],
  dsh: (i) => ["dsh", "--profile", "tui", "--resume", i.nativeId],
};

export class SessionService implements ServiceHost {
  readonly store: Store;
  private _vectors?: Vectors;
  private adapters = new Map<Source, Adapter>();
  private closeTask?: Promise<void>;

  constructor(readonly cfg: Config) {
    this.store = new Store(cfg.dataDir);
  }

  get vectors(): Vectors {
    if (!this._vectors) this._vectors = new Vectors(this.store, this.cfg);
    return this._vectors;
  }

  async adapter(source: Source): Promise<Adapter> {
    let a = this.adapters.get(source);
    if (!a) {
      a = await ADAPTER_LOADERS[source]();
      this.adapters.set(source, a);
    }
    return a;
  }

  close(): Promise<void> {
    if (!this.closeTask) {
      this.closeTask = (async () => {
        await Promise.allSettled([...this.adapters.values()].map((a) => a.close()));
        this._vectors?.close();
        this.store.close();
      })();
    }
    return this.closeTask;
  }

  private async lock<T>(run: () => Promise<T>): Promise<T> {
    const { writerLock } = await import("./lock.js");
    return writerLock(this.cfg.dataDir, run);
  }

  private async persistTranscript(t: Transcript, listedAt?: number): Promise<void> {
    const [{ segmentTranscript }, { operationSegments }] = await Promise.all([
      import("./segments.js"),
      import("./operations.js"),
    ]);
    this.store.put(t, [...segmentTranscript(t), ...(await operationSegments(t))], "", listedAt);
  }

  async index(
    opts: { sources?: Source[]; force?: boolean; ids?: string[]; embed?: boolean; limit?: number; log?: (s: string) => void } = {},
  ): Promise<Record<string, unknown>> {
    const log = opts.log ?? (() => {});
    return this.lock(async () => {
      let imported = 0;
      let created = 0;
      let updated = 0;
      let skipped = 0;
      let removed = 0;
      const errors: string[] = [];
      for (const source of opts.sources ?? SOURCES) {
        const counts = { created: 0, updated: 0, skipped: 0, read: 0 };
        const progress = () => log(`${source}: new ${counts.created} · updated ${counts.updated} · skipped ${counts.skipped}`);
        if (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit <= 0))
          throw new Error("Index limit must be a positive integer");
        if (opts.limit && imported >= opts.limit) break;
        const a = await this.adapter(source);
        const seen = new Set<string>();
        try {
          for await (const info of a.discover({
            root: this.cfg.roots[source],
            ids: opts.ids,
            ...(["pi", "dsh"].includes(source) && !opts.force ? { cached: this.store.cachedBySource(source) } : {}),
          })) {
            seen.add(sessionId(info));
            if (opts.ids?.length && !opts.ids.some((id) => info.nativeId.includes(id))) continue;
            if (!opts.force && this.store.unchanged(info, true)) { skipped++; counts.skipped++; continue; }
            try {
              const t = await a.load(info);
              if (typeof t.info.native?.readWarning === "string") log(`${sessionId(t.info)}: ${t.info.native.readWarning}`);
              counts.read++;
              const exists = !!this.store.getInfo(sessionId(t.info));
              await this.persistTranscript(t, info.updatedAt);
              imported++;
              if (exists) { updated++; counts.updated++; }
              else { created++; counts.created++; }
              if (counts.read % 20 === 0) progress();
            } catch (e) {
              errors.push(`${sessionId(info)}: ${(e as Error).message}`);
            }
            if (opts.limit && imported >= opts.limit) break;
          }
          if (!opts.ids && !opts.limit && !this.cfg.roots[source]) {
            for (const row of this.store.db.prepare("SELECT id FROM sessions WHERE source=?").all(source) as { id: string }[]) {
              if (!seen.has(row.id)) { this.store.removeSession(row.id); removed++; }
            }
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "SESS_SOURCE_MISSING")
            errors.push(`${source}: ${(e as Error).message}`);
        }
        progress();
      }
      let vectors: Awaited<ReturnType<Vectors["drain"]>> | undefined;
      if (opts.embed ?? this.cfg.embedding.enabled) vectors = await this.vectors.drain(log);
      return { imported, created, updated, skipped, removed, errors, vectors, ...this.store.stats() };
    });
  }

  async resolveSession(value: string, snapshot = false): Promise<string> {
    return (await this.resolveTarget(value, snapshot)).sid;
  }

  private async resolveTarget(value: string, snapshot = false): Promise<{ sid: string; loaded: boolean }> {
    const target = sessionTarget(value);
    if (isAbsolute(target) && target.endsWith(".jsonl")) {
      const cached = this.store.db
        .prepare("SELECT id FROM sessions WHERE source='pi' AND locator=?")
        .get(target) as { id: string } | undefined;
      if (snapshot && cached) return { sid: cached.id, loaded: false };
      const adapter = await this.adapter("pi");
      if (cached && adapter.inspect && this.store.unchanged(await adapter.inspect(this.store.getInfo(cached.id)!)))
        return { sid: cached.id, loaded: true };
      const sid = await this.importPi(adapter, {
        source: "pi", nativeId: "", title: "", cwd: "", createdAt: 0, updatedAt: 0, locator: target, stamp: "",
      });
      return { sid, loaded: true };
    }
    if (SESSION_ID.test(target) && !this.store.getInfo(target)) {
      const [source, ...rest] = target.split(":");
      const nativeId = rest.join(":");
      const adapter = await this.adapter(source as Source);
      const root = this.cfg.roots[source as Source];
      const candidates = adapter.lookup
        ? [await adapter.lookup(nativeId, root)].filter((info): info is SessionInfo => !!info)
        : adapter.discover({ root, ids: [nativeId] });
      let found = false;
      for await (const info of candidates) {
        if (sessionId(info) !== target) continue;
        if (info.source === "pi") return { sid: await this.importPi(adapter, info), loaded: true };
        const transcript = await adapter.load(info);
        await this.lock(() => this.persistTranscript(transcript, info.updatedAt));
        found = true;
        break;
      }
      if (!found) throw new Error(`Session not found at source: ${target}`);
      return { sid: target, loaded: true };
    }
    return { sid: this.store.resolve(target), loaded: false };
  }

  async resolveFresh(value: string, refresh = true): Promise<string> {
    const { sid, loaded } = await this.resolveTarget(value, !refresh);
    if (refresh && !loaded) await this.refresh(sid);
    return sid;
  }

  agents() {
    const agents = this.store.agents();
    const text =
      agents.map((a) => `${a.name} · ${a.sessions} sessions · ${new Date(a.updatedAt).toISOString()} · ${a.title}`).join("\n") ||
      "No named agents in this index.";
    return { agents, text };
  }

  async current(): Promise<Record<string, unknown>> {
    const id = await this.resolveFresh("current");
    const info = this.store.getInfo(id)!;
    const counts = this.store.db
      .prepare("SELECT count(*) messages,max(seq) lastMessage FROM messages WHERE session_id=? AND active=1")
      .get(id);
    return { session: id, agent: info.agent ?? null, cwd: info.cwd, title: info.title, ...counts };
  }

  async info(value = "current", refresh = true): Promise<Result> {
    parseParameters(infoParameters, { session: value, refresh });
    const target = value.startsWith("r.") ? this.store.parseReference(value).session : value;
    const { sid, loaded } = await this.resolveTarget(target, !refresh);
    let sourceError: string | undefined;
    if (refresh && !loaded) {
      try { await this.refresh(sid); } catch (error) { sourceError = (error as Error).message; }
    }
    const info = this.store.getInfo(sid)!;
    const native = info.native ?? {};
    const sourceFile =
      info.source === "pi" ? info.locator : typeof native.path === "string" && isAbsolute(native.path) ? native.path : null;
    let sourceAvailable: boolean | null = sourceError ? false : refresh ? true : null;
    if (sourceFile) {
      try { await access(sourceFile, constants.R_OK); if (!sourceError) sourceAvailable = true; }
      catch { sourceAvailable = false; }
    }
    const argv = RESUME_ARGV[info.source](info);
    const metadata = this.store.db.prepare("SELECT indexed_at FROM session_metadata WHERE session_id=?").get(sid) as
      | { indexed_at: number }
      | undefined;
    const capabilities = this.store.db.prepare("SELECT capabilities FROM sessions WHERE id=?").get(sid) as { capabilities: string };
    const branches = this.store.db
      .prepare("SELECT branch,active,count(*) messages FROM messages WHERE session_id=? GROUP BY branch,active ORDER BY min(seq)")
      .all(sid) as { branch: string; active: number; messages: number }[];
    const resumeUnavailableReason =
      sourceAvailable === false
        ? "Source cannot be accessed"
        : info.source === "antigravity" && ["app", "ide"].includes(String(native.surface))
          ? `Automatic resume is unavailable for Antigravity ${native.surface === "app" ? "App" : "IDE"}; open the conversation in that application using native ID ${info.nativeId}`
          : undefined;
    const resume = resumeUnavailableReason
      ? null
      : { cwd: info.cwd, argv, command: `${info.cwd ? `cd ${shellQuote(info.cwd)} && ` : ""}${argv.map(shellQuote).join(" ")}` };
    const data: SessionMetadata = {
      agent: info.agent ?? null, sessionId: sid, source: info.source, nativeId: info.nativeId, title: info.title,
      cwd: info.cwd, locator: info.locator, sourceFile, sourceAvailable, sourceError,
      createdAt: info.createdAt, updatedAt: info.updatedAt, indexedAt: metadata?.indexed_at ?? null,
      parentSessionId: info.parentSessionId, activity: info.activity, size: this.store.sessionSize(sid),
      branches: branches.map((b) => ({ ...b, active: !!b.active })), capabilities: JSON.parse(capabilities.capabilities),
      resume, ...(resumeUnavailableReason ? { resumeUnavailableReason } : {}), native,
    };
    return {
      text: `[${sid}] ${info.title}${info.agent ? `\nagent=${info.agent}` : ""}\ncwd=${info.cwd}\nsource=${info.source} native-id=${info.nativeId}\nlocator=${info.locator}\nsource-file=${sourceFile ?? "not exposed by source"}\nsource-available=${sourceAvailable ?? "unknown"}\ncreated=${new Date(info.createdAt).toISOString()} updated=${new Date(info.updatedAt).toISOString()}\nindexed=${metadata ? new Date(metadata.indexed_at).toISOString() : "unknown"}\n${data.size.messages} msgs / ${data.size.chars} chars\nbranches=${JSON.stringify(data.branches)}\ncapabilities=${JSON.stringify(data.capabilities)}${info.parentSessionId ? `\nparent=${info.parentSessionId}` : ""}${info.activity ? `\nactivity=${info.activity}` : ""}\nresume=${resume?.command ?? `unavailable; ${resumeUnavailableReason}`}\nnative=${JSON.stringify(native, null, 2)}`,
      session: sid,
      info: data,
      warnings: sourceError
        ? [`Source unavailable; showing indexed metadata: ${sourceError}`]
        : typeof native.readWarning === "string"
          ? [native.readWarning]
          : undefined,
    };
  }

  private async importPi(adapter: Adapter, info: SessionInfo): Promise<string> {
    return this.lock(async () => {
      const transcript = await adapter.load(info);
      if (!this.store.unchanged(transcript.info)) await this.persistTranscript(transcript);
      return sessionId(transcript.info);
    });
  }

  private async refresh(sid: string): Promise<void> {
    const info = this.store.getInfo(sid)!;
    const adapter = await this.adapter(info.source);
    if (adapter.inspect && this.store.unchanged(await adapter.inspect(info))) return;
    if (info.source === "pi") { await this.importPi(adapter, info); return; }
    const t = await adapter.load(info);
    if (!this.store.unchanged(t.info)) await this.lock(() => this.persistTranscript(t));
  }

  async resolveAgent(options: ListOptions | SearchOptions): Promise<string | undefined> {
    if (options.agent?.trim() !== "self") {
      if (options.refresh !== false && !options.cursor) {
        try { await this.resolveFresh("current"); } catch {}
      }
      return agentName(options.agent);
    }
    const sid = options.refresh === false || options.cursor ? await sessionIdentity("current") : await this.resolveFresh("current");
    const info = this.store.getInfo(sid);
    if (!info) throw new Error("Current session is not indexed. Refresh it or specify an agent name.");
    if (!info.agent) throw new Error("Current session is anonymous. Select an agent in Pi or specify an agent name.");
    return info.agent;
  }

  async list(o: ListOptions = {}): Promise<Result> {
    o = parseParameters(listParameters, o);
    if (o.scope === "all" && o.cwd !== undefined) throw new Error("Use scope=all or cwd, not both");
    if (o.before !== undefined && o.after !== undefined && o.after > o.before) throw new Error("after must be at or before before");
    const started = performance.now();
    const mode = o.scope ?? "cwd";
    const cwd = mode === "all" ? undefined : (o.cwd ?? process.cwd());
    const exclude = [...new Set(await Promise.all((o.exclude ?? []).map(sessionIdentity)))].sort();
    const sources = o.sources ? [...new Set(o.sources)].sort() : undefined;
    const agent = await this.resolveAgent(o);
    const filter = { cwd, sources, agent, exclude, before: o.before, after: o.after };
    const limit = o.limit ?? 10;
    const sig = hash(JSON.stringify({ kind: "list", ...filter, limit }));
    const position = o.cursor ? this.store.parseCursor<{ sig: string; updatedAt: number; id: string }>(o.cursor) : undefined;
    if (position && (position.sig !== sig || !Number.isFinite(position.updatedAt) || typeof position.id !== "string"))
      throw new CursorMismatchError("Cursor does not match list");
    const rows = this.store.recent(filter, limit + 1, position);
    const sessions = rows.slice(0, limit).map(
      (info): ListedHit => ({
        sessionId: sessionId(info), agent: info.agent ?? null, source: info.source, title: info.title, cwd: info.cwd,
        createdAt: info.createdAt, updatedAt: info.updatedAt, indexedAt: info.indexedAt, size: info.size,
        activity: info.activity, parentSessionId: info.parentSessionId,
      }),
    );
    const latestImportAt = this.store.db.prepare("SELECT max(indexed_at) AS latest FROM session_metadata").get()!.latest as number | null;
    const populated = !!this.store.db.prepare("SELECT 1 FROM sessions LIMIT 1").get();
    const last = sessions.at(-1);
    const nextCursor = rows.length > limit && last ? this.store.cursor({ sig, updatedAt: last.updatedAt, id: last.sessionId }) : undefined;
    const time = (value: number) => new Date(value).toISOString();
    const body = sessions.length
      ? sessions
          .map((s, i) => `${i + 1}. [${s.sessionId}] ${s.agent ? `[${s.agent}] ` : ""}${short(s.title.replace(/\s+/g, " "), 120)}\n   updated ${time(s.updatedAt)} · created ${time(s.createdAt)} · ${s.size.messages} msgs / ${s.size.chars} chars${s.activity ? ` [${s.activity}]` : ""}${mode === "all" ? ` · cwd=${s.cwd}` : ""}`)
          .join("\n")
      : populated
        ? "No indexed sessions match these filters. Try --all or adjust filters; run sess index for newer histories."
        : "No indexed sessions yet. Run sess index to import local histories.";
    return {
      text: `scope=${mode}${cwd ? ` (${cwd})` : ""}${agent ? ` agent=${agent}` : ""} · indexed only${latestImportAt !== null ? ` · latest indexed record ${time(latestImportAt)}` : ""} · showing ${sessions.length}\n\n${body}${sessions.length ? "\n\nRead one: sess read <session> --tail 8" : ""}`,
      scope: { mode, cwd, agent, excluded: exclude },
      latestImportAt,
      sessions,
      nextCursor,
      metrics: { elapsedMs: Math.round(performance.now() - started), sessions: sessions.length },
    };
  }

  private sourceWarnings(result: Result): Result {
    const info = result.session ? this.store.getInfo(result.session) : undefined;
    if (info) {
      result.agent = info.agent ?? null;
      if (info.agent) result.text = `agent=${info.agent}\n${result.text}`;
    }
    const warning = info?.native?.readWarning;
    return typeof warning === "string" ? { ...result, warnings: [...(result.warnings ?? []), warning] } : result;
  }

  async search(o: SearchOptions): Promise<Result> {
    return (await import("./search.js")).runSearch(this, o);
  }
  async read(o: ReadOptions): Promise<Result> {
    return this.sourceWarnings(await (await import("./reader.js")).runRead(this, o));
  }
  async grep(o: GrepOptions): Promise<Result> {
    return this.sourceWarnings(await (await import("./grep.js")).runGrep(this, o));
  }
}
