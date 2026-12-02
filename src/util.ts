import { createHash } from "node:crypto";
export const hash = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

export interface Ref {
  session: string;
  message: string;
  offset: number;
  part?: string;
}
export function ref(
  session: string,
  message: string,
  offset = 0,
  part?: string,
): string {
  return `ss1.${Buffer.from(JSON.stringify(part ? [session, message, offset, part] : [session, message, offset])).toString("base64url")}`;
}
export function parseRef(value: string): Ref {
  if (!value.startsWith("ss1."))
    throw new Error("Invalid reference; use a ref returned by search/read.");
  const v = JSON.parse(Buffer.from(value.slice(4), "base64url").toString());
  if (
    !Array.isArray(v) ||
    (v.length !== 3 && v.length !== 4) ||
    (v[3] !== undefined &&
      !["dialogue", "tool_calls", "tool_results"].includes(v[3])) ||
    typeof v[0] !== "string" ||
    typeof v[1] !== "string" ||
    !Number.isSafeInteger(v[2]) ||
    v[2] < 0
  )
    throw new Error("Invalid reference");
  return { session: v[0], message: v[1], offset: v[2], part: v[3] };
}
export function cursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
export function parseCursor<T>(value: string): T {
  return JSON.parse(Buffer.from(value, "base64url").toString());
}
export function short(text: string, max: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  return clipWithCount(s, max);
}
export function bounded(
  n: number | undefined,
  fallback: number,
  max: number,
): number {
  if (n === undefined) return fallback;
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new Error("Limit must be a positive integer");
  return Math.min(n, max);
}
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const c of text) if (/[\u3000-\u9fff]/u.test(c)) cjk++;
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
