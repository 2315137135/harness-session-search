import type { ChildProcessWithoutNullStreams } from "node:child_process";
import spawn from "cross-spawn";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { operationArguments } from "../operations.js";
import type {
  Adapter,
  DiscoverOptions,
  Message,
  Part,
  RawMessage,
  SessionInfo,
  Transcript,
  ToolCall,
} from "../types.js";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectValue)
    : {};
const array = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const string = (value: unknown): string =>
  typeof value === "string" ? value : "";
const seconds = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value * 1000 : 0;
const json = (value: unknown): string => JSON.stringify(value) ?? "null";

export interface CodexRpc {
  request(method: string, params: ObjectValue): Promise<unknown>;
  close(): Promise<void>;
}

export interface CodexAdapterOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  pageSize?: number;
  rpc?: CodexRpc;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const readMethods = new Set([
  "initialize",
  "thread/list",
  "thread/read",
  "thread/turns/list",
  "thread/items/list",
  "thread/items/read",
]);
const toolTypes = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "imageView",
  "imageGeneration",
  "functionCallOutput",
  "sleep",
]);

class AppServer implements CodexRpc {
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private nextId = 0;
  private closed = false;
  private stderr = "";
  private pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(private readonly options: CodexAdapterOptions) {}

  private fail(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private start(): Promise<void> {
    if (this.closed)
      return Promise.reject(new Error("Codex adapter is closed"));
    return (this.ready ??= (async () => {
      const command = this.options.command ?? "codex";
      const child = (this.child = spawn(
        command,
        this.options.args ?? ["app-server"],
        {
          env: this.options.env ?? process.env,
          stdio: ["pipe", "pipe", "pipe"],
        },
      ) as ChildProcessWithoutNullStreams);
      child.stderr.on("data", (chunk: Buffer) => {
        this.stderr = (this.stderr + chunk.toString()).slice(-4096);
      });
      child.on("error", (error: NodeJS.ErrnoException) =>
        this.fail(
          new Error(
            `Cannot start Codex (${command}): ${error.message}. Check that codex --version works in the same terminal as sess.`,
            { cause: error },
          ),
        ),
      );
      child.stdin.on("error", (error) => this.fail(error));
      child.on("exit", (code, signal) =>
        this.fail(
          new Error(
            `Codex app-server exited (${code ?? signal}): ${this.stderr}`,
          ),
        ),
      );
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        let response: ObjectValue;
        try {
          response = object(JSON.parse(line));
        } catch {
          this.fail(new Error("Codex app-server returned invalid JSONL"));
          child.kill();
          return;
        }
        if (typeof response.method === "string") {
          if (response.id !== undefined)
            child.stdin.write(
              json({
                id: response.id,
                error: {
                  code: -32601,
                  message: "Read-only client does not handle server requests",
                },
              }) + "\n",
            );
          return;
        }
        if (typeof response.id !== "number") return;
        const pending = this.pending.get(response.id);
        if (!pending) return;
        this.pending.delete(response.id);
        clearTimeout(pending.timer);
        if (response.error) {
          const error = object(response.error);
          pending.reject(
            new RpcError(Number(error.code), string(error.message)),
          );
        } else pending.resolve(response.result);
      });
      await this.send("initialize", {
        clientInfo: {
          name: "session_search",
          title: "Session Search",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: true },
      });
      child.stdin.write(json({ method: "initialized", params: {} }) + "\n");
    })());
  }

  private send(method: string, params: ObjectValue): Promise<unknown> {
    if (!readMethods.has(method))
      return Promise.reject(new Error(`Non-read-only Codex method: ${method}`));
    if (!this.child || this.child.exitCode !== null || this.child.killed)
      return Promise.reject(new Error("Codex app-server is not running"));
    return new Promise((resolveRequest, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.fail(new Error(`Codex RPC timed out: ${method}`));
        this.child?.kill();
      }, this.options.timeoutMs ?? 30_000);
      this.pending.set(id, { resolve: resolveRequest, reject, timer });
      this.child!.stdin.write(json({ id, method, params }) + "\n");
    });
  }

  async request(method: string, params: ObjectValue): Promise<unknown> {
    await this.start();
    return this.send(method, params);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.fail(new Error("Codex adapter closed"));
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
      child.stdin.end();
      child.kill("SIGTERM");
    });
  }
}

function unsupported(error: unknown): boolean {
  return (
    error instanceof Error &&
    ((error instanceof RpcError && error.code === -32601) ||
      /(?:unknown|unsupported|not supported|not found|unrecognized)\s+(?:rpc\s+)?(?:method|request)|(?:method|pagination|item listing|items\/list|turns\/list).*?(?:unsupported|not supported|not available)/i.test(
        error.message,
      ))
  );
}

