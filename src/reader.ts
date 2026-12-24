import { parseParameters, readParameters, type ReadOptions } from "./parameters.js";
import {
  clipWithCount, markdownPreview, previewText, renderedPreviewPieces, sections, shellQuote,
} from "./presentation.js";
import {
  countTools, CursorMismatchError, expand, formatChars, messageRows, pageRange,
  toolReadCommand, toolReadHint, turnToolsBlock,
  type Result, type ServiceHost, type TimelineItem, type ToolEntry, type ToolReadInfo,
} from "./service-types.js";
import { HAS_TEXT_SQL, type Store } from "./store.js";
import { formatToolStatus, inspectToolRecord, toolPreview, type ToolStatus } from "./tool-preview.js";
import { sessionId, type Message, type Part, type RawMessage, type SessionInfo } from "./types.js";
import { hash, short, type Ref } from "./util.js";

type Capabilities = { toolCalls: boolean; toolResults: boolean; branches: boolean };
type ToolDisplayUnit =
  | { kind: "pair"; call: RawMessage; result: RawMessage; batchIndex: number; batchSize: number }
  | { kind: "call"; raw: RawMessage; batchIndex: number; batchSize: number }
  | { kind: "result" | "other"; raw: RawMessage };

function sessionCapabilities(store: Store, sid: string): Capabilities {
  const row = store.db.prepare("SELECT capabilities FROM sessions WHERE id=?").get(sid) as
    | { capabilities?: string }
    | undefined;
  try {
    const p = row?.capabilities ? JSON.parse(row.capabilities) : {};
    return { toolCalls: p.toolCalls !== false, toolResults: p.toolResults !== false, branches: !!p.branches };
  } catch {
    return { toolCalls: true, toolResults: true, branches: false };
  }
}

function turnToolRead(store: Store, sid: string, m: Message, caps: Capabilities): ToolReadInfo | undefined {
  if (m.role !== "assistant" || m.injected || (!caps.toolCalls && !caps.toolResults)) return undefined;
  const branchClause = m.active ? "active=1" : "active=0 AND branch=?";
  const scopeArgs = m.active ? [sid] : [sid, m.branch];
  const bound = store.db
    .prepare(
      `SELECT seq, role FROM messages WHERE session_id=? AND ${branchClause} AND injected=0 AND seq<? AND (role='user' OR (role='assistant' AND final=1)) ORDER BY seq DESC LIMIT 1`,
    )
    .get(...scopeArgs, m.seq) as { seq: number; role: string } | undefined;
  if (!bound) return undefined;
  if (bound.role !== "user") {
    const earlier = store.db
      .prepare(`SELECT 1 FROM messages WHERE session_id=? AND ${branchClause} AND role='user' AND injected=0 AND seq<? LIMIT 1`)
      .get(...scopeArgs, bound.seq);
    if (!earlier) return undefined;
  }
  const rows = store.db
    .prepare(
      `SELECT seq, tools FROM messages WHERE session_id=? AND ${branchClause} AND injected=0 AND seq>? AND seq<=? AND tools!='[]' ORDER BY seq ASC`,
    )
    .all(...scopeArgs, bound.seq, m.seq) as { seq: number; tools: string }[];
  if (!rows.length) return undefined;
  const allTools: string[] = [];
  let firstTool: number | undefined;
  let lastTool: number | undefined;
  for (const row of rows) {
    const tools = JSON.parse(row.tools) as string[];
    if (!tools.length) continue;
    firstTool ??= row.seq;
    lastTool = row.seq;
    allTools.push(...tools);
  }
  if (firstTool === undefined || lastTool === undefined) return undefined;
  if (!m.active) {
    const interleaved = store.db
      .prepare("SELECT 1 FROM messages WHERE session_id=? AND seq BETWEEN ? AND ? AND (active!=0 OR branch!=?) LIMIT 1")
      .get(sid, firstTool, lastTool, m.branch);
    if (interleaved) return undefined;
  }
  return {
    command: toolReadCommand(sid, firstTool, lastTool, {
      includeResults: caps.toolResults,
      branches: m.active ? undefined : "all",
    }),
    from: firstTool,
    through: lastTool,
    toolCount: allTools.length,
    tools: countTools(allTools),
  };
}

