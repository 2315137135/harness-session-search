import * as lance from "@lancedb/lancedb";
import { join } from "node:path";
import type { Config } from "./config.js";
import { Store, type Filter, type RankedSegment } from "./store.js";
import { estimateTokens, hash } from "./util.js";

export function normalize(values: number[]): number[] {
  if (!values.length || values.some((x) => !Number.isFinite(x)))
    throw new Error("Embedding contains invalid values");
  const scale = values.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
  if (!scale) throw new Error("Embedding has zero norm");
  const norm = Math.sqrt(values.reduce((s, v) => s + (v / scale) ** 2, 0));
  return values.map((v) => v / scale / norm);
}
export class Embedder {
  private key?: string;
  constructor(readonly cfg: Config["embedding"]) {}
  async identity(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.key) return this.key;
    if (this.cfg.provider === "openai") {
      const endpoint = embeddingEndpoint(this.cfg);
      return (this.key = `${this.cfg.model}@${hash(`${endpoint}:${this.cfg.model}:${this.cfg.revision}:${this.cfg.queryInstruction}:openai-l2-v1`).slice(0, 16)}`);
    }
    embeddingEndpoint(this.cfg);
    const response = await fetch(
      `${this.cfg.baseUrl.replace(/\/$/, "")}/api/tags`,
      {
        headers: this.headers(),
        signal: combinedSignal(10_000, signal),
        redirect: "error",
      },
    );
    if (!response.ok)
      throw new Error(`Embedding model inventory: HTTP ${response.status}`);
    let body: any;
    try {
      body = await response.json();
    } catch {
      throw new Error("Embedding model inventory returned invalid JSON");
    }
    const model = body.models?.find(
      (m: any) => m.name === this.cfg.model || m.model === this.cfg.model,
    );
    if (!model?.digest)
      throw new Error(`Embedding model not installed: ${this.cfg.model}`);
    return (this.key = `${this.cfg.model}@${hash(`${model.digest}:${this.cfg.revision}:l2-v1`).slice(0, 16)}`);
  }
  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    signal?.throwIfAborted();
    if (this.cfg.provider === "openai") return this.embedOpenAI(texts, signal);
    embeddingEndpoint(this.cfg);
    const response = await fetch(
      `${this.cfg.baseUrl.replace(/\/$/, "")}/api/embed`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model: this.cfg.model,
          input: texts,
          truncate: false,
          keep_alive: "10m",
          // 索引分段硬上限 1600 token；4096 留余量，避免 Ollama 按模型默认 32K 分配显存。
          options: { num_ctx: 4096 },
        }),
        signal: combinedSignal(180_000, signal),
        redirect: "error",
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Embedding HTTP ${response.status}; check the URL, model and API key`,
      );
    }
    let body: any;
    try {
      body = await response.json();
    } catch {
      throw new Error("Embedding service returned invalid JSON");
    }
    if (
      !Array.isArray(body.embeddings) ||
      body.embeddings.length !== texts.length
    )
      throw new Error("Embedding result count mismatch");
    const rows = body.embeddings.map((v: unknown) => {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "number"))
        throw new Error("Invalid embedding response");
      return normalize(v);
    });
    if (rows.some((v: number[]) => v.length !== rows[0].length))
      throw new Error("Embedding dimension mismatch");
    return rows;
  }
  async query(text: string, signal?: AbortSignal): Promise<number[]> {
    return (
      await this.embed(
        [
          this.cfg.queryInstruction
            ? `Instruct: ${this.cfg.queryInstruction}\nQuery: ${text}`
            : text,
        ],
        signal,
      )
    )[0];
  }
  private async embedOpenAI(
    texts: string[],
    signal?: AbortSignal,
  ): Promise<number[][]> {
    const headers = this.headers();
    let response: Response;
    try {
      response = await fetch(embeddingEndpoint(this.cfg), {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.cfg.model,
          input: texts,
          encoding_format: "float",
        }),
        signal: combinedSignal(180_000, signal),
        redirect: "error",
      });
    } catch {
      signal?.throwIfAborted();
      throw new Error(
        "Embedding API connection failed or timed out; check the service URL and network",
      );
    }
    // Remote error bodies may echo authorization headers or indexed text.
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Embedding API HTTP ${response.status}; check the URL, model and API key`,
      );
    }
    let body: any;
    try {
      body = await response.json();
    } catch {
      throw new Error("Embedding API returned invalid JSON");
    }
    if (!Array.isArray(body.data) || body.data.length !== texts.length)
      throw new Error("Embedding result count mismatch");
    const ordered = new Array<number[]>(texts.length);
    for (const item of body.data) {
      if (
        !Number.isInteger(item.index) ||
        item.index < 0 ||
        item.index >= texts.length ||
        ordered[item.index]
      )
        throw new Error("Embedding API returned invalid or duplicate indices");
      if (
        !Array.isArray(item.embedding) ||
        item.embedding.some((x: unknown) => typeof x !== "number")
      )
        throw new Error("Invalid embedding response");
      ordered[item.index] = normalize(item.embedding);
    }
    if (ordered.some((v) => v.length !== ordered[0].length))
      throw new Error("Embedding dimension mismatch");
    return ordered;
  }
  private headers(): Record<string, string> {
    const variable = this.cfg.apiKeyEnv;
    const key = variable
      ? process.env[variable]
      : process.env.SESS_EMBED_API_KEY || this.cfg.apiKey;
    if (variable && !key)
      throw new Error(
        `Embedding API key environment variable is not set: ${variable}`,
      );
    return {
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    };
  }
}
export function embeddingEndpoint(cfg: Config["embedding"]): string {
  let url: URL;
  try {
    url = new URL(cfg.baseUrl);
  } catch {
    throw new Error("Embedding URL must be an absolute HTTP(S) URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      "Embedding URL must use HTTP(S), without credentials, query parameters or fragments",
    );
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/embeddings")) url.pathname += "/embeddings";
  return url.toString();
}
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
export class Vectors {
  private connection?: lance.Connection;
  private table?: lance.Table;
  readonly embedder: Embedder;
  constructor(
    readonly store: Store,
    readonly cfg: Config,
  ) {
    this.embedder = new Embedder(cfg.embedding);
  }
  async open(
    createRows?: Record<string, unknown>[],
    signal?: AbortSignal,
  ): Promise<lance.Table | undefined> {
    if (this.table) {
      await this.table.checkoutLatest();
      return this.table;
    }
    const key = await this.embedder.identity(signal);
    this.connection ??= await lance.connect(join(this.cfg.dataDir, "vectors"));
    const name = `segments_${hash(key).slice(0, 20)}`;
    const names = await this.connection.tableNames();
    if (names.includes(name))
      this.table = await this.connection.openTable(name);
    else if (createRows?.length)
      this.table = await this.connection.createTable(name, createRows);
    return this.table;
  }
  async drain(
    log: (s: string) => void = () => {},
    max = Infinity,
  ): Promise<{
    embedded: number;
    cached: number;
    written: number;
    embeddingBatches: number;
    writeBatches: number;
  }> {
    const key = await this.embedder.identity();
    this.store.enqueueMissing(key);
    let embedded = 0,
      cached = 0,
      written = 0,
      embeddingBatches = 0,
      writeBatches = 0;
    const selectPending = this.store.db.prepare(
      `SELECT q.segment_id,q.hash,g.text,g.session_id,g.active,g.start_at,g.end_at,s.source,s.cwd
        FROM vector_queue q JOIN segments g ON g.id=q.segment_id JOIN sessions s ON s.id=g.session_id
        WHERE q.model=? AND q.hash=g.hash LIMIT ?`,
    );
    const selectCached = this.store.db.prepare(
      "SELECT vector,dim FROM vector_cache WHERE model=? AND hash=?",
    );
    const cacheVector = this.store.db.prepare(
      "INSERT OR REPLACE INTO vector_cache VALUES(?,?,?,?)",
    );
    while (written < max) {
      const batch = selectPending.all(
        key,
        Math.min(256, max - written),
      ) as any[];
      if (!batch.length) break;
      const vectors = new Map<string, number[]>();
      const missing = new Map<string, string>();
      for (const p of batch) {
        const hit = selectCached.get(key, p.hash) as any;
        if (hit) {
          const bytes = hit.vector as Uint8Array;
          vectors.set(
            p.hash,
            Array.from(
              new Float32Array(
                bytes.buffer.slice(
                  bytes.byteOffset,
                  bytes.byteOffset + bytes.byteLength,
                ),
              ),
            ),
          );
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
            if (chunk.length && tokens + n > this.cfg.embedding.batchTokens)
              break;
            chunk.push(entry);
            tokens += n;
            offset++;
          }
          const rows = await this.embedder.embed(chunk.map((e) => e[1]));
          this.store.db.exec("BEGIN IMMEDIATE");
          try {
            for (let i = 0; i < chunk.length; i++) {
              const v = rows[i]!;
              vectors.set(chunk[i]![0], v);
              cacheVector.run(
                key,
                chunk[i]![0],
                v.length,
                Buffer.from(new Float32Array(v).buffer),
              );
            }
            this.store.db.exec("COMMIT");
          } catch (e) {
            this.store.db.exec("ROLLBACK");
            throw e;
          }
          embedded += chunk.length;
          embeddingBatches++;
          log(`embedded ${embedded} · awaiting vector write ${batch.length}`);
        }
      }
      const rows = batch.map((p) => ({
        id: p.segment_id,
        hash: p.hash,
        session_id: p.session_id,
        source: p.source,
        cwd: p.cwd,
        active: !!p.active,
        start_at: p.start_at,
        end_at: p.end_at,
        vector: vectors.get(p.hash)!,
      }));
      const existed = await this.open();
      if (existed)
        await existed
          .mergeInsert("id")
          .whenMatchedUpdateAll()
          .whenNotMatchedInsertAll()
          .execute(rows);
      else await this.open(rows);
      this.store.db.exec("BEGIN IMMEDIATE");
      try {
        for (const p of batch) {
          const current = this.store.db
            .prepare("SELECT hash FROM segments WHERE id=?")
            .get(p.segment_id) as any;
          if (current?.hash === p.hash) {
            this.store.db
              .prepare("INSERT OR REPLACE INTO vector_ready VALUES(?,?,?)")
              .run(p.segment_id, key, p.hash);
            this.store.db
              .prepare(
                "DELETE FROM vector_queue WHERE segment_id=? AND model=? AND hash=?",
              )
              .run(p.segment_id, key, p.hash);
          }
        }
        this.store.db.exec("COMMIT");
      } catch (e) {
        this.store.db.exec("ROLLBACK");
        throw e;
      }
      written += batch.length;
      writeBatches++;
      log(`vectors ${written} · new ${embedded} · cached ${cached}`);
    }
    return { embedded, cached, written, embeddingBatches, writeBatches };
  }
  async search(
    query: string,
    f: Filter,
    limit = 200,
    exact = false,
    distinct = false,
    queryEmbedding?: () => Promise<number[]>,
    signal?: AbortSignal,
  ): Promise<RankedSegment[]> {
    signal?.throwIfAborted();
    const table = await this.open(undefined, signal);
    if (!table) return [];
    const key = await this.embedder.identity(signal);
    // Operation IDs carry their kind so existing Lance tables need no schema rewrite.
    const predicates: string[] = [
      f.kind === "operations" ? "id LIKE 'ops:%'" : "id NOT LIKE 'ops:%'",
    ];
    if (f.agent !== undefined) {
      const ids = this.store.db
        .prepare("SELECT session_id FROM session_agents WHERE agent=?")
        .all(f.agent)
        .map((row) => quote(String(row.session_id)));
      if (!ids.length) return [];
      predicates.push(`session_id IN (${ids.join(",")})`);
    }
    if (f.sources?.length)
      predicates.push(`source IN (${f.sources.map(quote).join(",")})`);
    if (f.cwd !== undefined) predicates.push(`cwd=${quote(f.cwd)}`);
    if (f.branches !== "all") predicates.push("active=true");
    if (f.after !== undefined) predicates.push(`end_at>=${f.after}`);
    if (f.before !== undefined) predicates.push(`start_at<=${f.before}`);
    if (f.exclude?.length)
      predicates.push(`session_id NOT IN (${f.exclude.map(quote).join(",")})`);
    const queryVector = await (queryEmbedding
      ? queryEmbedding()
      : this.embedder.query(query, signal));
    let take = Math.max(limit * 2, 64);
    while (true) {
      signal?.throwIfAborted();
      let q = table
        .vectorSearch(queryVector)
        .distanceType("cosine")
        .limit(take);
      if (predicates.length) q = q.where(predicates.join(" AND "));
      if (exact) q = q.bypassVectorIndex();
      else q = q.nprobes(32).refineFactor(4);
      const rows = await q.toArray();
      signal?.throwIfAborted();
      const out: RankedSegment[] = [];
      const hashes = new Set<string>();
      for (const r of rows) {
        const s = this.store.segment(r.id, f);
        if (!s || s.hash !== r.hash) continue;
        const ready = this.store.db
          .prepare(
            "SELECT hash FROM vector_ready WHERE segment_id=? AND model=?",
          )
          .get(s.id, key) as any;
        if (ready?.hash !== s.hash) continue;
        const contentKey = s.kind === "operations" ? s.id : s.hash;
        if (distinct && hashes.has(contentKey)) continue;
        hashes.add(contentKey);
        out.push({ segment: s, score: 1 - r._distance });
      }
      if (out.length >= limit || rows.length < take) return out.slice(0, limit);
      take *= 2;
    }
  }
  close(): void {
    this.table?.close();
    this.connection?.close();
  }
  async optimize(): Promise<void> {
    const table = await this.open();
    if (!table) return;
    // Dead segments remain harmless to correctness, but otherwise occupy candidate slots.
    const alive = new Set(
      (this.store.db.prepare("SELECT id FROM segments").all() as any[]).map(
        (r) => r.id,
      ),
    );
    const dead: string[] = [];
    for await (const batch of table.query().select(["id"])) {
      for (const row of batch.toArray())
        if (!alive.has(row.id)) dead.push(row.id);
      if (dead.length >= 500) {
        await table.delete(`id IN (${dead.splice(0).map(quote).join(",")})`);
      }
    }
    if (dead.length) await table.delete(`id IN (${dead.map(quote).join(",")})`);
    const count = await table.countRows();
    if (count >= 1000) {
      await table.createIndex("vector", {
        config: lance.Index.ivfFlat({
          distanceType: "cosine",
          numPartitions: Math.max(1, Math.floor(Math.sqrt(count))),
        }),
      });
      for (const column of ["source", "cwd", "active"])
        await table.createIndex(column, { config: lance.Index.btree() });
    }
    await table.optimize();
  }
}
function combinedSignal(timeout: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
