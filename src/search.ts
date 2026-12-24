import { parseParameters, searchParameters, type SearchOptions } from "./parameters.js";
import {
  clipWithCount, markdownPreview, parseSearchQuery, previewText, queryTerms, relevantOffset,
  searchResultBlock, searchTimeline, sections, type Preview, type SearchTimelineEntry,
} from "./presentation.js";
import {
  CursorMismatchError, expand, formatChars, validateExclusions,
  type Result, type SearchHit, type ServiceHost,
} from "./service-types.js";
import { sessionIdentity } from "./session-target.js";
import type { Filter, RankedSegment, SegmentRow, Store } from "./store.js";
import { sessionId, type Message, type OperationEvidence, type Part, type RawMessage } from "./types.js";
import { hash, parseRef } from "./util.js";

interface Fused {
  s: SegmentRow;
  score: number;
  via: Set<string>;
  vector?: number;
  alternatives: SegmentRow[];
  alternativeCount: number;
}

function preferSession(a: SegmentRow, b: SegmentRow): number {
  return (
    Number(b.info.activity === "active") - Number(a.info.activity === "active") ||
    b.info.updatedAt - a.info.updatedAt || b.info.createdAt - a.info.createdAt ||
    Number(b.active) - Number(a.active) || a.sessionId.localeCompare(b.sessionId) || a.ordinal - b.ordinal
  );
}

function rankOperationEvidence(evidence: OperationEvidence[], terms: string[]): OperationEvidence[] {
  const score = (e: OperationEvidence) =>
    terms.reduce((n, t) => n + (e.name.toLowerCase().includes(t) ? 2 : (e.description ?? "").toLowerCase().includes(t) ? 1 : 0), 0);
  return [...evidence].sort((a, b) => score(b) - score(a));
}

function pickExcerpt(
  store: Store,
  s: SegmentRow,
  query: string,
): { text: string; ref: string; messageNumber: number; role?: Message["role"]; preview?: Preview } {
  const terms = queryTerms(query);
  if (s.kind === "operations") {
    const evidence = rankOperationEvidence(s.evidence ?? [], terms)[0]!;
    const target = parseRef(evidence.ref);
    return {
      text: clipWithCount(s.text, 300),
      messageNumber: evidence.seq,
      role: "assistant",
      ref: store.reference(target.session, target.message, 0, "tool_calls"),
    };
  }
  let best:
    | { text: string; ref: string; score: number; messageNumber: number; role: Message["role"]; preview: Preview }
    | undefined;
  for (const value of s.refs) {
    const r = parseRef(value);
    const m = store.message(s.sessionId, r.message);
    if (!m || m.injected || !m.text) continue;
    const available = m.text.slice(r.offset);
    const label = m.role === "user" ? "User: " : m.final ? "Assistant (answer): " : "Assistant: ";
    const position = s.text.indexOf(label + available.slice(0, Math.min(100, available.length)));
    if (position < 0) continue;
    const at = position + label.length;
    let length = 0;
    while (length < available.length && at + length < s.text.length && available[length] === s.text[at + length])
      length++;
    const text = available.slice(0, Math.min(length, 5000));
    const score = terms.reduce((n, t) => n + (text.toLowerCase().includes(t) ? 2 : 0), 0) + (m.final ? 1 : 0);
    const pos = text.length > 220 ? relevantOffset(text, terms) : 0;
    const start = sections(text).filter((sec) => sec.start <= pos).at(-1)?.start ?? 0;
    const preview = markdownPreview(text.slice(start), 300, { query, focus: pos - start });
    const base = r.offset + start;
    for (const piece of preview.pieces) {
      piece.offset += base;
      piece.ref = store.reference(s.sessionId, m.nativeId, piece.offset);
      piece.ranges = piece.ranges.map((range) => ({ start: range.start + base, end: range.end + base }));
    }
    preview.originalChars = m.text.length;
    preview.omittedChars = m.text.length - preview.shownChars;
    preview.clipped = preview.omittedChars > 0;
    const allSections = sections(m.text);
    preview.totalSections = allSections.length;
    preview.omittedSections = allSections.filter(
      (sec) => !preview.pieces.some((p) => p.ranges.some((rg) => rg.start < sec.end && rg.end > sec.start)),
    ).length;
    if (!best || score > best.score)
      best = {
        text: previewText(preview),
        messageNumber: m.seq,
        role: m.role,
        preview,
        ref: store.reference(s.sessionId, m.nativeId, r.offset + pos),
        score,
      };
  }
  if (best) return best;
  const fallback = parseRef(s.refs[0]!);
  return {
    text: clipWithCount(s.text, 220),
    messageNumber: store.message(s.sessionId, fallback.message)?.seq ?? s.firstSeq,
    ref: store.reference(fallback.session, fallback.message, fallback.offset, fallback.part),
  };
}