function timelineMessage(
  store: Store,
  sid: string,
  m: Message,
  hasToolResults: boolean,
  view: ReadOptions["view"] = "preview",
): TimelineItem {
  const preview = view !== "raw" && m.text && !m.injected ? markdownPreview(m.text, 300) : undefined;
  for (const piece of preview?.pieces ?? []) piece.ref = store.reference(sid, m.nativeId, piece.offset);
  const refId = store.reference(sid, m.nativeId);
  return {
    kind: "message",
    firstSeq: m.seq,
    lastSeq: m.seq,
    messageCount: 1,
    toolCount: m.tools.length,
    tools: countTools(m.tools),
    active: m.active,
    branch: m.branch,
    role: m.role,
    ref: refId,
    endRef: refId,
    final: m.final,
    injected: m.injected,
    text:
      view === "raw"
        ? m.text
        : m.injected
          ? "[injected context]"
          : preview
            ? previewText(preview)
            : m.tools.length
              ? `tools: ${clipWithCount(m.tools.join(", "), 180)}`
              : "[no text]",
    preview: m.injected ? undefined : preview,
    toolRead: m.tools.length
      ? {
          command: toolReadCommand(sid, m.seq, m.seq, {
            includeResults: hasToolResults,
            branches: m.active ? undefined : "all",
          }),
          from: m.seq,
          through: m.seq,
        }
      : undefined,
  };
}

function* timeline(
  store: Store,
  sid: string,
  after: number,
  o: ReadOptions,
  hasToolResults: boolean,
): Generator<TimelineItem> {
  let pending: TimelineItem | undefined;
  for (const m of messageRows(store, sid, after, o)) {
    const toolOnly = o.mergeTools !== false && !m.injected && !m.text.trim() && m.tools.length > 0;
    if (
      pending &&
      (!toolOnly || pending.branch !== m.branch || pending.active !== m.active || pending.lastSeq + 1 !== m.seq)
    ) {
      yield pending;
      pending = undefined;
    }
    if (!toolOnly) {
      yield timelineMessage(store, sid, m, hasToolResults, o.view);
      continue;
    }
    if (!pending) {
      pending = { ...timelineMessage(store, sid, m, hasToolResults), kind: "tools", text: "" };
    } else {
      pending.lastSeq = m.seq;
      pending.toolRead!.through = m.seq;
      pending.toolRead!.command = toolReadCommand(sid, pending.firstSeq, m.seq, {
        includeResults: hasToolResults,
        branches: pending.active ? undefined : "all",
      });
      pending.endRef = store.reference(sid, m.nativeId);
      pending.messageCount++;
      pending.toolCount += m.tools.length;
      for (const tool of m.tools) pending.tools[tool] = (pending.tools[tool] ?? 0) + 1;
    }
  }
  if (pending) yield pending;
}

function pairToolRecords(raws: RawMessage[]): ToolDisplayUnit[] {
  const callsBySeq = new Map<number, number>();
  const unidCalls = new Map<number, number>();
  const unidResults = new Map<number, number[]>();
  const resultsById = new Map<string, number[]>();
  for (let i = 0; i < raws.length; i++) {
    const raw = raws[i]!;
    const cid = inspectToolRecord(raw).callId;
    if (raw.part === "tool_calls") {
      callsBySeq.set(raw.seq, (callsBySeq.get(raw.seq) ?? 0) + 1);
      if (!cid) unidCalls.set(raw.seq, (unidCalls.get(raw.seq) ?? 0) + 1);
    } else if (raw.part === "tool_results") {
      if (cid) {
        const list = resultsById.get(cid) ?? [];
        list.push(i);
        resultsById.set(cid, list);
      } else {
        const list = unidResults.get(raw.seq) ?? [];
        list.push(i);
        unidResults.set(raw.seq, list);
      }
    }
  }
  const consumed = new Set<number>();
  const seenCalls = new Map<number, number>();
  const units: ToolDisplayUnit[] = [];
  for (let i = 0; i < raws.length; i++) {
    if (consumed.has(i)) continue;
    const raw = raws[i]!;
    if (raw.part === "tool_calls") {
      const batchIndex = (seenCalls.get(raw.seq) ?? 0) + 1;
      seenCalls.set(raw.seq, batchIndex);
      const batchSize = callsBySeq.get(raw.seq) ?? 1;
      const cid = inspectToolRecord(raw).callId;
      let match: number | undefined;
      if (cid) {
        match = resultsById.get(cid)?.find((j) => !consumed.has(j) && (j > i || raws[j]!.seq === raw.seq));
      } else if (unidCalls.get(raw.seq) === 1 && unidResults.get(raw.seq)?.length === 1) {
        const candidate = unidResults.get(raw.seq)![0]!;
        if (!consumed.has(candidate)) match = candidate;
      }
      if (match !== undefined) {
        consumed.add(match);
        units.push({ kind: "pair", call: raw, result: raws[match]!, batchIndex, batchSize });
      } else {
        units.push({ kind: "call", raw, batchIndex, batchSize });
      }
    } else {
      units.push({ kind: raw.part === "tool_results" ? "result" : "other", raw });
    }
  }
  return units;
}

