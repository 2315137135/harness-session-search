import { join } from "node:path";
import { config, saveEmbedding, type Config } from "./config.js";
import { Embedder, embeddingEndpoint } from "./vectors.js";

export interface EmbeddingOptions {
  provider?: string;
  url?: string;
  model?: string;
  apiKeyEnv?: string;
  revision?: string;
  queryInstruction?: string;
  status?: boolean;
  disable?: boolean;
}

export function embeddingSummary(cfg: Config, dimension?: number) {
  const e = cfg.embedding;
  return {
    enabled: e.enabled,
    provider: e.provider ?? "ollama",
    url: safeUrl(e.baseUrl),
    model: e.model,
    revision: e.revision,
    credentials: e.apiKeyEnv
      ? `env:${e.apiKeyEnv}`
      : process.env.SESS_EMBED_API_KEY
        ? "env:SESS_EMBED_API_KEY"
        : e.apiKey
          ? "saved"
          : "none",
    dimension,
    configFile: join(cfg.dataDir, "config.json"),
    text: e.enabled
      ? `语义搜索已开启 · ${e.provider ?? "ollama"}\n服务：${safeUrl(e.baseUrl)}\n模型：${e.model}${dimension ? ` · ${dimension} 维` : ""}\n配置：${join(cfg.dataDir, "config.json")}\n运行 sess index 导入并补齐向量；已有索引只需 sess index --vectors。关键词搜索始终可用。`
      : `语义搜索未开启，使用关键词搜索。\n运行 sess config embedding 配置嵌入服务。\n配置：${join(cfg.dataDir, "config.json")}`,
  };
}

export function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "(invalid URL)";
  }
}

export async function validateEmbedding(
  embedding: Config["embedding"],
  signal?: AbortSignal,
): Promise<number> {
  if (!embedding.baseUrl.trim() || !embedding.model.trim())
    throw new Error("Both API URL and embedding model ID are required");
  embeddingEndpoint(embedding);
  if (embedding.apiKeyEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(embedding.apiKeyEnv))
      throw new Error("Invalid API key environment variable name");
    if (!process.env[embedding.apiKeyEnv])
      throw new Error(
        `API key environment variable is not set: ${embedding.apiKeyEnv}`,
      );
  }
  const embedder = new Embedder(embedding);
  const validationSignal = AbortSignal.any([
    ...(signal ? [signal] : []),
    AbortSignal.timeout(20_000),
  ]);
  await embedder.identity(validationSignal);
  const docs = await embedder.embed(
    [
      "A short test conversation about session search.",
      "查找以前讨论过的会话。",
    ],
    validationSignal,
  );
  const query = await embedder.query(
    "Find a previous conversation",
    validationSignal,
  );
  if (query.length !== docs[0].length)
    throw new Error("Query and document embedding dimensions differ");
  validationSignal.throwIfAborted();
  return query.length;
}

export function queryInstruction(model: string): string {
  return /qwen3.*embedding/i.test(model)
    ? "Retrieve past coding conversations that answer the user's question."
    : "";
}

export async function configureEmbedding(
  cfg: Config,
  options: EmbeddingOptions,
) {
  const fields = [
    options.provider,
    options.url,
    options.model,
    options.apiKeyEnv,
    options.revision,
    options.queryInstruction,
  ];
  if (options.status || options.disable) {
    if (
      (options.status && options.disable) ||
      fields.some((x) => x !== undefined)
    )
      throw new Error("Use --status or --disable on its own");
    if (options.disable)
      saveEmbedding(cfg.dataDir, { ...cfg.embedding, enabled: false });
    return embeddingSummary(
      options.disable ? config({ dataDir: cfg.dataDir }) : cfg,
    );
  }
  if (!fields.some((x) => x !== undefined))
    throw new Error(
      "Use sess config in a terminal, or sess config embedding --provider <openai|ollama> --url <url> --model <model>; view settings with sess config embedding --status",
    );
  const provider = options.provider ?? cfg.embedding.provider ?? "ollama";
  if (provider !== "openai" && provider !== "ollama")
    throw new Error("Provider must be openai or ollama");
  const same = provider === (cfg.embedding.provider ?? "ollama");
  const baseUrl = (options.url ?? (same ? cfg.embedding.baseUrl : "")).trim();
  const model = (options.model ?? (same ? cfg.embedding.model : "")).trim();
  if (!baseUrl || !model)
    throw new Error("Both API URL and embedding model ID are required");
  const embedding: Config["embedding"] = {
    ...cfg.embedding,
    enabled: true,
    provider,
    baseUrl,
    model,
    revision:
      options.revision ??
      (same && model === cfg.embedding.model ? cfg.embedding.revision : model),
    queryInstruction:
      options.queryInstruction ??
      (same && model === cfg.embedding.model
        ? cfg.embedding.queryInstruction
        : queryInstruction(model)),
    apiKey: undefined,
    apiKeyEnv: undefined,
  };
  if (options.apiKeyEnv) embedding.apiKeyEnv = options.apiKeyEnv;
  else if (same && baseUrl === cfg.embedding.baseUrl) {
    embedding.apiKey = cfg.embedding.apiKey;
    embedding.apiKeyEnv = cfg.embedding.apiKeyEnv;
  }
  const dimension = await validateEmbedding(embedding);
  saveEmbedding(cfg.dataDir, embedding);
  return embeddingSummary(config({ dataDir: cfg.dataDir }), dimension);
}