async function searchRaw(host: ServiceHost, o: Omit<SearchOptions, "in"> & { in?: Part[] }): Promise<Result> {
  const parts = o.in!;
  const not = validateExclusions(o.not ?? []);
  const cwd = o.scope === "all" ? undefined : (o.cwd ?? process.cwd());
  const signature = hash(
    JSON.stringify([o.query, parts, cwd, o.sources, o.branches, o.before, o.after, o.exclude, o.agent, not]),
  );
  const page = o.cursor ? host.store.parseCursor<{ sig: string; after: string }>(o.cursor) : undefined;
  if (page && page.sig !== signature) throw new CursorMismatchError("Cursor does not match payload search");
  const results: SearchHit[] = [];
  const warnings: string[] = [];
  const limit = o.limit ?? 5;
  const needle = o.query.toLowerCase();
  let scanned = 0;
  let unavailable = 0;
  let skipping = !!page;
  let next: string | undefined;
  let last = "";

  for (let info of host.store.scanSessions({ cwd, agent: o.agent, sources: o.sources, exclude: o.exclude })) {
    o.signal?.throwIfAborted();
    const sid = sessionId(info);
    if (skipping) { if (sid === page!.after) skipping = false; continue; }
    if (results.length >= limit) { next = host.store.cursor({ sig: signature, after: last }); break; }
    last = sid;
    scanned++;
    const found: { raw: RawMessage; ref: string; excerpt: string }[] = [];
    try {
      if (o.refresh !== false) await host.resolveFresh(sid, true);
      info = host.store.getInfo(sid)!;
      if (o.agent && info.agent !== o.agent) continue;
      const isInactive = o.branches === "all" ? undefined : host.store.inactiveMessageChecker(sid);
      for await (const raw of (await host.adapter(info.source)).raw(info, parts)) {
        o.signal?.throwIfAborted();
        if ((o.before !== undefined && raw.ts > o.before) || (o.after !== undefined && raw.ts < o.after)) continue;
        if (isInactive?.(raw)) continue;
        const lower = raw.text.toLowerCase();
        const offset = lower.indexOf(needle);
        if (offset < 0 || not.some((t) => lower.includes(t.toLowerCase()))) continue;
        found.push({
          raw,
          ref: host.store.reference(sid, raw.nativeId, offset, raw.part),
          excerpt: clipWithCount(raw.text.slice(Math.max(0, offset - 100)), 600),
        });
        if (found.length >= 3) break;
      }
    } catch (error) {
      o.signal?.throwIfAborted();
      unavailable++;
      if (warnings.length < 3) warnings.push(`${sid}: ${(error as Error).message}`);
    }
    if (!found.length) continue;
    const first = found[0]!;
    results.push({
      sessionId: sid, agent: info.agent ?? null, title: info.title, cwd: info.cwd, updatedAt: info.updatedAt,
      size: host.store.sessionSize(sid), firstSeq: first.raw.seq, lastSeq: found.at(-1)!.raw.seq,
      messageNumber: first.raw.seq, role: first.raw.role, ref: first.ref,
      excerpt: found
        .map((hit) => `#${hit.raw.seq} ${hit.raw.role} [${hit.raw.part}]\n${hit.excerpt}\nref=${hit.ref}${hit.excerpt !== hit.raw.text ? expand(hit.ref) : ""}`)
        .join("\n\n"),
      via: [...new Set(found.map((hit) => hit.raw.part))], related: [], relatedCount: 0,
    });
  }
  if (skipping) throw new Error("Payload search cursor session is no longer indexed; repeat the search");
  const scope: NonNullable<Result["scope"]> = { mode: cwd === undefined ? "all" : "cwd", cwd, agent: o.agent, not };
  const text = [
    `scope=${scope.mode}${scope.agent ? ` agent=${scope.agent}` : ""}${cwd ? ` cwd=${cwd} (exact)` : " (all projects)"} · ${parts.join(",")} · literal, case-insensitive`,
    `Reading source payloads of indexed sessions only; up to 3 hits/session. Scanned ${scanned}; unavailable ${unavailable}.${next ? " More sessions remain; continue with cursor." : ""}`,
    ...results.map((hit, i) =>
      searchResultBlock({ rank: i + 1, session: hit.sessionId, agent: hit.agent ?? undefined, title: hit.title, cwd: hit.cwd, hit: hit.via.join(",") }, hit.excerpt),
    ),
    ...(results.length ? [] : ["No matching source payloads in scanned sessions."]),
  ].join("\n\n");
  return {
    text, scope, results, warnings, nextCursor: next,
    coverage: { parts, indexedSessionsOnly: true, scanned, unavailable },
    metrics: { scannedSessions: scanned, unavailableSessions: unavailable },
  };
}

