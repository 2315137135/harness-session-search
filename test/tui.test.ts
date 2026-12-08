import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../src/config.js";
import { SessionService } from "../src/service.js";
import { segmentTranscript } from "../src/segments.js";
import { TuiClient } from "../src/tui/client.js";
import { resumeEnvironment } from "../src/tui/platform.js";
import { safe, Timeline } from "../src/tui/view.js";
import type { Query, Response } from "../src/tui/protocol.js";
import type { Transcript } from "../src/types.js";

test("TUI worker reads recent/search/timeline/raw/metadata and closes without retaining database handles", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sess-tui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = config({ dataDir: dir });
  cfg.embedding.enabled = false;
  const file = join(dir, "中文 fixture.jsonl");
  writeFileSync(file, "fixture");
  const service = new SessionService(cfg);
  for (const [id, cwd, updatedAt] of [
    ["first", dir, 10],
    ["newest", dir, 30],
    ["other", "/other", 20],
  ] as const) {
    const tr: Transcript = {
      info: {
        source: "pi",
        nativeId: id,
        title: `中文 ${id}`,
        cwd,
        createdAt: 1,
        updatedAt,
        locator: file,
        stamp: "1",
      },
      messages: [
        {
          nativeId: "m1",
          seq: 1,
          role: "user",
          text: "独特关键词 needle\n" + "原文👩🏽‍💻\n".repeat(1000),
          ts: 1,
          active: true,
          injected: false,
          final: false,
          branch: "main",
          tools: [],
          locator: "m1",
        },
      ],
      capabilities: { toolCalls: false, toolResults: false, branches: false },
    };
    service.store.put(tr, segmentTranscript(tr), "");
  }
  await service.close();
  const client = new TuiClient(cfg);
  t.after(() => client.close());
  const received: Extract<Response, { type: "search" }>[] = [];
  let resolve!: () => void, reject!: (error: Error) => void;
  let ready = new Promise<void>((r, j) => {
    resolve = r;
    reject = j;
  });
  client.onError = (error) => reject(new Error(error));
  client.onSearch = (response) => {
    received.push(response);
    resolve();
  };
  const q: Query = { query: "", cwd: dir, scope: "cwd", ops: false };
  client.search(client.nextId(), q);
  await ready;
  assert.deepEqual(
    received[0].rows.map((row) => row.sessionId),
    ["pi:newest", "pi:first"],
  );
  ready = new Promise<void>((r, j) => {
    resolve = r;
    reject = j;
  });
  client.search(client.nextId(), { ...q, query: "needle" });
  await ready;
  assert.equal(received.at(-1)!.phase, "keyword");
  ready = new Promise<void>((r, j) => {
    resolve = r;
    reject = j;
  });
  client.search(client.nextId(), { ...q, scope: "all", query: "needle" });
  await ready;
  assert.equal(received.at(-1)!.phase, "keyword");
  const [timeline, raw, info] = await Promise.all([
    client.request({ type: "read", session: "pi:newest", from: 1 }),
    client.request({ type: "message", session: "pi:newest", message: 1 }),
    client.request({ type: "info", session: "pi:newest" }),
  ]);
  assert.ok(timeline.messages?.[0].text.includes("原文"));
  assert.ok(raw.raw!.text.length > timeline.messages![0].text.length);
  assert.equal(info.info!.resume!.argv[2], file);
  await client.close();
  const reopened = new SessionService(cfg);
  assert.equal(reopened.store.recent({ sources: ["codex"] }).length, 0);
  assert.equal(reopened.store.recent({}).length, 3);
  await reopened.close();
});