function locator(id: string): string {
  return `codex://thread/${encodeURIComponent(id)}`;
}

function sessionInfo(thread: ObjectValue): SessionInfo {
  const nativeId = string(thread.id);
  if (!nativeId) throw new Error("Codex returned a thread without an ID");
  return {
    source: "codex",
    nativeId,
    title: string(thread.name) || string(thread.preview),
    cwd: string(thread.cwd),
    createdAt: seconds(thread.createdAt),
    updatedAt: seconds(thread.updatedAt),
    locator: locator(nativeId),
    parentSessionId: string(thread.forkedFromId)
      ? `codex:${string(thread.forkedFromId)}`
      : undefined,
    activity:
      thread.archived === true
        ? "archived"
        : object(thread.status).type === "active"
          ? "active"
          : object(thread.status).type === "idle"
            ? "idle"
            : undefined,
    stamp: String(seconds(thread.updatedAt)),
    native: Object.fromEntries(
      Object.entries(thread).filter(([key]) => key !== "turns"),
    ),
  };
}

type ItemEntry = {
  turnId: string;
  item: ObjectValue;
  ts: number;
  outputError?: string;
};
type History = { info: SessionInfo; entries: ItemEntry[] };

function itemIdentity(turnId: string, item: ObjectValue): string {
  const id = `${turnId}/${string(item.id)}${toolTypes.has(string(item.type)) ? `/${string(item.type)}` : ""}`;
  const channel = string(item.channel) || string(item.phase);
  return channel ? `${id}/${channel}` : id;
}

