import { pathToFileURL } from "node:url";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { config } from "../src/config.js";
import { SessionService } from "../src/service.js";
import { resultText } from "../src/presentation.js";

const [backend, action, argsJson] = process.argv.slice(2);
const args = JSON.parse(argsJson ?? "{}");
const evalCwd = process.env.SESS_EVAL_CWD ?? process.cwd();
const cutoff = Date.parse("2026-11-27T23:59:59+08:00");
let text = "";
const start = performance.timeOrigin;
if (backend === "new") {
  const s = new SessionService(config());
  try {
    if (action === "search")
      text = resultText(
        await s.search({
          ...args,
          scope: "all",
          sources: ["pi"],
          before: cutoff,
          branches: "all",
        }),
      );
    else if (action === "read")
      text = resultText(
        await s.read({ ...args, refresh: false, branches: "all" }),
      );
    else if (action === "grep")
      text = resultText(
        await s.grep({ ...args, refresh: false, branches: "all" }),
      );
    else throw new Error("Actions: search,read,grep");
  } finally {
    await s.close();
  }
} else if (backend === "baseline") {
  const root =
    process.env.SESS_BASELINE_ROOT ??
    join(homedir(), ".pi/agent/extensions/pi-session-search/src");
  const load = async (f: string) => import(pathToFileURL(join(root, f)).href);
  const [
    { resolveConfig },
    { loadIndex },
    { SessionIndex },
    { registerTools, resolveSession },
  ] = await Promise.all([
    load("config.ts"),
    load("store.ts"),
    load("search.ts"),
    load("tools.ts"),
  ]);
  const cfg = resolveConfig(evalCwd);
  cfg.classifier = { ...cfg.classifier, enabled: false };
  const state = loadIndex(cfg);
  if (!state) throw new Error("No baseline index");
  const indices: number[] = [];
  state.segments.forEach((s: any, i: number) => {
    if (s.start <= cutoff) indices.push(i);
  });
  const vectors = new Float32Array(indices.length * state.dim);
  indices.forEach((old, i) =>
    vectors.set(
      state.vectors.subarray(old * state.dim, (old + 1) * state.dim),
      i * state.dim,
    ),
  );
  state.segments = indices.map((i) => state.segments[i]);
  state.vectors = vectors;
  const index = new SessionIndex(state, cfg);
  const tools = new Map<string, any>();
  registerTools(
    { registerTool: (t: any) => tools.set(t.name, t) },
    { getConfig: () => cfg, index: () => index },
  );
  if (action === "grep") {
    const doc = resolveSession(index, args.session.replace(/^pi:/, ""));
    if (!doc || typeof doc === "string") throw new Error(String(doc));
    const script = process.env.SESS_BASELINE_PISESS;
    if (!script)
      throw new Error(
        "Set SESS_BASELINE_PISESS to the baseline pisess script path",
      );
    const cmd = [
      script,
      "grep",
      args.pattern,
      "-s",
      doc.path,
      "-a",
      "-C",
      String(args.context ?? 1),
    ];
    if (args.match !== "regex") cmd.push("-F");
    if (args.ignoreCase) cmd.push("-i");
    const r = spawnSync(process.execPath, cmd, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    if (r.status !== 0 && r.status !== 1) throw new Error(r.stderr);
    text = r.stdout || "No matches.";
  } else {
    const name =
      action === "search"
        ? "search_sessions"
        : action === "read"
          ? "read_session"
          : "";
    const p =
      action === "search"
        ? { query: args.query, scope: "all", topK: args.limit ?? 5 }
        : {
            ...args,
            turn: args.message,
            session: args.session?.replace(/^pi:/, ""),
          };
    const r = await tools
      .get(name)
      .execute("bench", p, undefined, undefined, { cwd: evalCwd });
    text = r.content
      .filter((c: any) => c.type === "text")
      .map((c: any) => c.text)
      .join("\n");
  }
} else throw new Error("Backend: baseline or new");
if (process.env.SESS_EVAL_LOG) {
  mkdirSync(dirname(process.env.SESS_EVAL_LOG), { recursive: true });
  appendFileSync(
    process.env.SESS_EVAL_LOG,
    JSON.stringify({
      backend,
      action,
      args,
      text,
      chars: text.length,
      bytes: Buffer.byteLength(text),
      elapsedMs: Math.round(Date.now() - start),
    }) + "\n",
  );
}
console.log(text);
