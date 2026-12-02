import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import spawn from "cross-spawn";

test(
  "Windows npm Codex shim supports indexing, searching and resuming",
  {
    skip: process.platform !== "win32",
    timeout: 30_000,
  },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), "sess windows 中文 "));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const bin = join(temp, "npm bin");
    const fixture = join(temp, "codex fixture");
    await mkdir(fixture);
    const project = join(temp, "project & 中文");
    await mkdir(project);
    const script = join(fixture, "codex.mjs");
    const thread = {
      id: "windows-codex-fixture",
      preview: "Windows history",
      cwd: project,
      createdAt: 1,
      updatedAt: 2,
    };
    await writeFile(
      script,
      `#!/usr/bin/env node
    import {createInterface} from 'node:readline';
    if (process.argv[2] === 'resume') {
      process.stdout.write(JSON.stringify(process.argv.slice(2)));
    } else {
      if (process.argv[2] !== 'app-server') process.exit(9);
      const send = (id, result) => process.stdout.write(JSON.stringify({id, result})+'\\n');
      createInterface({input:process.stdin}).on('line', line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') send(m.id, {});
        else if (m.method === 'initialized') return;
        else if (m.method === 'thread/list') send(m.id, {data:m.params.archived?[]:[${JSON.stringify(thread)}], nextCursor:null});
        else if (m.method === 'thread/read') send(m.id, {thread:${JSON.stringify(thread)}});
        else if (m.method === 'thread/turns/list') send(m.id, {data:[], nextCursor:null});
        else if (m.method === 'thread/items/list') send(m.id, {data:[
          {turnId:'t1', item:{id:'u1', type:'userMessage', content:[{type:'text', text:'windows needle'}]}},
          {turnId:'t1', item:{id:'a1', type:'agentMessage', text:'History imported.'}}
        ], nextCursor:null});
        else process.exit(10);
      });
    }
  `,
    );
    await writeFile(
      join(fixture, "package.json"),
      JSON.stringify({
        name: "sess-codex-fixture",
        version: "0.0.0",
        bin: { codex: "codex.mjs" },
      }),
    );
    const execute = promisify(execFile);
    assert.ok(process.env.npm_execpath, "Run this test through npm or npx");
    const npm = join(dirname(process.env.npm_execpath), "npm-cli.js");
    await execute(
      process.execPath,
      [
        npm,
        "install",
        "--global",
        "--prefix",
        bin,
        "--install-links",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        fixture,
      ],
      { timeout: 10_000 },
    );
    const env = { ...process.env };
    const pathKey =
      Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
    env[pathKey] = `${bin};${env[pathKey] ?? ""}`;

    // Node's native spawn cannot execute npm .cmd entry points without a shell.
    await assert.rejects(
      async () =>
        promisify(execFile)(join(bin, "codex.cmd"), ["app-server"], { env }),
      { code: "EINVAL" },
    );
    const cli = async (...args: string[]) =>
      JSON.parse(
        (
          await execute(
            process.execPath,
            [
              "--import",
              "tsx",
              fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
              "--data-dir",
              join(project, "data"),
              "--json",
              ...args,
            ],
            { env, timeout: 15_000 },
          )
        ).stdout,
      );
    const indexed = await cli("index", "--source", "codex", "--no-embed");
    assert.deepEqual(indexed.errors, []);
    assert.equal(indexed.imported, 1);
    const found = await cli("search", "needle", "--all", "--lexical-only");
    assert.equal(found.results[0]?.sessionId, "codex:windows-codex-fixture");
    const argument = "session 中文 & literal %SESS_SHIM_TEST%";
    env.SESS_SHIM_TEST = "must-not-expand";
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn("codex", ["resume", argument], {
        env,
        cwd: project,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
      let text = "";
      child.stdout!.on("data", (chunk) => {
        text += chunk;
      });
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0 ? resolve(text) : reject(new Error(`exit ${code}`)),
      );
    });
    assert.deepEqual(JSON.parse(output), ["resume", argument]);
  },
);
