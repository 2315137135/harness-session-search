import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { sessionIdentity } from "./session-target.js";
import { writeFileAtomic } from "./util.js";

export type DictScope = "local" | "global";
export type DictListScope = "default" | DictScope | "all";
export interface DictHistoryItem { at: string; session?: string; cwd: string }
export interface DictEntry {
  name: string; summary: string; body: string; dir?: string;
  queries: string[]; createdAt: string; updatedAt: string; history: DictHistoryItem[];
}
export interface DictScopedEntry extends DictEntry { scope: DictScope; project?: string }
export interface ProjectScope { project: string; kind: "git" | "dir"; key: string }
interface DictStoreFile { version: 1; scope: DictScope; project?: string; entries: DictEntry[] }
export interface DictListOptions { scope?: DictListScope; cwd?: string; query?: string; names?: boolean }
export interface DictListResult {
  scope: DictListScope; localProject: ProjectScope; query?: string; names?: boolean;
  global: DictScopedEntry[]; local: DictScopedEntry[];
  projects: { project: string; entries: DictScopedEntry[] }[];
  entries: DictScopedEntry[]; text: string;
}
export interface DictTargetOptions { name: string; scope?: DictScope; cwd?: string }
export type DictGetOptions = DictTargetOptions;
export type DictRemoveOptions = DictTargetOptions;
export interface DictGetResult { entry: DictScopedEntry; bodyChars: number; maxBodyChars: number; alsoIn: DictScope[]; text: string }
export interface DictSetOptions extends DictTargetOptions {
  summary?: string; body?: string; dir?: string; queries?: string[];
  clearBody?: boolean; clearDir?: boolean; clearQueries?: boolean;
}
export interface DictSetResult { status: "created" | "updated"; entry: DictScopedEntry; bodyChars: number; maxBodyChars: number; text: string }
export interface DictRemoveResult { status: "removed"; name: string; scope: DictScope; project?: string; text: string }

export const NAME_MAX_CHARS = 80;
export const SUMMARY_MAX_CHARS = 120;
export const DEFAULT_BODY_MAX_CHARS = 300;
export const DIR_MAX_CHARS = 260;
export const MAX_QUERIES = 8;
export const QUERY_MAX_CHARS = 80;
export const HISTORY_LIMIT = 5;

const SET_CMD_HINT = 'sess dict set "<name>" -s "<summary>" -d "<dir>" [--global]';
const charCount = (v: string): number => Array.from(v).length;
const nameKey = (n: string): string => n.trim().replace(/\s+/g, " ").toLowerCase();
const projectKey = (p: string): string => createHash("sha256").update(p).digest("hex").slice(0, 24);

function normalizePath(path: string): string {
  const abs = resolve(path);
  try { return realpathSync(abs); } catch { return abs; }
}

function normalizeSingleLine(field: string, value: string, maxChars: number): string {
  const cleaned = value.replace(/\r\n/g, "\n").trim();
  if (!cleaned) throw new Error(`${field} must not be blank`);
  if (/[\r\n]/.test(cleaned)) throw new Error(`${field} must be a single line`);
  const count = charCount(cleaned);
  if (count > maxChars) throw new Error(`${field} exceeds limit: ${count}/${maxChars} chars`);
  return cleaned;
}

function normalizeBody(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n/g, "\n").trimEnd();
  if (!normalized.trim()) return "";
  const count = charCount(normalized);
  if (count > maxChars)
    throw new Error(`Body exceeds limit: ${count}/${maxChars} chars; keep entries concise and point to sess search for details.`);
  return normalized;
}

function normalizeQueries(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const item = raw.replace(/\r\n/g, "\n").trim();
    if (!item) continue;
    if (/[\r\n]/.test(item)) throw new Error("query terms must be single-line strings");
    const count = charCount(item);
    if (count > QUERY_MAX_CHARS) throw new Error(`Query term exceeds limit: ${count}/${QUERY_MAX_CHARS} chars`);
    const key = item.toLowerCase();
    if (!seen.has(key)) { seen.add(key); result.push(item); }
  }
  if (result.length > MAX_QUERIES) throw new Error(`Too many query terms: ${result.length}/${MAX_QUERIES} max`);
  return result;
}

