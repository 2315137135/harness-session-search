import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import type { OperationEvidence, Segment, ToolCall, Transcript } from "./types.js";
import { sessionId } from "./types.js";
import { estimateTokens, hash, ref } from "./util.js";

export const OPERATIONS_VERSION = "operations-v1";

const ARG_KEYS = ["command", "cmd", "code", "cwd", "workdir", "path", "file_path", "filePath", "filename", "directory", "skill"] as const;

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function operationArguments(value: unknown, depth = 0): Record<string, unknown> {
  const input = asRecord(value);
  const out: Record<string, unknown> = {};
  for (const key of ARG_KEYS)
    if (typeof input[key] === "string" || (key === "command" && Array.isArray(input[key]))) out[key] = input[key];
  if (depth === 0 && Array.isArray(input.tool_uses))
    out.tool_uses = input.tool_uses.flatMap((item) =>
      item && typeof item.recipient_name === "string"
        ? [{ recipient_name: item.recipient_name, parameters: operationArguments(item.parameters, 1) }]
        : [],
    );
  return out;
}

const TOOL_DESCRIPTIONS: Record<string, string> = {
  bash: "执行 shell 命令、运行程序与检查项目", read: "读取本地文件", write: "写入本地文件", edit: "修改本地文件",
  codemode: "通过代码组合调用多个工具", web_search: "搜索互联网资料", web_fetch: "读取网页",
  search_sessions: "搜索历史会话", read_session: "读取历史会话", browser: "操作浏览器网页",
  generate_image: "生成图片", edit_image: "编辑图片",
};

const CLI_DESCRIPTIONS: Record<string, string> = {
  xmind: "创建、读取、编辑和校验 XMind 思维导图", sctl: "操作用户浏览器及 ScriptCat，读取网页、检查请求",
  sess: "检索历史会话、读取原文与搜索会话细节", ffmpeg: "转换和处理音频、视频与媒体文件",
  ssh: "登录远程机器并执行远程命令", git: "版本控制、查看差异与提交修改", gh: "访问 GitHub 仓库、议题和拉取请求",
  hc: "通过 herdr 编排外部编码代理", paseo: "管理工作区和代理会话", pdftoppm: "将 PDF 文档渲染为页面图片",
  pdftotext: "提取 PDF 文档文字", pandoc: "转换文档格式", uv: "运行 Python 工具和管理依赖", npm: "管理 Node.js 依赖与运行项目脚本",
};

const KNOWN_CLI = new Set([
  ...Object.keys(CLI_DESCRIPTIONS),
  "python", "python3", "node", "npx", "pnpm", "bun", "cargo", "pytest", "rg", "find", "ls", "cat", "head", "tail",
  "sed", "mkdir", "cp", "mv", "rm", "curl", "wget", "magick", "convert", "ollama", "codex", "pi", "srun", "scp",
  "rsync", "xdotool", "vncviewer", "typst", "latex", "xelatex",
]);

const GENERIC_CLI = new Set(["ls", "cat", "head", "tail", "sed", "rg", "find", "mkdir", "cp", "mv", "rm", "python", "python3", "node"]);

const PROJECT_PATTERNS = [
  /^(.*\/work\/(?:code|repo|playground|userscripts)\/[^/]+)/,
  /^(.*\/\.pi\/agent\/extensions\/[^/]+)/,
  /^(.*\/FunsimProjects\/[^/]+)/,
  /^(.*\/Documents\/Obsidian Vault\/[^/]+)/,
  /^(.*\/Documents\/[^/]+)/,
];

const expanded = (path: string, cwd: string) =>
  normalize(path.startsWith("~/") ? join(homedir(), path.slice(2)) : isAbsolute(path) ? path : resolve(cwd, path));

