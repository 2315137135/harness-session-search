import type { ChildProcessWithoutNullStreams } from "node:child_process";
import spawn from "cross-spawn";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { operationArguments } from "../operations.js";
import type {
  Adapter, DiscoverOptions, Message, Part, RawMessage, SessionInfo, Transcript, ToolCall,
} from "../types.js";
import {
  type ObjectValue, assertPageSize, extractText, filterRaw,
  inferToolStatus, isFinalChannel, json, matchesIds, object, text,
} from "./local.js";

const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const seconds = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value * 1000 : 0;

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
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

const READ_METHODS = new Set([
  "initialize", "thread/list", "thread/read",
  "thread/turns/list", "thread/items/list", "thread/items/read",
]);
const SOURCE_KINDS = [
  "cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
  "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown",
];
const TOOL_TYPES = new Set([
  "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall",
  "collabAgentToolCall", "webSearch", "imageView", "imageGeneration", "functionCallOutput", "sleep",
]);
const IGNORED_TYPES = new Set([
  "reasoning", "plan", "hookPrompt", "contextCompaction", "enteredReviewMode", "exitedReviewMode",
]);
const RESULT_KEYS = [
  "aggregatedOutput", "exitCode", "result", "error", "contentItems", "success", "output", "agentsStates",
] as const;
const FALLBACK_KEYS = [
  "aggregatedOutput", "result", "error", "contentItems", "output", "changes", "agentsStates",
] as const;

class AppServer implements CodexRpc {
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private nextId = 0;
  private closed = false;
  private stderr = "";
  private pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  constructor(private readonly options: CodexAdapterOptions) {}