function makeToolEntry(
  raw: RawMessage,
  ref: string,
  text: string,
  opts: {
    callId?: string;
    toolName?: string;
    status?: ToolStatus;
    pairedRef?: string;
    rawSlice?: ToolEntry["raw"];
  } = {},
): ToolEntry {
  return {
    messageNumber: raw.seq,
    part: raw.part,
    ref,
    text,
    originalChars: raw.text.length,
    ...(opts.callId ? { callId: opts.callId } : {}),
    ...(opts.toolName ? { toolName: opts.toolName } : {}),
    ...(opts.status ? { status: opts.status.status } : {}),
    ...(opts.status?.exitCode !== undefined ? { exitCode: opts.status.exitCode } : {}),
    ...(opts.pairedRef ? { pairedRef: opts.pairedRef } : {}),
    ...(opts.rawSlice ? { raw: opts.rawSlice } : {}),
  };
}

function formatProgress(startIndex: number, shown: number, winLen: number, total: number, isLast: boolean): string {
  const start = startIndex + 1;
  const end = startIndex + shown;
  const span = start === end ? `${start}` : `${start}-${end}`;
  if (isLast && total > winLen) {
    return shown < winLen || startIndex > 0 ? ` (${span} of last ${winLen}/${total})` : ` (last ${winLen}/${total})`;
  }
  return shown < total || startIndex > 0 ? ` (${span}/${total})` : "";
}

