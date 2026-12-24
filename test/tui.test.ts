import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { SessionService } from "../src/service.js";
import { TuiClient } from "../src/tui/client.js";
import { resumeEnvironment } from "../src/tui/platform.js";
import type { Query, Response } from "../src/tui/protocol.js";
import { safe, Timeline } from "../src/tui/view.js";
import {
  execCliSpawn,
  makeMessage,
  makeTranscript,
  putTranscript,
  startMockEmbedServer,
  useService,
} from "./helpers.js";

test("TUI worker reads recent/search/timeline/raw/metadata and closes without retaining database handles", async (t) => {
  const { dir, service, cfg } = useService(t, { prefix: "sess-tui-" });
  const file = join(dir, "中文 fixture.jsonl");
  writeFileSync(file, "fixture");
  for (const [id, cwd, updatedAt] of [["first", dir, 10], ["newest", dir, 30], ["other", "/other", 20]] as const) {
    putTranscript(
      service,
      makeTranscript(
        id,
        [makeMessage(1, `独特关键词 needle\n${"原文👩🏽‍💻\n".repeat(1000)}`, { role: "user", ts: 1 })],
        { title: `中文 ${id}`, cwd, createdAt: 1, updatedAt, locator: file, stamp: "1" },
        { capabilities: { toolCalls: false, toolResults: false, branches: false } },
      ),
    );
  }
  await service.close();

  const client = new TuiClient(cfg);
  t.after(() => client.close());
  const received: Extract<Response, { type: "search" }>[] = [];
  const nextSearch = (q: Query) =>
    new Promise<Extract<Response, { type: "search" }>>((resolve, reject) => {
      client.onError = (error) => reject(new Error(error));
      client.onSearch = (response) => {
        received.push(response);
        resolve(response);
      };
      client.search(client.nextId(), q);
    });

  const q: Query = { query: "", cwd: dir, scope: "cwd", ops: false };
  assert.deepEqual((await nextSearch(q)).rows.map((r) => r.sessionId), ["pi:newest", "pi:first"]);
  assert.equal((await nextSearch({ ...q, query: "needle" })).phase, "keyword");
  assert.equal((await nextSearch({ ...q, scope: "all", query: "needle" })).phase, "keyword");

  const [timeline, raw, info] = await Promise.all([
    client.request({ type: "read", session: "pi:newest", from: 1 }),
    client.request({ type: "message", session: "pi:newest", message: 1 }),
    client.request({ type: "info", session: "pi:newest" }),
  ]);
  assert.ok(timeline.messages?.[0]?.text.includes("原文"));
  assert.ok(raw.raw!.text.length > timeline.messages![0]!.text.length);
  assert.equal(info.info!.resume!.argv[2], file);
  await client.close();

  const reopened = new SessionService(cfg);
  assert.equal(reopened.store.recent({ sources: ["codex"] }).length, 0);
  assert.equal(reopened.store.recent({}).length, 3);
  await reopened.close();
});

test("search cancellation aborts a pending embedding request without returning keyword fallback for the canceled query", async (t) => {
  const arrived = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const server = await startMockEmbedServer(t, (request, response) => {
    request.resume();
    response.on("close", () => disconnected.resolve());
    arrived.resolve();
  });
  const { service } = useService(t, { prefix: "sess-tui-cancel-", embedding: { enabled: true, baseUrl: server.url } });
  service.vectors.search = async (_query, _filter, _limit, _exact, _distinct, embedding) => {
    await embedding!();
    return [];
  };
  const controller = new AbortController();
  const result = service.search({ query: "needle", scope: "all", signal: controller.signal });
  const rejected = assert.rejects(result, (error) => (error as Error).name === "AbortError");
  await arrived.promise;
  controller.abort();
  await rejected;
  await disconnected.promise;
  assert.deepEqual((await service.search({ query: "needle", scope: "all", lexicalOnly: true })).results, []);
});

test("TUI strips terminal controls, retains readable Unicode and clears only inherited session identities", () => {
  assert.equal(safe("中文\x1b]52;c;secret\x07👩🏽‍💻\n\x1b[31mred\x1b[0m"), "中文👩🏽‍💻\nred");
  const env = { PATH: "/bin", CODEX_HOME: "/custom", SESS_SESSION_ID: "old", CODEX_THREAD_ID: "old", PI_SESSION_ID: "old", PI_SESSION_FILE: "old" };
  assert.deepEqual(resumeEnvironment(env), { PATH: "/bin", CODEX_HOME: "/custom" });
  assert.equal(env.PI_SESSION_ID, "old");
  const timeline = new Timeline();
  timeline.placeholder("中文空状态");
  assert.ok(timeline.render(40).join("").includes("中文空状态"));
});

