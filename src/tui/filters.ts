import {
  visibleWidth,
  truncateToWidth,
  sliceByColumn,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  fit,
  ink,
  paneEdge,
  shortcut,
  pathLabel,
  filterValue,
} from "./view.js";
import { SOURCES } from "../types.js";

const sourceOptions = ["all", ...SOURCES];

export class FilterBar implements Component {
  compact = false;
  agents: string[] = [];
  private hits: {
    x: number;
    y: number;
    end: number;
    group: number;
    value?: number;
  }[] = [];
  constructor(
    private values: () => readonly number[],
    private change: (group: number, value: number) => void,
    private leaveSearch: () => void,
  ) {}
  invalidate() {}
  cycle(group: number) {
    if (group === 2 && !this.agents.length) return;
    this.change(
      group,
      (this.values()[group] + 1) %
        [2, sourceOptions.length, this.agents.length + 1][group],
    );
  }
  height(width: number) {
    return this.render(width).length;
  }
  render(width: number): string[] {
    this.hits = [];
    const values = this.values();
    const selectedAgent = this.agents[values[2] - 1] ?? "全部";
    const group = (index: number, size: number, x: number, y: number) => {
      const key = index ? "s" : "d";
      const label = index ? "来源" : "目录";
      const title = shortcut(key, label);
      this.hits.push({
        x: x + 2,
        y,
        end: x + 3 + visibleWidth(title),
        group: index,
      });
      const options = index
        ? sourceOptions
        : [
            "全部目录",
            `当前目录 ${pathLabel(process.cwd(), Math.max(1, size - 26))}`,
          ];
      // Small terminals keep both filters available as cycle buttons.
      const cycling = this.compact || size < (index ? 66 : 33);
      const choices = cycling
        ? [values[index]]
        : options.map((_, value) => value);
      let text = " ";
      for (const value of choices) {
        const name = truncateToWidth(
          options[value],
          Math.max(1, size - visibleWidth(text) - 5),
          "…",
        );
        const token =
          values[index] === value ? filterValue(name) : ink.muted(` ${name} `);
        const start = x + (this.compact ? 0 : 1) + visibleWidth(text);
        this.hits.push({
          x: start,
          y: y + (this.compact ? 0 : 1),
          end: start + visibleWidth(token),
          group: index,
          value: cycling ? undefined : value,
        });
        text += token + " ";
      }
      if (this.compact) return [fit(`${title} ${text}`, size)];
      let heading = title;
      if (index === 1 && this.agents.length && size >= 21) {
        const button = shortcut("a", "代理") + " " + selectedAgent;
        const start = x + 2 + visibleWidth(title) + 2;
        heading += "  " + truncateToWidth(button, size - (start - x) - 2, "…");
        this.hits.push({
          x: start,
          y,
          end: x + 2 + visibleWidth(heading),
          group: 2,
        });
      }
      return [
        paneEdge(size, heading),
        ink.border("│") + fit(text, Math.max(0, size - 2)) + ink.border("│"),
        paneEdge(size, "", true),
      ];
    };
    if (this.compact) {
      let text = "";
      for (const [index, label, key] of [
        [0, values[0] ? "当前" : "全部", "d"],
        [1, sourceOptions[values[1]], "s"],
        [2, selectedAgent, "a"],
      ] as const) {
        if (index === 2 && !this.agents.length) continue;
        const token = `${filterValue(label)} ${shortcut(key, "")} `;
        this.hits.push({
          x: visibleWidth(text),
          y: 0,
          end: visibleWidth(text + token),
          group: index,
        });
        text += token;
      }
      return [truncateToWidth(text, width)];
    }
    if (width < 72) return [...group(0, width, 0, 0), ...group(1, width, 0, 3)];
    const split = Math.min(width - 30, Math.max(35, Math.floor(width * 0.56)));
    const left = group(0, split, 0, 0),
      right = group(1, width - split + 1, split - 1, 0);
    return left.map(
      (line, index) =>
        sliceByColumn(line, 0, split - 1) +
        ink.border(index === 0 ? "┬" : index === 2 ? "┴" : "│") +
        sliceByColumn(right[index], 1, width - split),
    );
  }
  handleMouse(event: TuiMouseEvent) {
    if (event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true };
    if (event.type !== "click") return undefined;
    const hit = this.hits.find(
      (hit) => hit.y === event.y && event.x >= hit.x && event.x < hit.end,
    );
    if (hit) {
      this.leaveSearch();
      if (hit.value === undefined) this.cycle(hit.group);
      else this.change(hit.group, hit.value);
    }
    return { handled: true };
  }
}
