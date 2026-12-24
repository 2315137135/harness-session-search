import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  getDict,
  listDict,
  removeDict,
  resolveProjectScope,
  setDict,
} from "../src/dict.js";

const envKeys = [
  "SESS_SESSION_ID",
  "CODEX_THREAD_ID",
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
  "SESS_DICT_MAX_CHARS",
] as const;

function isolateEnv(t: test.TestContext): void {
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const key of envKeys) delete process.env[key];
  t.after(() => {
    for (const key of envKeys)
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  });
}

test("local scope is shared across git repo, subdirs and linked worktrees while entries can store specific dirs", async (t) => {
  isolateEnv(t);
  const root = mkdtempSync(join(tmpdir(), "sess-dict-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const mainRepo = join(root, "funsim");
  const subDir = join(mainRepo, "crates", "sonar");
  const wtMeta = join(mainRepo, ".git", "worktrees", "chengdu");
  const worktree = join(root, "worktrees", "chengdu");
  const wtSub = join(worktree, "python");
  const outside = join(root, "outside");
  for (const dir of [subDir, wtMeta, wtSub, outside])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(mainRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(wtMeta, "HEAD"), "ref: refs/heads/chengdu\n");
  writeFileSync(join(wtMeta, "commondir"), "../..\n");
  writeFileSync(join(worktree, ".git"), `gitdir: ${wtMeta}\n`);

  const scopeMain = resolveProjectScope(mainRepo);
  const scopeSub = resolveProjectScope(subDir);
  const scopeWt = resolveProjectScope(worktree);
  const scopeWtSub = resolveProjectScope(wtSub);
  const scopeOutside = resolveProjectScope(outside);

  assert.equal(scopeMain.kind, "git");
  assert.equal(scopeSub.project, scopeMain.project);
  assert.equal(scopeWt.project, scopeMain.project);
  assert.equal(scopeWtSub.project, scopeMain.project);
  assert.equal(scopeWt.key, scopeMain.key);
  assert.equal(scopeOutside.kind, "dir");
  assert.notEqual(scopeOutside.key, scopeMain.key);

  const created = await setDict(dataDir, {
    name: "声呐成像",
    cwd: worktree,
    summary: "旋转扫描距离场(RangeScan)，非相机模型",
    dir: worktree,
    queries: ["RangeScan", "水面模型", "rangescan"],
    body: "beam级时间戳。\r\n检索：sess search \"声呐成像\" --all\r\n",
  });
  assert.equal(created.status, "created");
  assert.equal(created.entry.scope, "local");
  assert.equal(created.entry.project, scopeMain.project);
  assert.deepEqual(created.entry.queries, ["RangeScan", "水面模型"]);
  assert.equal(
    created.entry.body,
    'beam级时间戳。\n检索：sess search "声呐成像" --all',
  );

  // Visible from main repo subdir and worktree, isolated from non-git outside dir.
  const fromSub = await getDict(dataDir, { name: "声呐成像", cwd: subDir });
  assert.equal(fromSub.entry.dir, worktree);
  assert.equal(fromSub.entry.project, scopeMain.project);
  assert.equal((await listDict(dataDir, { cwd: outside })).entries.length, 0);

  // Survives index removal and never creates SQLite.
  assert.equal(existsSync(join(dataDir, "sessions.sqlite")), false);
  writeFileSync(join(dataDir, "sessions.sqlite"), "rebuildable");
  rmSync(join(dataDir, "sessions.sqlite"));
  assert.equal(
    (await listDict(dataDir, { cwd: mainRepo })).local[0]?.name,
    "声呐成像",
  );
});

test("partial updates preserve untouched fields, enforce strict char budgets and reject corrupted stores", async (t) => {
  isolateEnv(t);
  const root = mkdtempSync(join(tmpdir(), "sess-dict-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });

  await assert.rejects(
    setDict(dataDir, { name: "dr607", cwd, body: "missing summary" }),
    /requires --summary/,
  );

  await setDict(dataDir, {
    name: "DR607",
    cwd,
    summary: "联通项目双臂机械臂模型",
    dir: "/repo/wt/unicom",
    queries: ["dr607", "JH_14"],
    body: "初始说明",
  });

  // Case-insensitive match updates existing entry and preserves untouched fields.
  const updated = await setDict(dataDir, {
    name: "dr607",
    cwd,
    body: "更新后的说明 🧭",
  });
  assert.equal(updated.status, "updated");
  assert.equal(updated.entry.summary, "联通项目双臂机械臂模型");
  assert.equal(updated.entry.dir, "/repo/wt/unicom");
  assert.deepEqual(updated.entry.queries, ["dr607", "JH_14"]);
  assert.equal(updated.entry.body, "更新后的说明 🧭");

  // Clear optional fields explicitly.
  const cleared = await setDict(dataDir, {
    name: "dr607",
    cwd,
    clearDir: true,
    clearQueries: true,
    clearBody: true,
  });
  assert.equal(cleared.entry.dir, undefined);
  assert.deepEqual(cleared.entry.queries, []);
  assert.equal(cleared.entry.body, "");

  // Strict Unicode body budget via SESS_DICT_MAX_CHARS; failure preserves previous entry.
  process.env.SESS_DICT_MAX_CHARS = "3";
  await setDict(dataDir, { name: "dr607", cwd, body: "🧭中文\n" });
  await assert.rejects(
    setDict(dataDir, { name: "dr607", cwd, body: "🧭中文!" }),
    /4\/3/,
  );
  assert.equal(
    (await getDict(dataDir, { name: "dr607", cwd })).entry.body,
    "🧭中文",
  );
  for (const invalid of ["0", "NaN", "1.5", "-1", "1e3"]) {
    process.env.SESS_DICT_MAX_CHARS = invalid;
    await assert.rejects(
      getDict(dataDir, { name: "dr607", cwd }),
      /positive integer/,
    );
  }
  delete process.env.SESS_DICT_MAX_CHARS;

  // Corrupted JSON must error instead of silently returning empty.
  const localDir = join(dataDir, "dict", "local");
  const file = join(localDir, readdirSync(localDir)[0]!);
  writeFileSync(file, "{corrupt json");
  await assert.rejects(listDict(dataDir, { cwd }), /Corrupted dictionary store/);
});

test("edit history automatically records bound sessions, deduplicates consecutive edits and degrades cleanly when unbound", async (t) => {
  isolateEnv(t);
  const root = mkdtempSync(join(tmpdir(), "sess-dict-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const cwd = join(root, "proj");
  mkdirSync(cwd, { recursive: true });

  // Unbound environment: still succeeds and records timestamp + cwd without session.
  const first = await setDict(dataDir, {
    name: "技能蓝图",
    cwd,
    summary: "联通项目装配动作节点与DFM规则",
  });
  assert.equal(first.entry.history.length, 1);
  assert.equal(first.entry.history[0]!.session, undefined);

  // Conflicting bindings also degrade silently instead of blocking writes.
  process.env.CODEX_THREAD_ID = "conflict-codex";
  process.env.PI_SESSION_ID = "conflict-pi";
  const second = await setDict(dataDir, {
    name: "技能蓝图",
    cwd,
    body: "step 2",
  });
  assert.equal(second.entry.history.length, 2);
  assert.equal(second.entry.history[0]!.session, undefined);
  delete process.env.PI_SESSION_ID;

  // Consecutive edits in the same bound session collapse into one top history item.
  process.env.CODEX_THREAD_ID = "s1";
  await setDict(dataDir, { name: "技能蓝图", cwd, body: "s1-a" });
  const collapsed = await setDict(dataDir, {
    name: "技能蓝图",
    cwd,
    body: "s1-b",
  });
  assert.equal(collapsed.entry.history[0]!.session, "codex:s1");
  assert.equal(
    collapsed.entry.history.filter((h) => h.session === "codex:s1").length,
    1,
  );

  // History keeps at most the latest 5 distinct edits.
  for (const sid of ["s2", "s3", "s4", "s5", "s6"]) {
    process.env.SESS_SESSION_ID = `pi:${sid}`;
    await setDict(dataDir, { name: "技能蓝图", cwd, body: sid });
  }
  const latest = await getDict(dataDir, { name: "技能蓝图", cwd });
  assert.equal(latest.entry.history.length, 5);
  assert.deepEqual(
    latest.entry.history.map((h) => h.session),
    ["pi:s6", "pi:s5", "pi:s4", "pi:s3", "pi:s2"],
  );
  assert.match(latest.text, /edits:/);
  assert.match(latest.text, /pi:s6/);
});

test("global and local collisions surface both scopes and rm protects global entries by default", async (t) => {
  isolateEnv(t);
  const root = mkdtempSync(join(tmpdir(), "sess-dict-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });

  await setDict(dataDir, {
    name: "成都项目",
    scope: "global",
    summary: "管道内水下小车仿真总入口",
    dir: "/home/wenxin/.herdr/worktrees/funsim/chengdu",
  });
  await setDict(dataDir, {
    name: "成都项目",
    scope: "local",
    cwd,
    summary: "当前仓库内的成都声呐与流体模块",
  });

  const got = await getDict(dataDir, { name: "成都项目", cwd });
  assert.equal(got.entry.scope, "local");
  assert.deepEqual(got.alsoIn, ["global"]);
  assert.match(got.text, /also in global:.*--scope global/);

  const globalOnly = await getDict(dataDir, {
    name: "成都项目",
    scope: "global",
    cwd,
  });
  assert.equal(globalOnly.entry.scope, "global");

  await removeDict(dataDir, { name: "成都项目", cwd });
  // Removing again without --global refuses to silently delete the global entry.
  await assert.rejects(
    removeDict(dataDir, { name: "成都项目", cwd }),
    /exists in global/,
  );
  const removed = await removeDict(dataDir, {
    name: "成都项目",
    scope: "global",
  });
  assert.equal(removed.status, "removed");
  assert.equal(existsSync(join(dataDir, "dict", "global.json")), false);
});

test("CLI runs dict workflows, installs sess-dict skill and drops legacy note command", async (t) => {
  isolateEnv(t);
  const dir = mkdtempSync(join(tmpdir(), "sess-dict-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    SESS_SESSION_ID: "codex:dict-cli",
  };
  delete env.SESS_DICT_MAX_CHARS;

  const cli = (args: string[], input = "") =>
    new Promise<any>((accept, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          resolve("src/cli.ts"),
          "--data-dir",
          dir,
          "--json",
          ...args,
        ],
        { env },
      );
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (v) => (stdout += v));
      child.stderr.on("data", (v) => (stderr += v));
      child.once("error", reject);
      child.once("close", (code) =>
        code ? reject(new Error(stderr || stdout)) : accept(JSON.parse(stdout)),
      );
      child.stdin.end(input);
    });

  assert.deepEqual((await cli(["dict", "--cwd", dir])).entries, []);

  const created = await cli(
    [
      "dict",
      "set",
      "流体解算",
      "--cwd",
      dir,
      "-s",
      "成都项目离线流体时序场与水面回放",
      "-d",
      "/repo/wt/chengdu",
      "-q",
      "流体解算,particle_replay",
      "--stdin",
    ],
    "离线结果导入回放，搜流体解算或 surface.wgsl。\n",
  );
  assert.equal(created.status, "created");
  assert.equal(created.entry.history[0].session, "codex:dict-cli");

  await cli([
    "dict",
    "set",
    "联通项目",
    "--global",
    "-s",
    "双臂手机盒装配与DFM规则",
  ]);

  const listed = await cli(["dict", "--cwd", dir]);
  assert.equal(listed.global.length, 1);
  assert.equal(listed.local.length, 1);
  assert.match(listed.text, /\[global\]\n- 联通项目: 双臂手机盒装配与DFM规则\n\n\[local\]\n@\/repo\/wt\/chengdu\n  - 流体解算:/);
  assert.match(listed.text, /Maintain:.*sess dict set/);

  const filtered = await cli(["dict", "list", "--all", "-q", "particle_replay"]);
  assert.equal(filtered.entries.length, 1);
  assert.equal(filtered.entries[0].name, "流体解算");

  const card = await cli(["dict", "get", "流体解算", "--cwd", dir]);
  assert.equal(card.entry.dir, "/repo/wt/chengdu");
  assert.match(card.text, /search: 流体解算, particle_replay/);
  assert.match(card.text, /dir: \/repo\/wt\/chengdu/);

  await cli([
    "dict",
    "set",
    "声呐",
    "--cwd",
    dir,
    "-s",
    "旋转扫描距离场",
    "-d",
    "/repo/wt/chengdu",
  ]);
  await cli([
    "dict",
    "set",
    "纯黑话",
    "--cwd",
    dir,
    "-s",
    "没有绑定目录的术语",
  ]);
  const grouped = await cli(["dict", "--cwd", dir]);
  // Shared dir is rendered once as a group header rather than repeated per entry.
  assert.equal(
    (grouped.text.match(/\/repo\/wt\/chengdu/g) ?? []).length,
    1,
  );
  // Dir-less entries appear flush-left before any @dir group, and grouped items indent by 2 spaces.
  assert.match(
    grouped.text,
    /\[local\]\n- 纯黑话: 没有绑定目录的术语\n@\/repo\/wt\/chengdu\n  - /,
  );

  const namesOnly = await cli(["dict", "--cwd", dir, "--names"]);
  assert.equal(namesOnly.names, true);
  assert.match(namesOnly.text, /\[global\] 联通项目/);
  assert.match(namesOnly.text, /@\/repo\/wt\/chengdu: .*\|/);
  assert.doesNotMatch(namesOnly.text, /离线流体时序场/);
  // JSON still keeps full structured fields even in --names mode.
  assert.equal(
    namesOnly.local.find((e: { name: string }) => e.name === "流体解算")?.dir,
    "/repo/wt/chengdu",
  );

  await assert.rejects(
    cli(["dict", "set", "流体解算", "--cwd", dir, "-b", "x".repeat(301)]),
    /301\/300/,
  );

  assert.equal(
    (await cli(["dict", "rm", "流体解算", "--cwd", dir])).status,
    "removed",
  );

  // Legacy note command is removed.
  await assert.rejects(cli(["note"]), /too many arguments|unknown command/i);

  // Skill install/show uses sess-dict and rejects legacy sess-memory.
  const skill = await cli(["skill", "install", "sess-dict"]);
  assert.equal(skill.path, join(dir, ".agents", "skills", "sess-dict"));
  assert.match(
    readFileSync(join(skill.path, "SKILL.md"), "utf8"),
    /name: sess-dict/,
  );
  assert.equal(
    (await cli(["skill", "show", "sess-dict"])).text,
    readFileSync(join(skill.path, "SKILL.md"), "utf8"),
  );
  await assert.rejects(cli(["skill", "show", "sess-memory"]), /sess-dict/);
});
