import { TuiAltScreen } from "@earendil-works/pi-tui";
import { fit } from "./view.js";

const foreground = "38;2;208;208;208";
const background = "48;2;24;24;27";
const defaults = `${foreground};${background}`;

function paint(line: string, width: number): string {
  const content = fit(line, width).replace(
    /\x1b\[([\d;]*)m/g,
    (_, value: string) => {
      const parameters = value ? value.split(";") : ["0"];
      const styled: string[] = [];
      for (let i = 0; i < parameters.length; i++) {
        const parameter = parameters[i];
        styled.push(parameter);
        if (["38", "48", "58"].includes(parameter)) {
          // Extended color channels can contain 0, 39 or 49 without resetting a style.
          const length = parameters[i + 1] === "2" ? 4 : 2;
          styled.push(...parameters.slice(i + 1, i + 1 + length));
          i += length;
        } else if (parameter === "0" || parameter === "") styled.push(defaults);
        else if (parameter === "39") styled.push(foreground);
        else if (parameter === "49") styled.push(background);
      }
      return `\x1b[${styled.join(";")}m`;
    },
  );
  return `\x1b[${defaults}m${content}`;
}

export class SessionTui extends TuiAltScreen {
  protected override applyLineResets(lines: string[]): string[] {
    // Paint after layout, overlays and selection so padding also has an explicit background.
    return super.applyLineResets(
      process.env.NO_COLOR !== undefined
        ? lines
        : lines.map((line) => paint(line, this.terminal.columns)),
    );
  }
}