export async function runSearch(host: ServiceHost, input: SearchOptions): Promise<Result> {
  const o = parseParameters(searchParameters, input);
  if (o.scope === "all" && o.cwd !== undefined) throw new Error("Use scope=all or cwd, not both");
  if (o.before !== undefined && o.after !== undefined && o.after > o.before) throw new Error("after must be at or before before");
  if (o.in?.some((p) => p !== "dialogue") && (o.lexicalOnly || o.exact))
    throw new Error("lexicalOnly/exact apply to indexed search, not source payload scans");
  o.signal?.throwIfAborted();
  const started = Date.now();
  if (o.in?.length && o.ops)
    throw new Error("Use in for literal payload search or ops for indexed operation clues, not both");
  const agent = await host.resolveAgent(o);
  const exclude = await Promise.all((o.exclude ?? []).map((id) => (id === "current" ? sessionIdentity(id) : id)));
  if (o.in?.some((p) => p !== "dialogue")) return searchRaw(host, { ...o, agent, exclude });

  const parsed = parseSearchQuery(o.query);
  if (!parsed.query) throw new Error("Query needs positive search terms in addition to exclusions");
  const query = parsed.query;
  const not = validateExclusions([...(o.not ?? []), ...parsed.not]);
  const limit = o.limit ?? 5;
  const f: Filter = {
    agent, sources: o.sources, cwd: o.scope === "all" ? undefined : (o.cwd ?? process.cwd()),
    branches: o.branches, before: o.before, after: o.after, exclude, not,
  };
  const operationFilter: Filter = { ...f, kind: "operations" };
  const warnings: string[] = [];
  const wantVectors = !o.lexicalOnly && host.cfg.embedding.enabled;
  let queryVector: Promise<number[]> | undefined;
  const queryEmbedding = () => {
    if (!queryVector) {
      queryVector = host.vectors.embedder.query(query, o.signal);
      queryVector.catch(() => {});
    }
    return queryVector;
  };
  if (wantVectors) queryEmbedding();
  const lexical = host.store.lexical(query, f);
  const operationLexical = o.ops ? host.store.lexical(query, operationFilter, 30) : [];

  const runVectorSearch = async (filter: Filter, warningPrefix: string): Promise<RankedSegment[]> => {
    try {
      return await host.vectors.search(query, filter, 200, o.exact, true, queryEmbedding, o.signal);
    } catch (e) {
      o.signal?.throwIfAborted();
      warnings.push(`${warningPrefix}: ${(e as Error).message}`);
      return [];
    }
  };

  let semantic: RankedSegment[] = [];
  let operationVectors: RankedSegment[] = [];
  if (wantVectors) {
    if (o.ops) {
      const [dialogueSem, opsSem] = await Promise.all([
        runVectorSearch(f, "Semantic search unavailable; keyword-only results"),
        runVectorSearch(operationFilter, "Operation semantic search unavailable; keyword-only clues"),
      ]);
      semantic = dialogueSem;
      operationVectors = opsSem.filter((h) => h.score >= 0.5).slice(0, 30);
    } else {
      semantic = await runVectorSearch(f, "Semantic search unavailable; keyword-only results");
    }
  }

  const fused = new Map<string, Fused>();
  const equivalents = new Map<string, { rows: SegmentRow[]; total: number }>();
  const add = (h: RankedSegment, i: number, via: string): void => {
    if (not.some((t) => h.segment.text.toLowerCase().includes(t.toLowerCase()))) return;
    const key = h.segment.kind === "operations" ? h.segment.id : h.segment.hash;
    let occurrences = equivalents.get(key);
    if (!occurrences) {
      occurrences = h.segment.kind === "operations" ? { rows: [h.segment], total: 1 } : host.store.equivalentSegments(h.segment.hash, f);
      occurrences.rows.sort(preferSession);
      equivalents.set(key, occurrences);
    }
    if (!occurrences.rows.length) return;
    const v = fused.get(key) ?? {
      s: occurrences.rows[0]!, score: 0, via: new Set<string>(),
      alternatives: occurrences.rows.slice(1), alternativeCount: occurrences.total - 1,
    };
    if (v.via.has(via)) return;
    v.score += 1 / (60 + i + 1);
    v.via.add(via);
    if (via === "vector") v.vector = h.score;
    fused.set(key, v);
  };

  for (let i = 0; i < lexical.length; i++) add(lexical[i]!, i, "keyword");
  const lexicalIds = new Set(lexical.map((h) => h.segment.hash));
  const kept = semantic.filter((h) => h.score >= (lexicalIds.has(h.segment.hash) ? 0.45 : 0.58));
  const relative = (kept[0]?.score ?? 0) * (lexicalIds.size ? 0.75 : 0.9);
  let vectorHits = kept.filter((h) => h.score >= relative);
  if (!lexicalIds.size) vectorHits = vectorHits.slice(0, 4);
  for (let i = 0; i < vectorHits.length; i++) add(vectorHits[i]!, i, "vector");
  for (let i = 0; i < operationLexical.length; i++) add(operationLexical[i]!, i, "operations-keyword");
  for (let i = 0; i < operationVectors.length; i++) add(operationVectors[i]!, i, "operations-vector");

  o.signal?.throwIfAborted();
  const sessions = new Map<string, Fused[]>();
  for (const hit of fused.values()) {
    const current = host.store.segment(hit.s.id, hit.s.kind === "operations" ? operationFilter : f);
    if (!current || current.hash !== hit.s.hash) continue;
    hit.s = current;
    const list = sessions.get(hit.s.sessionId) ?? [];
    list.push(hit);
    sessions.set(hit.s.sessionId, list);
  }
  const rank = (operations: boolean) =>
    [...sessions]
      .flatMap(([sid, rows]) => {
        const selected = rows.filter((r) => (r.s.kind === "operations") === operations).sort((a, b) => b.score - a.score);
        if (!selected.length) return [];
        return [{ sid, rows: selected, score: selected[0]!.score + selected.slice(1, 4).reduce((n, r) => n + r.score * 0.1, 0) }];
      })
      .sort((a, b) => b.score - a.score || a.sid.localeCompare(b.sid));

  const dialogueHits = rank(false);
  let hits = dialogueHits;
  if (o.ops) {
    const combined = new Map<string, (typeof dialogueHits)[number]>();
    for (const list of [dialogueHits, rank(true)]) {
      for (let i = 0; i < list.length; i++) {
        const hit = list[i]!;
        const entry = combined.get(hit.sid) ?? { sid: hit.sid, rows: [], score: 0 };
        entry.score += 1 / (60 + i + 1);
        entry.rows.push(...hit.rows);
        combined.set(hit.sid, entry);
      }
    }
    hits = [...combined.values()].sort((a, b) => b.score - a.score || a.sid.localeCompare(b.sid));
  }

  const signature = hash(JSON.stringify(["grouped-v1", o.query, f, limit, !!o.lexicalOnly, !!o.exact, !!o.ops]));
  const page = o.cursor
    ? host.store.parseCursor<{ sig: string; offset: number }>(o.cursor)
    : { sig: signature, offset: 0 };
  if (page.sig !== signature || !Number.isSafeInteger(page.offset) || page.offset < 0)
    throw new CursorMismatchError("Cursor does not match query");

  const scope: NonNullable<Result["scope"]> = { mode: o.scope === "all" ? "all" : "cwd", cwd: f.cwd, agent, not };
  const lines: string[] = [
    `scope=${scope.mode}${scope.agent ? ` agent=${scope.agent}` : ""}${f.cwd ? ` cwd=${f.cwd} (exact)` : " (all projects)"} · ${o.ops ? "dialogue + indexed operation clues (not full tool payloads)" : "dialogue"}${not.length ? ` · excluding segments containing ${JSON.stringify(not)}` : ""}`,
  ];
  if (o.ops)
    lines.push("For commands or output text: search --in tool_calls/tool_results; within a known session: grep SESSION PATTERN --in tool_calls/tool_results.");

  const terms = queryTerms(query);
  const results: SearchHit[] = [];
  const slice = hits.slice(page.offset, page.offset + limit);
  for (const [i, h] of slice.entries()) {
    const r = h.rows[0]!;
    const info = r.s.info;
    const size = host.store.sessionSize(h.sid);
    const shared = h.rows.find((row) => row.alternativeCount > 0);
    const picked = pickExcerpt(host.store, r.s, query);
    const body: string[] = [];
    const timeline: SearchTimelineEntry[] = [];
    if (r.s.kind !== "operations")
      timeline.push({ seq: picked.messageNumber, role: picked.role ?? "message", ref: picked.ref, text: picked.text + (picked.preview?.clipped ? expand(picked.ref) : ""), hit: true });
    const request = r.s.refs
      .map((value) => host.store.message(h.sid, parseRef(value).message))
      .find((m) => m?.role === "user" && !m.injected && m.branch === r.s.branch);
    const requestHit =
      request && request.seq <= r.s.lastSeq
        ? { messageNumber: request.seq, text: clipWithCount(request.text, 180), ref: host.store.reference(h.sid, request.nativeId) }
        : undefined;
    if (requestHit && requestHit.messageNumber !== picked.messageNumber)
      timeline.push({
        seq: requestHit.messageNumber, role: "user", ref: requestHit.ref,
        text: requestHit.text + (requestHit.text !== request?.text ? expand(requestHit.ref) : ""),
      });
    const operations = h.rows.find((row) => row.s.kind === "operations")?.s.evidence;
    if (operations?.length) {
      const calls = new Map<string, SearchTimelineEntry>();
      for (const e of rankOperationEvidence(operations, terms).slice(0, 3)) {
        const refId = host.store.reference(h.sid, parseRef(e.ref).message, 0, "tool_calls");
        const call = calls.get(refId) ?? { seq: e.seq, role: "tool · 操作线索", ref: refId, text: "调用记录，不代表成功：", hit: true };
        call.text += `${call.text.endsWith("：") ? "" : "；"}${e.kind}=${e.name} ×${e.count}`;
        calls.set(refId, call);
      }
      timeline.push(...calls.values());
    }
    body.push(searchTimeline(timeline));
    const entry: SearchHit = {
      sessionId: h.sid, agent: info.agent ?? null, title: info.title, cwd: info.cwd, updatedAt: info.updatedAt, size,
      firstSeq: r.s.firstSeq, lastSeq: r.s.lastSeq, messageNumber: picked.messageNumber, role: picked.role,
      ref: picked.ref, excerpt: picked.text, preview: picked.preview,
      via: [...new Set(h.rows.flatMap((row) => [...row.via]))],
      operations: operations?.map((e) => ({ ...e, ref: host.store.reference(h.sid, parseRef(e.ref).message, 0, "tool_calls") })),
      request: requestHit, related: [], relatedCount: 0,
    };
    results.push(entry);
    const relatedHit = r.alternativeCount ? r : shared;
    const alternatives = [
      ...new Map((relatedHit?.alternatives ?? []).filter((a) => a.sessionId !== h.sid).map((a) => [a.sessionId, a])).values(),
    ];
    entry.relatedCount = relatedHit?.alternativeCount ?? 0;
    for (const alt of alternatives.slice(0, 3)) {
      const altSize = host.store.sessionSize(alt.sessionId);
      const altPicked = pickExcerpt(host.store, alt, query);
      entry.related.push({ sessionId: alt.sessionId, agent: alt.info.agent ?? null, ref: altPicked.ref, size: altSize });
      body.push(
        `related [${alt.sessionId}]${alt.info.agent ? ` agent=${alt.info.agent}` : ""} · ${altSize.messages} msgs / ${formatChars(altSize.chars)} chars · updated=${new Date(alt.info.updatedAt).toISOString().slice(0, 16)}Z${alt.info.activity ? ` [${alt.info.activity}]` : ""} · ${relatedHit === r ? "same hit" : "shared history hit"} ref="${altPicked.ref}"`,
      );
    }
    if ((relatedHit?.alternativeCount ?? 0) > alternatives.length)
      body.push(`+${relatedHit!.alternativeCount - alternatives.length} related sessions with identical hit (not counted toward limit)`);
    if (i > 0) lines.push("");
    lines.push(
      searchResultBlock(
        {
          rank: page.offset + i + 1, session: h.sid, agent: info.agent, title: info.title, cwd: info.cwd,
          updated: new Date(info.updatedAt).toISOString(), messages: size.messages, chars: size.chars,
          hit: [...new Set(h.rows.map((row) => (row.s.kind === "operations" ? "operations" : "dialogue")))].join("+"),
          main: shared ? (info.activity === "active" ? "active" : "latest") : undefined,
          activity: info.activity, branch: r.s.active ? undefined : "historical",
        },
        body.join("\n\n"),
      ),
    );
  }
  if (!slice.length)
    lines.push(
      o.scope === "all"
        ? "No matching sessions."
        : "No matching sessions in this directory. Search all projects with --all (MCP: scope=all).",
    );
  const next =
    page.offset + slice.length < hits.length
      ? host.store.cursor({ sig: signature, offset: page.offset + slice.length })
      : undefined;
  return {
    text: lines.join("\n"), nextCursor: next, warnings, scope, results,
    metrics: {
      elapsedMs: Date.now() - started, sessions: slice.length,
      lexicalCandidates: lexical.length, vectorCandidates: vectorHits.length,
      ...(o.ops ? { operationLexicalCandidates: operationLexical.length, operationVectorCandidates: operationVectors.length } : {}),
      duplicatesCollapsed: [...fused.values()].reduce((n, h) => n + h.alternativeCount, 0),
    },
  };
}
