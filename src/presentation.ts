export interface Section {
  start: number;
  end: number;
  heading: string;
  body: number;
}
export interface PreviewPiece {
  text: string;
  offset: number;
  ranges: { start: number; end: number }[];
  ref?: string;
}

export interface Preview {
  pieces: PreviewPiece[];
  clipped: boolean;
  originalChars: number;
  shownChars: number;
  omittedChars: number;
  omittedSections: number;
  totalSections: number;
}

// Fenced code may contain Markdown-looking headings that are part of the evidence.
export function sections(text: string): Section[] {
  const starts: { start: number; heading: string; body: number }[] = [];
  const lines = text.match(/[^\n]*(?:\n|$)/g) ?? [];
  let offset = 0;
  let fence: { char: string; size: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r?\n$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      const char = marker[1]![0]!;
      if (!fence) fence = { char, size: marker[1]!.length };
      else if (
        fence.char === char &&
        marker[1]!.length >= fence.size &&
        !marker[2]!.trim()
      )
        fence = undefined;
    } else if (!fence) {
      const atx = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      const next = lines[i + 1]?.replace(/\r?\n$/, "");
      if (atx)
        starts.push({
          start: offset,
          heading: line.trim(),
          body: offset + lines[i]!.length,
        });
      else if (line.trim() && next && /^ {0,3}(?:=+|-+)\s*$/.test(next)) {
        starts.push({
          start: offset,
          heading: line.trim(),
          body: offset + lines[i]!.length + lines[i + 1]!.length,
        });
        offset += lines[i]!.length;
        i++;
      }
    }
    offset += lines[i]!.length;
  }
  if (!starts.length || starts[0]!.start > 0)
    starts.unshift({ start: 0, heading: "", body: 0 });
  return starts.map((s, i) => ({
    ...s,
    end: starts[i + 1]?.start ?? text.length,
  }));
}

export function queryTerms(query: string): string[] {
  return [
    ...new Set(
      query.toLowerCase().match(/[a-z0-9_./-]{2,}|[\u4e00-\u9fff]{2}/g) ?? [],
    ),
  ];
}

export function relevantOffset(text: string, terms: string[]): number {
  let best = 0,
    score = -1,
    offset = 0;
  for (const line of text.split("\n")) {
    const lower = line.toLowerCase();
    const hits = terms.filter((t) => lower.includes(t));
    const value = hits.length;
    if (value > score) {
      score = value;
      const first = hits.length
        ? Math.min(...hits.map((t) => lower.indexOf(t)))
        : 0;
      best = offset + Math.max(0, first - 60);
    }
    offset += line.length + 1;
  }
  return best;
}

