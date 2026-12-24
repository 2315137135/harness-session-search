import * as pt from "@earendil-works/pi-tui";
import type { SessionMetadata } from "../service.js";
import type { PreviewItem, SessionRow } from "./protocol.js";

const color = (c: string) => (t: string) =>
  process.env.NO_COLOR !== undefined ? t : `\x1b[${c}m${t}\x1b[0m`;
const bg = (c: string) => (t: string) =>
  process.env.NO_COLOR !== undefined ? t : color(c)(t.replace(/\x1b\[(?:0|49)?m/g, `$&\x1b[${c}m`));
export const ink = {
  accent: color("38;5;174"),
  border: color("38;5;250"),
  text: color("38;5;252"),
  muted: color("38;5;244"),
  faint: color("38;5;238"),
  title: color("1;38;5;255"),
  selected: color("48;5;236;38;5;255"),
  sessionSelected: bg("48;2;68;43;48;38;5;252"),
  userMessage: bg("48;2;35;44;54"),
  blue: color("38;5;110"),
  green: color("38;5;65"),
  bold: color("1"),
};
const timeFmt = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
const dateFmt = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });
const ANSI = /\x1b(?:\][\s\S]*?(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[()][A-Z0-9]|.)/g;
export const safe = (t: string) =>
  t.replace(ANSI, "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
export const oneLine = (t: string) => safe(t).replace(/[\r\n\t]/g, " ");
export const fit = (t: string, w: number) => {
  const c = pt.truncateToWidth(t, Math.max(0, w));
  return c + " ".repeat(Math.max(0, w - pt.visibleWidth(c)));
};
export const component = (render: (w: number) => readonly string[]): pt.Component => ({
  render,
  invalidate() {},
});
export const shortcut = (k: string, l: string) =>
  `${l ? `${ink.muted(l)} ` : ""}${ink.muted("[")}${ink.accent(k)}${ink.muted("]")}`;
export const filterValue = (l: string) => `${ink.border("[")}${ink.blue(l)}${ink.border("]")}`;
export function paneEdge(
  w: number,
  label = "",
  bottom = false,
  ends: { left?: string; right?: string } = {},
): string {
  if (w < 2) return ink.border("─".repeat(Math.max(0, w)));
  const l = ends.left ?? (bottom ? "╰" : "╭");
  const r = ends.right ?? (bottom ? "╯" : "╮");
  const inner = Math.max(0, w - pt.visibleWidth(l) - pt.visibleWidth(r));
  const t = pt.truncateToWidth(label ? `─ ${label} ` : "", inner, "");
  return ink.border(l) + t + ink.border("─".repeat(Math.max(0, inner - pt.visibleWidth(t))) + r);
}
export function relativeTime(at: number): string {
  const d = Math.floor((Date.now() - at) / 86_400_000);
  return d < 1 ? timeFmt.format(at) : d < 2 ? "昨天" : d < 7 ? `${d} 天前` : dateFmt.format(at);
}
export function shortPath(p: string): string {
  const h = process.env.HOME;
  return oneLine(h && (p === h || p.startsWith(`${h}/`)) ? `~${p.slice(h.length)}` : p);
}
export function pathLabel(p: string, w: number): string {
  const t = shortPath(p);
  const n = pt.visibleWidth(t);
  return n <= w
    ? t
    : w < 5
      ? pt.truncateToWidth(t, w)
      : `…${pt.sliceByColumn(t, n - w + 1, w - 1)}`;
}
export const markdownTheme: pt.MarkdownTheme = {
  heading: ink.title,
  link: ink.text,
  linkUrl: ink.muted,
  code: ink.text,
  codeBlock: ink.text,
  codeBlockBorder: ink.faint,
  quote: ink.muted,
  quoteBorder: ink.faint,
  hr: ink.faint,
  listBullet: ink.muted,
  bold: ink.bold,
  italic: color("3"),
  strikethrough: color("9"),
  underline: color("4"),
};
const rowCache = new Map<string, string[]>();
let rowMin = 0;
export function rowLines(row: SessionRow, sel: boolean, w: number): string[] {
  const min = Math.floor(Date.now() / 60_000);
  if (min !== rowMin || rowCache.size > 128) rowCache.clear();
  rowMin = min;
  const key = `${row.sessionId}\0${row.updatedAt}\0${row.title}\0${row.cwd}\0${row.agent ?? ""}\0${sel}\0${w}\0${process.env.NO_COLOR !== undefined}`;
  const hit = rowCache.get(key);
  if (hit) return hit;
  const title = ` ${ink.blue(row.sessionId.split(":")[0])} ${row.agent ? `[${row.agent}] ` : ""}${oneLine(row.title) || "未命名会话"}`;
  const time = ` · ${relativeTime(row.updatedAt)}`;
  const meta = ` ${pathLabel(row.cwd, Math.max(0, w - 1 - pt.visibleWidth(time)))}${time}`;
  const lines = [
    (sel ? ink.sessionSelected : ink.text)(fit(title, w)),
    (sel ? ink.sessionSelected : ink.muted)(fit(meta, w)),
  ];
  rowCache.set(key, lines);
  return lines;
}
type Pos = { seq: number; lastSeq: number; line: number };
type Entry = PreviewItem & { seq: number; title: string; md: pt.Markdown };
export class Timeline implements pt.Component {
  handleMouse?: pt.Component["handleMouse"];
  private items: Entry[] = [];
  private positions: Pos[] = [];
  private ver = 0;
  private cache?: { key: string; lines: string[]; positions: Pos[] };
  notice = "选择一个会话，查看预览";
  compact = false;
  set(items: PreviewItem[], mode: "replace" | "append" | "prepend" = "replace") {
    const rows: Entry[] = [];
    for (const i of items) {
      if (i.injected || (i.kind !== "tools" && i.role !== "user" && i.role !== "assistant"))
        continue;
      const text = i.kind === "tools" ? "" : safe(i.text);
      const tList = Object.entries(i.tools)
        .map(([n, c]) => `${oneLine(n)} ×${c}`)
        .join(" · ");
      const who = ink.blue(i.role === "user" ? "你" : "助手");
      const title =
        i.kind === "tools"
          ? `#${i.firstSeq}～#${i.lastSeq}  工具 ×${i.toolCount}  ${tList}`
          : `#${i.firstSeq}  ${who}${i.final ? " · 最终回复" : ""}${i.toolCount ? ` · 工具 ×${i.toolCount}（折叠）` : ""}`;
      rows.push({
        ...i,
        text,
        seq: i.firstSeq,
        title,
        md: new pt.Markdown(text, 1, 0, markdownTheme),
      });
    }
    const last = this.items.at(-1);
    if (mode === "append" && last && rows.length && last.seq === rows[0].seq) {
      const c = rows.shift()!;
      last.text += c.text;
      last.raw = c.raw;
      last.md = new pt.Markdown(last.text, 1, 0, markdownTheme);
    }
    const next =
      mode === "append"
        ? [...this.items, ...rows].slice(-96)
        : mode === "prepend"
          ? [...rows, ...this.items].slice(0, 96)
          : rows;
    this.items = next;
    this.notice = next.length ? "" : "这个范围没有可展示的消息";
    this.ver++;
    this.cache = undefined;
  }
  placeholder(text: string) {
    this.items = [];
    this.positions = [];
    this.notice = text;
    this.ver++;
    this.cache = undefined;
  }
  anchor(top: number) {
    for (let i = this.positions.length - 1; i >= 0; i--) {
      const p = this.positions[i];
      if (p.line <= top) return { seq: p.seq, offset: top - p.line };
    }
    return undefined;
  }
  promptAt(top: number) {
    const seq = this.anchor(top)?.seq;
    return this.items.find((i) => i.seq === seq)?.userPrompt;
  }
  lineFor(seq: number) {
    return this.positions.find((p) => p.lastSeq >= seq)?.line ?? 0;
  }
  get firstSeq() {
    return this.items[0]?.seq ?? 1;
  }
  get lastSeq() {
    return this.items.at(-1)?.lastSeq ?? 1;
  }
  render(w: number): string[] {
    const key = `${this.ver}:${w}:${this.compact}:${process.env.NO_COLOR !== undefined}`;
    if (this.cache?.key === key) {
      this.positions = this.cache.positions;
      return this.cache.lines;
    }
    const pos: Pos[] = [];
    const lines = this.items.length
      ? []
      : ["", ink.muted(pt.truncateToWidth(`  ${this.notice}`, w))];
    for (const item of this.items) {
      if (pos.length) {
        const n = this.compact ? item.omittedBefore : 0;
        const msg = n
          ? ` ${ink.muted("⋯ 省略 ")}${ink.green(String(n))}${ink.muted(" 条消息")}`
          : "";
        lines.push(msg ? pt.truncateToWidth(msg, w) : "");
      }
      const start = lines.length;
      pos.push({ seq: item.seq, lastSeq: item.lastSeq, line: start });
      if (item.role === "user") lines.push("");
      lines.push(pt.truncateToWidth(` ${ink.text(item.title)}`, w));
      if (item.text) {
        const body = item.md.render(w);
        const cut = this.compact && item.role === "user";
        lines.push(...(cut ? body.slice(0, 6) : body));
        if (cut && body.length > 6) lines.push(ink.muted(`  …省略 ${body.length - 6} 行`));
      }
      if (item.raw?.remainingChars)
        lines.push(ink.muted(`  还有 ${item.raw.remainingChars} 字符，向右继续`));
      if (item.role === "user") {
        lines.push("");
        for (let i = start; i < lines.length; i++) lines[i] = ink.userMessage(fit(lines[i], w));
      }
    }
    this.positions = pos;
    this.cache = { key, lines, positions: pos };
    return lines;
  }
  invalidate() {
    for (const item of this.items) item.md.invalidate();
    this.ver++;
    this.cache = undefined;
  }
}
export function metadataText(info: SessionMetadata): string {
  const at = (ts?: number | null) => (ts ? new Date(ts).toLocaleString("zh-CN") : "未知");
  const s = info.source === "antigravity" ? info.native.surface : undefined;
  const surf = s === "app" ? "App" : s === "cli" ? "CLI" : s ? String(s) : "";
  const avail =
    info.sourceAvailable === false ? "不可用" : info.sourceAvailable ? "可读" : "未验证";
  const br = info.branches
    .map((b) => `${b.branch}${b.active ? "（活动）" : ""} ×${b.messages}`)
    .join("，");
  const cmd = info.resume
    ? `\`\`\`sh\n${info.resume.command}\n\`\`\``
    : (info.resumeUnavailableReason ?? "来源不可用，无法恢复");
  const out = [
    "## 会话元信息",
    `**标题**  ${oneLine(info.title)}`,
    `**来源**  ${info.source}`,
    info.agent && `**代理**  ${info.agent}`,
    surf && `**界面**  ${surf}`,
    `**会话 ID**  ${info.sessionId}`,
    `**原生 ID**  ${info.nativeId}`,
    `**工作目录**  ${info.cwd}`,
    `**源文件**  ${info.sourceFile ?? info.locator}`,
    `**来源状态**  ${avail}`,
    `**创建**  ${at(info.createdAt)}`,
    `**更新**  ${at(info.updatedAt)}`,
    `**索引**  ${at(info.indexedAt)}`,
    `**规模**  ${info.size.messages} 条消息 · ${info.size.chars.toLocaleString()} 字符`,
    `**分支**  ${br}`,
    "## 恢复命令",
    cmd,
  ];
  return out
    .filter((x): x is string => !!x)
    .map(safe)
    .join("\n\n");
}