  private fail(error: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  private start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Codex adapter is closed"));
    if (!this.ready) {
      this.ready = (async () => {
        const command = this.options.command ?? "codex";
        const child = spawn(command, this.options.args ?? ["app-server"], {
          env: this.options.env ?? process.env,
          stdio: ["pipe", "pipe", "pipe"],
        }) as ChildProcessWithoutNullStreams;
        this.child = child;
        child.stderr.on("data", (chunk: Buffer) => {
          this.stderr = (this.stderr + chunk.toString()).slice(-4096);
        });
        child.on("error", (error: NodeJS.ErrnoException) =>
          this.fail(new Error(
            `Cannot start Codex (${command}): ${error.message}. Check that codex --version works in the same terminal as sess.`,
            { cause: error },
          )),
        );
        child.stdin.on("error", (error) => this.fail(error));
        child.on("exit", (code, signal) =>
          this.fail(new Error(`Codex app-server exited (${code ?? signal}): ${this.stderr}`)),
        );
        createInterface({ input: child.stdout }).on("line", (line) => {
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
              child.stdin.write(json({
                id: response.id,
                error: { code: -32601, message: "Read-only client does not handle server requests" },
              }) + "\n");
            return;
          }
          if (typeof response.id !== "number") return;
          const pending = this.pending.get(response.id);
          if (!pending) return;
          this.pending.delete(response.id);
          clearTimeout(pending.timer);
          if (response.error) {
            const err = object(response.error);
            pending.reject(new RpcError(Number(err.code), text(err.message)));
          } else pending.resolve(response.result);
        });
        await this.send("initialize", {
          clientInfo: { name: "session_search", title: "Session Search", version: "0.1.0" },
          capabilities: { experimentalApi: true },
        });
        child.stdin.write(json({ method: "initialized", params: {} }) + "\n");
      })();
    }
    return this.ready;
  }

  private send(method: string, params: ObjectValue): Promise<unknown> {
    if (!READ_METHODS.has(method))
      return Promise.reject(new Error(`Non-read-only Codex method: ${method}`));
    if (!this.child || this.child.exitCode !== null || this.child.killed)
      return Promise.reject(new Error("Codex app-server is not running"));
    return new Promise((resolveReq, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.fail(new Error(`Codex RPC timed out: ${method}`));
        this.child?.kill();
      }, this.options.timeoutMs ?? 30_000);
      this.pending.set(id, { resolve: resolveReq, reject, timer });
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

const unsupported = (error: unknown): boolean =>
  error instanceof Error &&
  ((error instanceof RpcError && error.code === -32601) ||
    /(?:unknown|unsupported|not supported|not found|unrecognized)\s+(?:rpc\s+)?(?:method|request)|(?:method|pagination|item listing|items\/list|turns\/list).*?(?:unsupported|not supported|not available)/i.test(
      error.message,
    ));

function sessionInfo(thread: ObjectValue): SessionInfo {
  const nativeId = text(thread.id);
  if (!nativeId) throw new Error("Codex returned a thread without an ID");
  const status = object(thread.status).type, updatedAt = seconds(thread.updatedAt);
  const { turns: _turns, ...native } = thread;
  return {
    source: "codex", nativeId, title: text(thread.name) || text(thread.preview),
    cwd: text(thread.cwd), createdAt: seconds(thread.createdAt), updatedAt,
    locator: `codex://thread/${encodeURIComponent(nativeId)}`,
    parentSessionId: text(thread.forkedFromId) ? `codex:${text(thread.forkedFromId)}` : undefined,
    activity:
      thread.archived === true ? "archived"
        : status === "active" || status === "idle" ? status : undefined,
    stamp: String(updatedAt), native,
  };
}

type ItemEntry = { turnId: string; item: ObjectValue; ts: number; deferred?: boolean; outputError?: string };
type History = { info: SessionInfo; entries: ItemEntry[] };

function itemIdentity(turnId: string, item: ObjectValue): string {
  const type = text(item.type);
  const id = `${turnId}/${text(item.id)}${TOOL_TYPES.has(type) ? `/${type}` : ""}`;
  const channel = text(item.channel) || text(item.phase);
  return channel ? `${id}/${channel}` : id;
}

export class CodexAdapter implements Adapter {
  readonly source = "codex" as const;
  private readonly rpc: CodexRpc;
  private readonly pageSize: number;
  constructor(options: CodexAdapterOptions = {}) {
    this.rpc = options.rpc ?? new AppServer(options);
    this.pageSize = assertPageSize(options.pageSize, "Codex");
  }

  private async *pages(method: string, params: ObjectValue): AsyncIterable<ObjectValue> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = object(await this.rpc.request(method, {
        ...params, limit: this.pageSize, ...(cursor ? { cursor } : {}),
      }));
      if (!Array.isArray(page.data)) throw new Error(`Invalid Codex ${method} page`);
      for (const entry of page.data) yield object(entry);
      cursor = text(page.nextCursor) || undefined;
      if (cursor && seen.has(cursor))
        throw new Error(`Codex ${method} repeated pagination cursor`);
      if (cursor) seen.add(cursor);
    } while (cursor);
  }

  async *discover(options: DiscoverOptions = {}): AsyncIterable<SessionInfo> {
    if (options.ids?.length === 0) return;
    const root = options.root ? resolve(options.root) : undefined;
    const fetchScope = async (archived: boolean) => {
      const list: ObjectValue[] = [];
      for await (const thread of this.pages("thread/list", {
        archived, modelProviders: [], sortKey: "updated_at", sortDirection: "desc",
        sourceKinds: SOURCE_KINDS, ...(root ? { cwd: root } : {}),
      }))
        list.push(thread);
      return list;
    };
    const [active, archived] = await Promise.all([fetchScope(false), fetchScope(true)]);
    const seen = new Set<string>();
    for (const [isArchived, list] of [[false, active], [true, archived]] as const) {
      for (const thread of list) {
        const id = text(thread.id);
        if (seen.has(id) || !matchesIds(id, options.ids) || (root && resolve(text(thread.cwd)) !== root))
          continue;
        seen.add(id);
        yield sessionInfo({ ...thread, archived: isArchived });
      }
    }
  }

  private async threadInfo(id: string): Promise<ObjectValue> {
    const thread = object(object(await this.rpc.request("thread/read", {
      threadId: id, includeTurns: false,
    })).thread);
    if (thread.id !== id) throw new Error("Codex thread/read returned a different thread");
    return thread;
  }

  async lookup(nativeId: string, root?: string): Promise<SessionInfo | undefined> {
    const thread = await this.threadInfo(nativeId);
    if (root && resolve(text(thread.cwd)) !== resolve(root)) return;
    return sessionInfo(thread);
  }

  async inspect(info: SessionInfo): Promise<SessionInfo> {
    const thread = await this.threadInfo(info.nativeId);
    return sessionInfo({ ...thread, archived: thread.archived ?? info.activity === "archived" });
  }

  private async turns(info: SessionInfo, full: boolean): Promise<ObjectValue[]> {
    const turns: ObjectValue[] = [];
    try {
      for await (const turn of this.pages("thread/turns/list", {
        threadId: info.nativeId, sortDirection: "asc", itemsView: full ? "full" : "notLoaded",
      }))
        turns.push(turn);
      return turns;
    } catch (error) {
      if (!unsupported(error)) throw error;
      const legacy = object(object(await this.rpc.request("thread/read", {
        threadId: info.nativeId, includeTurns: true,
      })).thread);
      if (legacy.id !== info.nativeId || !Array.isArray(legacy.turns))
        throw new Error("Codex cannot provide complete read-only history");
      return legacy.turns.map(object);
    }
  }

  private async history(info: SessionInfo, toolResults = false): Promise<History> {
    const thread = await this.threadInfo(info.nativeId);
    let turns = await this.turns(info, toolResults);
    const turnById = new Map(turns.map((t) => [text(t.id), t]));
    const entries: ItemEntry[] = [];
    try {
      for await (const entry of this.pages("thread/items/list", {
        threadId: info.nativeId, sortDirection: "asc",
      })) {
        const item = object(entry.item), turnId = text(entry.turnId);
        entries.push({
          turnId, item, ts: this.itemTime(entry, item, turnById.get(turnId), info),
          deferred: toolResults && entry.outputDeferred === true && TOOL_TYPES.has(text(item.type)),
        });
      }
    } catch (error) {
      if (!unsupported(error)) throw error;
      entries.length = 0;
      if (!toolResults) turns = await this.turns(info, true);
      for (const turn of turns) {
        if (turn.itemsView && turn.itemsView !== "full")
          throw new Error("Codex returned summarized history without item pagination");
        for (const item of array(turn.items).map(object))
          entries.push({ turnId: text(turn.id), item, ts: this.itemTime({}, item, turn, info) });
      }
    }
    const unique = new Map<string, ItemEntry>();
    for (const entry of entries) {
      if (!entry.turnId || !text(entry.item.id))
        throw new Error("Codex history item has no stable turn/item ID");
      unique.set(itemIdentity(entry.turnId, entry.item), entry);
    }
    const saved = [...unique.values()];
    if (toolResults) {
      const deferredByTurn = new Map<string, ItemEntry[]>();
      for (const entry of saved) {
        if (!entry.deferred) continue;
        const group = deferredByTurn.get(entry.turnId);
        if (group) group.push(entry);
        else deferredByTurn.set(entry.turnId, [entry]);
      }
      await Promise.all(
        [...deferredByTurn].map(([turnId, group]) =>
          this.hydrateTurn(info, turnId, group, turnById.get(turnId)),
        ),
      );
    }
    return {
      info: sessionInfo({ ...thread, archived: thread.archived ?? info.activity === "archived" }),
      entries: saved,
    };
  }

  private async hydrateTurn(
    info: SessionInfo,
    turnId: string,
    group: ItemEntry[],
    turn: ObjectValue | undefined,
  ): Promise<void> {
    const itemIds = [...new Set(group.map((e) => text(e.item.id)))];
    let hydrated: Map<string, ObjectValue> | undefined, rpcError: unknown;
    try {
      const result = object(await this.rpc.request("thread/items/read", {
        threadId: info.nativeId, turnId, itemIds,
      }));
      hydrated = new Map();
      for (const rawItem of array(result.data).map(object)) {
        const id = text(object(rawItem.item).id);
        if (rawItem.turnId === turnId && id && rawItem.outputDeferred !== true)
          hydrated.set(id, rawItem);
      }
    } catch (error) {
      rpcError = error;
    }
    const turnItems =
      turn?.itemsView === "full"
        ? new Map(array(turn.items).map(object).map((item) => [text(item.id), item]))
        : undefined;
    for (const entry of group) {
      const id = text(entry.item.id), found = hydrated?.get(id);
      if (found) {
        entry.item = object(found.item);
        entry.ts = this.itemTime(found, entry.item, turn, info);
        continue;
      }
      const full = turnItems?.get(id);
      if (full && FALLBACK_KEYS.some((k) => full[k] !== undefined && full[k] !== null)) {
        entry.item = full;
        continue;
      }
      const reason = rpcError
        ? rpcError instanceof Error ? rpcError.message : String(rpcError)
        : "thread/items/read did not return the complete saved item";
      entry.outputError = `Codex saved tool result ${turnId}/${id} is unavailable through the public API: ${reason}`;
    }
  }

  private itemTime(
    entry: ObjectValue,
    item: ObjectValue,
    turn: ObjectValue | undefined,
    info: SessionInfo,
  ): number {
    for (const v of [entry.startedAtMs, item.startedAtMs, entry.completedAtMs, item.completedAtMs])
      if (typeof v === "number" && Number.isFinite(v)) return v;
    return seconds(turn?.startedAt) || info.createdAt;
  }

  private normalize(info: SessionInfo, history: History, withRaw = true) {
    const messages: Message[] = [], raw: RawMessage[] = [], calls: ToolCall[] = [];
    let seq = 0;
    const branch = info.nativeId;
    for (const { turnId, item, ts, outputError } of history.entries) {
      const nativeId = itemIdentity(turnId, item), type = text(item.type);
      if (type === "userMessage" || type === "agentMessage") {
        const body = type === "agentMessage" ? text(item.text) : extractText(item.content, "");
        if (!body) continue;
        const role = type === "userMessage" ? ("user" as const) : ("assistant" as const);
        const channel = text(item.channel) || text(item.phase);
        messages.push({
          nativeId, seq: ++seq, role, text: body, ts,
          final: role === "assistant" && isFinalChannel(channel),
          injected: false, active: true, branch, tools: [],
          locator: `${info.locator}#turn=${encodeURIComponent(turnId)}&item=${encodeURIComponent(text(item.id))}${channel ? `&channel=${encodeURIComponent(channel)}` : ""}`,
        });
        if (withRaw) raw.push({ nativeId, seq, role, text: body, ts, part: "dialogue" });
        continue;
      }
      if (IGNORED_TYPES.has(type) || !TOOL_TYPES.has(type)) continue;
      const name = text(item.tool) || text(item.name) || type;
      messages.at(-1)?.tools.push(name);
      if (type !== "functionCallOutput") {
        calls.push({
          name: type === "commandExecution" ? "exec_command" : name,
          arguments: operationArguments(
            type === "commandExecution"
              ? { command: item.command, cwd: item.cwd }
              : (item.arguments ?? item.input ?? { path: item.path, cwd: item.cwd }),
          ),
          nativeId, seq, ts, active: true, branch, injected: false,
        });
      }
      if (!withRaw) continue;
      const callFields = { ...item }, resultFields: ObjectValue = {};
      for (const key of RESULT_KEYS) {
        if (item[key] !== undefined && item[key] !== null) resultFields[key] = item[key];
        delete callFields[key];
      }
      if (type === "fileChange") {
        resultFields.changes = item.changes;
        resultFields.status = item.status;
      }
      const callId = text(item.id) || text(item.call_id) || undefined;
      const toolName = text(item.name) || text(item.tool) || type || undefined;
      const { exitCode, isError } = inferToolStatus(resultFields, resultFields.error !== undefined);
      if (type !== "functionCallOutput")
        raw.push({
          nativeId, seq, role: "assistant", text: json(callFields), ts,
          part: "tool_calls", callId, toolName,
        });
      if (!outputError && Object.keys(resultFields).length)
        raw.push({
          nativeId, seq, role: "tool", text: json({ id: item.id, type, ...resultFields }), ts,
          part: "tool_results", callId, toolName, isError, exitCode,
        });
    }
    return { messages, raw, calls };
  }

  async load(info: SessionInfo): Promise<Transcript> {
    const history = await this.history(info);
    const { messages, calls } = this.normalize(history.info, history, false);
    return {
      info: history.info, messages, calls,
      capabilities: { toolCalls: true, toolResults: true, branches: false },
    };
  }

  async *raw(info: SessionInfo, parts: Part[]): AsyncIterable<RawMessage> {
    if (!parts.length) return;
    const requested = new Set(parts);
    const history = await this.history(info, requested.has("tool_results"));
    const unavailable = history.entries.find((e) => e.outputError);
    if (requested.has("tool_results") && unavailable) throw new Error(unavailable.outputError);
    yield* filterRaw(this.normalize(history.info, history).raw, parts);
  }

  close(): Promise<void> {
    return this.rpc.close();
  }
}