/** Extractive, source-ordered previews. Offsets always refer to unmodified source text. */
export function markdownPreview(
  text: string,
  budget: number,
  options: { query?: string; focus?: number } = {},
): Preview {
  const all = sections(text);
  const finish = (pieces: PreviewPiece[], selected: number): Preview => {
    const shownChars = pieces.reduce(
      (n, p) => n + p.ranges.reduce((v, r) => v + r.end - r.start, 0),
      0,
    );
    return {
      pieces,
      clipped: shownChars < text.length,
      originalChars: text.length,
      shownChars,
      omittedChars: text.length - shownChars,
      omittedSections: all.length - selected,
      totalSections: all.length,
    };
  };
  if (text.length <= budget)
    return finish(
      [{ text, offset: 0, ranges: [{ start: 0, end: text.length }] }],
      all.length,
    );
  if (budget < 1) return finish([], 0);
  const terms = queryTerms(options.query ?? "");
  const focus = options.focus;
  const ranked = all
    .map((s, i) => ({
      s,
      i,
      score:
        (focus !== undefined && focus >= s.start && focus < s.end ? 1000 : 0) +
        terms.filter((t) => s.heading.toLowerCase().includes(t)).length * 20 +
        terms.filter((t) => text.slice(s.body, s.end).toLowerCase().includes(t))
          .length *
          2 +
        (s.heading ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score || a.i - b.i);
  const count = Math.min(all.length, Math.max(1, Math.floor(budget / 120)), 8);
  const selected = ranked.slice(0, count).sort((a, b) => a.i - b.i);
  let remaining = budget;
  const pieces: PreviewPiece[] = [];
  for (const [i, { s }] of selected.entries()) {
    let allowance = Math.max(
      1,
      Math.floor(remaining / (selected.length - i)) - (i ? 1 : 0),
    );
    const ranges: PreviewPiece["ranges"] = [];
    let value = "";
    if (s.heading) {
      const heading = s.heading.slice(0, Math.min(allowance, 100));
      const start = s.start + text.slice(s.start, s.body).indexOf(s.heading);
      ranges.push({ start, end: start + heading.length });
      value = heading;
      allowance -= heading.length;
    }
    const body = text.slice(s.body, s.end);
    const target =
      focus !== undefined && focus >= s.body && focus < s.end
        ? Math.max(0, focus - s.body - 60)
        : relevantOffset(body, terms);
    const bodyStart = s.body + target;
    let position = bodyStart;
    for (const raw of text.slice(bodyStart, s.end).match(/[^\n]*(?:\n|$)/g) ??
      []) {
      const line = raw.replace(/\r?\n$/, "");
      if (
        line &&
        !/^\s*(?:`{3,}|~{3,})[^`~]*$/.test(line) &&
        !/^\s*(?:---+|\*\*\*+|\|?\s*:?-{3,}[^\n]*)\s*$/.test(line)
      ) {
        const prefix = value ? "\n" : "";
        const part = line.slice(0, Math.max(0, allowance - prefix.length));
        if (part) {
          value += prefix + part;
          ranges.push({ start: position, end: position + part.length });
          allowance -= prefix.length + part.length;
        }
      }
      position += raw.length;
      if (allowance <= 1) break;
    }
    pieces.push({
      text: value,
      offset: ranges.find((r) => r.start >= bodyStart)?.start ?? s.start,
      ranges,
    });
    remaining -= value.length + (i ? 1 : 0);
  }
  return finish(pieces, selected.length);
}

export function renderedPreviewPieces(p: Preview): PreviewPiece[] {
  let previous = 0;
  return p.pieces.map((piece, index) => {
    let offset = 0;
    const parts: string[] = [];
    for (const range of piece.ranges) {
      const gap = range.start - previous;
      if (gap > 2) parts.push(`[omitted ${gap} chars]`);
      parts.push(piece.text.slice(offset, offset + range.end - range.start));
      offset += range.end - range.start + 1;
      previous = range.end;
    }
    if (index === p.pieces.length - 1 && previous < p.originalChars)
      parts.push(`[omitted ${p.originalChars - previous} chars]`);
    return { ...piece, text: parts.join("\n") };
  });
}

export function previewText(p: Preview): string {
  return (
    renderedPreviewPieces(p)
      .map((p) => p.text)
      .join("\n") || (p.omittedChars ? `[omitted ${p.omittedChars} chars]` : "")
  );
}

export { clipWithCount } from "./util.js";

/** A minus starts exclusion only at a token boundary; hyphens inside paths/names remain literal. */
export function parseSearchQuery(input: string): {
  query: string;
  not: string[];
} {
  const not: string[] = [];
  const positive: string[] = [];
  let token = "",
    quote = "";
  const flush = () => {
    if (token.startsWith("-") && token.length > 1) {
      const value = token.slice(1);
      not.push(
        (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
          ? value.slice(1, -1)
          : value,
      );
    } else if (token) positive.push(token.replace(/^\\-/, "-"));
    token = "";
  };
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    if (char === "\\" && i + 1 < input.length) {
      token += char + input[++i];
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      token += char;
    } else if ((char === '"' || char === "'") && (!token || token === "-")) {
      quote = char;
      token += char;
    } else if (/\s/.test(char)) flush();
    else token += char;
  }
  if (quote) throw new Error("Unclosed quote in search query");
  flush();
  return { query: positive.join(" "), not };
}

export interface SearchTimelineEntry {
  seq: number;
  role: string;
  ref: string;
  text: string;
  hit?: boolean;
}

export function searchTimeline(entries: SearchTimelineEntry[]): string {
  const lines: string[] = [];
  let previous: number | undefined;
  for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
    if (previous !== undefined && entry.seq > previous + 1) {
      const first = previous + 1;
      const last = entry.seq - 1;
      const count = last - first + 1;
      lines.push(
        `[omitted #${first}${last === first ? "" : `~#${last}`} · ${count} ${count === 1 ? "message" : "messages"}]`,
      );
    }
    lines.push(
      `#${entry.seq} ${entry.role}${entry.hit ? " · 命中" : ""} · ref="${entry.ref}"\n${entry.text}`,
    );
    previous = entry.seq;
  }
  return lines.join("\n\n");
}

export function searchResultBlock(
  attributes: Record<string, string | number | undefined>,
  body: string,
): string {
  const escapeXml = (text: string) =>
    text
      .replace(
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udfff]/gu,
        "\ufffd",
      )
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  const attrs = Object.entries(attributes)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(
      ([key, value]) =>
        `${key}="${escapeXml(String(value)).replaceAll('"', "&quot;").replaceAll("\r", "&#13;").replaceAll("\n", "&#10;").replaceAll("\t", "&#9;")}"`,
    )
    .join(" ");
  return `<result ${attrs}>\n${escapeXml(body)}\n</result>`;
}

export function shellQuote(value: string): string {
  return /^[a-zA-Z0-9_./:@=-]+$/.test(value)
    ? value
    : "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

function stripCursorArgs(args: string[]): {
  beforeDash: string[];
  afterDash: string[];
  hadCursor: boolean;
} {
  const beforeDash: string[] = [];
  let hadCursor = false;
  let index = 0;
  for (; index < args.length && args[index] !== "--"; index++) {
    const arg = args[index]!;
    if (arg === "--cursor") {
      hadCursor = true;
      index++;
    } else if (arg.startsWith("--cursor=")) {
      hadCursor = true;
    } else {
      beforeDash.push(arg);
    }
  }
  return { beforeDash, afterDash: args.slice(index), hadCursor };
}

export function hasCursorArg(args: string[]): boolean {
  return stripCursorArgs(args).hadCursor;
}

export function withoutCursor(args: string[]): string {
  const { beforeDash, afterDash } = stripCursorArgs(args);
  return ["sess", ...beforeDash, ...afterDash].map(shellQuote).join(" ");
}

function nextPage(args: string[], cursor: string): string {
  const { beforeDash, afterDash } = stripCursorArgs(args);
  return ["sess", ...beforeDash, "--cursor", cursor, ...afterDash]
    .map(shellQuote)
    .join(" ");
}

export function resultText(
  result: {
    text: string;
    nextCursor?: string;
    warnings?: string[];
  },
  format: "cli" | "mcp" = "mcp",
  args: string[] = [],
): string {
  return [
    result.text,
    ...(result.warnings ?? []),
    result.nextCursor
      ? format === "cli"
        ? `Next page: ${nextPage(args, result.nextCursor)}`
        : `Continue with same arguments; cursor=${result.nextCursor}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
