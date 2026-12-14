import { isAbsolute, resolve } from "node:path";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { SESSION_ID } from "./types.js";

export function sessionTarget(value: string): string {
  if (value !== "current") return value;
  const { SESS_SESSION_ID, CODEX_THREAD_ID, PI_SESSION_FILE, PI_SESSION_ID } =
    process.env;
  if (SESS_SESSION_ID) {
    if (!SESSION_ID.test(SESS_SESSION_ID))
      throw new Error("SESS_SESSION_ID must be a full source:session-id");
    return SESS_SESSION_ID;
  }
  if (CODEX_THREAD_ID) {
    if (PI_SESSION_FILE || PI_SESSION_ID)
      throw new Error(
        "Conflicting current session bindings: CODEX_THREAD_ID and PI_SESSION_FILE/PI_SESSION_ID. Set SESS_SESSION_ID=source:session-id explicitly.",
      );
    if (!/^[^\s:]+$/.test(CODEX_THREAD_ID))
      throw new Error("CODEX_THREAD_ID must be a native thread ID");
    return `codex:${CODEX_THREAD_ID}`;
  }
  if (PI_SESSION_FILE) return resolve(PI_SESSION_FILE);
  if (PI_SESSION_ID) return `pi:${PI_SESSION_ID}`;
  throw new Error(
    "Current session is not bound. Set SESS_SESSION_ID=source:session-id, use Codex CODEX_THREAD_ID or Pi PI_SESSION_FILE/PI_SESSION_ID, or pass a full session ID / Pi JSONL path; newest-file guessing is disabled.",
  );
}

/** Resolve identity without indexing a transcript; Pi files need only their header. */
export async function sessionIdentity(value: string): Promise<string> {
  let target = sessionTarget(value);
  if (isAbsolute(target) && target.endsWith(".jsonl")) {
    const input = createReadStream(target, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const header = JSON.parse(line);
        if (header.type !== "session" || typeof header.id !== "string")
          throw new Error("Pi JSONL must start with a session header and id");
        target = `pi:${header.id}`;
        break;
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }
  if (!SESSION_ID.test(target))
    throw new Error(
      "Expected current, a full source:session-id, or an absolute Pi JSONL path",
    );
  return target;
}
