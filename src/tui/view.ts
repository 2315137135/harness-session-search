import {
  Markdown,
  truncateToWidth,
  visibleWidth,
  sliceByColumn,
  type Component,
  type MarkdownTheme,
} from "@earendil-works/pi-tui";
import type { TimelineItem, SessionMetadata } from "../service.js";
import type { PreviewItem, SessionRow } from "./protocol.js";

const color = (code: string) => (text: string) =>
  process.env.NO_COLOR !== undefined ? text : `\x1b[${code}m${text}\x1b[0m`;
const background = (code: string) => (text: string) =>
  process.env.NO_COLOR !== undefined
    ? text
    : color(code)(text.replace(/\x1b\[(?:0|49)?m/g, `$&\x1b[${code}m`));
export const ink = {
  accent: color("38;5;174"),
  border: color("38;5;250"),
  text: color("38;5;252"),
  muted: color("38;5;244"),
  faint: color("38;5;238"),
  title: color("1;38;5;255"),
  selected: color("48;5;236;38;5;255"),
  sessionSelected: color("48;2;68;43;48;38;5;252"),
  userMessage: background("48;2;35;44;54"),
  blue: color("38;5;110"),
  green: color("38;5;65"),
  warning: color("38;5;215"),
  bold: color("1"),
};
export function safe(text: string): string {
  return text
    .replace(
      /\x1b(?:\][\s\S]*?(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[()][A-Z0-9]|.)/g,
      "",
    )
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
export const oneLine = (text: string) => safe(text).replace(/[\r\n\t]/g, " ");
export function fit(text: string, width: number): string {
  const clipped = truncateToWidth(text, Math.max(0, width));
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}
export function component(
  render: (width: number) => readonly string[],
): Component {
  return { render, invalidate() {} };
}
export const shortcut = (key: string, label: string) =>
  `${label ? `${ink.muted(label)} ` : ""}${ink.muted("[")}${ink.accent(key)}${ink.muted("]")}`;

export const filterValue = (label: string) =>
  `${ink.border("[")}${ink.blue(label)}${ink.border("]")}`;

export function paneEdge(
  width: number,
  label = "",
  bottom = false,
  ends: { left?: string; right?: string } = {},
): string {
  if (width < 2) return ink.border("─".repeat(Math.max(0, width)));
  const left = ends.left ?? (bottom ? "╰" : "╭");
  const right = ends.right ?? (bottom ? "╯" : "╮");
  const inner = Math.max(0, width - visibleWidth(left) - visibleWidth(right));
  const text = truncateToWidth(label ? `─ ${label} ` : "", inner, "");
  return (
    ink.border(left) +
    text +
    ink.border("─".repeat(Math.max(0, inner - visibleWidth(text))) + right)
  );
}
export function relativeTime(at: number): string {
  const days = Math.floor((Date.now() - at) / 86_400_000);
  if (days < 1)
    return new Date(at).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });
  if (days < 2) return "昨天";
  if (days < 7) return `${days} 天前`;
  return new Date(at).toLocaleDateString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
  });
}
export function shortPath(path: string): string {
  const home = process.env.HOME;
  return oneLine(
    home && (path === home || path.startsWith(home + "/"))
      ? "~" + path.slice(home.length)
      : path,
  );
}
export function pathLabel(path: string, width: number): string {
  const text = shortPath(path);
  const total = visibleWidth(text);
  if (total <= width) return text;
  if (width < 5) return truncateToWidth(text, width);
  return "…" + sliceByColumn(text, total - width + 1, width - 1);
}
export const markdownTheme: MarkdownTheme = {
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

export function rowLines(
  row: SessionRow,
  selected: boolean,
  width: number,
): string[] {
  const title = ` ${ink.blue(row.sessionId.split(":")[0])} ${row.agent ? `[${row.agent}] ` : ""}${oneLine(row.title) || "未命名会话"}`;
  const time = ` · ${relativeTime(row.updatedAt)}`;
  const meta = ` ${pathLabel(row.cwd, Math.max(0, width - 1 - visibleWidth(time)))}${time}`;
  return [
    selected
      ? ink.sessionSelected(
          fit(title, width).replaceAll(
            "\x1b[0m",
            "\x1b[0m\x1b[48;2;68;43;48;38;5;252m",
          ),
        )
      : ink.text(fit(title, width)),
    selected
      ? ink.sessionSelected(fit(meta, width))
      : ink.muted(fit(meta, width)),
  ];
}

export class Timeline implements Component {
  handleMouse?: Component["handleMouse"];
  private items: {
    seq: number;
    lastSeq: number;
    title: string;
    markdown: Markdown;
    text: string;
    role: TimelineItem["role"];
    omittedBefore?: number;
    userPrompt?: PreviewItem["userPrompt"];
    raw?: TimelineItem["raw"];
  }[] = [];
  private positions: { seq: number; lastSeq: number; line: number }[] = [];
  notice = "选择一个会话，查看预览";
  hitSeq?: number;
  compact = false;
  set(
    items: PreviewItem[],
    placement: "replace" | "append" | "prepend" = "replace",
  ) {
    const rows = items
      .filter(
        (item) =>
          !item.injected &&
          (item.kind === "tools" ||
            item.role === "user" ||
            item.role === "assistant"),
      )
      .map((item) => ({
        text: item.kind === "tools" ? "" : safe(item.text),
        role: item.role,
        omittedBefore: item.omittedBefore,
        userPrompt: item.userPrompt,
        raw: item.raw,
        seq: item.firstSeq,
        lastSeq: item.lastSeq,
        title:
          item.kind === "tools"
            ? `#${item.firstSeq}～#${item.lastSeq}  工具 ×${item.toolCount}  ${Object.entries(
                item.tools,
              )
                .map(([name, count]) => `${oneLine(name)} ×${count}`)
                .join(" · ")}`
            : `#${item.firstSeq}  ${ink.blue(item.role === "user" ? "你" : "助手")}${item.final ? " · 最终回复" : ""}${item.toolCount ? ` · 工具 ×${item.toolCount}（折叠）` : ""}`,
        markdown: new Markdown(
          item.kind === "tools" ? "" : safe(item.text),
          1,
          0,
          markdownTheme,
        ),
      }));
    if (
      placement === "append" &&
      this.items.length &&
      rows.length &&
      this.items.at(-1)!.seq === rows[0].seq
    ) {
      const previous = this.items.at(-1)!;
      const continuation = rows.shift()!;
      previous.text += continuation.text;
      previous.raw = continuation.raw;
      previous.markdown = new Markdown(previous.text, 1, 0, markdownTheme);
    }
    this.items =
      placement === "append"
        ? [...this.items, ...rows].slice(-96)
        : placement === "prepend"
          ? [...rows, ...this.items].slice(0, 96)
          : rows;
    this.notice = this.items.length ? "" : "这个范围没有可展示的消息";
  }
  placeholder(text: string) {
    this.items = [];
    this.positions = [];
    this.notice = text;
  }
  anchor(top: number) {
    const item = [...this.positions].reverse().find((item) => item.line <= top);
    return item ? { seq: item.seq, offset: top - item.line } : undefined;
  }
  promptAt(top: number) {
    const seq = this.anchor(top)?.seq;
    return this.items.find((item) => item.seq === seq)?.userPrompt;
  }
  lineFor(seq: number): number {
    return this.positions.find((item) => item.lastSeq >= seq)?.line ?? 0;
  }
  get firstSeq(): number {
    return this.items[0]?.seq ?? 1;
  }
  get lastSeq(): number {
    return this.items.at(-1)?.lastSeq ?? 1;
  }
  render(width: number): string[] {
    this.positions = [];
    if (!this.items.length)
      return ["", ink.muted(truncateToWidth(`  ${this.notice}`, width))];
    const lines: string[] = [];
    for (const item of this.items) {
      if (this.positions.length) {
        lines.push(
          this.compact && item.omittedBefore
            ? truncateToWidth(
                ` ${ink.muted("⋯ 省略 ")}${ink.green(String(item.omittedBefore))}${ink.muted(" 条消息")}`,
                width,
              )
            : "",
        );
      }
      this.positions.push({
        seq: item.seq,
        lastSeq: item.lastSeq,
        line: lines.length,
      });
      if (item.role === "user") lines.push("");
      const hit =
        this.hitSeq !== undefined &&
        this.hitSeq >= item.seq &&
        this.hitSeq <= item.lastSeq;
      lines.push(
        truncateToWidth(
          ` ${ink.text(item.title)}${hit ? ink.accent(" · 命中") : ""}`,
          width,
        ),
      );
      if (item.text) {
        const body = item.markdown.render(width);
        const shorten = this.compact && item.role === "user";
        lines.push(...(shorten ? body.slice(0, 6) : body));
        if (shorten && body.length > 6)
          lines.push(ink.muted(`  …省略 ${body.length - 6} 行`));
      }
      if (item.raw?.remainingChars)
        lines.push(
          ink.muted(`  还有 ${item.raw.remainingChars} 字符，向右继续`),
        );
      if (item.role === "user") lines.push("");
      if (item.role === "user") {
        for (let i = this.positions.at(-1)!.line; i < lines.length; i++)
          lines[i] = ink.userMessage(fit(lines[i], width));
      }
    }
    return lines;
  }
  invalidate() {
    for (const item of this.items) item.markdown.invalidate();
  }
}

export function metadataText(info: SessionMetadata): string {
  return [
    "## 会话元信息",
    `**标题**  ${oneLine(info.title)}`,
    `**来源**  ${info.source}`,
    ...(info.agent ? [`**代理**  ${info.agent}`] : []),
    ...(info.source === "antigravity" && info.native.surface
      ? [
          `**界面**  ${info.native.surface === "app" ? "App" : info.native.surface === "cli" ? "CLI" : info.native.surface}`,
        ]
      : []),
    `**会话 ID**  ${info.sessionId}`,
    `**原生 ID**  ${info.nativeId}`,
    `**工作目录**  ${info.cwd}`,
    `**源文件**  ${info.sourceFile ?? info.locator}`,
    `**来源状态**  ${info.sourceAvailable === false ? "不可用" : info.sourceAvailable ? "可读" : "未验证"}`,
    `**创建**  ${new Date(info.createdAt).toLocaleString("zh-CN")}`,
    `**更新**  ${new Date(info.updatedAt).toLocaleString("zh-CN")}`,
    `**索引**  ${info.indexedAt ? new Date(info.indexedAt).toLocaleString("zh-CN") : "未知"}`,
    `**规模**  ${info.size.messages} 条消息 · ${info.size.chars.toLocaleString()} 字符`,
    `**分支**  ${info.branches.map((branch) => `${branch.branch}${branch.active ? "（活动）" : ""} ×${branch.messages}`).join("，")}`,
    "## 恢复命令",
    info.resume
      ? "```sh\n" + info.resume.command + "\n```"
      : (info.resumeUnavailableReason ?? "来源不可用，无法恢复"),
  ]
    .map(safe)
    .join("\n\n");
}