async function readToolTimeline(
  host: ServiceHost,
  info: SessionInfo,
  o: Omit<ReadOptions, "in"> & { in?: Part[] },
  max: number,
  header: string,
  reference?: Ref,
): Promise<Result> {
  const sid = sessionId(info);
  const parts: Part[] = o.in ?? [
    reference?.part && reference.part !== "dialogue" ? (reference.part as Part) : "tool_calls",
  ];
  const context = o.view === "tools" && reference?.part === "tool_calls" ? (o.context ?? 3) : 0;
  if (context && (parts.length !== 1 || parts[0] !== "tool_calls"))
    throw new Error("Tool context reads tool_calls only; omit in");
  const isDialogueRef = !!reference && (!reference.part || reference.part === "dialogue");
  const message = isDialogueRef
    ? host.store.message(sid, reference.message)
    : o.message !== undefined
      ? host.store.messages(sid, { after: o.message - 1, limit: 1, branches: "all" }).find((m) => m.seq === o.message)
      : undefined;
  if ((isDialogueRef || o.message !== undefined) && !message) throw new Error("Message not found");
  const from = o.message ?? message?.seq ?? o.from ?? 1;
  const to = o.message ?? message?.seq ?? o.to;
  if (o.errorsOnly && !parts.includes("tool_results"))
    throw new Error("errorsOnly requires tool_results (use --in tools or --in tool_results)");
  const toolFilter = o.tool?.length ? new Set(o.tool.map((n) => n.toLowerCase())) : undefined;
  const signature = hash(
    JSON.stringify([sid, from, to, parts, o.ref, context, o.view, o.branches, o.role, o.last, o.tool, o.errorsOnly]),
  );
  const page = o.cursor
    ? host.store.parseCursor<{ sig: string; index: number; offset: number }>(o.cursor)
    : { sig: signature, index: 0, offset: o.view === "raw" ? (reference?.offset ?? 0) : 0 };
  if (
    page.sig !== signature || !Number.isSafeInteger(page.index) || page.index < 0 ||
    !Number.isSafeInteger(page.offset) || page.offset < 0
  )
    throw new CursorMismatchError("Cursor does not match tool timeline");

  const adapter = await host.adapter(info.source);
  const checkInactive =
    o.branches === "all" || (reference?.part && o.view === "raw")
      ? undefined
      : host.store.inactiveMessageChecker(sid);
  async function* selected(): AsyncGenerator<RawMessage> {
    const before: RawMessage[] = [];
    let found = false;
    let following = 0;
    const isToolRef = !!reference?.part && reference.part !== "dialogue";
    for await (const raw of adapter.raw(info, parts)) {
      if (checkInactive?.(raw) || (o.role && raw.role !== o.role)) continue;
      if (isToolRef) {
        if (!found) {
          if (raw.nativeId !== reference.message) {
            before.push(raw);
            if (before.length > context) before.shift();
            continue;
          }
          found = true;
          yield* before;
          yield raw;
          if (!context) return;
        } else {
          yield raw;
          if (++following >= context) return;
        }
      } else {
        if (raw.seq < from || (to !== undefined && raw.seq > to)) continue;
        yield raw;
      }
    }
    if (isToolRef && !found) throw new Error("Raw message no longer available");
  }

  const pairedMode = o.view === "tools" && parts.includes("tool_calls") && parts.includes("tool_results");
  const lines = [
    header,
    o.view === "raw"
      ? "[tool records · verbatim]"
      : pairedMode
        ? "[tool preview · paired call/result · read refs with --view raw for original payloads]"
        : "[tool preview · read refs with --view raw for original payloads]",
  ];
  const limit = o.limit ?? (o.last !== undefined ? Math.min(100, Math.max(12, o.last)) : 12);
  const entries: ToolEntry[] = [];
  let remaining = max;
  let next: string | undefined;
  let totalMatched: number | undefined;
  let windowLength: number | undefined;
  let shownUnits = 0;

  const matchesUnit = (unit: ToolDisplayUnit): boolean => {
    if (toolFilter) {
      const name =
        unit.kind === "pair"
          ? (inspectToolRecord(unit.call).toolName ?? inspectToolRecord(unit.result).toolName)
          : inspectToolRecord(unit.raw).toolName;
      if (!name || !toolFilter.has(name.toLowerCase())) return false;
    }
    if (o.errorsOnly) {
      if (unit.kind === "pair") return inspectToolRecord(unit.result).status?.status === "error";
      if (unit.kind === "result") return inspectToolRecord(unit.raw).status?.status === "error";
      return false;
    }
    return true;
  };

  let stream: AsyncIterable<ToolDisplayUnit> | ToolDisplayUnit[];
  if (pairedMode || o.last !== undefined || toolFilter || o.errorsOnly) {
    const raws: RawMessage[] = [];
    for await (const raw of selected()) raws.push(raw);
    const allUnits: ToolDisplayUnit[] = (
      pairedMode
        ? pairToolRecords(raws)
        : raws.map((raw): ToolDisplayUnit => ({ kind: raw.part === "tool_results" ? "result" : "other", raw }))
    ).filter(matchesUnit);
    totalMatched = allUnits.length;
    const sliced = o.last !== undefined ? allUnits.slice(-o.last) : allUnits;
    windowLength = sliced.length;
    stream = sliced;
  } else {
    stream = (async function* (): AsyncGenerator<ToolDisplayUnit> {
      for await (const raw of selected())
        yield { kind: raw.part === "tool_results" ? "result" : "other", raw };
    })();
  }

  let unitIndex = 0;
  for await (const unit of stream) {
    const current = unitIndex++;
    if (current < page.index) continue;
    if (shownUnits >= limit || (pairedMode ? shownUnits > 0 && remaining === 0 : remaining === 0)) {
      next = host.store.cursor({ sig: signature, index: current, offset: 0 });
      break;
    }
    if (unit.kind === "pair") {
      const unitBudget = shownUnits === 0 ? max : remaining;
      const callBudget = Math.min(240, Math.max(80, Math.floor(unitBudget * 0.45)));
      const resultBudget = Math.min(260, Math.max(80, unitBudget - callBudget));
      const callChunk = toolPreview(unit.call, callBudget);
      const resultChunk = toolPreview(unit.result, resultBudget, { includeStatus: false });
      if (shownUnits > 0 && callChunk.length + resultChunk.length > remaining) {
        next = host.store.cursor({ sig: signature, index: current, offset: 0 });
        break;
      }
      const callInfo = inspectToolRecord(unit.call);
      const resInfo = inspectToolRecord(unit.result);
      const callRef = host.store.reference(sid, unit.call.nativeId, 0, unit.call.part);
      const resultRef = host.store.reference(sid, unit.result.nativeId, 0, unit.result.part);
      const cid = callInfo.callId ?? resInfo.callId;
      const name = callInfo.toolName ?? resInfo.toolName ?? "tool";
      const statusTag = formatToolStatus(resInfo.status);
      const isAnchor = unit.call.nativeId === reference?.message || unit.result.nativeId === reference?.message;
      entries.push(
        makeToolEntry(unit.call, callRef, callChunk, { callId: cid, toolName: name, pairedRef: resultRef }),
        makeToolEntry(unit.result, resultRef, resultChunk, {
          callId: cid,
          toolName: name,
          status: resInfo.status,
          pairedRef: callRef,
        }),
      );
      const batchTag = unit.batchSize > 1 ? ` [${unit.batchIndex}/${unit.batchSize}]` : "";
      lines.push(
        `#${unit.call.seq}${batchTag} ${name}${statusTag ? ` [${statusTag}]` : ""}${isAnchor ? " [anchor]" : ""}\n  call (ref=${callRef}): ${callChunk}\n  result (ref=${resultRef}): ${resultChunk}`,
      );
      remaining = Math.max(0, remaining - (callChunk.length + resultChunk.length));
    } else {
      const raw = unit.raw;
      const original = o.view === "raw";
      const offset = current === page.index ? page.offset : 0;
      if (original && offset > raw.text.length) throw new Error("Tool record changed; repeat the read");
      const unitBudget = pairedMode && shownUnits === 0 ? max : remaining;
      const chunk = original
        ? raw.text.slice(offset, offset + remaining)
        : toolPreview(raw, Math.min(pairedMode ? 360 : 400, unitBudget), {
            includeStatus: pairedMode ? raw.part !== "tool_results" : true,
          });
      if (pairedMode && shownUnits > 0 && chunk.length > remaining) {
        next = host.store.cursor({ sig: signature, index: current, offset: 0 });
        break;
      }
      const refId = host.store.reference(sid, raw.nativeId, original ? offset : 0, raw.part);
      const rec = inspectToolRecord(raw);
      const status = original ? undefined : rec.status;
      entries.push(
        makeToolEntry(raw, refId, chunk, {
          callId: rec.callId,
          toolName: rec.toolName,
          status,
          rawSlice: original
            ? { offset, end: offset + chunk.length, remainingChars: raw.text.length - offset - chunk.length }
            : undefined,
        }),
      );
      const batchTag = unit.kind === "call" && unit.batchSize > 1 ? ` [${unit.batchIndex}/${unit.batchSize}]` : "";
      const statusTag = formatToolStatus(status);
      lines.push(
        `#${raw.seq}${batchTag} ${raw.role} [${raw.part}]${statusTag ? ` [${statusTag}]` : ""}${raw.nativeId === reference?.message ? " [anchor]" : ""}\n${chunk}\nref=${refId}`,
      );
      remaining = Math.max(0, remaining - chunk.length);
      if (original && offset + chunk.length < raw.text.length) {
        next = host.store.cursor({ sig: signature, index: current, offset: offset + chunk.length });
        lines.push(`[Record continues; ${raw.text.length - offset - chunk.length} chars remaining]`);
        shownUnits++;
        break;
      }
    }
    shownUnits++;
  }

  const progressNote =
    shownUnits > 0 && totalMatched !== undefined && windowLength !== undefined
      ? formatProgress(page.index, shownUnits, windowLength, totalMatched, o.last !== undefined)
      : "";
  if (!entries.length) lines.push("No matching records in this range.");
  else {
    const first = entries[0]!;
    const last = entries.at(-1)!;
    lines[0] +=
      pageRange(first.messageNumber, last.messageNumber, !!(first.raw?.offset || last.raw?.remainingChars), !!next) +
      progressNote;
    const clipped =
      entries.find((e) => !e.raw && e.status === "error" && e.originalChars > e.text.length) ??
      entries.find((e) => !e.raw && e.originalChars > e.text.length);
    if (clipped) lines.push(expand(clipped.ref));
  }
  return { session: sid, toolEntries: entries, text: lines.join("\n"), nextCursor: next };
}