function projectDirectory(path: string): string | undefined {
  const p = normalize(path);
  if (!/^\/(?:home|mnt|media|opt|app|etc|usr\/local)\//.test(p)) return undefined;
  if (
    /\/(?:node_modules|\.git|\.cache|\.venv|__pycache__)(?:\/|$)/.test(p) ||
    /^\/(?:tmp|proc|dev|sys)\//.test(p) || /\/SKILL\.md$/.test(p) || p.includes("/skills/")
  )
    return undefined;
  for (const re of PROJECT_PATTERNS) {
    const m = p.match(re);
    if (m) return m[1];
  }
  const d = /\.[a-z0-9]{1,6}$/i.test(basename(p)) ? dirname(p) : p;
  return d.split("/").length < 5 ? undefined : d;
}

function shellTokens(command: string): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let word = "";
  let quote = "";
  let had = false;
  const push = () => { if (had) { chunk.push(word); word = ""; had = false; } };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += c;
      had = true;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; had = true; }
    else if (c === "\\" && i + 1 < command.length) { word += command[++i]; had = true; }
    else if (c === "<" && command[i + 1] === "<") { push(); if (chunk.length) chunks.push(chunk); return chunks; }
    else if (c === "#" && !had) { while (i < command.length && command[i] !== "\n") i++; }
    else if (/[\s;|&]/.test(c)) { push(); if (/[;|&\n]/.test(c) && chunk.length) { chunks.push(chunk); chunk = []; } }
    else { word += c; had = true; }
  }
  push();
  if (chunk.length) chunks.push(chunk);
  return chunks;
}

type JsTok = { k: "id" | "p" | "str" | "other"; v: string };

function lexJs(code: string): JsTok[] {
  const out: JsTok[] = [];
  let i = 0;
  const n = code.length;
  const readStr = (q: string): string | undefined => {
    let s = "";
    i++;
    while (i < n) {
      const c = code[i++]!;
      if (c === q) return s;
      if (q === "`" && c === "$" && code[i] === "{") {
        let depth = 1;
        for (i++; i < n && depth > 0; i++) {
          if (code[i] === "{") depth++;
          else if (code[i] === "}") depth--;
        }
        return undefined;
      }
      if (c === "\\" && i < n) {
        const e = code[i++]!;
        if (e === "n") s += "\n";
        else if (e === "r") s += "\r";
        else if (e === "t") s += "\t";
        else if (e === "u" && i + 4 <= n && /^[0-9a-fA-F]{4}$/.test(code.slice(i, i + 4))) {
          s += String.fromCharCode(Number.parseInt(code.slice(i, i + 4), 16));
          i += 4;
        } else s += e;
      } else s += c;
    }
    return s;
  };
  while (i < n) {
    const c = code[i]!;
    if (c <= " ") { i++; continue; }
    if (c === "/" && code[i + 1] === "/") { i += 2; while (i < n && code[i] !== "\n") i++; continue; }
    if (c === "/" && code[i + 1] === "*") { const end = code.indexOf("*/", i + 2); i = end < 0 ? n : end + 2; continue; }
    if (c === '"' || c === "'" || c === "`") {
      const v = readStr(c);
      out.push(v === undefined ? { k: "other", v: "" } : { k: "str", v });
    } else if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(code[i]!)) i++;
      out.push({ k: "id", v: code.slice(start, i) });
    } else if (".=:+{},();".includes(c)) {
      out.push({ k: "p", v: c });
      i++;
    } else {
      out.push({ k: "other", v: "" });
      i++;
    }
  }
  return out;
}

/** Lightweight static extractor for `tools.<name>({...})` calls in codemode snippets. */
function extractCodemodeCalls(code: string): { name: string; args: Record<string, unknown> }[] {
  const toks = lexJs(code);
  const vars = new Map<string, unknown>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let pos = 0;
  const isP = (ch: string) => pos < toks.length && toks[pos]!.k === "p" && toks[pos]!.v === ch;

  const parseAtom = (): unknown => {
    if (pos >= toks.length) return undefined;
    const tok = toks[pos++]!;
    if (tok.k === "str") return tok.v;
    if (tok.k === "id") return vars.get(tok.v);
    if (tok.k === "p" && tok.v === "{") {
      const obj: Record<string, unknown> = {};
      while (pos < toks.length && !isP("}")) {
        const keyTok = toks[pos++]!;
        if (keyTok.k !== "id" && keyTok.k !== "str") continue;
        if (isP(":")) { pos++; obj[keyTok.v] = parseExpr(); }
        else if (keyTok.k === "id") obj[keyTok.v] = vars.get(keyTok.v);
        if (isP(",")) pos++;
      }
      if (isP("}")) pos++;
      return obj;
    }
    return undefined;
  };

  const parseExpr = (): unknown => {
    let val = parseAtom();
    while (isP("+")) {
      pos++;
      const rhs = parseAtom();
      val = typeof val === "string" && typeof rhs === "string" ? val + rhs : undefined;
    }
    return val;
  };

  while (pos < toks.length) {
    const tok = toks[pos]!;
    if (
      tok.k === "id" && (tok.v === "const" || tok.v === "let" || tok.v === "var") &&
      toks[pos + 1]?.k === "id" && toks[pos + 2]?.k === "p" && toks[pos + 2]?.v === "="
    ) {
      const name = toks[pos + 1]!.v;
      pos += 3;
      vars.set(name, parseExpr());
    } else if (
      tok.k === "id" && tok.v === "tools" && !(toks[pos - 1]?.k === "p" && toks[pos - 1]?.v === ".") &&
      toks[pos + 1]?.k === "p" && toks[pos + 1]?.v === "." &&
      toks[pos + 2]?.k === "id" && toks[pos + 3]?.k === "p" && toks[pos + 3]?.v === "("
    ) {
      const name = toks[pos + 2]!.v;
      pos += 4;
      const arg = parseExpr();
      if (arg && typeof arg === "object" && !Array.isArray(arg))
        calls.push({ name, args: arg as Record<string, unknown> });
    } else {
      pos++;
    }
  }
  return calls;
}

