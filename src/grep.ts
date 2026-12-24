import { grepParameters, parseParameters, type GrepOptions } from "./parameters.js";
import { clipWithCount, shellQuote } from "./presentation.js";
import {
  CursorMismatchError, expand, messageRows, validateExclusions,
  type GrepHit, type Result, type ServiceHost,
} from "./service-types.js";
import type { Message, Part } from "./types.js";
import { hash } from "./util.js";

interface MatchWindow { start: number; end: number; hits: number[] }
interface GrepCandidate { nativeId: string; seq: number; role: Message["role"]; part: Part; text: string }

function* matchWindows(lines: string[], matches: (index: number) => boolean, context: number): Generator<MatchWindow> {
  let window: MatchWindow | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (!matches(i)) continue;
    const start = Math.max(0, i - context);
    const end = Math.min(lines.length - 1, i + context);
    if (window && start <= window.end + 1) {
      window.end = end;
      window.hits.push(i);
    } else {
      if (window) yield window;
      window = { start, end, hits: [i] };
    }
  }
  if (window) yield window;
}

function shortContext(lines: string[], window: MatchWindow, budget: number) {
  const selected = lines.slice(window.start, window.end + 1);
  const originalChars = selected.join("\n").length;
  let shownChars = selected.reduce((sum, line) => sum + Math.min(line.length, 600), Math.max(0, selected.length - 1));
  let text = selected
    .map((line) => (line.length > 600 ? `${line.slice(0, 600)} [omitted ${line.length - 600} chars]` : line))
    .join("\n");
  if (text.length > budget) {
    const target = lines[window.hits[0]!]!.slice(0, Math.max(0, budget - 80));
    shownChars = target.length;
    text = target;
  }
  const omittedChars = originalChars - shownChars;
  if (omittedChars)
    text += `\n[Context clipped; omitted ${omittedChars} chars; shown ${shownChars}/${originalChars} chars; read ref for original]`;
  return { text, originalChars, shownChars, omittedChars };
}

