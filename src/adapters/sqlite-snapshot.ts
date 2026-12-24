import { constants } from "node:fs";
import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hash } from "../util.js";
import { fileStamp, formatStamp } from "./local.js";

export async function sqliteRevision(path: string): Promise<string> {
  const main = await fileStamp(path);
  let wal = "";
  try {
    // An empty WAL has no committed data and is equivalent to an absent WAL.
    const walStats = await stat(`${path}-wal`);
    if (walStats.size) wal = formatStamp(walStats);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return hash(`${main}|${wal}`);
}

/** SQLite read-only connections may create WAL sidecars; only open private copies. */
export async function sqliteSnapshot<T>(
  path: string,
  read: (db: DatabaseSync, revision: string) => T,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "sess-sqlite-"));
  const target = join(directory, "snapshot.db");
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await sqliteRevision(path);
      await copyFile(path, target, constants.COPYFILE_FICLONE);
      try {
        await copyFile(`${path}-wal`, `${target}-wal`, constants.COPYFILE_FICLONE);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await rm(`${target}-wal`, { force: true });
      }
      if (before !== (await sqliteRevision(path))) continue;
      const db = new DatabaseSync(target, { readOnly: true });
      try {
        return read(db, before);
      } finally {
        db.close();
      }
    }
    throw new Error("Antigravity database changed while copying; retry indexing");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
