import * as pt from "@earendil-works/pi-tui";
import type { SessionMetadata } from "../service.js";
import * as v from "./view.js";

export const SCROLLBAR = {
  follow: "none" as const,
  overscroll: "contain" as const,
  scrollbar: "auto" as const,
  scrollbarTrackStyle: v.ink.faint,
  scrollbarThumbStyle: v.ink.muted,
};
export const fixed = (c: pt.Component, basis = 1, visible?: () => boolean) =>
  visible ? { component: c, basis, shrink: 0, visible } : { component: c, basis, shrink: 0 };
export const flex = (c: pt.Component) => ({ component: c, basis: 0, grow: 1, minSize: 1 });
export class ReadingView extends pt.ScrollView {
  onScroll?: () => void;
  override updateLayout(ch: number, vh: number, req: () => void) {
    // Scrolling also changes the pinned prompt outside the scroll view.
    super.updateLayout(ch, vh, this.onScroll ?? req);
  }
}
export class HitRegions<T = () => void> {
  private items: [number, number, number, T][] = [];
  clear() {
    this.items = [];
  }
  add(x: number, end: number, y: number, value: T) {
    this.items.push([x, end, y, value]);
  }
  find(x: number, y: number) {
    const h = this.items.find((i) => i[2] === y && x >= i[0] && x < i[1]);
    return h ? { x: h[0], end: h[1], y: h[2], value: h[3] } : undefined;
  }
}
export function onLeftClick(
  fn: (e: pt.TuiMouseEvent) => unknown,
): NonNullable<pt.Component["handleMouse"]> {
  return (e) => {
    if (e.button !== "left") return undefined;
    if (e.type === "press") return { handled: true };
    return e.type === "click" && fn(e) !== false ? { handled: true } : undefined;
  };
}
function scanShortcuts(
  lines: readonly string[],
  onHit: (k: string, s: -1 | 1) => void,
  hits: HitRegions<(x: number) => void>,
  offset = 0,
) {
  lines.forEach((line, i) => {
    const text = v.safe(line);
    for (const m of text.matchAll(/(?:[^\s│╭╰─]+ )?\[([^\]]+)\]/g)) {
      const x = pt.visibleWidth(text.slice(0, m.index));
      const end = pt.visibleWidth(text.slice(0, m.index! + m[0].length));
      hits.add(x, end, offset + i, (cx) => onHit(m[1], cx < (x + end) / 2 ? -1 : 1));
    }
  });
}
let ruleKey = "";
let ruleLines: readonly string[] = [];
export function verticalRule(rows: number): readonly string[] {
  const key = `${rows}:${process.env.NO_COLOR !== undefined}`;
  if (key !== ruleKey) {
    ruleKey = key;
    ruleLines = Array.from({ length: rows }, () => v.ink.border("│"));
  }
  return ruleLines;
}
export function actionBar(
  draw: (w: number) => readonly string[],
  onHit: (k: string, s: -1 | 1) => void,
): pt.Component {
  const hits = new HitRegions<(x: number) => void>();
  return {
    invalidate() {},
    render(w) {
      const lines = draw(w);
      hits.clear();
      scanShortcuts(lines, onHit, hits);
      return lines;
    },
    handleMouse: onLeftClick((e) => {
      const hit = hits.find(e.x, e.y);
      if (!hit) return false;
      hit.value(e.x);
    }),
  };
}
export function makeFrame(rows: () => number, onHit: (k: string, s: -1 | 1) => void) {
  const side = v.component(() => verticalRule(rows()));
  return (
    view: pt.Component,
    title: (w: number) => string,
    hint: (w: number) => string,
    edges: () => "full" | "left" | "right" = () => "full",
    pinned?: pt.Component,
  ): pt.Component => {
    const edge = (w: number, label: string, b = false) => {
      const e = edges();
      const ends = e === "left" ? { right: "" } : e === "right" ? { left: b ? "┴" : "┬" } : {};
      return v.paneEdge(w, label, b, ends);
    };
    const wrap = (c: pt.Component) =>
      new pt.HStack([fixed(side), flex(c), fixed(side, 1, () => edges() !== "left")]);
    return new pt.VStack([
      fixed(actionBar((w) => [edge(w, title(w))], onHit)),
      ...(pinned ? [fixed(wrap(pinned))] : []),
      flex(wrap(view)),
      fixed(actionBar((w) => [edge(w, hint(w), true)], onHit)),
    ]);
  };
}
export function handleScrollKey(
  data: string,
  target:
    | pt.ScrollView
    | { line: (d: -1 | 1) => void; page: (d: -1 | 1) => void; start: () => void; end: () => void },
  brackets = false,
): boolean {
  const k = (n: Parameters<typeof pt.matchesKey>[1]) => pt.matchesKey(data, n);
  const pg =
    k("left") ||
    k("right") ||
    k("pageUp") ||
    k("pageDown") ||
    (brackets && (data === "[" || data === "]"));
  const t =
    target instanceof pt.ScrollView
      ? {
          line: (d: -1 | 1) => target.scrollBy(d),
          page: (d: -1 | 1) => target.scrollBy(d * Math.max(1, target.viewportHeight - 2)),
          start: () => target.scrollToStart(),
          end: () => target.scrollToEnd(),
        }
      : target;
  if (k("up") || k("down")) t.line(k("up") ? -1 : 1);
  else if (pg) t.page(k("left") || k("pageUp") || data === "[" ? -1 : 1);
  else if (k("home")) t.start();
  else if (k("end")) t.end();
  else return false;
  return true;
}
export function inlineButtons(
  items: readonly [string, () => void][],
  hits: HitRegions<(x: number) => void>,
  y: number,
  prefix = "",
  sep = " ",
): string {
  let text = prefix;
  for (const [label, fn] of items) {
    const x = 1 + pt.visibleWidth(text);
    hits.add(x, x + pt.visibleWidth(label), y, fn);
    text += label + sep;
  }
  return text.trimEnd();
}
export function boxedOverlay(opts: {
  title?: string;
  footer?: string;
  renderBody: (
    inner: number,
    row: (t?: string, fn?: () => void) => void,
    btns: (items: readonly [string, () => void][]) => void,
  ) => void;
  onWheel?: (d: number) => void;
  onShortcut?: (k: string, s: -1 | 1) => void;
}): pt.Component {
  const hits = new HitRegions<(x: number) => void>();
  const click = onLeftClick((e) => hits.find(e.x, e.y)?.value(e.x));
  return {
    capturesViewportInput: true,
    invalidate() {},
    render(w) {
      hits.clear();
      const inner = Math.max(0, w - 2);
      const lines = [v.paneEdge(w, opts.title ?? "")];
      if (opts.onShortcut) scanShortcuts(lines, opts.onShortcut, hits, 0);
      const row = (t = "", fn?: () => void) => {
        if (fn) hits.add(1, w - 1, lines.length, fn);
        lines.push(v.ink.border("│") + v.fit(t, inner) + v.ink.border("│"));
      };
      opts.renderBody(inner, row, (items) => row(inlineButtons(items, hits, lines.length)));
      const bottom = v.paneEdge(w, opts.footer ?? "", true);
      if (opts.onShortcut) scanShortcuts([bottom], opts.onShortcut, hits, lines.length);
      lines.push(bottom);
      return lines;
    },
    handleMouse(e) {
      if (e.type !== "wheel") return click(e) ?? { handled: true };
      opts.onWheel?.(e.wheelDelta ?? 0);
      return { handled: true };
    },
  };
}
export function helpOverlay<A extends string>(
  rows: () => number,
  items: readonly (readonly [A, string, string, ...unknown[]])[],
  index: () => number,
  run: (a: A) => void,
  close: () => void,
): pt.Component {
  return boxedOverlay({
    renderBody(inner, row, btns) {
      row(`  ${v.ink.title("帮助与操作")}`);
      row();
      const cur = index();
      const avail = Math.max(1, Math.floor(rows() * 0.95) - 6);
      const start = Math.max(0, Math.min(cur - Math.floor(avail / 2), items.length - avail));
      for (let i = start; i < Math.min(items.length, start + avail); i++) {
        const t = v.shortcut(items[i][2], items[i][1]);
        row(i === cur ? v.ink.selected(v.fit(` ▸ ${t}`, inner)) : `   ${t}`, () =>
          run(items[i][0]),
        );
      }
      row();
      btns([
        [v.shortcut("Enter", "执行"), () => run(items[index()][0])],
        [v.shortcut("Esc", "返回"), close],
      ]);
      if (rows() > 24) {
        row();
        btns([
          [v.shortcut("/", "搜索"), () => run("search" as A)],
          [`· ${v.shortcut("Esc", "返回")} · PgUp/PgDn 滚动`, close],
        ]);
        row(v.ink.muted(" ↑↓ 预览切换会话／正文滚动 · ←→ 翻页"));
      }
    },
  });
}
export function metaOverlay(
  rows: () => number,
  info: SessionMetadata,
  render: () => void,
  close: () => void,
) {
  const md = new pt.Markdown(v.metadataText(info), 1, 0, v.markdownTheme);
  const view = new pt.ScrollView(md, SCROLLBAR);
  const modal = boxedOverlay({
    title: `${v.ink.title("会话元信息")} ${v.shortcut("Esc", "关闭")}`,
    footer: v.shortcut("←→", "翻页"),
    renderBody(inner, row) {
      const h = Math.max(3, Math.floor(rows() * 0.85));
      const lines = md.render(Math.max(1, inner));
      view.updateLayout(lines.length, h - 2, render);
      for (let i = 0; i < h - 2; i++) row(lines[view.scrollTop + i] ?? "");
    },
    onWheel: (d) => {
      view.scrollBy(d);
      render();
    },
    onShortcut: (k, side) => {
      if (k === "Esc") close();
      else if (k === "←→") {
        view.scrollBy(side * Math.max(1, view.viewportHeight - 2));
        render();
      }
    },
  });
  return { modal, view };
}
export function renderFooter(
  w: number,
  busy: boolean,
  tick: number,
  stats: string,
  msg: string,
  summary: string,
): string[] {
  const ctrls = ` ${v.shortcut("F5", "刷新")}  ${v.shortcut("Ctrl+C", "退出")}`;
  const sig = busy ? ["◐", "◓", "◑", "◒"][tick % 4] : "●";
  const wide = w >= 60;
  const s = wide ? stats : stats.replace(/ 条(?:最近会话|关键词结果|搜索结果)/, " 条");
  const text = pt.truncateToWidth(
    `${sig} ${s || msg}`,
    Math.max(0, w - (wide ? pt.visibleWidth(ctrls) + 2 : 1)),
  );
  const note = msg === summary ? summary.slice(stats.length).replace(/^ · /, "") : msg;
  const maxL = Math.max(0, w - pt.visibleWidth(text) - 2);
  const left = wide
    ? pt.truncateToWidth(ctrls + (note && stats ? `  ${v.ink.muted(note)}` : ""), maxL)
    : "";
  const painted = stats
    ? text
        .split(/(\d+)/)
        .map((p) => (/^\d+$/.test(p) ? v.ink.green(p) : v.ink.muted(p)))
        .join("")
    : v.ink.muted(text);
  const pad = Math.max(0, w - pt.visibleWidth(left) - pt.visibleWidth(text) - 1);
  return [`${left}${" ".repeat(pad)}${painted} `];
}