async function readSkillDescription(path: string, cache: Map<string, string>): Promise<string> {
  const cached = cache.get(path);
  if (cached !== undefined) return cached;
  let raw = "";
  try { raw = await readFile(path, "utf8"); } catch {}
  const front = raw.match(/^---\s*\n([\s\S]*?)\n---/);
  const description = (
    front?.[1]?.match(/(?:^|\n)description:\s*(?:[>|][-+]?\s*\n([\s\S]*?)(?=\n\S|$)|([^\n]*))/)?.slice(1).find(Boolean) ?? ""
  ).replace(/\s+/g, " ").replace(/^['"]|['"]$/g, "").trim().slice(0, 96);
  cache.set(path, description);
  return description;
}

export async function operationSegments(t: Transcript): Promise<Segment[]> {
  const groups = new Map<string, ToolCall[]>();
  for (const call of t.calls ?? []) {
    if (call.injected) continue;
    const key = call.active ? "active" : `history:${call.branch}`;
    const group = groups.get(key) ?? [];
    group.push(call);
    groups.set(key, group);
  }
  const sid = sessionId(t.info);
  const segments: Segment[] = [];
  const descriptions = new Map<string, string>();
  const titles = { skill: "Skill", command: "命令", directory: "cwd外目录", tool: "工具" };

  for (const [key, calls] of groups) {
    const rows = new Map<string, OperationEvidence>();
    const skillPaths = new Map<string, string>();
    let currentCall = calls[0]!;

    const remember = (kind: OperationEvidence["kind"], name: string, description?: string, external?: boolean) => {
      const id = `${kind}:${name}`;
      const row = rows.get(id);
      if (row) { row.count++; return; }
      rows.set(id, { kind, name, count: 1, description, external, seq: currentCall.seq, ref: ref(sid, currentCall.nativeId, 0, "tool_calls") });
    };

    const pathUse = (path: unknown, cwd: string, loadSkill = false) => {
      if (typeof path !== "string" || !path || /[\n${}`]/.test(path) || /^https?:/.test(path)) return;
      const p = expanded(path, cwd);
      const skill = p.match(/\/skills\/([^/]+)\/SKILL\.md$/);
      if (skill) {
        if (loadSkill) { remember("skill", skill[1]!); skillPaths.set(skill[1]!, p); }
        return;
      }
      const directory = projectDirectory(p);
      if (!directory || !t.info.cwd) return;
      const rel = relative(t.info.cwd, p);
      if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) remember("directory", directory, undefined, true);
    };

    const shell = (command: string, cwd: string) => {
      let current = cwd;
      for (let tokens of shellTokens(command)) {
        while (tokens.length && /^[a-zA-Z_]\w*=/.test(tokens[0]!)) tokens = tokens.slice(1);
        if (tokens[0] === "timeout") tokens = tokens.slice(2);
        if (tokens[0] === "env") {
          tokens = tokens.slice(1);
          while (tokens.length && /^[a-zA-Z_]\w*=/.test(tokens[0]!)) tokens = tokens.slice(1);
        }
        if (!tokens.length) continue;
        const name = basename(tokens[0]!);
        if (name === "cd" && tokens[1] && !/[${}`]/.test(tokens[1])) {
          current = expanded(tokens[1], current);
          pathUse(current, current);
          continue;
        }
        if (!KNOWN_CLI.has(name)) continue;
        remember("command", name, CLI_DESCRIPTIONS[name]);
        if (["python", "python3", "node"].includes(name) && tokens.some((tok) => ["-c", "-e", "--eval"].includes(tok))) continue;
        if (["ssh", "scp", "rsync"].includes(name)) continue;
        const loadsSkill = ["cat", "head", "tail", "sed", "rg"].includes(name);
        for (const token of tokens.slice(1))
          if (token.startsWith("/") || token.startsWith("~/") || token.startsWith("./") || token.startsWith("../"))
            pathUse(token, current, loadsSkill);
      }
    };

    const consume = (rawName: string, value: unknown, cwd: string, nested = false) => {
      const name = rawName.replace(/^functions[._]/, "");
      if (!name) return;
      const args = asRecord(value);
      remember("tool", name, TOOL_DESCRIPTIONS[name] ?? TOOL_DESCRIPTIONS[name.toLowerCase()]);
      const here =
        typeof args.cwd === "string" ? expanded(args.cwd, cwd) : typeof args.workdir === "string" ? expanded(args.workdir, cwd) : cwd;
      if (args.cwd || args.workdir) pathUse(here, here);
      if (!nested && name === "codemode" && typeof args.code === "string") {
        for (const sub of extractCodemodeCalls(args.code)) consume(sub.name, sub.args, here, true);
        return;
      }
      if (Array.isArray(args.tool_uses) && !nested) {
        for (const item of args.tool_uses)
          if (item && typeof item.recipient_name === "string") consume(item.recipient_name, item.parameters, here, true);
      }
      if (["bash", "Bash", "exec", "exec_command"].includes(name)) {
        const command = args.command ?? args.cmd;
        if (typeof command === "string") shell(command, here);
        else if (Array.isArray(command) && command.every((s) => typeof s === "string") && ["-c", "-lc"].includes(command[1] as string))
          shell(command[2] as string, here);
        return;
      }
      const isRead = /(?:^|[_.])read(?:_file)?$/i.test(name);
      for (const field of ["path", "file_path", "filePath", "filename", "directory"]) pathUse(args[field], here, isRead);
      if (name.toLowerCase() === "skill" && typeof args.skill === "string") remember("skill", args.skill);
    };

    for (const call of calls) { currentCall = call; consume(call.name, call.arguments, t.info.cwd); }
    for (const [name, path] of skillPaths) rows.get(`skill:${name}`)!.description = await readSkillDescription(path, descriptions);
    const evidence: OperationEvidence[] = [];
    const lines = ["会话操作线索（调用记录，不代表执行成功）"];
    for (const [kind, max] of [["skill", 6], ["command", 8], ["directory", 8], ["tool", 5]] as const) {
      const selected = [...rows.values()]
        .filter((r) => r.kind === kind && !(kind === "command" && GENERIC_CLI.has(r.name)))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .slice(0, max);
      for (const row of selected) {
        const line = `${titles[kind]} ${row.name} ×${row.count}${row.description ? `：${row.description.slice(0, 96)}` : ""}`;
        if (estimateTokens([...lines, line].join("\n")) > 650) continue;
        lines.push(line);
        evidence.push(row);
      }
    }
    if (!evidence.length) continue;
    const text = lines.join("\n");
    segments.push({
      id: `ops:${hash(`${sid}\n${key}`)}`, sessionId: sid, ordinal: segments.length, kind: "operations", evidence, text,
      hash: hash(`${OPERATIONS_VERSION}\n${text}`),
      firstSeq: evidence.reduce((n, r) => Math.min(n, r.seq), Infinity),
      lastSeq: calls.reduce((n, c) => Math.max(n, c.seq), 0),
      startAt: calls.reduce((n, c) => Math.min(n, c.ts), Infinity),
      endAt: calls.reduce((n, c) => Math.max(n, c.ts), 0),
      active: calls[0]!.active, branch: calls[0]!.branch, refs: [...new Set(evidence.map((e) => e.ref))],
    });
  }
  return segments;
}