function validateReadPre(o: Omit<ReadOptions, "in"> & { in?: Part[] }): void {
  const hasSingle = Boolean(o.ref || o.message !== undefined);
  const hasRange = o.from !== undefined || o.to !== undefined;
  const rules: [unknown, string][] = [
    [o.ref && o.message !== undefined, "Use ref or message, not both"],
    [o.tail !== undefined && o.limit !== undefined, "Use tail or limit, not both; tail already sets the message count"],
    [o.tail !== undefined && o.mergeTools === false, "tail reads text messages only; omit mergeTools"],
    [o.tail !== undefined && hasRange, "Use tail or from/to, not both"],
    [hasSingle && (o.tail !== undefined || hasRange), "tail/from/to apply to timelines, not message refs or message reads"],
  ];
  for (const [fail, msg] of rules) if (fail) throw new Error(msg);
}

function validateReadPost(o: Omit<ReadOptions, "in"> & { in?: Part[] }, r: Ref | undefined): boolean {
  if (r?.part && r.part !== "dialogue" && o.in?.some((p) => p !== r.part))
    throw new Error("ref selects one content part; use message or from/to with in to read other parts");
  const toolTimeline = Boolean(
    o.view === "tools" || (r?.part && r.part !== "dialogue") || o.in?.some((p) => p !== "dialogue"),
  );
  if (r?.part && r.part !== "dialogue" && o.view === undefined) o.view = "raw";
  const hasSingle = Boolean(o.ref || o.message !== undefined);
  const rules: [unknown, string][] = [
    [
      !toolTimeline && hasSingle && (o.limit !== undefined || o.role !== undefined || o.textOnly !== undefined || o.mergeTools === false),
      "limit/role/textOnly/mergeTools apply to timelines, not single-message reads",
    ],
    [o.to !== undefined && (!Number.isSafeInteger(o.to) || o.to < (o.from ?? 1)), "to must be a message number at or after from"],
    [o.context !== undefined && (o.view !== "tools" || !o.ref), "context requires --around 121 or --view tools with a tool ref"],
    [o.context !== undefined && r?.part !== "tool_calls", "context requires a tool-call ref; use from/to for message ranges"],
    [toolTimeline && (o.tail !== undefined || o.textOnly || o.mergeTools === false), "Tool reads use from/to or a tool ref, not tail/text-only/no-merge-tools"],
    [!toolTimeline && o.last !== undefined, "last applies to tool reads (--view tools or --in tool_calls/tool_results); use tail for dialogue"],
    [o.last !== undefined && (o.ref || o.tail !== undefined), "last uses from/to or a session, not ref/tail"],
    [!toolTimeline && (o.tool !== undefined || o.errorsOnly), "tool/errorsOnly apply to tool reads (--view tools or --in tool_calls/tool_results)"],
  ];
  for (const [fail, msg] of rules) if (fail) throw new Error(msg);
  return toolTimeline;
}

