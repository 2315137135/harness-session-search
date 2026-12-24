import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { runCli } from "../src/cli.js";
import { type Config, config } from "../src/config.js";
import { operationSegments } from "../src/operations.js";
import { segmentTranscript } from "../src/segments.js";
import {
  type ReadOptions,
  type Result,
  SessionService,
} from "../src/service.js";
import type { Message, SessionInfo, Transcript } from "../src/types.js";

export const DEFAULT_PI_TS = "2026-12-04T12:00:00.000Z";

export const SESSION_ENV_KEYS = [
  "SESS_SESSION_ID",
  "CODEX_THREAD_ID",
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
] as const;

export function useTempDir(t: TestContext, prefix = "sess-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function withEnv(
  t: TestContext,
  patch: Record<string, string | undefined>,
): void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export function clearSessionEnv(
  t: TestContext,
  extra: Record<string, string | undefined> = {},
): void {
  const patch: Record<string, string | undefined> = {};
  for (const key of SESSION_ENV_KEYS) patch[key] = undefined;
  withEnv(t, { ...patch, ...extra });
}

export function useService(
  t: TestContext,
  opts: {
    prefix?: string;
    dataDir?: string;
    roots?: Partial<Config["roots"]>;
    embedding?: Partial<Config["embedding"]>;
  } = {},
) {
  const dir = useTempDir(t, opts.prefix ?? "sess-svc-");
  const dataDir = opts.dataDir ?? dir;
  const base = config({ dataDir });
  const cfg = config({
    dataDir,
    roots: opts.roots ? { ...base.roots, ...opts.roots } : base.roots,
    embedding: {
      ...base.embedding,
      enabled: false,
      model: "test",
      revision: "test",
      queryInstruction: "",
      batchTokens: 6000,
      ...opts.embedding,
    },
  });
  const service = new SessionService(cfg);
  t.after(() => service.close());
  return { dir, service, cfg };
}

export function makeMessage(
  seq: number,
  text: string,
  overrides: Partial<Message> = {},
): Message {
  const role = overrides.role ?? "assistant";
  return {
    nativeId: `m${seq}`,
    seq,
    role,
    text,
    ts: seq * 1000,
    active: true,
    branch: "main",
    final: role === "assistant",
    injected: false,
    tools: [],
    locator: `m${seq}`,
    ...overrides,
  };
}

export function makeTranscript(
  id: string,
  messages: Message[],
  infoOverrides: Partial<SessionInfo> = {},
  extra: Partial<Pick<Transcript, "calls" | "capabilities">> = {},
): Transcript {
  return {
    info: {
      source: "pi",
      nativeId: id,
      title: id,
      cwd: "/project",
      createdAt: 0,
      updatedAt: 10_000,
      locator: id,
      stamp: "a",
      ...infoOverrides,
    },
    messages,
    capabilities: extra.capabilities ?? {
      toolCalls: true,
      toolResults: true,
      branches: true,
    },
    ...(extra.calls ? { calls: extra.calls } : {}),
  };
}

export function putTranscript(
  service: SessionService,
  tr: Transcript,
): Transcript {
  service.store.put(tr, segmentTranscript(tr), "");
  return tr;
}

export async function putTranscriptWithOps(
  service: SessionService,
  tr: Transcript,
): Promise<Transcript> {
  service.store.put(
    tr,
    [...segmentTranscript(tr), ...(await operationSegments(tr))],
    "",
  );
  return tr;
}

export const toJsonl = (rows: unknown[], tail = ""): string =>
  `${rows.map((r) => JSON.stringify(r)).join("\n")}\n${tail}`;

export const piHeader = (
  id = "session-native",
  version = 3,
  cwd = "/project",
  extra: Record<string, unknown> = {},
  timestamp = DEFAULT_PI_TS,
) => ({ type: "session", id, version, timestamp, cwd, ...extra });

export const piRow = (
  id: string,
  parentId: string | null,
  role: string,
  content: unknown,
  extra: Record<string, unknown> = {},
  timestamp = DEFAULT_PI_TS,
) => ({
  type: "message",
  id,
  parentId,
  timestamp,
  message: { role, content, timestamp: Date.parse(timestamp), ...extra },
});

