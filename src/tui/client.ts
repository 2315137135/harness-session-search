import { Worker } from "node:worker_threads";
import type { Config } from "../config.js";
import type { Result } from "../service.js";
import type { Request, Response, Query } from "./protocol.js";

export class TuiClient {
  private worker: Worker;
  private serial = 0;
  private waiters = new Map<
    number,
    { resolve: (result: Result) => void; reject: (error: Error) => void }
  >();
  private stopped = false;
  private ended = false;
  private closeTask?: Promise<void>;
  private ready: Promise<void>;
  onAgents?: (agents: string[]) => void;
  onSearch?: (response: Extract<Response, { type: "search" }>) => void;
  onError?: (error: string, id?: number) => void;
  constructor(
    cfg: Config,
    url = new URL(
      import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js",
      import.meta.url,
    ),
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
      this.worker.on("message", (response: Response) => {
        if (response.type === "ready") {
          this.onAgents?.(response.agents);
          resolve();
          return;
        }
        if (response.type === "fatal") {
          reject(new Error(response.error));
          this.fail(response.error);
          return;
        }
        if (response.type === "search") {
          this.onSearch?.(response);
          return;
        }
        if (
          response.type === "read" ||
          response.type === "preview" ||
          response.type === "info" ||
          response.type === "message" ||
          response.type === "error"
        ) {
          const waiter = this.waiters.get(response.id);
          if (waiter) {
            this.waiters.delete(response.id);
            if (response.type === "error")
              waiter.reject(new Error(response.error));
            else waiter.resolve(response.result);
          } else if (response.type === "error")
            this.onError?.(response.error, response.id);
        }
      });
      this.worker.on("error", (error) => {
        reject(error);
        this.fail(error.message);
      });
      this.worker.on("exit", (code) => {
        this.ended = true;
        if (!this.stopped) {
          const error = new Error(`检索进程已退出 (${code})，按 F5 重试`);
          reject(error);
          this.fail(error.message);
        }
      });
    });
    void this.ready.catch(() => {});
  }
  private fail(message: string) {
    for (const waiter of this.waiters.values())
      waiter.reject(new Error(message));
    this.waiters.clear();
    if (!this.stopped) this.onError?.(message);
  }
  private async post(request: Request) {
    await this.ready;
    if (this.stopped) throw new Error("检索进程已关闭");
    this.worker.postMessage(request);
  }
  nextId() {
    return ++this.serial;
  }
  search(id: number, options: Query) {
    void this.post({ type: "search", id, options }).catch((error) =>
      this.onError?.(error.message, id),
    );
  }
  cancel() {
    if (!this.stopped) this.worker.postMessage({ type: "cancel" });
  }
  async request(
    request:
      | { type: "preview"; session: string }
      | { type: "info"; session: string }
      | {
          type: "read";
          session: string;
          from: number;
          cursor?: string;
          full?: boolean;
        }
      | { type: "message"; session: string; message: number; cursor?: string },
  ): Promise<Result> {
    const id = this.nextId();
    await this.ready;
    if (this.stopped) throw new Error("检索进程已关闭");
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      this.worker.postMessage({ ...request, id });
    });
  }
  close(): Promise<void> {
    return (this.closeTask ??= (async () => {
      this.stopped = true;
      this.fail("检索进程已关闭");
      if (this.ended) return;
      let timer: ReturnType<typeof setTimeout>;
      await new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          void this.worker.terminate().then(() => resolve());
        }, 4000);
        this.worker.once("exit", () => resolve());
        this.worker.postMessage({ type: "close" });
      });
      clearTimeout(timer!);
    })());
  }
}
