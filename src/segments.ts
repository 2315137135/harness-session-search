import type { Message, Segment, Transcript } from "./types.js";
import { sessionId } from "./types.js";
import { estimateTokens, hash, ref } from "./util.js";

export const PROJECTION_VERSION = "dialogue-v1";
const TARGET = 1000;
const HARD = 1600;
const GAP = 30 * 60_000;
interface Piece {
  message: Message;
  text: string;
  offset: number;
}

function pieces(message: Message): Piece[] {
  const out: Piece[] = [];
  let start = 0;
  while (start < message.text.length) {
    let end = Math.min(start + 3200, message.text.length);
    while (estimateTokens(message.text.slice(start, end)) > HARD - 200)
      end = start + Math.floor((end - start) * 0.85);
    if (end < message.text.length) {
      const boundary = message.text.lastIndexOf("\n", end);
      if (boundary > start + (end - start) / 2) end = boundary + 1;
    }
    out.push({ message, text: message.text.slice(start, end), offset: start });
    start = end;
  }
  return out;
}
const row = (p: Piece): string =>
  `${p.message.role === "user" ? "User" : p.message.final ? "Assistant (answer)" : "Assistant"}: ${p.text}`;

export function segmentTranscript(t: Transcript): Segment[] {
  const sid = sessionId(t.info);
  const segments: Segment[] = [];
  let pending: Piece[] = [];
  let tokens = 0;
  let last: Message | undefined;
  let question: Piece | undefined;
  function flush(): void {
    if (!pending.length) return;
    const text = pending.map(row).join("\n\n");
    const first = pending[0].message;
    const end = pending[pending.length - 1].message;
    const key = pending
      .map((p) => `${p.message.nativeId}:${p.offset}`)
      .join("\n");
    segments.push({
      id: hash(`${sid}\n${key}`),
      sessionId: sid,
      ordinal: segments.length,
      text,
      hash: hash(`${PROJECTION_VERSION}\n${text}`),
      firstSeq: first.seq,
      lastSeq: end.seq,
      startAt: first.ts,
      endAt: end.ts,
      active: pending.every((p) => p.message.active),
      branch: first.branch,
      refs: pending.map((p) => ref(sid, p.message.nativeId, p.offset)),
    });
    pending = [];
    tokens = 0;
  }
  for (const m of t.messages) {
    if (m.role === "tool" || m.injected) continue;
    if (!m.text.trim()) {
      if (m.role === "user") {
        flush();
        question = undefined;
        last = m;
      }
      continue;
    }
    if (
      last &&
      (m.branch !== last.branch ||
        m.active !== last.active ||
        m.ts - last.ts >= GAP)
    ) {
      flush();
      question = undefined;
    }
    for (const p of pieces(m)) {
      const n = estimateTokens(row(p));
      if (
        pending.length &&
        (tokens + n > HARD || (m.role === "user" && tokens >= TARGET))
      )
        flush();
      // A split answer keeps the actual short question, not a generated summary.
      if (
        !pending.length &&
        m.role === "assistant" &&
        question &&
        question.message.branch === m.branch &&
        estimateTokens(question.text) <= 160 &&
        n + estimateTokens(row(question)) <= HARD
      ) {
        pending.push(question);
        tokens += estimateTokens(row(question));
      }
      pending.push(p);
      tokens += n;
      if (m.role === "user") question = p;
    }
    last = m;
  }
  flush();
  return segments;
}