export const piToolCall = (
  id: string,
  name: string,
  args: Record<string, unknown>,
) => ({ type: "toolCall", id, name, arguments: args });

export const piBashCall = (command: string, id = command) =>
  piToolCall(id, "bash", { command });

export function piToolTurn(opts: {
  id: string;
  resId?: string;
  parentId: string | null;
  callId?: string;
  tool?: string;
  args?: Record<string, unknown>;
  command?: string;
  result: unknown;
  isError?: boolean;
  timestamp?: string;
}): [unknown, unknown] {
  const tool = opts.tool ?? "bash";
  const callId = opts.callId ?? opts.command ?? opts.id;
  const args = opts.args ?? { command: opts.command ?? opts.id };
  const resId = opts.resId ?? `${opts.id}_r`;
  const ts = opts.timestamp ?? DEFAULT_PI_TS;
  return [
    piRow(
      opts.id,
      opts.parentId,
      "assistant",
      [piToolCall(callId, tool, args)],
      {},
      ts,
    ),
    piRow(
      resId,
      opts.id,
      "toolResult",
      opts.result,
      { toolCallId: callId, toolName: tool, isError: opts.isError ?? false },
      ts,
    ),
  ];
}

export async function writePiSession(
  dir: string,
  filename: string,
  rows: unknown[],
  tail = "",
): Promise<string> {
  const path = join(dir, filename);
  await writeFile(path, toJsonl(rows, tail));
  return path;
}

export interface CliExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class CliError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

export async function execCliInProc(
  argv: string[],
  env?: Record<string, string | undefined>,
): Promise<CliExecResult> {
  const saved = new Map<string, string | undefined>();
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      saved.set(k, process.env[k]);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  let stdout = "";
  let stderr = "";
  const prevExitCode = process.exitCode;
  try {
    const code = await runCli(argv, {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    return { code, stdout, stderr };
  } finally {
    process.exitCode = prevExitCode;
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function cliText(
  dataDir: string,
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<CliExecResult> {
  const res = await execCliInProc(["--data-dir", dataDir, ...args], env);
  if (res.code !== 0)
    throw new CliError(res.stderr || res.stdout, res.code, res.stdout, res.stderr);
  return res;
}

export async function cliJson(
  dataDir: string,
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<any> {
  const res = await execCliInProc(
    ["--data-dir", dataDir, "--json", ...args],
    env,
  );
  if (res.code !== 0)
    throw new CliError(res.stderr || res.stdout, res.code, res.stdout, res.stderr);
  return JSON.parse(res.stdout);
}

export function execCliSpawn(
  argv: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {},
): Promise<CliExecResult> {
  return new Promise((accept, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        "tsx",
        resolve("src/cli.ts"),
        ...argv,
      ],
      { env: opts.env ?? process.env, timeout: opts.timeout },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (v) => {
      stdout += v;
    });
    child.stderr.on("data", (v) => {
      stderr += v;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      const exit = code ?? 1;
      if (exit !== 0)
        reject(new CliError(stderr || stdout, exit, stdout, stderr));
      else accept({ code: 0, stdout, stderr });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export async function drainRaw(
  service: SessionService,
  opts: Omit<ReadOptions, "view" | "cursor"> & { maxPages?: number },
  onPage?: (page: Result) => void | Promise<void>,
): Promise<string> {
  const { maxPages = 30, ...readOpts } = opts;
  let text = "";
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await service.read({ ...readOpts, view: "raw", cursor });
    if (++pages >= maxPages) throw new Error("raw pagination did not advance");
    if (onPage) await onPage(page);
    text +=
      page.raw?.text ??
      page.toolEntries?.map((e) => e.text).join("") ??
      page.messages?.map((m) => m.text).join("") ??
      "";
    cursor = page.nextCursor;
  } while (cursor);
  return text;
}

export async function readJsonBody(req: IncomingMessage): Promise<any> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
}

export async function startMockEmbedServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; port: number; server: Server }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, port, server };
}
