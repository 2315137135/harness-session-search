import { Worker } from "node:worker_threads";

const WORKER_SCRIPT = `const {parentPort,workerData}=require('node:worker_threads');
let regex;
parentPort.on('message', msg => {
  try {
    regex ??= new RegExp(workerData.pattern, workerData.ignoreCase ? 'i' : '');
    const run = lines => lines.flatMap((l,i)=>regex.test(l)?[i]:[]);
    parentPort.postMessage(msg.batch ? {batchHits: msg.batch.map(run)} : {hits: run(msg.lines)});
  } catch(error) { parentPort.postMessage({error:error.message}); }
});`;

function regexTimeoutMs(): number {
  const raw = process.env.SESS_REGEX_TIMEOUT_MS;
  const parsed = raw !== undefined ? Number(raw) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 2000;
}

/** Conservative check for patterns guaranteed free of catastrophic backtracking. */
export function isSafeLinearRegex(pattern: string): boolean {
  let inClass = false;
  const stack: { quantified: boolean; alternated: boolean }[] = [{ quantified: false, alternated: false }];
  let lastGroup: { quantified: boolean; alternated: boolean } | undefined;
  let lastWasQuant = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[++i];
      if (!inClass && next && ((next >= "1" && next <= "9") || next === "k")) return false;
      lastGroup = undefined; lastWasQuant = false; continue;
    }
    if (inClass) { if (ch === "]") inClass = false; continue; }
    if (ch === "[") { inClass = true; lastGroup = undefined; lastWasQuant = false; continue; }
    if (ch === "(") {
      if (pattern[i + 1] === "?" && (pattern[i + 2] === "=" || pattern[i + 2] === "!" || (pattern[i + 2] === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!"))))
        return false;
      stack.push({ quantified: false, alternated: false });
      lastGroup = undefined; lastWasQuant = false; continue;
    }
    if (ch === ")") {
      if (stack.length <= 1) return false;
      const popped = stack.pop()!;
      if (popped.quantified) stack[stack.length - 1]!.quantified = true;
      lastGroup = popped; lastWasQuant = false; continue;
    }
    if (ch === "|") { stack[stack.length - 1]!.alternated = true; lastGroup = undefined; lastWasQuant = false; continue; }
    if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      if (ch === "?" && lastWasQuant) { lastWasQuant = false; continue; }
      if (ch === "{") {
        const close = pattern.indexOf("}", i + 1);
        if (close > i + 1 && /^\d+(?:,\d*)?$/.test(pattern.slice(i + 1, close))) i = close;
        else { lastGroup = undefined; lastWasQuant = false; continue; }
      }
      if (lastGroup && (lastGroup.quantified || lastGroup.alternated)) return false;
      stack[stack.length - 1]!.quantified = true;
      lastGroup = undefined; lastWasQuant = true; continue;
    }
    lastGroup = undefined; lastWasQuant = false;
  }
  return !inClass && stack.length === 1;
}

export class RegexMatcher {
  private worker?: Worker;
  private localRegex?: RegExp;
  readonly isLocal: boolean;

  constructor(private readonly pattern: string, private readonly ignoreCase: boolean) {
    this.isLocal = isSafeLinearRegex(pattern);
  }

  private compileLocal(): RegExp {
    if (!this.localRegex) {
      try { this.localRegex = new RegExp(this.pattern, this.ignoreCase ? "i" : ""); }
      catch (error) { throw new Error(`${(error as Error).message}; for literal text use -F (match=literal)`); }
    }
    return this.localRegex;
  }

  private runWorker<T>(
    payload: { lines?: string[]; batch?: string[][] },
    extract: (msg: { hits?: number[]; batchHits?: number[][] }) => T,
  ): Promise<T> {
    if (!this.worker) {
      this.worker = new Worker(WORKER_SCRIPT, {
        eval: true,
        workerData: { pattern: this.pattern, ignoreCase: this.ignoreCase },
      });
    }
    const worker = this.worker;
    const timeoutMs = regexTimeoutMs();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      };
      const onMessage = (m: { error?: string; hits?: number[]; batchHits?: number[][] }) => {
        cleanup();
        if (m.error) reject(new Error(`${m.error}; for literal text use -F (match=literal)`));
        else resolve(extract(m));
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onExit = (code: number) => onError(new Error(`Regex worker exited (${code})`));
      const timer = setTimeout(() => {
        cleanup();
        void this.close();
        reject(new Error(`Regex exceeded ${timeoutMs === 2000 ? "2 seconds" : `${timeoutMs}ms`}; narrow the pattern or use literal matching`));
      }, timeoutMs);
      worker.once("message", onMessage);
      worker.once("error", onError);
      worker.once("exit", onExit);
      worker.postMessage(payload);
    });
  }

  async match(lines: string[]): Promise<Set<number>> {
    if (!this.isLocal) return this.runWorker({ lines }, (m) => new Set(m.hits ?? []));
    const regex = this.compileLocal();
    const hits = new Set<number>();
    for (let i = 0; i < lines.length; i++) if (regex.test(lines[i]!)) hits.add(i);
    return hits;
  }

  async matchBatch(batches: string[][]): Promise<Set<number>[]> {
    if (!this.isLocal) return this.runWorker({ batch: batches }, (m) => (m.batchHits ?? []).map((h) => new Set(h)));
    const regex = this.compileLocal();
    return batches.map((lines) => {
      const hits = new Set<number>();
      for (let i = 0; i < lines.length; i++) if (regex.test(lines[i]!)) hits.add(i);
      return hits;
    });
  }

  async close(): Promise<void> {
    await this.worker?.terminate();
    this.worker = undefined;
  }
}