export async function runRead(host: ServiceHost, input: ReadOptions): Promise<Result> {
  const o = parseParameters(readParameters, input);
  validateReadPre(o);
  const r = o.ref ? host.store.parseReference(o.ref) : undefined;
  const toolTimeline = validateReadPost(o, r);
  const max = o.maxChars ?? (o.view === "raw" || toolTimeline ? 4000 : 1200);
  const sid = await host.resolveFresh(r?.session ?? o.session ?? "current", o.refresh !== false);
  if (r && o.session !== undefined && (await host.resolveSession(o.session, true)) !== sid)
    throw new Error("session and ref refer to different sessions");
  const info = host.store.getInfo(sid)!;
  const size = host.store.sessionSize(sid);
  const header = `[${sid}] ${short(info.title, 80)}\ncwd=${info.cwd} · ${size.messages} msgs / ${formatChars(size.chars)} chars${info.parentSessionId ? ` · forked-from=${info.parentSessionId}` : ""}\n`;
  if (toolTimeline) return readToolTimeline(host, info, o, max, header, r);

  const caps = sessionCapabilities(host.store, sid);
  if (r || o.message !== undefined) {
    const m = r
      ? host.store.message(sid, r.message)
      : host.store.messages(sid, { after: o.message! - 1, limit: 1, branches: "all" }).find((row) => row.seq === o.message);
    if (!m) throw new Error("Message not found; history may have changed or been removed");
    let offset = r?.offset ?? 0;
    if (o.cursor) {
      const c = host.store.parseCursor<{ sid: string; mid: string; offset: number }>(o.cursor);
      if (c.sid !== sid || c.mid !== m.nativeId || !Number.isSafeInteger(c.offset) || c.offset < 0)
        throw new CursorMismatchError("Cursor does not match message");
      offset = c.offset;
    }
    if (offset > m.text.length) throw new Error("Read offset exceeds message length");
    const label = `#${m.seq} ${m.role}${m.final ? " [final]" : ""}${m.active ? "" : " [historical branch]"}`;
    const toolItem = !m.text.trim() && m.tools.length ? timelineMessage(host.store, sid, m, caps.toolResults) : undefined;
    const turnTools = !toolItem ? turnToolRead(host.store, sid, m, caps) : undefined;
    if (o.view !== "raw" && !o.cursor && !toolItem) {
      const preview = markdownPreview(m.text, max, { focus: r?.offset });
      for (const piece of preview.pieces) piece.ref = host.store.reference(sid, m.nativeId, piece.offset);
      if (preview.clipped) {
        return {
          session: sid,
          messages: [
            {
              ...timelineMessage(host.store, sid, m, caps.toolResults),
              preview,
              text: previewText(preview),
              ...(turnTools ? { toolRead: turnTools } : {}),
            },
          ],
          ...(turnTools ? { toolRead: turnTools } : {}),
          text: `${header}${label} [preview clipped; ${preview.pieces.length}/${sections(m.text).length} sections]\n${renderedPreviewPieces(preview).map((p) => `${p.text}\nref=${p.ref}`).join("\n\n")}${expand(o.ref ?? preview.pieces[0]!.ref!)}\nFrom start: sess read ${shellQuote(sid)} --message ${m.seq} --view raw${turnTools ? `\n${turnToolsBlock(turnTools)}` : ""}`,
        };
      }
    }
    const text = m.text.slice(offset, offset + max);
    const next =
      offset + text.length < m.text.length
        ? host.store.cursor({ sid, mid: m.nativeId, offset: offset + text.length })
        : undefined;
    return {
      session: sid,
      messages: toolItem ? [toolItem] : undefined,
      ...(turnTools ? { toolRead: turnTools } : {}),
      raw: {
        text,
        messageNumber: m.seq,
        role: m.role,
        offset,
        end: offset + text.length,
        totalChars: m.text.length,
        remainingChars: m.text.length - offset - text.length,
        part: "dialogue",
        ref: host.store.reference(sid, m.nativeId, offset),
      },
      text: `${header}${label} [original chars ${offset}-${offset + text.length}/${m.text.length}]${toolItem ? " [no dialogue text; tool data not included]" : ""}\n${text}${toolItem ? `\ntools: ${clipWithCount(m.tools.join(", "), 180)}\n${toolReadHint(toolItem)}` : ""}${next ? `\n[Message continues; ${m.text.length - offset - text.length} chars remaining]` : ""}${turnTools ? `\n${turnToolsBlock(turnTools)}` : ""}`,
      nextCursor: next,
    };
  }

  const tail = o.tail;
  const from = o.from;
  const tailRows = tail
    ? (host.store.db
        .prepare(
          `SELECT seq FROM messages WHERE session_id=? ${o.branches === "all" ? "" : "AND active=1"} AND ${HAS_TEXT_SQL} AND injected=0 ${o.role ? "AND role=?" : ""} ORDER BY seq DESC LIMIT ?`,
        )
        .all(sid, ...(o.role ? [o.role] : []), tail) as { seq: number }[])
    : [];
  const start = tailRows.length ? tailRows.at(-1)!.seq - 1 : (from ?? 1) - 1;
  const signature = hash(
    JSON.stringify([
      sid, o.branches ?? "active", !!(o.textOnly || tail), o.role, o.mergeTools !== false, o.view ?? "preview",
      ...(o.to !== undefined ? [o.to] : []),
      ...(o.skipInjected ? [true] : []),
    ]),
  );
  const after = o.cursor
    ? host.store.parseCursor<{ sid: string; after: number; sig: string; offset?: number; mid?: string }>(o.cursor)
    : { sid, after: start, sig: signature, offset: 0 };
  if (
    after.sid !== sid || after.sig !== signature || !Number.isSafeInteger(after.after) || after.after < 0 ||
    (after.offset !== undefined && (!Number.isSafeInteger(after.offset) || after.offset < 0))
  )
    throw new CursorMismatchError("Cursor does not match session or timeline filters");

  const count = tail ?? o.limit ?? 12;
  const lines = [header];
  const items: TimelineItem[] = [];
  let next: string | undefined;
  let remaining = max;

  for (const item of timeline(host.store, sid, after.after, { ...o, textOnly: o.textOnly || tail !== undefined }, caps.toolResults)) {
    const itemMid = host.store.parseReference(item.ref).message;
    if (!items.length && after.mid && itemMid !== after.mid)
      throw new Error("Timeline message changed; repeat the read");
    if (items.length >= count || (o.view === "raw" && remaining === 0)) {
      next = host.store.cursor({ sid, after: items.at(-1)!.lastSeq, sig: signature });
      break;
    }
    if (o.view === "raw" && item.kind === "message") {
      const offset = items.length ? 0 : (after.offset ?? 0);
      if (offset > item.text.length) throw new Error("Read offset exceeds message length; repeat the read");
      const totalChars = item.text.length;
      item.text = item.text.slice(offset, offset + remaining);
      item.raw = { offset, end: offset + item.text.length, totalChars, remainingChars: totalChars - offset - item.text.length };
      item.ref = host.store.reference(sid, itemMid, offset);
      remaining -= item.text.length;
    }
    if (item.kind === "message" && item.role === "assistant" && !item.injected && !item.toolRead) {
      const message = host.store.message(sid, itemMid);
      const turnTools = message ? turnToolRead(host.store, sid, message, caps) : undefined;
      if (
        turnTools &&
        !items.some((p) => p.kind === "tools" && p.firstSeq <= turnTools.through && p.lastSeq >= (turnTools.from ?? 0))
      )
        item.toolRead = turnTools;
    }
    const line =
      item.kind === "tools"
        ? `#${item.firstSeq}${item.lastSeq !== item.firstSeq ? `~#${item.lastSeq}` : ""} tool ×${item.toolCount}${item.active ? "" : " [historical branch]"} · ${clipWithCount(Object.entries(item.tools).map(([t, n]) => `${t}×${n}`).join(", "), 180)} · ${item.messageCount} msgs\n${toolReadHint(item)}`
        : `#${item.firstSeq} ${item.role}${item.final ? " [final]" : ""}${item.active ? "" : " [historical branch]"} ${item.raw ? `[original chars ${item.raw.offset}-${item.raw.end}/${item.raw.totalChars}]` : `[preview${item.preview?.clipped ? " clipped" : ""}]`}\n${item.text}\n  ref=${item.ref}${item.preview?.clipped ? expand(item.ref) : ""}${item.toolRead ? `\n${toolReadHint(item)}` : ""}`;
    if (o.view !== "raw" && items.length && lines.join("\n").length + line.length > max) {
      next = host.store.cursor({ sid, after: items.at(-1)!.lastSeq, sig: signature });
      break;
    }
    items.push(item);
    lines.push(line);
    if (item.raw?.remainingChars) {
      next = host.store.cursor({ sid, after: item.firstSeq - 1, sig: signature, offset: item.raw.end, mid: itemMid });
      lines.push(`[Message continues; ${item.raw.remainingChars} chars remaining]`);
      break;
    }
  }
  if (after.mid && !items.length) throw new Error("Timeline message changed; repeat the read");
  if (items.length) {
    const first = items[0]!;
    const last = items.at(-1)!;
    lines[0] += pageRange(first.firstSeq, last.lastSeq, !!(first.raw?.offset || last.raw?.remainingChars), !!next);
  } else lines.push("No matching messages in this range.");
  if (next && !o.cursor && !o.role && !o.textOnly && !tail && o.to !== undefined && o.to - (from ?? 1) >= count)
    lines.push("Narrow the range with --role user or --text-only (restart without --cursor).");
  return { text: lines.join("\n"), session: sid, messages: items, nextCursor: next };
}
