import { ProcessTerminal, TuiAltScreen, type Terminal } from "@earendil-works/pi-tui";
import { fit } from "./view.js";

const FG = "38;2;208;208;208";
const BG = "48;2;24;24;27";
const DEF = `${FG};${BG}`;

function paint(line: string, width: number): string {
  const body = fit(line, width).replace(/\x1b\[([\d;]*)m/g, (_, v: string) => {
    const ps = v ? v.split(";") : ["0"];
    const out: string[] = [];
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      out.push(p);
      if (p === "38" || p === "48" || p === "58") {
        // Extended color channels can contain 0, 39 or 49 without resetting a style.
        const n = ps[i + 1] === "2" ? 4 : 2;
        out.push(...ps.slice(i + 1, i + 1 + n));
        i += n;
      } else if (p === "0" || p === "") out.push(DEF);
      else if (p === "39") out.push(FG);
      else if (p === "49") out.push(BG);
    }
    return `\x1b[${out.join(";")}m`;
  });
  return `\x1b[${DEF}m${body}`;
}
export class SessionTui extends TuiAltScreen {
  private painted = new Map<string, string>();
  private cols = 0;
  protected override applyLineResets(lines: string[]): string[] {
    if (process.env.NO_COLOR !== undefined) return super.applyLineResets(lines);
    const cols = this.terminal.columns;
    if (cols !== this.cols) {
      this.painted.clear();
      this.cols = cols;
    }
    const next = new Map<string, string>();
    const styled = lines.map((line) => {
      const out = this.painted.get(line) ?? paint(line, cols);
      next.set(line, out);
      return out;
    });
    this.painted = next;
    return super.applyLineResets(styled);
  }
}
export interface RunTuiContext {
  terminal: Terminal;
  tui: SessionTui;
  finish: () => void;
}
type Cleanup = (() => Promise<void> | void) | void;
export async function runTui(
  opts: {
    terminal?: Terminal;
    ttyError: string;
    preserveScreen?: boolean;
    onSigint?: (finish: () => void) => void;
    onSigterm?: (finish: () => void) => void;
  },
  setup: (ctx: RunTuiContext) => Promise<Cleanup> | Cleanup,
): Promise<void> {
  if (!opts.terminal && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new Error(opts.ttyError);
  const terminal = opts.terminal ?? new ProcessTerminal();
  const tui = new SessionTui(terminal, true, undefined, {
    mouse: true,
    copyOnSelect: false,
  });
  let finish!: () => void;
  const done = new Promise<void>((r) => {
    finish = r;
  });
  const onInt = () => (opts.onSigint ? opts.onSigint(finish) : finish());
  const onTerm = () => (opts.onSigterm ? opts.onSigterm(finish) : finish());
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  let cleanup: (() => Promise<void> | void) | undefined;
  try {
    cleanup = (await setup({ terminal, tui, finish })) ?? undefined;
    await done;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    tui.stop(opts.preserveScreen ? { preserveScreen: true } : undefined);
    await cleanup?.();
    process.stdin.pause();
  }
}
