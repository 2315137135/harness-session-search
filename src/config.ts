import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Source } from "./types.js";
import { writeFileAtomicSync } from "./util.js";

export interface Config {
  dataDir: string;
  roots: Partial<Record<Source, string>>;
  embedding: {
    enabled: boolean; baseUrl: string; model: string; revision: string;
    queryInstruction: string; batchTokens: number;
    provider?: "ollama" | "openai"; apiKey?: string; apiKeyEnv?: string;
  };
}

const STRING_EMBEDDING_FIELDS = ["baseUrl", "model", "revision", "queryInstruction", "apiKey", "apiKeyEnv"] as const;

function readConfig(file: string): Partial<Config> & Record<string, unknown> {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let value: any;
  try { value = JSON.parse(text); } catch {
    throw new Error(`Invalid JSON in ${file}; correct the configuration file`);
  }
  const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  const invalid = (field: string): never => { throw new Error(`Invalid configuration field ${field} in ${file}`); };
  if (!isObj(value)) invalid("root");
  if (value.roots !== undefined) {
    if (!isObj(value.roots)) invalid("roots");
    for (const path of Object.values(value.roots)) if (typeof path !== "string") invalid("roots");
  }
  const e = value.embedding;
  if (e !== undefined) {
    if (!isObj(e)) invalid("embedding");
    if (e.enabled !== undefined && typeof e.enabled !== "boolean") invalid("embedding.enabled");
    if (e.provider !== undefined && !["openai", "ollama"].includes(e.provider)) invalid("embedding.provider");
    for (const field of STRING_EMBEDDING_FIELDS)
      if (e[field] !== undefined && typeof e[field] !== "string") invalid(`embedding.${field}`);
    if (e.batchTokens !== undefined && (!Number.isSafeInteger(e.batchTokens) || e.batchTokens < 1))
      invalid("embedding.batchTokens");
  }
  return value;
}

export function config(overrides: Partial<Config> = {}): Config {
  const dataDir = overrides.dataDir ?? process.env.SESS_DATA_DIR ?? join(homedir(), ".local", "share", "session-search");
  const saved = readConfig(join(dataDir, "config.json"));
  return {
    dataDir,
    roots: saved.roots ?? {},
    embedding: {
      enabled: false,
      provider: "ollama",
      baseUrl: process.env.SESS_EMBED_URL ?? "http://127.0.0.1:11434",
      model: process.env.SESS_EMBED_MODEL ?? "qwen3-embedding:0.6b",
      revision: process.env.SESS_EMBED_REVISION ?? "qwen3-embedding:0.6b",
      queryInstruction: "Retrieve past coding conversations that answer the user's question.",
      batchTokens: 6000,
      ...saved.embedding,
    },
    ...overrides,
  };
}

export function saveEmbedding(dataDir: string, embedding: Config["embedding"]): void {
  const file = join(dataDir, "config.json");
  const saved = readConfig(file);
  writeFileAtomicSync(file, `${JSON.stringify({ ...saved, embedding }, null, 2)}\n`);
}