export async function runGrep(host: ServiceHost, input: GrepOptions): Promise<Result> {
  const o = parseParameters(grepParameters, input);
  if (o.to !== undefined && (!Number.isSafeInteger(o.to) || o.to < (o.from ?? 1)))
    throw new Error("to must be a message number at or after from");
  const match = o.match ?? "regex";
  const not = validateExclusions(o.not ?? []);
  const sid = await host.resolveFresh(o.session, o.refresh !== false);
  const info = host.store.getInfo(sid)!;
  const parts: Part[] = o.in ?? ["dialogue"];
  const max = o.maxChars ?? 8000;
  const limit = o.limit ?? 12;
  const context = o.context ?? 1;
  const signature = hash(
    JSON.stringify([sid, o.pattern, match, o.ignoreCase, parts, context, o.branches, o.role, o.from, o.to, not, "grep-windows-v1"]),
  );
  const page = o.cursor ? host.store.parseCursor<{ sig: string; offset: number }>(o.cursor) : { sig: signature, offset: 0 };
  if (page.sig !== signature || !Number.isSafeInteger(page.offset) || page.offset < 0)
    throw new CursorMismatchError("Cursor does not match search");

  const literal = o.ignoreCase ? o.pattern.toLowerCase() : o.pattern;
  const literalMatch = (line: string) => (o.ignoreCase ? line.toLowerCase().includes(literal) : line.includes(literal));

  let ordinal = 0;
  let count = 0;
  let length = 0;
  let next: string | undefined;
  const out: string[] = [];
  const hits: GrepHit[] = [];
  let windowRef: string | undefined;
  const raw = parts.some((p) => p !== "dialogue");
  const isInactive = raw && o.branches !== "all" ? host.store.inactiveMessageChecker(sid) : undefined;

  const stream: AsyncIterable<GrepCandidate> = raw
    ? (await host.adapter(info.source)).raw(info, parts)
    : (async function* () {
        for (const m of messageRows(host.store, sid, Math.max(0, (o.from ?? 1) - 1), {
          branches: o.branches, skipInjected: true, role: o.role, to: o.to,
        }))
          yield { ...m, part: "dialogue" as const };
      })();

  const matcher =
    match === "regex" ? new (await import("./regex.js")).RegexMatcher(o.pattern, !!o.ignoreCase) : undefined;

  const emitMessage = (m: GrepCandidate, lines: string[], regexLines?: Set<number>): boolean => {
    const offsets: number[] = [];
    let offset = 0;
    for (const line of lines) { offsets.push(offset); offset += line.length + 1; }
    for (const window of matchWindows(lines, (i) => (regexLines ? regexLines.has(i) : literalMatch(lines[i]!)), context)) {
      if (ordinal++ < page.offset) continue;
      const contextPreview = shortContext(lines, window, Math.max(0, max - length));
      const excerpt = contextPreview.text;
      const reference = host.store.reference(sid, m.nativeId, Math.min(offsets[window.hits[0]!]!, Math.max(0, m.text.length - 1)), m.part);
      const hitLines = window.hits.map((i) => i + 1);
      const line = `#${m.seq} ${m.role} [${m.part}] hit line${hitLines.length > 1 ? "s" : ""} ${clipWithCount(hitLines.join(","), 160)} · context ${window.start + 1}-${window.end + 1}\n${excerpt}\nref=${reference}${contextPreview.omittedChars ? expand(reference) : ""}`;
      if (count >= limit || (count > 0 && length + line.length > max)) {
        next = host.store.cursor({ sig: signature, offset: ordinal - 1 });
        return true;
      }
      out.push(line);
      if (window.start > 0 || window.end < lines.length - 1) windowRef ??= reference;
      hits.push({
        messageNumber: m.seq, role: m.role, part: m.part, line: hitLines[0]!, lines: hitLines,
        startLine: window.start + 1, endLine: window.end + 1, ref: reference, excerpt,
        originalChars: contextPreview.originalChars, shownChars: contextPreview.shownChars, omittedChars: contextPreview.omittedChars,
      });
      length += line.length;
      count++;
    }
    return false;
  };

  try {
    const useWorkerBatch = !!matcher && !matcher.isLocal;
    const pending: { m: GrepCandidate; lines: string[] }[] = [];
    let pendingChars = 0;
    const flushPending = async (): Promise<boolean> => {
      if (!pending.length) return false;
      const results = await matcher!.matchBatch(pending.map((p) => p.lines));
      for (let i = 0; i < pending.length; i++) {
        if (emitMessage(pending[i]!.m, pending[i]!.lines, results[i])) {
          pending.length = 0;
          pendingChars = 0;
          return true;
        }
      }
      pending.length = 0;
      pendingChars = 0;
      return false;
    };

    for await (const m of stream) {
      if (o.from !== undefined && m.seq < o.from) continue;
      if (o.to !== undefined && m.seq > o.to) continue;
      if (isInactive?.(m) || (o.role && m.role !== o.role)) continue;
      if (not.some((t) => m.text.toLowerCase().includes(t.toLowerCase()))) continue;
      const lines = m.text.split("\n");
      if (useWorkerBatch) {
        pending.push({ m, lines });
        pendingChars += m.text.length;
        if ((pending.length >= 16 || pendingChars >= 32_768) && (await flushPending())) break;
      } else if (emitMessage(m, lines, matcher ? await matcher.match(lines) : undefined)) {
        break;
      }
    }
    if (!next && pending.length) await flushPending();
  } finally {
    await matcher?.close();
  }

  if (!out.length) {
    if (!raw && !o.role) {
      const expandSearch = [
        "sess", "grep", sid, o.pattern,
        ...(match === "literal" ? ["-F"] : []),
        ...(o.ignoreCase ? ["-i"] : []),
        ...(o.from !== undefined ? ["--from", String(o.from)] : []),
        ...(o.to !== undefined ? ["--to", String(o.to)] : []),
        ...(o.branches === "all" ? ["--branches", "all"] : []),
        "--in", "all",
      ].map(shellQuote).join(" ");
      out.push(`No matches in indexed dialogue.\nSearch tool payloads too: ${expandSearch}`);
    } else out.push("No matches.");
  }
  if (windowRef && !hits.some((hit) => hit.omittedChars)) out.push(expand(windowRef).trim());
  const call = hits.find((hit) => hit.part === "tool_calls");
  if (call) out.push(`Nearby calls: sess read --ref ${call.ref} --view tools -C 3`);
  const rangeTag = o.from !== undefined || o.to !== undefined ? ` (#${o.from ?? 1}–${o.to !== undefined ? `#${o.to}` : "end"})` : "";
  return {
    text: `[${sid}] · searched ${parts.join(",")} ${raw ? "source payloads" : "indexed dialogue"}${rangeTag}\n${out.join("\n\n")}`,
    nextCursor: next, session: sid, matches: hits,
    metrics: { matches: count, matchingLines: hits.reduce((n, hit) => n + hit.lines.length, 0) },
  };
}
