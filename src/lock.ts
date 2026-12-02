import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function writerLock<T>(
  dir: string,
  run: () => Promise<T>,
): Promise<T> {
  // A separate SQLite transaction is a cross-process gate; the OS releases it after a crash.
  const gate = new DatabaseSync(join(dir, "writer.sqlite"));
  gate.exec("PRAGMA busy_timeout=0");
  const deadline = Date.now() + 30_000;
  try {
    while (true) {
      try {
        gate.exec("BEGIN IMMEDIATE");
        break;
      } catch (e) {
        if (!/locked|busy/i.test((e as Error).message)) throw e;
        if (Date.now() >= deadline)
          throw new Error(
            "Indexer is busy; retry shortly, or read the indexed snapshot with refresh=false",
          );
        await delay(25);
      }
    }
    try {
      return await run();
    } finally {
      gate.exec("ROLLBACK");
    }
  } finally {
    gate.close();
  }
}
