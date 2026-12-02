import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  join,
  normalize,
  resolve,
  relative,
  isAbsolute,
} from "node:path";
import type {
  ToolCall,
  Transcript,
  Segment,
  OperationEvidence,
} from "./types.js";
import { sessionId } from "./types.js";
import { estimateTokens, hash, ref } from "./util.js";

export const OPERATIONS_VERSION = "operations-v1";

export function operationArguments(
  value: unknown,
  depth = 0,
): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const input = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of [
    "command",
    "cmd",
    "code",
    "cwd",
    "workdir",
    "path",
    "file_path",
    "filePath",
    "filename",
    "directory",
    "skill",
  ]) {
    if (
      typeof input[key] === "string" ||
      (key === "command" && Array.isArray(input[key]))
    )
      out[key] = input[key];
  }
  if (depth === 0 && Array.isArray(input.tool_uses))
    out.tool_uses = input.tool_uses.flatMap((item) =>
      item && typeof item.recipient_name === "string"
        ? [
            {
              recipient_name: item.recipient_name,
              parameters: operationArguments(item.parameters, 1),
            },
          ]
        : [],
    );
  return out;
}
const toolDescriptions: Record<string, string> = {
  bash: "执行 shell 命令、运行程序与检查项目",
  read: "读取本地文件",
  write: "写入本地文件",
  edit: "修改本地文件",
  codemode: "通过代码组合调用多个工具",
  web_search: "搜索互联网资料",
  web_fetch: "读取网页",
  search_sessions: "搜索历史会话",
  read_session: "读取历史会话",
  browser: "操作浏览器网页",
  generate_image: "生成图片",
  edit_image: "编辑图片",
};
const cliDescriptions: Record<string, string> = {
  xmind: "创建、读取、编辑和校验 XMind 思维导图",
  sctl: "操作用户浏览器及 ScriptCat，读取网页、检查请求",
  sess: "检索历史会话、读取原文与搜索会话细节",
  ffmpeg: "转换和处理音频、视频与媒体文件",
  ssh: "登录远程机器并执行远程命令",
  git: "版本控制、查看差异与提交修改",
  gh: "访问 GitHub 仓库、议题和拉取请求",
  hc: "通过 herdr 编排外部编码代理",
  paseo: "管理工作区和代理会话",
  pdftoppm: "将 PDF 文档渲染为页面图片",
  pdftotext: "提取 PDF 文档文字",
  pandoc: "转换文档格式",
  uv: "运行 Python 工具和管理依赖",
  npm: "管理 Node.js 依赖与运行项目脚本",
};
const knownCli = new Set([
  ...Object.keys(cliDescriptions),
  "python",
  "python3",
  "node",
  "npx",
  "pnpm",
  "bun",
  "cargo",
  "pytest",
  "rg",
  "find",
  "ls",
  "cat",
  "head",
  "tail",
  "sed",
  "mkdir",
  "cp",
  "mv",
  "rm",
  "curl",
  "wget",
  "magick",
  "convert",
  "ollama",
  "codex",
  "pi",
  "srun",
  "scp",
  "rsync",
  "xdotool",
  "vncviewer",
  "sctl",
  "typst",
  "latex",
  "xelatex",
]);
const generic = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "sed",
  "rg",
  "find",
  "mkdir",
  "cp",
  "mv",
  "rm",
  "python",
  "python3",
  "node",
]);
function expanded(path: string, cwd: string) {
  return normalize(
    path.startsWith("~/")
      ? join(homedir(), path.slice(2))
      : isAbsolute(path)
        ? path
        : resolve(cwd, path),
  );
}
function projectDirectory(path: string) {
  const p = normalize(path);
  if (!/^\/(?:home|mnt|media|opt|app|etc|usr\/local)\//.test(p))
    return undefined;
  if (
    /\/(?:node_modules|\.git|\.cache|\.venv|__pycache__)(?:\/|$)/.test(p) ||
    p.startsWith("/tmp/") ||
    p.startsWith("/proc/") ||
    p.startsWith("/dev/") ||
    p.startsWith("/sys/")
  )
    return undefined;
  if (/\/SKILL\.md$/.test(p) || p.includes("/skills/")) return undefined;
  const patterns = [
    /^(.*\/work\/(?:code|repo|playground|userscripts)\/[^/]+)/,
    /^(.*\/\.pi\/agent\/extensions\/[^/]+)/,
    /^(.*\/FunsimProjects\/[^/]+)/,
    /^(.*\/Documents\/Obsidian Vault\/[^/]+)/,
    /^(.*\/Documents\/[^/]+)/,
  ];
  for (const re of patterns) {
    const m = p.match(re);
    if (m) return m[1];
  }
  const d = /\.[a-z0-9]{1,6}$/i.test(basename(p)) ? dirname(p) : p;
  if (d.split("/").length < 5) return undefined;
  return d;
}
function shellTokens(command: string): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [],
    word = "",
    quote = "",
    had = false;
  const push = () => {
    if (had) {
      chunk.push(word);
      word = "";
      had = false;
    }
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) {
        quote = "";
      } else if (c === "\\" && quote === '"' && i + 1 < command.length) {
        word += command[++i];
      } else word += c;
      had = true;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      had = true;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      word += command[++i];
      had = true;
      continue;
    }
    if (c === "<" && command[i + 1] === "<") {
      push();
      if (chunk.length) chunks.push(chunk);
      return chunks;
    }
    if (c === "#" && !had) {
      while (i < command.length && command[i] !== "\n") i++;
    }
    if (/[\s;|&]/.test(c)) {
      push();
      if (/[;|&\n]/.test(c) && chunk.length) {
        chunks.push(chunk);
        chunk = [];
      }
    } else {
      word += c;
      had = true;
    }
  }
  push();
  if (chunk.length) chunks.push(chunk);
  return chunks;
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
  const segments: Segment[] = [];
  const descriptions = new Map<string, string>();
  for (const [key, calls] of groups) {
    const rows = new Map<string, OperationEvidence>();
    const skillPaths = new Map<string, string>();
    let currentCall = calls[0]!;
    function remember(
      kind: OperationEvidence["kind"],
      name: string,
      description?: string,
      external?: boolean,
    ) {
      const id = `${kind}:${name}`;
      const row = rows.get(id);
      if (row) {
        row.count++;
        return;
      }
      rows.set(id, {
        kind,
        name,
        count: 1,
        description,
        external,
        seq: currentCall.seq,
        ref: ref(sessionId(t.info), currentCall.nativeId, 0, "tool_calls"),
      });
    }
    function pathUse(path: unknown, cwd: string, loadSkill = false) {
      if (
        typeof path !== "string" ||
        !path ||
        /[\n${}`]/.test(path) ||
        /^https?:/.test(path)
      )
        return;
      const p = expanded(path, cwd);
      const skill = p.match(/\/skills\/([^/]+)\/SKILL\.md$/);
      if (skill) {
        if (loadSkill) {
          remember("skill", skill[1]!);
          skillPaths.set(skill[1]!, p);
        }
        return;
      }
      const directory = projectDirectory(p);
      if (!directory || !t.info.cwd) return;
      const rel = relative(t.info.cwd, p);
      const external = rel === ".." || rel.startsWith("../") || isAbsolute(rel);
      if (external) remember("directory", directory, undefined, true);
    }
    function shell(command: string, cwd: string) {
      let current = cwd;
      for (let tokens of shellTokens(command)) {
        while (tokens.length && /^[a-zA-Z_]\w*=/.test(tokens[0]!))
          tokens = tokens.slice(1);
        if (tokens[0] === "timeout") tokens = tokens.slice(2);
        if (tokens[0] === "env") {
          tokens = tokens.slice(1);
          while (tokens.length && /^[a-zA-Z_]\w*=/.test(tokens[0]!))
            tokens = tokens.slice(1);
        }
        if (!tokens.length) continue;
        const name = basename(tokens[0]!);
        if (name === "cd" && tokens[1] && !/[${}`]/.test(tokens[1])) {
          current = expanded(tokens[1], current);
          pathUse(current, current);
          continue;
        }
        if (!knownCli.has(name)) continue;
        remember("command", name, cliDescriptions[name]);
        if (
          ["python", "python3", "node"].includes(name) &&
          tokens.some((t) => ["-c", "-e", "--eval"].includes(t))
        )
          continue;
        if (["ssh", "scp", "rsync"].includes(name)) continue;
        for (const token of tokens.slice(1))
          if (
            token.startsWith("/") ||
            token.startsWith("~/") ||
            token.startsWith("./") ||
            token.startsWith("../")
          )
            pathUse(
              token,
              current,
              ["cat", "head", "tail", "sed", "rg"].includes(name),
            );
      }
    }
    async function ast(code: string, cwd: string) {
      const { default: ts } = await import("typescript");
      const source = ts.createSourceFile(
        "tools.ts",
        code,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      );
      const vars = new Map<string, unknown>();
      function value(n: import("typescript").Node | undefined): any {
        if (!n) return undefined;
        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
          return n.text;
        if (ts.isIdentifier(n)) return vars.get(n.text);
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.PlusToken
        ) {
          const a = value(n.left),
            b = value(n.right);
          return typeof a === "string" && typeof b === "string"
            ? a + b
            : undefined;
        }
        if (ts.isObjectLiteralExpression(n)) {
          const o: any = {};
          for (const p of n.properties)
            if (ts.isPropertyAssignment(p))
              o[p.name.getText(source).replace(/^['"]|['"]$/g, "")] = value(
                p.initializer,
              );
          return o;
        }
        return undefined;
      }
      const pending: Promise<void>[] = [];
      function visit(n: import("typescript").Node) {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name))
          vars.set(n.name.text, value(n.initializer));
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.expression.getText(source) === "tools"
        ) {
          const args = value(n.arguments[0]);
          if (args && typeof args === "object")
            pending.push(consume(n.expression.name.text, args, cwd, true));
        }
        ts.forEachChild(n, visit);
      }
      visit(source);
      await Promise.all(pending);
    }

    async function consume(
      name: string,
      value: unknown,
      cwd: string,
      nested = false,
    ): Promise<void> {
      name = name.replace(/^functions[._]/, "");
      if (!name) return;
      if (typeof value === "string") {
        try {
          value = JSON.parse(value);
        } catch {
          value = {};
        }
      }
      const args =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {};
      remember(
        "tool",
        name,
        toolDescriptions[name] ?? toolDescriptions[name.toLowerCase()],
      );
      const here =
        typeof args.cwd === "string"
          ? expanded(args.cwd, cwd)
          : typeof args.workdir === "string"
            ? expanded(args.workdir, cwd)
            : cwd;
      if (args.cwd || args.workdir) pathUse(here, here);
      if (!nested && name === "codemode" && typeof args.code === "string") {
        await ast(args.code, here);
        return;
      }
      if (Array.isArray(args.tool_uses) && !nested) {
        for (const item of args.tool_uses) {
          if (item && typeof item.recipient_name === "string")
            await consume(item.recipient_name, item.parameters, here, true);
        }
      }
      if (["bash", "Bash", "exec", "exec_command"].includes(name)) {
        const command = args.command ?? args.cmd;
        if (typeof command === "string") shell(command, here);
        if (
          Array.isArray(command) &&
          command.every((s) => typeof s === "string")
        ) {
          if (["-c", "-lc"].includes(command[1] as string))
            shell(command[2] as string, here);
        }
        return;
      }
      for (const field of [
        "path",
        "file_path",
        "filePath",
        "filename",
        "directory",
      ])
        pathUse(args[field], here, /(?:^|[_.])read(?:_file)?$/i.test(name));
      if (name.toLowerCase() === "skill" && typeof args.skill === "string")
        remember("skill", args.skill);
    }
    for (const call of calls) {
      currentCall = call;
      await consume(call.name, call.arguments, t.info.cwd);
    }
    for (const [name, path] of skillPaths) {
      let description = descriptions.get(path);
      if (description === undefined) {
        let raw = "";
        try {
          raw = await readFile(path, "utf8");
        } catch {}
        const front = raw.match(/^---\s*\n([\s\S]*?)\n---/);
        description = (
          front?.[1]
            ?.match(
              /(?:^|\n)description:\s*(?:[>|][-+]?\s*\n([\s\S]*?)(?=\n\S|$)|([^\n]*))/,
            )
            ?.slice(1)
            .find(Boolean) ?? ""
        )
          .replace(/\s+/g, " ")
          .replace(/^['"]|['"]$/g, "")
          .trim()
          .slice(0, 96);
        descriptions.set(path, description);
      }
      rows.get(`skill:${name}`)!.description = description;
    }
    const evidence: OperationEvidence[] = [];
    const lines = ["会话操作线索（调用记录，不代表执行成功）"];
    const titles = {
      skill: "Skill",
      command: "命令",
      directory: "cwd外目录",
      tool: "工具",
    };
    for (const [kind, max] of [
      ["skill", 6],
      ["command", 8],
      ["directory", 8],
      ["tool", 5],
    ] as const) {
      const selected = [...rows.values()]
        .filter(
          (r) =>
            r.kind === kind && !(kind === "command" && generic.has(r.name)),
        )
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
      id: `ops:${hash(`${sessionId(t.info)}\n${key}`)}`,
      sessionId: sessionId(t.info),
      ordinal: segments.length,
      kind: "operations",
      evidence,
      text,
      hash: hash(`${OPERATIONS_VERSION}\n${text}`),
      firstSeq: evidence.reduce((n, r) => Math.min(n, r.seq), Infinity),
      lastSeq: calls.reduce((n, c) => Math.max(n, c.seq), 0),
      startAt: calls.reduce((n, c) => Math.min(n, c.ts), Infinity),
      endAt: calls.reduce((n, c) => Math.max(n, c.ts), 0),
      active: calls[0]!.active,
      branch: calls[0]!.branch,
      refs: [...new Set(evidence.map((e) => e.ref))],
    });
  }
  return segments;
}