export class CodexAdapter implements Adapter {
  readonly source = "codex" as const;
  private readonly rpc: CodexRpc;
  private readonly pageSize: number;
  constructor(options: CodexAdapterOptions = {}) {
    this.rpc = options.rpc ?? new AppServer(options);
    this.pageSize = options.pageSize ?? 100;
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize < 1)
      throw new Error("Codex pageSize must be a positive integer");
  }

  private async *pages(
    method: string,
    params: ObjectValue,
  ): AsyncIterable<ObjectValue> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = object(
        await this.rpc.request(method, {
          ...params,
          limit: this.pageSize,
          ...(cursor ? { cursor } : {}),
        }),
      );
      if (!Array.isArray(page.data))
        throw new Error(`Invalid Codex ${method} page`);
      for (const entry of page.data) yield object(entry);
      cursor = string(page.nextCursor) || undefined;
      if (cursor && seen.has(cursor))
        throw new Error(`Codex ${method} repeated pagination cursor`);
      if (cursor) seen.add(cursor);
    } while (cursor);
  }

  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    if (options.ids?.length === 0) return;
    const ids = options.ids;
    const seen = new Set<string>();
    for (const archived of [false, true]) {
      for await (const thread of this.pages("thread/list", {
        archived,
        modelProviders: [],
        sortKey: "updated_at",
        sortDirection: "desc",
        sourceKinds: [
          "cli",
          "vscode",
          "exec",
          "appServer",
          "subAgent",
          "subAgentReview",
          "subAgentCompact",
          "subAgentThreadSpawn",
          "subAgentOther",
          "unknown",
        ],
        ...(options.root ? { cwd: resolve(options.root) } : {}),
      })) {
        const id = string(thread.id);
        if (
          seen.has(id) ||
          (ids && !ids.some((fragment) => id.includes(fragment))) ||
          (options.root &&
            resolve(string(thread.cwd)) !== resolve(options.root))
        )
          continue;
        seen.add(id);
        yield sessionInfo({ ...thread, archived });
      }
    }
  }

  private async threadInfo(id: string): Promise<ObjectValue> {
    const thread = object(
      object(
        await this.rpc.request("thread/read", {
          threadId: id,
          includeTurns: false,
        }),
      ).thread,
    );
    if (thread.id !== id)
      throw new Error("Codex thread/read returned a different thread");
    return thread;
  }

  async lookup(
    nativeId: string,
    root?: string,
  ): Promise<SessionInfo | undefined> {
    const thread = await this.threadInfo(nativeId);
    if (root && resolve(string(thread.cwd)) !== resolve(root)) return;
    return sessionInfo(thread);
  }

  async inspect(info: SessionInfo): Promise<SessionInfo> {
    const thread = await this.threadInfo(info.nativeId);
    return sessionInfo({
      ...thread,
      archived: thread.archived ?? info.activity === "archived",
    });
  }

  private async turns(
    info: SessionInfo,
    full: boolean,
  ): Promise<ObjectValue[]> {
    let turns: ObjectValue[] = [];
    try {
      for await (const turn of this.pages("thread/turns/list", {
        threadId: info.nativeId,
        sortDirection: "asc",
        itemsView: full ? "full" : "notLoaded",
      }))
        turns.push(turn);
    } catch (error) {
      if (!unsupported(error)) throw error;
      const legacy = object(
        object(
          await this.rpc.request("thread/read", {
            threadId: info.nativeId,
            includeTurns: true,
          }),
        ).thread,
      );
      if (legacy.id !== info.nativeId || !Array.isArray(legacy.turns))
        throw new Error("Codex cannot provide complete read-only history");
      turns = legacy.turns.map(object);
    }
    return turns;
  }

  private async history(
    info: SessionInfo,
    toolResults = false,
  ): Promise<History> {
    const thread = await this.threadInfo(info.nativeId);
    let turns = await this.turns(info, toolResults);
    const turnById = new Map(turns.map((turn) => [string(turn.id), turn]));
    const entries: ItemEntry[] = [];
    try {
      for await (const entry of this.pages("thread/items/list", {
        threadId: info.nativeId,
        sortDirection: "asc",
      })) {
        const item = object(entry.item);
        const turnId = string(entry.turnId);
        const saved: ItemEntry = {
          turnId,
          item,
          ts: this.itemTime(entry, item, turnById.get(turnId), info),
        };
        if (
          toolResults &&
          entry.outputDeferred === true &&
          toolTypes.has(string(item.type))
        ) {
          await this.hydrateOutput(info, saved, turnById.get(turnId));
        }
        entries.push(saved);
      }
    } catch (error) {
      if (!unsupported(error)) throw error;
      entries.length = 0;
      if (!toolResults) turns = await this.turns(info, true);
      for (const turn of turns) {
        if (turn.itemsView && turn.itemsView !== "full")
          throw new Error(
            "Codex returned summarized history without item pagination",
          );
        for (const item of array(turn.items).map(object))
          entries.push({
            turnId: string(turn.id),
            item,
            ts: this.itemTime({}, item, turn, info),
          });
      }
    }
    const unique = new Map<string, ItemEntry>();
    for (const entry of entries) {
      if (!entry.turnId || !string(entry.item.id))
        throw new Error("Codex history item has no stable turn/item ID");
      unique.set(itemIdentity(entry.turnId, entry.item), entry);
    }
    const saved = [...unique.values()];
    const freshInfo = sessionInfo({
      ...thread,
      archived: thread.archived ?? info.activity === "archived",
    });
    return { info: freshInfo, entries: saved };
  }

  private async hydrateOutput(
    info: SessionInfo,
    entry: ItemEntry,
    turn: ObjectValue | undefined,
  ): Promise<void> {
    const id = string(entry.item.id);
    try {
      const result = object(
        await this.rpc.request("thread/items/read", {
          threadId: info.nativeId,
          turnId: entry.turnId,
          itemIds: [id],
        }),
      );
      const saved = array(result.data)
        .map(object)
        .find(
          (value) =>
            value.turnId === entry.turnId && object(value.item).id === id,
        );
      if (!saved || saved.outputDeferred === true)
        throw new Error(
          "thread/items/read did not return the complete saved item",
        );
      entry.item = object(saved.item);
      entry.ts = this.itemTime(saved, entry.item, turn, info);
    } catch (error) {
      const full =
        turn?.itemsView === "full"
          ? array(turn.items)
              .map(object)
              .find((item) => item.id === id)
          : undefined;
      if (
        full &&
        [
          "aggregatedOutput",
          "result",
          "error",
          "contentItems",
          "output",
          "changes",
          "agentsStates",
        ].some((key) => full[key] !== undefined && full[key] !== null)
      ) {
        entry.item = full;
        return;
      }
      entry.outputError = `Codex saved tool result ${entry.turnId}/${id} is unavailable through the public API: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private itemTime(
    entry: ObjectValue,
    item: ObjectValue,
    turn: ObjectValue | undefined,
    info: SessionInfo,
  ): number {
    for (const value of [
      entry.startedAtMs,
      item.startedAtMs,
      entry.completedAtMs,
      item.completedAtMs,
    ]) {
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
    return seconds(turn?.startedAt) || info.createdAt;
  }

  private normalize(
    info: SessionInfo,
    history: History,
    withRaw = true,
  ): { messages: Message[]; raw: RawMessage[]; calls: ToolCall[] } {
    const messages: Message[] = [],
      raw: RawMessage[] = [],
      calls: ToolCall[] = [];
    let seq = 0;
    const branch = info.nativeId;
    for (const { turnId, item, ts, outputError } of history.entries) {
      const nativeId = itemIdentity(turnId, item);
      const type = string(item.type);
      if (type === "userMessage" || type === "agentMessage") {
        const text =
          type === "agentMessage"
            ? string(item.text)
            : array(item.content)
                .map(object)
                .filter((part) => part.type === "text")
                .map((part) => string(part.text))
                .join("");
        if (!text) continue;
        const role =
          type === "userMessage" ? ("user" as const) : ("assistant" as const);
        const channel = string(item.channel) || string(item.phase);
        const final =
          role === "assistant" &&
          (channel === "final" || channel === "final_answer");
        const message: Message = {
          nativeId,
          seq: ++seq,
          role,
          text,
          ts,
          final,
          injected: false,
          active: true,
          branch,
          tools: [],
          locator: `${info.locator}#turn=${encodeURIComponent(turnId)}&item=${encodeURIComponent(string(item.id))}${channel ? `&channel=${encodeURIComponent(channel)}` : ""}`,
        };
        messages.push(message);
        if (withRaw)
          raw.push({ nativeId, seq, role, text, ts, part: "dialogue" });
        continue;
      }
      if (
        [
          "reasoning",
          "plan",
          "hookPrompt",
          "contextCompaction",
          "enteredReviewMode",
          "exitedReviewMode",
        ].includes(type)
      )
        continue;
      if (!toolTypes.has(type)) continue;
      const name = string(item.tool) || string(item.name) || type;
      const preceding = messages.at(-1);
      if (preceding) preceding.tools.push(name);
      if (type !== "functionCallOutput") {
        calls.push({
          name: type === "commandExecution" ? "exec_command" : name,
          arguments: operationArguments(
            type === "commandExecution"
              ? { command: item.command, cwd: item.cwd }
              : (item.arguments ??
                  item.input ?? { path: item.path, cwd: item.cwd }),
          ),
          nativeId,
          seq,
          ts,
          active: true,
          branch,
          injected: false,
        });
      }
      if (!withRaw) continue;
      const callFields = { ...item };
      const resultFields: ObjectValue = {};
      for (const key of [
        "aggregatedOutput",
        "exitCode",
        "result",
        "error",
        "contentItems",
        "success",
        "output",
        "agentsStates",
      ]) {
        if (item[key] !== undefined && item[key] !== null)
          resultFields[key] = item[key];
        delete callFields[key];
      }
      if (type === "fileChange") {
        resultFields.changes = item.changes;
        resultFields.status = item.status;
      }
      const callId =
        typeof item.id === "string" && item.id
          ? item.id
          : typeof item.call_id === "string" && item.call_id
            ? item.call_id
            : undefined;
      const toolName =
        typeof item.name === "string" && item.name
          ? item.name
          : typeof item.tool === "string" && item.tool
            ? item.tool
            : type || undefined;
      const exitCode =
        typeof resultFields.exitCode === "number"
          ? resultFields.exitCode
          : undefined;
      const isError =
        resultFields.success === false ||
        resultFields.error !== undefined ||
        (exitCode !== undefined && exitCode !== 0)
          ? true
          : resultFields.success === true || exitCode === 0
            ? false
            : undefined;
      if (type !== "functionCallOutput")
        raw.push({
          nativeId,
          seq,
          role: "assistant",
          text: json(callFields),
          ts,
          part: "tool_calls",
          callId,
          toolName,
        });
      if (!outputError && Object.keys(resultFields).length)
        raw.push({
          nativeId,
          seq,
          role: "tool",
          text: json({ id: item.id, type, ...resultFields }),
          ts,
          part: "tool_results",
          callId,
          toolName,
          isError,
          exitCode,
        });
    }
    return { messages, raw, calls };
  }

  async load(info: SessionInfo): Promise<Transcript> {
    const history = await this.history(info);
    const normalized = this.normalize(history.info, history, false);
    return {
      info: history.info,
      messages: normalized.messages,
      calls: normalized.calls,
      capabilities: {
        toolCalls: true,
        toolResults: true,
        branches: false,
      },
    };
  }

  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    if (!parts.length) return;
    const requested = new Set(parts);
    const history = await this.history(info, requested.has("tool_results"));
    const unavailable = history.entries.find((entry) => entry.outputError);
    if (requested.has("tool_results") && unavailable)
      throw new Error(unavailable.outputError);
    for (const message of this.normalize(history.info, history).raw)
      if (requested.has(message.part)) yield message;
  }

  close(): Promise<void> {
    return this.rpc.close();
  }
}
