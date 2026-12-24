import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  access,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run this check using npm run check:package");
const temporary =
  process.argv[2] ?? (await mkdtemp(join(tmpdir(), "sess-package-")));
if (!process.argv[2]) {
  try {
    // Windows keeps loaded native modules locked until the checking process exits.
    const result = await execute(
      process.execPath,
      [fileURLToPath(import.meta.url), temporary],
      {
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
} else {
  const env = { ...process.env, NODE_OPTIONS: "", SESS_EMBED_API_KEY: "" };
  const run = async (file, args, cwd = temporary) =>
    execute(file, args, { cwd, env, maxBuffer: 8 * 1024 * 1024 });
  const output = await run(
    process.execPath,
    [npm, "pack", "--json", "--pack-destination", temporary],
    root,
  );
  const packed = JSON.parse(output.stdout);
  const info = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
  const paths = info.files.map((file) => file.path);
  for (const required of [
    "bin/sess",
    "dist/src/cli.js",
    "dist/src/adapters/pi-sdk.js",
    "dist/src/adapters/antigravity.js",
    "dist/src/adapters/dsh.js",
    "dist/src/tui/worker.js",
    "dist/src/tui/config.js",
    "dist/package.json",
    "skills/sess/SKILL.md",
    "skills/sess-dict/SKILL.md",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
  ])
    assert.ok(paths.includes(required), `Missing package file: ${required}`);
  for (const path of paths)
    assert.match(
      path,
      /^(?:bin\/sess|dist\/(?:src\/.*\.(?:js|json)|package\.json)|skills\/sess(?:-dict)?\/.*\.md|docs\/(?:tui-design|releasing)\.md|(?:README\.md|LICENSE|THIRD_PARTY_NOTICES\.md|package\.json))$/,
      `Unexpected package file: ${path}`,
    );
  console.log(
    `Package: ${paths.length} files, ${(info.size / 1024).toFixed(1)} KiB packed`,
  );
  const install = join(temporary, "install");
  await mkdir(install);
  await run(process.execPath, [
    npm,
    "install",
    "--prefix",
    install,
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    join(temporary, info.filename),
  ]);
  const pkg = join(install, "node_modules", info.name);
  await assert.rejects(
    access(join(install, "node_modules", "@earendil-works", "pi-coding-agent")),
  );
  const original = await import("@earendil-works/pi-coding-agent");
  const subset = await import(
    pathToFileURL(join(pkg, "dist/src/adapters/pi-sdk.js"))
  );
  const migrate = (sdk, version) => {
    const entries = sdk.parseSessionEntries(
      [
        JSON.stringify({ type: "session", version }),
        JSON.stringify({
          type: "message",
          id: "a",
          parentId: null,
          message: { role: "user", content: "hello" },
        }),
        JSON.stringify({
          type: "message",
          id: "b",
          parentId: "a",
          message: { role: "hookMessage", content: "injected" },
        }),
        JSON.stringify({
          type: "compaction",
          id: "c",
          parentId: "b",
          firstKeptEntryIndex: 1,
        }),
        "malformed line",
      ].join("\n"),
    );
    sdk.migrateSessionEntries(entries);
    const ids = new Map(entries.map((entry, i) => [entry.id, String(i)]));
    for (const entry of entries)
      for (const key of ["id", "parentId", "firstKeptEntryId"])
        if (typeof entry[key] === "string")
          entry[key] = ids.get(entry[key]) ?? entry[key];
    return entries;
  };
  for (const version of [1, 2, 3])
    assert.deepEqual(migrate(subset, version), migrate(original, version));
  assert.equal(subset.getAgentDir(), original.getAgentDir());
  const executable = join(pkg, "bin", "sess");
  await access(
    join(
      install,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "sess.cmd" : "sess",
    ),
  );
  const version = await run(process.execPath, [executable, "--version"]);
  assert.equal(version.stdout.trim(), info.version);
  assert.equal(version.stderr, "");
  const help = await run(process.execPath, [executable, "--help"]);
  assert.match(help.stdout, /config/);
  assert.equal(help.stderr, "");
  const skill = await run(process.execPath, [executable, "skill", "show"]);
  assert.equal(
    skill.stdout,
    await readFile(join(pkg, "skills/sess/SKILL.md"), "utf8"),
  );
  assert.equal(skill.stderr, "");
  const home = join(temporary, "home");
  const installedSkill = await execute(
    process.execPath,
    [executable, "--json", "skill", "install"],
    {
      cwd: temporary,
      env: { ...env, HOME: home, USERPROFILE: home },
    },
  );
  const installed = JSON.parse(installedSkill.stdout);
  assert.equal(installed.path, join(home, ".agents/skills/sess"));
  assert.equal(installed.changed, true);
  assert.equal(
    await readFile(join(installed.path, "SKILL.md"), "utf8"),
    skill.stdout,
  );
  await access(join(installed.path, "references/operations.md"));
  const dictSkill = await execute(
    process.execPath,
    [executable, "--json", "skill", "install", "sess-dict"],
    {
      cwd: temporary,
      env: { ...env, HOME: home, USERPROFILE: home },
    },
  );
  const installedDict = JSON.parse(dictSkill.stdout);
  assert.equal(installedDict.path, join(home, ".agents/skills/sess-dict"));
  assert.equal(
    await readFile(join(installedDict.path, "SKILL.md"), "utf8"),
    (await run(process.execPath, [executable, "skill", "show", "sess-dict"]))
      .stdout,
  );
  const data = join(temporary, "data"),
    histories = join(temporary, "histories");
  await mkdir(data);
  await mkdir(histories);
  const now = new Date().toISOString();
  await writeFile(
    join(data, "config.json"),
    JSON.stringify({ roots: { pi: histories }, embedding: { enabled: false } }),
  );
  await writeFile(
    join(histories, "fixture.jsonl"),
    [
      {
        type: "session",
        version: 3,
        id: "package-smoke",
        timestamp: now,
        cwd: temporary,
      },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: now,
        message: {
          role: "user",
          content: [{ type: "text", text: "package needle fixture" }],
        },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: now,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Installed package works." }],
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const cli = async (...args) =>
    JSON.parse(
      (
        await run(process.execPath, [
          "--disable-warning=ExperimentalWarning",
          executable,
          "--data-dir",
          data,
          "--json",
          ...args,
        ])
      ).stdout,
    );
  assert.deepEqual((await cli("dict")).entries, []);
  const { setDict } = await import(
    pathToFileURL(join(pkg, "dist/src/dict.js"))
  );
  await setDict(data, {
    name: "package-term",
    scope: "global",
    summary: "packaged glossary smoke entry",
    body: "search via sess search",
  });
  assert.equal(
    (await cli("dict", "get", "package-term")).entry.summary,
    "packaged glossary smoke entry",
  );
  assert.equal(
    (await cli("index", "--source", "pi", "--no-embed")).imported,
    1,
  );
  const found = await cli("search", "needle", "--all", "--lexical-only");
  assert.equal(found.results[0].sessionId, "pi:package-smoke");
  assert.match(
    (
      await cli(
        "read",
        "pi:package-smoke",
        "--message",
        "1",
        "--view",
        "raw",
        "--no-refresh",
      )
    ).raw.text,
    /package needle fixture/,
  );
  assert.equal((await cli("config", "embedding", "--status")).enabled, false);
  for (const [module, adapter] of [
    ["antigravity", "AntigravityAdapter"],
    ["dsh", "DshAdapter"],
  ]) {
    const exported = await import(
      pathToFileURL(join(pkg, `dist/src/adapters/${module}.js`))
    );
    const instance = new exported[adapter]();
    assert.equal(instance.source, module);
    await instance.close();
    assert.deepEqual(
      (await cli("list", "--all", "--source", module)).sessions,
      [],
    );
  }
  const { TuiClient } = await import(
    pathToFileURL(join(pkg, "dist/src/tui/client.js"))
  );
  const { config } = await import(
    pathToFileURL(join(pkg, "dist/src/config.js"))
  );
  const client = new TuiClient(config({ dataDir: data }));
  try {
    const info = await client.request({
      type: "info",
      session: "pi:package-smoke",
    });
    assert.equal(info.info.nativeId, "package-smoke");
  } finally {
    await client.close();
  }
  if (process.platform !== "win32") {
    const linked = await run(join(install, "node_modules", ".bin", "sess"), [
      "--version",
    ]);
    assert.equal(linked.stdout.trim(), info.version);
  }
  console.log(
    "Installed package functional checks passed, including navigation dictionary and both skills; running dependency audit.",
  );
  await run(
    process.execPath,
    [npm, "audit", "--omit=dev", "--audit-level=low"],
    install,
  );
  console.log(
    "Installed package passed: CLI link, version/help, skill show/install, Pi import, search/read, settings, worker and dependency audit.",
  );
}
