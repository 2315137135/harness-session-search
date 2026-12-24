import {
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { SOURCES } from "../types.js";
import { HitRegions, onLeftClick } from "./chrome.js";
import { filterValue, fit, ink, paneEdge, pathLabel, shortcut } from "./view.js";

const sourceOptions = ["all", ...SOURCES];

export class FilterBar implements Component {
  compact = false;
  agents: string[] = [];
  private hits = new HitRegions<{ group: number; value?: number }>();
  constructor(
    private values: () => readonly number[],
    private change: (group: number, value: number) => void,
    private leaveSearch: () => void,
  ) {}
  invalidate() {}
  cycle(group: number) {
    if (group === 2 && !this.agents.length) return;
    const len = [2, sourceOptions.length, this.agents.length + 1][group];
    this.change(group, (this.values()[group] + 1) % len);
  }
  height(width: number) {
    return this.compact ? 1 : width < 72 ? 6 : 3;
  }
  render(width: number): string[] {
    this.hits.clear();
    const values = this.values();
    const agent = this.agents[values[2] - 1] ?? "全部";
    if (this.compact) {
      let text = "";
      const items: [number, string, string][] = [
        [0, values[0] ? "当前" : "全部", "d"],
        [1, sourceOptions[values[1]], "s"],
        [2, agent, "a"],
      ];
      for (const [group, label, key] of items) {
        if (group === 2 && !this.agents.length) continue;
        const tok = `${filterValue(label)} ${shortcut(key, "")} `;
        const x = visibleWidth(text);
        this.hits.add(x, x + visibleWidth(tok), 0, { group });
        text += tok;
      }
      return [truncateToWidth(text, width)];
    }
    const group = (index: number, size: number, x: number, y: number) => {
      const title = shortcut(index ? "s" : "d", index ? "来源" : "目录");
      this.hits.add(x + 2, x + 3 + visibleWidth(title), y, { group: index });
      const opts = index
        ? sourceOptions
        : ["全部目录", `当前目录 ${pathLabel(process.cwd(), Math.max(1, size - 26))}`];
      const cycling = size < (index ? 66 : 33);
      const choices = cycling ? [values[index]] : opts.map((_, v) => v);
      let text = " ";
      for (const v of choices) {
        const name = truncateToWidth(opts[v], Math.max(1, size - visibleWidth(text) - 5), "…");
        const tok = values[index] === v ? filterValue(name) : ink.muted(` ${name} `);
        const start = x + 1 + visibleWidth(text);
        this.hits.add(start, start + visibleWidth(tok), y + 1, {
          group: index,
          value: cycling ? undefined : v,
        });
        text += `${tok} `;
      }
      let head = title;
      if (index === 1 && this.agents.length && size >= 21) {
        const btn = `${shortcut("a", "代理")} ${agent}`;
        const start = x + 4 + visibleWidth(title);
        head += `  ${truncateToWidth(btn, size - (start - x) - 2, "…")}`;
        this.hits.add(start, x + 2 + visibleWidth(head), y, { group: 2 });
      }
      return [
        paneEdge(size, head),
        ink.border("│") + fit(text, Math.max(0, size - 2)) + ink.border("│"),
        paneEdge(size, "", true),
      ];
    };
    if (width < 72) return [...group(0, width, 0, 0), ...group(1, width, 0, 3)];
    const split = Math.min(width - 30, Math.max(35, Math.floor(width * 0.56)));
    const left = group(0, split, 0, 0);
    const right = group(1, width - split + 1, split - 1, 0);
    return left.map(
      (line, i) =>
        sliceByColumn(line, 0, split - 1) +
        ink.border(i === 0 ? "┬" : i === 2 ? "┴" : "│") +
        sliceByColumn(right[i], 1, width - split),
    );
  }
  handleMouse = onLeftClick((e) => {
    const hit = this.hits.find(e.x, e.y);
    if (!hit) return;
    this.leaveSearch();
    if (hit.value.value === undefined) this.cycle(hit.value.group);
    else this.change(hit.value.group, hit.value.value);
  });
}
