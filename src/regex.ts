import { Worker } from "node:worker_threads";

export class RegexMatcher {
  private worker?: Worker;
  constructor(
    private readonly pattern: string,
    private readonly ignoreCase: boolean,
  ) {}

  async match(lines: string[]): Promise<Set<number>> {
    const worker = (this.worker ??= new Worker(
      `const {parentPort,workerData}=require('node:worker_threads');
       let regex;
       parentPort.on('message', lines => {
         try {
           regex ??= new RegExp(workerData.pattern, workerData.ignoreCase ? 'i' : '');
           parentPort.postMessage({hits:lines.flatMap((line,i)=>regex.test(line)?[i]:[])});
         } catch(error) { parentPort.postMessage({error:error.message}); }
       });`,
      {
        eval: true,
        workerData: { pattern: this.pattern, ignoreCase: this.ignoreCase },
      },
    ));
    // Keep the per-message CPU boundary while reusing the worker across the session.
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      };
      const onMessage = (message: { error?: string; hits: number[] }) => {
        cleanup();
        message.error
          ? reject(
              new Error(
                `${message.error}; for literal text use -F (match=literal)`,
              ),
            )
          : resolve(new Set(message.hits));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onExit = (code: number) =>
        onError(new Error(`Regex worker exited (${code})`));
      const timer = setTimeout(() => {
        cleanup();
        void this.close();
        reject(
          new Error(
            "Regex exceeded 2 seconds; narrow the pattern or use literal matching",
          ),
        );
      }, 2000);
      worker.once("message", onMessage);
      worker.once("error", onError);
      worker.once("exit", onExit);
      worker.postMessage(lines);
    });
  }

  async close(): Promise<void> {
    await this.worker?.terminate();
    this.worker = undefined;
  }
}