test("search cancellation aborts a pending embedding request without returning keyword fallback for the canceled query", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sess-tui-cancel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let arrive!: () => void, disconnect!: () => void;
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const disconnected = new Promise<void>((resolve) => {
    disconnect = resolve;
  });
  const server = createServer((request, response) => {
    request.resume();
    response.on("close", disconnect);
    arrive();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const cfg = config({ dataDir: dir });
  cfg.embedding.enabled = true;
  cfg.embedding.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const service = new SessionService(cfg);
  t.after(() => service.close());
  service.vectors.search = async (
    _query,
    _filter,
    _limit,
    _exact,
    _distinct,
    embedding,
  ) => {
    await embedding!();
    return [];
  };
  const controller = new AbortController();
  const result = service.search({
    query: "needle",
    scope: "all",
    signal: controller.signal,
  });
  const rejected = assert.rejects(
    result,
    (error) => (error as Error).name === "AbortError",
  );
  await arrived;
  controller.abort();
  await rejected;
  await disconnected;
  assert.deepEqual(
    (await service.search({ query: "needle", scope: "all", lexicalOnly: true }))
      .results,
    [],
  );
});

test("TUI strips terminal controls, retains readable Unicode and clears only inherited session identities", () => {
  assert.equal(
    safe("中文\x1b]52;c;secret\x07👩🏽‍💻\n\x1b[31mred\x1b[0m"),
    "中文👩🏽‍💻\nred",
  );
  const env = {
    PATH: "/bin",
    CODEX_HOME: "/custom",
    SESS_SESSION_ID: "old",
    CODEX_THREAD_ID: "old",
    PI_SESSION_ID: "old",
    PI_SESSION_FILE: "old",
  };
  assert.deepEqual(resumeEnvironment(env), {
    PATH: "/bin",
    CODEX_HOME: "/custom",
  });
  assert.equal(env.PI_SESSION_ID, "old");
  const timeline = new Timeline();
  timeline.placeholder("中文空状态");
  assert.ok(timeline.render(40).join("").includes("中文空状态"));
});

test("CLI without a TTY prints help; explicit tui reports the terminal requirement", async () => {
  const execute = promisify(execFile);
  const args = ["--import", "tsx", "src/cli.ts"];
  const help = await execute(process.execPath, args);
  assert.match(help.stdout, /Usage: sess/);
  await assert.rejects(execute(process.execPath, [...args, "tui"]), (error) => {
    assert.match((error as Error & { stderr: string }).stderr, /需要交互终端/);
    return true;
  });
});

test("TUI summary picks first/last user and last assistant while full dialogue retains long text and folded tools", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sess-tui-dialogue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = config({ dataDir: dir });
  cfg.embedding.enabled = false;
  const service = new SessionService(cfg);
  const tr: Transcript = {
    info: {
      source: "pi",
      nativeId: "dialogue",
      title: "dialogue",
      cwd: dir,
      createdAt: 1,
      updatedAt: 2,
      locator: join(dir, "missing.jsonl"),
      stamp: "1",
    },
    messages: [
      { role: "user", text: "开头需求" },
      { role: "assistant", text: "正文".repeat(25_000) + "完整回复末尾" },
      { role: "assistant", text: "", tools: ["bash"] },
      { role: "assistant", text: "", tools: ["read"] },
      { role: "user", text: "最后提问" },
      {
        role: "assistant",
        text:
          "最后回复\n\n" +
          "详细结论和验证结果\n\n".repeat(200) +
          "回复末尾标记",
      },
      { role: "user", text: "注入上下文".repeat(15_000), injected: true },
      { role: "assistant", text: "历史分支", active: false },
    ].map((m, i) => ({
      nativeId: `m${i + 1}`,
      seq: i + 1,
      ts: i + 1,
      role: m.role as "user" | "assistant",
      text: m.text,
      tools: m.tools ?? [],
      injected: m.injected ?? false,
      active: m.active ?? true,
      final: false,
      branch: "main",
      locator: `m${i + 1}`,
    })),
    capabilities: { toolCalls: false, toolResults: false, branches: true },
  };
  service.store.put(tr, segmentTranscript(tr), "");
  await service.close();
  const client = new TuiClient(cfg);
  t.after(() => client.close());
  const preview = await client.request({
    type: "preview",
    session: "pi:dialogue",
  });
  assert.deepEqual(
    preview.messages?.map((m) => [m.firstSeq, m.text]),
    [
      [1, "开头需求"],
      [5, "最后提问"],
      [6, tr.messages[5].text],
    ],
  );
  const summary = new Timeline();
  summary.compact = true;
  summary.set(preview.messages!);
  const previewLines = summary.render(80);
  assert.match(safe(previewLines.join("\n")), /回复末尾标记/);
  assert.equal(
    previewLines.filter((line) => safe(line).includes("⋯ 省略 3 条消息"))
      .length,
    1,
  );
  const separator = previewLines.find((line) =>
    safe(line).includes("⋯ 省略 3 条消息"),
  )!;
  assert.ok(!separator.includes("48;2;35;44;54"));
  const first = await client.request({
    type: "read",
    session: "pi:dialogue",
    from: 1,
    full: true,
  });
  assert.ok(first.nextCursor);
  assert.equal(first.messages?.at(-1)?.raw?.remainingChars, 10_010);
  const next = await client.request({
    type: "read",
    session: "pi:dialogue",
    from: 1,
    full: true,
    cursor: first.nextCursor,
  });
  assert.ok(next.messages?.every((m) => !m.injected));
  assert.equal(next.nextCursor, undefined);
  const continuation = new Timeline();
  continuation.set(next.messages!);
  continuation.render(80);
  assert.deepEqual(continuation.promptAt(0), { seq: 1, text: "开头需求" });
  const whole =
    first.messages!.find((m) => m.firstSeq === 2)!.text +
    next.messages!.find((m) => m.firstSeq === 2)!.text;
  assert.equal(whole, tr.messages[1].text);
  assert.equal(next.messages?.find((m) => m.kind === "tools")?.toolCount, 2);
  const timeline = new Timeline();
  timeline.set(first.messages!);
  timeline.set(next.messages!, "append");
  const rendered = safe(timeline.render(80).join("\n"));
  assert.equal(timeline.promptAt(timeline.lineFor(2))?.seq, 1);
  assert.equal(timeline.promptAt(timeline.lineFor(3))?.seq, 1);
  assert.equal(timeline.promptAt(timeline.lineFor(5))?.seq, 5);
  assert.equal(timeline.promptAt(timeline.lineFor(6))?.seq, 5);
  assert.equal((rendered.match(/#2  助手/g) ?? []).length, 1);
  assert.match(rendered, /完整回复末尾/);
  assert.doesNotMatch(rendered, /注入上下文|历史分支|─{5}/);
});
