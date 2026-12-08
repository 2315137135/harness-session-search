import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function bundledSkillDirectory(name = "sess"): string {
  if (!["sess", "sess-dict"].includes(name))
    throw new Error("Skill name must be sess or sess-dict");
  for (const relative of [`../skills/${name}/`, `../../skills/${name}/`]) {
    const path = fileURLToPath(new URL(relative, import.meta.url));
    if (existsSync(join(path, "SKILL.md"))) return path;
  }
  throw new Error(
    `Bundled ${name} skill is missing; reinstall harness-session-search`,
  );
}

export function showSkill(name = "sess"): string {
  return readFileSync(join(bundledSkillDirectory(name), "SKILL.md"), "utf8");
}

function sameDirectory(left: string, right: string): boolean {
  const entries = readdirSync(left, { withFileTypes: true });
  if (entries.length !== readdirSync(right).length) return false;
  return entries.every((entry) => {
    const a = join(left, entry.name);
    const b = join(right, entry.name);
    if (!existsSync(b)) return false;
    if (entry.isDirectory())
      return lstatSync(b).isDirectory() && sameDirectory(a, b);
    return lstatSync(b).isFile() && readFileSync(a).equals(readFileSync(b));
  });
}

export function installSkill(
  options: { force?: boolean; directory?: string; name?: string } = {},
): { path: string; changed: boolean; text: string } {
  const name = options.name ?? "sess";
  const source = bundledSkillDirectory(name);
  const destination =
    options.directory ?? join(homedir(), ".agents", "skills", name);
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const identical =
    existing &&
    existsSync(destination) &&
    (existing.isDirectory() || existing.isSymbolicLink()) &&
    (() => {
      try {
        return sameDirectory(source, destination);
      } catch {
        return false;
      }
    })();
  if (identical && !existing!.isSymbolicLink())
    return {
      path: destination,
      changed: false,
      text: `Skill 已是最新：${destination}`,
    };
  if (existing && !identical && !options.force)
    throw new Error(
      `Skill 安装位置已存在：${destination}；使用 sess skill install ${name} --force 覆盖`,
    );

  mkdirSync(dirname(destination), { recursive: true });
  const temporary = mkdtempSync(join(dirname(destination), ".sess-install-"));
  const staged = join(temporary, "skill");
  const backup = join(temporary, "previous");
  try {
    cpSync(source, staged, { recursive: true });
    // Rename the entry itself so an existing symlink never writes into its target.
    if (existing) renameSync(destination, backup);
    try {
      renameSync(staged, destination);
    } catch (error) {
      if (existing) renameSync(backup, destination);
      throw error;
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return {
    path: destination,
    changed: true,
    text: `Skill 已安装：${destination}\n在 Agent 中重新加载技能或启动新会话。`,
  };
}
