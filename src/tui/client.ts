import { Worker } from "node:worker_threads";
import type { Config } from "../config.js";
import type { Result } from "../service.js";
import type { Query, Response, RpcRequest } from "./protocol.js";

export class TuiClient {
  private worker: Worker;
  private serial = 0;
  private waiters = new Map<number, { resolve: (r: Result) => void; reject: (e: Error) => void }>();
  private stopped = false;
  private ended = false;
  private closeTask?: Promise<void>;
  private ready: Promise<void>;
  onAgents?: (agents: string[]) => void;
  onSearch?: (response: Extract<Response, { type: "search" }>) => void;
  onError?: (error: string, id?: number) => void;
  constructor(
    cfg: Config,
    url = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url),
  ) {
    this.worker = new Worker(url, {
      workerData: cfg,
      stdout: true,
      stderr: true,
    });
    // SDK diagnostics must not write into the active terminal frame.
    this.worker.stdout?.resume();
    this.worker.stderr?.resume();
    this.ready = new Promise((resolve, reject) => {
      const die = (err: Error) => {
        reject(err);
        this.fail(err.message);
      };
      this.worker.on("message", (res: Response) => {
        if (res.type === "ready") {
          this.onAgents?.(res.agents);
          resolve();
        } else if (res.type === "fatal") die(new Error(res.error));
        else if (res.type === "search") this.onSearch?.(res);
        else if (res.type !== "closed") {
          const w = this.waiters.get(res.id);
          if (w) {
            this.waiters.delete(res.id);
            if (res.type === "error") w.reject(new Error(res.error));
            else w.resolve(res.result);
          } else if (res.type === "error") this.onError?.(res.error, res.id);
        }
      });
      this.worker.on("error", die);
      this.worker.on("exit", (code) => {
        this.ended = true;
        if (!this.stopped) die(new Error(`检索进程已退出 (${code})，按 F5 重试`));
      });
    });
    void this.ready.catch(() => {});
  }
  private fail(msg: string) {
    for (const w of this.waiters.values()) w.reject(new Error(msg));
    this.waiters.clear();
    if (!this.stopped) this.onError?.(msg);
  }
  private async ensureReady() {
    await this.ready;
    if (this.stopped) throw new Error("检索进程已关闭");
  }
  nextId() {
    return ++this.serial;
  }
  search(id: number, options: Query, immediate?: boolean) {
    void this.ensureReady()
      .then(() => this.worker.postMessage({ type: "search", id, options, immediate }))
      .catch((err) => this.onError?.(err.message, id));
  }
  cancel() {
    if (!this.stopped) this.worker.postMessage({ type: "cancel" });
  }
  async request(request: RpcRequest): Promise<Result> {
    const id = this.nextId();
    await this.ensureReady();
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      this.worker.postMessage({ ...request, id });
    });
  }
  close(): Promise<void> {
    if (!this.closeTask) {
      this.closeTask = (async () => {
        this.stopped = true;
        this.fail("检索进程已关闭");
        if (this.ended) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => void this.worker.terminate().then(() => resolve()), 4000);
          this.worker.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          this.worker.postMessage({ type: "close" });
        });
      })();
    }
    return this.closeTask;
  }
}
