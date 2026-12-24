import type * as lance from "@lancedb/lancedb";
import { join } from "node:path";
import type { Config } from "./config.js";
import { Embedder, embeddingEndpoint, normalize } from "./embedder.js";
import type { Filter, RankedSegment, Store } from "./store.js";
import { estimateTokens, hash } from "./util.js";

export { Embedder, embeddingEndpoint, normalize };

let lanceModule: typeof lance | undefined;
async function loadLance(): Promise<typeof lance> {
  if (!lanceModule) lanceModule = await import("@lancedb/lancedb");
  return lanceModule;
}

function vectorWriteBatchSize(): number {
  const raw = process.env.SESS_VECTOR_WRITE_BATCH;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return 256;
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

export class Vectors {
  private connection?: lance.Connection;
  private table?: lance.Table;
  readonly embedder: Embedder;

  constructor(readonly store: Store, readonly cfg: Config) {
    this.embedder = new Embedder(cfg.embedding);
  }

  async open(createRows?: Record<string, unknown>[], signal?: AbortSignal): Promise<lance.Table | undefined> {
    if (this.table) { await this.table.checkoutLatest(); return this.table; }
    const key = await this.embedder.identity(signal);
    if (!this.connection) {
      const lancedb = await loadLance();
      this.connection = await lancedb.connect(join(this.cfg.dataDir, "vectors"));
    }
    const name = `segments_${hash(key).slice(0, 20)}`;
    const names = await this.connection.tableNames();
    if (names.includes(name)) this.table = await this.connection.openTable(name);
    else if (createRows?.length) this.table = await this.connection.createTable(name, createRows);
    return this.table;
  }

  async drain(log: (s: string) => void = () => {}, max = Infinity) {
    const key = await this.embedder.identity();
    this.store.enqueueMissing(key);
    const writeBatch = vectorWriteBatchSize();
    let embedded = 0;
    let cached = 0;
    let written = 0;
    let embeddingBatches = 0;
    let writeBatches = 0;
    const selectPending = this.store.db.prepare(
      `SELECT q.segment_id,q.hash,g.text,g.session_id,g.active,g.start_at,g.end_at,s.source,s.cwd
        FROM vector_queue q JOIN segments g ON g.id=q.segment_id JOIN sessions s ON s.id=g.session_id
        WHERE q.model=? AND q.hash=g.hash LIMIT ?`,
    );
    const selectCached = this.store.db.prepare("SELECT vector,dim FROM vector_cache WHERE model=? AND hash=?");
    const cacheVector = this.store.db.prepare("INSERT OR REPLACE INTO vector_cache VALUES(?,?,?,?)");
    const selectCurrentHash = this.store.db.prepare("SELECT hash FROM segments WHERE id=?");
    const upsertReady = this.store.db.prepare("INSERT OR REPLACE INTO vector_ready VALUES(?,?,?)");
    const deleteQueue = this.store.db.prepare("DELETE FROM vector_queue WHERE segment_id=? AND model=? AND hash=?");

    while (written < max) {
      const batch = selectPending.all(key, Math.min(writeBatch, max - written)) as any[];
      if (!batch.length) break;
      const vectors = new Map<string, number[]>();
      const missing = new Map<string, string>();
      for (const p of batch) {
        const hit = selectCached.get(key, p.hash) as any;
        if (hit) {
          const bytes = hit.vector as Uint8Array;
          vectors.set(p.hash, Array.from(new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))));
          cached++;
        } else missing.set(p.hash, p.text);
      }
      if (missing.size) {
        const entries = [...missing];
        for (let offset = 0; offset < entries.length; ) {
          const chunk: typeof entries = [];
          let tokens = 0;
          while (offset < entries.length && chunk.length < 32) {
            const entry = entries[offset]!;
            const n = estimateTokens(entry[1]);
            if (chunk.length && tokens + n > this.cfg.embedding.batchTokens) break;
            chunk.push(entry);
            tokens += n;
            offset++;
          }
          const rows = await this.embedder.embed(chunk.map((e) => e[1]));
          this.store.transaction(() => {
            for (let i = 0; i < chunk.length; i++) {
              const v = rows[i]!;
              vectors.set(chunk[i]![0], v);
              cacheVector.run(key, chunk[i]![0], v.length, Buffer.from(new Float32Array(v).buffer));
            }
          });
          embedded += chunk.length;
          embeddingBatches++;
          log(`embedded ${embedded} · awaiting vector write ${batch.length}`);
        }
      }
      const rows = batch.map((p) => ({
        id: p.segment_id, hash: p.hash, session_id: p.session_id, source: p.source, cwd: p.cwd,
        active: !!p.active, start_at: p.start_at, end_at: p.end_at, vector: vectors.get(p.hash)!,
      }));
      const existed = await this.open();
      if (existed) await existed.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(rows);
      else await this.open(rows);
      this.store.transaction(() => {
        for (const p of batch) {
          if ((selectCurrentHash.get(p.segment_id) as any)?.hash === p.hash) {
            upsertReady.run(p.segment_id, key, p.hash);
            deleteQueue.run(p.segment_id, key, p.hash);
          }
        }
      });
      written += batch.length;
      writeBatches++;
      log(`vectors ${written} · new ${embedded} · cached ${cached}`);
    }
    return { embedded, cached, written, embeddingBatches, writeBatches };
  }

  async search(
    query: string, f: Filter, limit = 200, exact = false, distinct = false,
    queryEmbedding?: () => Promise<number[]>, signal?: AbortSignal,
  ): Promise<RankedSegment[]> {
    signal?.throwIfAborted();
    const table = await this.open(undefined, signal);
    if (!table) return [];
    const key = await this.embedder.identity(signal);
    const predicates: string[] = [f.kind === "operations" ? "id LIKE 'ops:%'" : "id NOT LIKE 'ops:%'"];
    if (f.agent !== undefined) {
      const ids = this.store.db.prepare("SELECT session_id FROM session_agents WHERE agent=?").all(f.agent).map((r) => quote(String(r.session_id)));
      if (!ids.length) return [];
      predicates.push(`session_id IN (${ids.join(",")})`);
    }
    if (f.sources?.length) predicates.push(`source IN (${f.sources.map(quote).join(",")})`);
    if (f.cwd !== undefined) predicates.push(`cwd=${quote(f.cwd)}`);
    if (f.branches !== "all") predicates.push("active=true");
    if (f.after !== undefined) predicates.push(`end_at>=${f.after}`);
    if (f.before !== undefined) predicates.push(`start_at<=${f.before}`);
    if (f.exclude?.length) predicates.push(`session_id NOT IN (${f.exclude.map(quote).join(",")})`);
    const queryVector = await (queryEmbedding ? queryEmbedding() : this.embedder.query(query, signal));
    const selectReady = this.store.db.prepare("SELECT hash FROM vector_ready WHERE segment_id=? AND model=?");
    let take = Math.max(limit * 2, 64);
    while (true) {
      signal?.throwIfAborted();
      let q = table.vectorSearch(queryVector).distanceType("cosine").limit(take);
      if (predicates.length) q = q.where(predicates.join(" AND "));
      q = exact ? q.bypassVectorIndex() : q.nprobes(32).refineFactor(4);
      const rows = await q.toArray();
      signal?.throwIfAborted();
      const out: RankedSegment[] = [];
      const hashes = new Set<string>();
      for (const r of rows) {
        const s = this.store.segment(r.id, f);
        if (!s || s.hash !== r.hash || (selectReady.get(s.id, key) as any)?.hash !== s.hash) continue;
        const contentKey = s.kind === "operations" ? s.id : s.hash;
        if (distinct && hashes.has(contentKey)) continue;
        hashes.add(contentKey);
        out.push({ segment: s, score: 1 - r._distance });
      }
      if (out.length >= limit || rows.length < take) return out.slice(0, limit);
      take *= 2;
    }
  }

  close(): void { this.table?.close(); this.connection?.close(); }

  async optimize(): Promise<void> {
    const table = await this.open();
    if (!table) return;
    const alive = new Set((this.store.db.prepare("SELECT id FROM segments").all() as any[]).map((r) => r.id));
    const dead: string[] = [];
    for await (const batch of table.query().select(["id"])) {
      for (const row of batch.toArray()) if (!alive.has(row.id)) dead.push(row.id);
      if (dead.length >= 500) await table.delete(`id IN (${dead.splice(0).map(quote).join(",")})`);
    }
    if (dead.length) await table.delete(`id IN (${dead.map(quote).join(",")})`);
    const count = await table.countRows();
    if (count >= 1000) {
      const lancedb = await loadLance();
      await table.createIndex("vector", {
        config: lancedb.Index.ivfFlat({ distanceType: "cosine", numPartitions: Math.max(1, Math.floor(Math.sqrt(count))) }),
      });
      for (const column of ["source", "cwd", "active"]) await table.createIndex(column, { config: lancedb.Index.btree() });
    }
    await table.optimize();
  }
}