test("CLI without a TTY prints help; explicit tui reports the terminal requirement", async () => {
  assert.match((await execCliSpawn([])).stdout, /Usage: sess/);
  await assert.rejects(execCliSpawn(["tui"]), (error: any) => {
    assert.match(error.stderr, /需要交互终端/);
    return true;
  });
});

test("TUI summary picks first/last user and last assistant while full dialogue retains long text and folded tools", async (t) => {
  const { dir, service, cfg } = useService(t, { prefix: "sess-tui-dialogue-" });
  const tr = makeTranscript(
    "dialogue",
    [
      makeMessage(1, "开头需求", { role: "user", ts: 1 }),
      makeMessage(2, `${"正文".repeat(25_000)}完整回复末尾`, { ts: 2, final: false }),
      makeMessage(3, "", { ts: 3, tools: ["bash"], final: false }),
      makeMessage(4, "", { ts: 4, tools: ["read"], final: false }),
      makeMessage(5, "最后提问", { role: "user", ts: 5 }),
      makeMessage(6, `最后回复\n\n${"详细结论和验证结果\n\n".repeat(200)}回复末尾标记`, { ts: 6, final: false }),
      makeMessage(7, "注入上下文".repeat(15_000), { role: "user", ts: 7, injected: true }),
      makeMessage(8, "历史分支", { ts: 8, active: false, final: false }),
    ],
    { cwd: dir, createdAt: 1, updatedAt: 2, locator: join(dir, "missing.jsonl"), stamp: "1" },
    { capabilities: { toolCalls: false, toolResults: false, branches: true } },
  );
  putTranscript(service, tr);
  await service.close();

  const client = new TuiClient(cfg);
  t.after(() => client.close());
  const preview = await client.request({ type: "preview", session: "pi:dialogue" });
  assert.deepEqual(
    preview.messages?.map((m) => [m.firstSeq, m.text]),
    [[1, "开头需求"], [5, "最后提问"], [6, tr.messages[5]!.text]],
  );
  const summary = new Timeline();
  summary.compact = true;
  summary.set(preview.messages!);
  const previewLines = summary.render(80);
  assert.match(safe(previewLines.join("\n")), /回复末尾标记/);
  const separators = previewLines.filter((line) => safe(line).includes("⋯ 省略 3 条消息"));
  assert.equal(separators.length, 1);
  assert.ok(!separators[0]!.includes("48;2;35;44;54"));

  const first = await client.request({ type: "read", session: "pi:dialogue", from: 1, full: true });
  assert.ok(first.nextCursor);
  assert.equal(first.messages?.at(-1)?.raw?.remainingChars, 10_010);
  const next = await client.request({ type: "read", session: "pi:dialogue", from: 1, full: true, cursor: first.nextCursor });
  assert.ok(next.messages?.every((m) => !m.injected));
  assert.equal(next.nextCursor, undefined);

  const continuation = new Timeline();
  continuation.set(next.messages!);
  continuation.render(80);
  assert.deepEqual(continuation.promptAt(0), { seq: 1, text: "开头需求" });
  const whole = first.messages!.find((m) => m.firstSeq === 2)!.text + next.messages!.find((m) => m.firstSeq === 2)!.text;
  assert.equal(whole, tr.messages[1]!.text);
  assert.equal(next.messages?.find((m) => m.kind === "tools")?.toolCount, 2);

  const timeline = new Timeline();
  timeline.set(first.messages!);
  timeline.set(next.messages!, "append");
  const rendered = safe(timeline.render(80).join("\n"));
  assert.equal(timeline.promptAt(timeline.lineFor(2))?.seq, 1);
  assert.equal(timeline.promptAt(timeline.lineFor(3))?.seq, 1);
  assert.equal(timeline.promptAt(timeline.lineFor(5))?.seq, 5);
  assert.equal(timeline.promptAt(timeline.lineFor(6))?.seq, 5);
  assert.equal((rendered.match(/#2 {2}助手/g) ?? []).length, 1);
  assert.match(rendered, /完整回复末尾/);
  assert.doesNotMatch(rendered, /注入上下文|历史分支|─{5}/);
});