export function bodyMaxChars(): number {
  const raw = process.env.SESS_DICT_MAX_CHARS;
  if (raw === undefined) return DEFAULT_BODY_MAX_CHARS;
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < 1)
    throw new Error("SESS_DICT_MAX_CHARS must be a positive integer");
  return parsed;
}

/** Resolve shared local scope: main repos, subdirs, and linked worktrees share one git root. */
export function resolveProjectScope(cwd = process.cwd()): ProjectScope {
  const start = normalizePath(cwd);
  let current = start;
  while (true) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      let stat: ReturnType<typeof lstatSync> | undefined;
      try { stat = lstatSync(dotGit); } catch { stat = undefined; }
      if (stat?.isDirectory() && existsSync(join(dotGit, "HEAD"))) {
        const project = normalizePath(current);
        return { project, kind: "git", key: projectKey(project) };
      }
      if (stat?.isFile()) {
        try {
          const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
          if (match?.[1]) {
            const gitDir = resolve(current, match[1].trim());
            const commonFile = join(gitDir, "commondir");
            if (existsSync(commonFile)) {
              const commonRel = readFileSync(commonFile, "utf8").trim();
              if (commonRel) {
                const commonGitDir = normalizePath(resolve(gitDir, commonRel));
                if (existsSync(join(commonGitDir, "HEAD"))) {
                  const project = basename(commonGitDir) === ".git" ? normalizePath(dirname(commonGitDir)) : commonGitDir;
                  return { project, kind: "git", key: projectKey(project) };
                }
              }
            }
            if (existsSync(join(gitDir, "HEAD"))) {
              const project = normalizePath(current);
              return { project, kind: "git", key: projectKey(project) };
            }
          }
        } catch {}
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { project: start, kind: "dir", key: projectKey(start) };
}

function storePath(dataDir: string, scope: DictScope, local?: ProjectScope): string {
  const base = join(dataDir, "dict");
  if (scope === "global") return join(base, "global.json");
  if (!local) throw new Error("Local scope requires a resolved project");
  return join(base, "local", `${local.key}.json`);
}

const sortEntries = <T extends DictEntry>(entries: T[]): T[] =>
  [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || nameKey(a.name).localeCompare(nameKey(b.name)));

async function readStore(file: string, scope: DictScope, project?: string): Promise<DictStoreFile> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { version: 1, scope, ...(project ? { project } : {}), entries: [] };
    throw error;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (error) {
    throw new Error(`Corrupted dictionary store ${file}: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || (parsed as DictStoreFile).version !== 1 || !Array.isArray((parsed as DictStoreFile).entries))
    throw new Error(`Invalid dictionary store format: ${file}`);
  const store = parsed as DictStoreFile;
  return { version: 1, scope: store.scope ?? scope, project: store.project ?? project, entries: sortEntries(store.entries) };
}

async function writeStore(file: string, store: DictStoreFile): Promise<void> {
  if (!store.entries.length) { await rm(file, { force: true }); return; }
  const payload =
    JSON.stringify({ version: 1, scope: store.scope, ...(store.project ? { project: store.project } : {}), entries: sortEntries(store.entries) }, null, 2) + "\n";
  await writeFileAtomic(file, payload, 0o600);
}

async function captureHistory(cwd: string, at: string): Promise<DictHistoryItem> {
  let session: string | undefined;
  try { session = await sessionIdentity("current"); } catch { session = undefined; }
  return { at, ...(session ? { session } : {}), cwd: normalizePath(cwd) };
}

function appendHistory(existing: DictHistoryItem[], next: DictHistoryItem): DictHistoryItem[] {
  const copy = [...existing];
  if (next.session && copy[0]?.session === next.session) { copy[0] = next; return copy.slice(0, HISTORY_LIMIT); }
  return [next, ...copy].slice(0, HISTORY_LIMIT);
}

const attachScope = (entries: DictEntry[], scope: DictScope, project?: string): DictScopedEntry[] =>
  sortEntries(entries).map((e) => ({ ...e, scope, ...(project ? { project } : {}) }));

function matchesQuery(entry: DictScopedEntry, query?: string): boolean {
  if (!query?.trim()) return true;
  const needle = query.trim().toLowerCase();
  return [entry.name, entry.summary, entry.body, entry.dir ?? "", entry.project ?? "", ...entry.queries]
    .join("\n").toLowerCase().includes(needle);
}

function compactPath(target: string, base?: string): string {
  if (base) {
    if (target === base) return ".";
    const rel = relative(base, target);
    if (rel && !rel.startsWith("..") && !rel.startsWith(sep)) return `./${rel.split(sep).join("/")}`;
  }
  const home = homedir();
  if (home) {
    if (target === home) return "~";
    const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
    if (target.startsWith(prefix)) return `~/${target.slice(prefix.length).split(sep).join("/")}`;
  }
  return target;
}

function scopeLabel(scope: DictScope, project?: string, compact = false): string {
  return scope === "local" && project ? (compact ? `local ${compactPath(project)}` : `local (${project})`) : scope;
}

function formatScopedEntries(entries: DictScopedEntry[], options: { base?: string; names?: boolean } = {}): string[] {
  const groups = new Map<string, DictScopedEntry[]>();
  for (const entry of sortEntries(entries)) {
    const key = entry.dir ?? "";
    const bucket = groups.get(key);
    if (bucket) bucket.push(entry);
    else groups.set(key, [entry]);
  }
  const ungrouped = groups.get("");
  groups.delete("");
  const ordered = [
    ...(ungrouped ? [{ dir: "", entries: ungrouped }] : []),
    ...[...groups.entries()].map(([dir, items]) => ({ dir, entries: items })),
  ];
  const lines: string[] = [];
  for (const group of ordered) {
    const dirLabel = group.dir ? compactPath(group.dir, options.base) : "";
    if (options.names) {
      const joined = group.entries.map((e) => e.name).join(" | ");
      lines.push(dirLabel ? `@${dirLabel}: ${joined}` : joined);
    } else if (!dirLabel) {
      for (const e of group.entries) lines.push(`- ${e.name}: ${e.summary}`);
    } else {
      lines.push(`@${dirLabel}`);
      for (const e of group.entries) lines.push(`  - ${e.name}: ${e.summary}`);
    }
  }
  return lines;
}

export function dictListText(result: Omit<DictListResult, "text">): string {
  const localLabel = compactPath(result.localProject.project);
  const queryTag = result.query ? ` q=${JSON.stringify(result.query)}` : "";
  if (!result.entries.length) {
    const scopeTag = result.scope === "global" ? "global" : result.scope === "all" ? "all" : `local=${localLabel}`;
    return [
      `dict ${scopeTag}${queryTag} (empty)`,
      ...(result.query
        ? ["No dictionary entries match this filter.", `Missing or stale? After locating it, record it: ${SET_CMD_HINT}`]
        : ['No dictionary entries yet. Add one: sess dict set "<name>" -s "..."']),
    ].join("\n");
  }
  const localCount = result.projects.reduce((n, p) => n + p.entries.length, 0);
  const header =
    result.scope === "global"
      ? `dict global (${result.global.length})${queryTag}`
      : result.scope === "local"
        ? `dict local=${localLabel} (${result.local.length})${queryTag}`
        : result.scope === "all"
          ? `dict all (${result.global.length}g/${localCount}l in ${result.projects.length}p)${queryTag}`
          : `dict local=${localLabel} (${result.global.length}g/${result.local.length}l)${queryTag}`;
  const sections: string[][] = [];
  if (result.global.length)
    sections.push(
      result.names
        ? [`[global] ${result.global.map((e) => e.name).join(" | ")}`]
        : ["[global]", ...formatScopedEntries(result.global)],
    );
  if (result.scope === "all") {
    for (const g of result.projects)
      if (g.entries.length)
        sections.push([`[local ${compactPath(g.project)}]`, ...formatScopedEntries(g.entries, { base: g.project, names: result.names })]);
  } else if (result.local.length) {
    sections.push(["[local]", ...formatScopedEntries(result.local, { base: result.localProject.project, names: result.names })]);
  }
  const lines = [header];
  for (let i = 0; i < sections.length; i++) {
    if (i > 0) lines.push("");
    lines.push(...sections[i]!);
  }
  lines.push(`Maintain: if missing or stale, update before replying: ${SET_CMD_HINT}`);
  return lines.join("\n");
}

export function dictCardText(result: Omit<DictGetResult, "text">): string {
  const { entry, alsoIn } = result;
  const created = entry.createdAt.slice(0, 10);
  const updated = entry.updatedAt.slice(0, 10);
  const lines = [
    `[${entry.name} · ${scopeLabel(entry.scope, entry.project, true)} · ${created === updated ? updated : `${created}..${updated}`}]`,
    `summary: ${entry.summary}`,
  ];
  if (entry.dir) lines.push(`dir: ${compactPath(entry.dir, entry.project)}`);
  if (entry.queries.length) lines.push(`search: ${entry.queries.join(", ")}`);
  if (entry.body) lines.push("body:", entry.body);
  if (entry.history.length) {
    lines.push("edits:");
    for (const item of entry.history) {
      const stamp = item.at.length >= 16 ? `${item.at.slice(0, 10)} ${item.at.slice(11, 16)}` : item.at;
      const cwdSuffix = entry.dir && item.cwd === entry.dir ? "" : ` ${compactPath(item.cwd, entry.project)}`;
      lines.push(`- ${stamp} ${item.session ?? "(unbound)"}${cwdSuffix}`);
    }
  }
  if (alsoIn.length)
    lines.push(`also in ${alsoIn.join(", ")}: sess dict get ${JSON.stringify(entry.name)} --scope ${alsoIn[0]}`);
  return lines.join("\n");
}

export function dictSetText(result: Omit<DictSetResult, "text">): string {
  const { status, entry, bodyChars, maxBodyChars } = result;
  const latest = entry.history[0]?.session ? ` · session ${entry.history[0].session}` : "";
  return `[dict ${status}: ${entry.name} · ${scopeLabel(entry.scope, entry.project)} · body ${bodyChars}/${maxBodyChars} chars${latest}]`;
}

export function dictRemoveText(result: Omit<DictRemoveResult, "text">): string {
  return `[dict removed: ${result.name} · ${scopeLabel(result.scope, result.project)}]`;
}

export async function listDict(dataDir: string, options: DictListOptions = {}): Promise<DictListResult> {
  const scope = options.scope ?? "default";
  const localProject = resolveProjectScope(options.cwd);
  const query = options.query?.trim() || undefined;
  const needGlobal = scope === "default" || scope === "global" || scope === "all";
  const needLocal = scope === "default" || scope === "local";

  const [globalEntries, localEntries, projects] = await Promise.all([
    needGlobal
      ? readStore(storePath(dataDir, "global"), "global").then((s) => attachScope(s.entries, "global").filter((e) => matchesQuery(e, query)))
      : Promise.resolve<DictScopedEntry[]>([]),
    needLocal
      ? readStore(storePath(dataDir, "local", localProject), "local", localProject.project).then((s) =>
          attachScope(s.entries, "local", localProject.project).filter((e) => matchesQuery(e, query)),
        )
      : Promise.resolve<DictScopedEntry[]>([]),
    scope === "all"
      ? (async () => {
          const localDir = join(dataDir, "dict", "local");
          let files: string[] = [];
          try { files = (await readdir(localDir)).filter((f) => f.endsWith(".json")).sort(); } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          }
          const loaded = await Promise.all(
            files.map(async (file) => {
              const store = await readStore(join(localDir, file), "local");
              const project = store.project ?? file.replace(/\.json$/, "");
              const filtered = attachScope(store.entries, "local", project).filter((e) => matchesQuery(e, query));
              return filtered.length ? { project, entries: filtered } : null;
            }),
          );
          return loaded
            .filter((item): item is { project: string; entries: DictScopedEntry[] } => item !== null)
            .sort((a, b) => b.entries[0]!.updatedAt.localeCompare(a.entries[0]!.updatedAt) || a.project.localeCompare(b.project));
        })()
      : Promise.resolve<{ project: string; entries: DictScopedEntry[] }[]>([]),
  ]);

  const entries = scope === "all" ? [...globalEntries, ...projects.flatMap((p) => p.entries)] : [...globalEntries, ...localEntries];
  const base = {
    scope, localProject, ...(query ? { query } : {}), ...(options.names ? { names: true } : {}),
    global: globalEntries, local: localEntries, projects, entries,
  };
  return { ...base, text: dictListText(base) };
}

async function findScopedEntry(dataDir: string, scope: DictScope, key: string, localProject?: ProjectScope): Promise<DictScopedEntry | undefined> {
  const store = await readStore(storePath(dataDir, scope, localProject), scope, scope === "local" ? localProject?.project : undefined);
  const found = store.entries.find((e) => nameKey(e.name) === key);
  return found ? { ...found, scope, ...(scope === "local" && localProject ? { project: localProject.project } : {}) } : undefined;
}

export async function getDict(dataDir: string, options: DictGetOptions): Promise<DictGetResult> {
  const maxBodyChars = bodyMaxChars();
  const normalized = normalizeSingleLine("name", options.name, NAME_MAX_CHARS);
  const key = nameKey(normalized);
  const localProject = resolveProjectScope(options.cwd);
  const [localEntry, globalEntry] = await Promise.all([
    findScopedEntry(dataDir, "local", key, localProject),
    findScopedEntry(dataDir, "global", key),
  ]);
  let entry: DictScopedEntry | undefined;
  const alsoIn: DictScope[] = [];
  if (options.scope) {
    const isLocal = options.scope === "local";
    entry = isLocal ? localEntry : globalEntry;
    if (!entry) {
      const other = isLocal ? globalEntry : localEntry;
      const here = scopeLabel(options.scope, isLocal ? localProject.project : undefined);
      if (other) {
        const otherScope: DictScope = isLocal ? "global" : "local";
        throw new Error(`Entry "${normalized}" not found in ${here}; it exists in ${scopeLabel(otherScope, isLocal ? undefined : localProject.project)} (use --scope ${otherScope}).`);
      }
      throw new Error(`Entry "${normalized}" not found in ${here}; run sess dict to list, or add after locating: sess dict set ${JSON.stringify(normalized)}${isLocal ? "" : " --global"} -s "..." -d "..."`);
    }
  } else if (localEntry) {
    entry = localEntry;
    if (globalEntry) alsoIn.push("global");
  } else if (globalEntry) {
    entry = globalEntry;
  } else {
    throw new Error(`Entry "${normalized}" not found in local (${localProject.project}) or global; run sess dict to list, or add after locating: sess dict set ${JSON.stringify(normalized)} -s "..." -d "..." [--global]`);
  }
  const base = { entry, bodyChars: charCount(entry.body), maxBodyChars, alsoIn };
  return { ...base, text: dictCardText(base) };
}

export async function setDict(dataDir: string, options: DictSetOptions): Promise<DictSetResult> {
  const maxBodyChars = bodyMaxChars();
  const normalized = normalizeSingleLine("name", options.name, NAME_MAX_CHARS);
  const key = nameKey(normalized);
  const scope: DictScope = options.scope ?? "local";
  const cwd = options.cwd ?? process.cwd();
  const localProject = scope === "local" ? resolveProjectScope(cwd) : undefined;
  const file = storePath(dataDir, scope, localProject);
  const store = await readStore(file, scope, localProject?.project);
  const index = store.entries.findIndex((e) => nameKey(e.name) === key);
  const existing = index >= 0 ? store.entries[index] : undefined;

  if (
    options.summary === undefined && options.body === undefined && options.dir === undefined &&
    options.queries === undefined && !options.clearBody && !options.clearDir && !options.clearQueries
  )
    throw new Error("Provide at least one field to set (--summary, --body/--stdin, --dir, --query, or --clear-*).");
  if (options.clearBody && options.body !== undefined) throw new Error("Cannot combine --body/--stdin with --clear-body");
  if (options.clearDir && options.dir !== undefined) throw new Error("Cannot combine --dir with --clear-dir");
  if (options.clearQueries && options.queries !== undefined) throw new Error("Cannot combine --query with --clear-queries");

  const summary = options.summary !== undefined ? normalizeSingleLine("summary", options.summary, SUMMARY_MAX_CHARS) : existing?.summary;
  if (!summary)
    throw new Error(`Creating new entry "${normalized}" requires --summary (one-line description, max ${SUMMARY_MAX_CHARS} chars).`);
  const body = options.clearBody ? "" : options.body !== undefined ? normalizeBody(options.body, maxBodyChars) : (existing?.body ?? "");
  const dir = options.clearDir ? undefined : options.dir !== undefined ? normalizeSingleLine("dir", options.dir, DIR_MAX_CHARS) : existing?.dir;
  const queries = options.clearQueries ? [] : options.queries !== undefined ? normalizeQueries(options.queries) : (existing?.queries ?? []);

  const now = new Date().toISOString();
  const entry: DictEntry = {
    name: normalized, summary, body, ...(dir ? { dir } : {}), queries,
    createdAt: existing?.createdAt ?? now, updatedAt: now,
    history: appendHistory(existing?.history ?? [], await captureHistory(cwd, now)),
  };
  if (index >= 0) store.entries[index] = entry;
  else store.entries.push(entry);
  await writeStore(file, store);

  const scoped: DictScopedEntry = { ...entry, scope, ...(localProject ? { project: localProject.project } : {}) };
  const base = { status: (existing ? "updated" : "created") as "created" | "updated", entry: scoped, bodyChars: charCount(entry.body), maxBodyChars };
  return { ...base, text: dictSetText(base) };
}

export async function removeDict(dataDir: string, options: DictRemoveOptions): Promise<DictRemoveResult> {
  const normalized = normalizeSingleLine("name", options.name, NAME_MAX_CHARS);
  const key = nameKey(normalized);
  const scope: DictScope = options.scope ?? "local";
  const localProject = scope === "local" ? resolveProjectScope(options.cwd) : undefined;
  const file = storePath(dataDir, scope, localProject);
  const store = await readStore(file, scope, localProject?.project);
  const index = store.entries.findIndex((e) => nameKey(e.name) === key);
  if (index < 0) {
    if (scope === "local" && (await findScopedEntry(dataDir, "global", key)))
      throw new Error(`Entry "${normalized}" not found in ${scopeLabel("local", localProject!.project)}; it exists in global (pass --global to remove it).`);
    throw new Error(`Entry "${normalized}" not found in ${scopeLabel(scope, localProject?.project)}.`);
  }
  const [removed] = store.entries.splice(index, 1);
  await writeStore(file, store);
  const base = { status: "removed" as const, name: removed!.name, scope, ...(localProject ? { project: localProject.project } : {}) };
  return { ...base, text: dictRemoveText(base) };
}
