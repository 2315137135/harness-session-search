import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

export interface Ref { session: string; message: string; offset: number; part?: string }

export function ref(session: string, message: string, offset = 0, part?: string): string {
  return `ss1.${Buffer.from(JSON.stringify(part ? [session, message, offset, part] : [session, message, offset])).toString("base64url")}`;
}

export function parseRef(value: string): Ref {
  if (!value.startsWith("ss1."))
    throw new Error("Invalid reference; use a ref returned by search/read.");
  const v = JSON.parse(Buffer.from(value.slice(4), "base64url").toString());
  if (
    !Array.isArray(v) || (v.length !== 3 && v.length !== 4) ||
    (v[3] !== undefined && !["dialogue", "tool_calls", "tool_results"].includes(v[3])) ||
    typeof v[0] !== "string" || typeof v[1] !== "string" || !Number.isSafeInteger(v[2]) || v[2] < 0
  )
    throw new Error("Invalid reference");
  return { session: v[0], message: v[1], offset: v[2], part: v[3] };
}

export const short = (text: string, max: number): string =>
  clipWithCount(text.replace(/\s+/g, " ").trim(), max);

export function estimateTokens(text: string): number {
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x3000 && code <= 0x9fff) cjk++;
  }
  return Math.ceil(cjk + (text.length - cjk) / 3);
}

export function clipWithCount(text: string, max: number): string {
  if (text.length <= max) return text;
  let take = Math.max(0, max - 40);
  const notice = () => `[omitted ${text.length - take} chars]`;
  take = Math.max(0, max - notice().length - 1);
  const result = `${text.slice(0, take)} ${notice()}`;
  return result.length <= max ? result : `[omitted ${text.length} chars]`;
}

export function writeFileAtomicSync(file: string, content: string, mode = 0o600): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmp, content, { mode, flag: "wx" });
    renameSync(tmp, file);
    chmodSync(file, mode);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function writeFileAtomic(file: string, content: string, mode = 0o600): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    const handle = await open(tmp, "wx", mode);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
