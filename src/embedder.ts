import type { Config } from "./config.js";
import { hash } from "./util.js";

export function normalize(values: number[]): number[] {
  if (!values.length || values.some((x) => !Number.isFinite(x)))
    throw new Error("Embedding contains invalid values");
  const scale = values.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
  if (!scale) throw new Error("Embedding has zero norm");
  const norm = Math.sqrt(values.reduce((s, v) => s + (v / scale) ** 2, 0));
  return values.map((v) => v / scale / norm);
}

export function embeddingEndpoint(cfg: Config["embedding"]): string {
  let url: URL;
  try { url = new URL(cfg.baseUrl); } catch {
    throw new Error("Embedding URL must be an absolute HTTP(S) URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("Embedding URL must use HTTP(S), without credentials, query parameters or fragments");
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/embeddings")) url.pathname += "/embeddings";
  return url.toString();
}

const combinedSignal = (timeout: number, signal?: AbortSignal): AbortSignal => {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
};

function normalizeRows(rows: unknown[], expectedCount: number): number[][] {
  if (rows.length !== expectedCount) throw new Error("Embedding result count mismatch");
  const normalized = rows.map((v) => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== "number")) throw new Error("Invalid embedding response");
    return normalize(v);
  });
  if (normalized.some((v) => v.length !== normalized[0]!.length)) throw new Error("Embedding dimension mismatch");
  return normalized;
}

export class Embedder {
  private key?: string;
  constructor(readonly cfg: Config["embedding"]) {}

  async identity(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.key) return this.key;
    if (this.cfg.provider === "openai") {
      const endpoint = embeddingEndpoint(this.cfg);
      this.key = `${this.cfg.model}@${hash(`${endpoint}:${this.cfg.model}:${this.cfg.revision}:${this.cfg.queryInstruction}:openai-l2-v1`).slice(0, 16)}`;
      return this.key;
    }
    embeddingEndpoint(this.cfg);
    const body = await this.fetchJson(
      `${this.cfg.baseUrl.replace(/\/$/, "")}/api/tags`,
      { headers: this.headers() },
      10_000,
      "Embedding model inventory",
      signal,
    );
    const model = body.models?.find((m: any) => m.name === this.cfg.model || m.model === this.cfg.model);
    if (!model?.digest) throw new Error(`Embedding model not installed: ${this.cfg.model}`);
    this.key = `${this.cfg.model}@${hash(`${model.digest}:${this.cfg.revision}:l2-v1`).slice(0, 16)}`;
    return this.key;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    signal?.throwIfAborted();
    const isOpenAI = this.cfg.provider === "openai";
    const endpoint = embeddingEndpoint(this.cfg);
    const url = isOpenAI ? endpoint : `${this.cfg.baseUrl.replace(/\/$/, "")}/api/embed`;
    const payload = isOpenAI
      ? { model: this.cfg.model, input: texts, encoding_format: "float" }
      : { model: this.cfg.model, input: texts, truncate: false, keep_alive: "10m", options: { num_ctx: 4096 } };
    const body = await this.fetchJson(
      url,
      { method: "POST", headers: this.headers(), body: JSON.stringify(payload) },
      180_000,
      isOpenAI ? "Embedding API" : "Embedding",
      signal,
    );
    if (!isOpenAI) {
      if (!Array.isArray(body.embeddings)) throw new Error("Embedding result count mismatch");
      return normalizeRows(body.embeddings, texts.length);
    }
    if (!Array.isArray(body.data) || body.data.length !== texts.length) throw new Error("Embedding result count mismatch");
    const ordered = new Array<unknown>(texts.length);
    for (const item of body.data) {
      if (!Number.isInteger(item.index) || item.index < 0 || item.index >= texts.length || ordered[item.index] !== undefined)
        throw new Error("Embedding API returned invalid or duplicate indices");
      ordered[item.index] = item.embedding;
    }
    return normalizeRows(ordered, texts.length);
  }

  async query(text: string, signal?: AbortSignal): Promise<number[]> {
    const prompt = this.cfg.queryInstruction ? `Instruct: ${this.cfg.queryInstruction}\nQuery: ${text}` : text;
    return (await this.embed([prompt], signal))[0]!;
  }

  private async fetchJson(url: string, init: RequestInit, timeoutMs: number, label: string, signal?: AbortSignal): Promise<any> {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: combinedSignal(timeoutMs, signal), redirect: "error" });
    } catch (error) {
      signal?.throwIfAborted();
      if (label === "Embedding API")
        throw new Error("Embedding API connection failed or timed out; check the service URL and network");
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (label === "Embedding model inventory") throw new Error(`${label}: HTTP ${response.status}`);
      throw new Error(`${label} HTTP ${response.status}; check the URL, model and API key`);
    }
    try { return await response.json(); } catch {
      throw new Error(`${label === "Embedding" ? "Embedding service" : label} returned invalid JSON`);
    }
  }

  private headers(): Record<string, string> {
    const variable = this.cfg.apiKeyEnv;
    const key = variable ? process.env[variable] : process.env.SESS_EMBED_API_KEY || this.cfg.apiKey;
    if (variable && !key) throw new Error(`Embedding API key environment variable is not set: ${variable}`);
    return { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  }
}
