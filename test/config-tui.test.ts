import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { config } from "../src/config.js";
import { ConfigView } from "../src/tui/config.js";
import { safe } from "../src/tui/view.js";

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sess-config-tui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let exits = 0;
  const view = new ConfigView(
    config({ dataDir: dir }),
    () => {},
    () => {
      exits++;
    },
    () => 24,
  );
  t.after(() => view.close());
  const screen = (width = 90) => view.render(width).map(safe).join("\n");
  const edit = (index: number, value: string) => {
    view.selected = index;
    view.handleInput("\r");
    view.handleInput("\x01");
    view.handleInput("\x0b");
    view.handleInput(value);
    view.handleInput("\r");
  };
  const click = (label: string) => {
    if (label === "保存") label = "保存 [s]";
    const lines = view.render(90).map(safe);
    const y = lines.findIndex((line) => line.includes(label));
    assert.ok(y >= 0, label);
    const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label))) + 1;
    view.handleMouse?.({
      type: "click",
      button: "left",
      x,
      y,
      screenX: x,
      screenY: y,
      width: 90,
      height: 24,
      shift: false,
      alt: false,
      ctrl: false,
    });
  };
  return { dir, view, screen, edit, click, exits: () => exits };
}

test("settings open immediately, keep drafts separate, and never render plaintext keys", async (t) => {
  const { dir, view, screen, edit, click, exits } = fixture(t);
  assert.match(screen(), /sess · 设置[\s\S]*嵌入 Embedding · 已关闭/);
  click("嵌入 Embedding");
  assert.equal(view.page, "embedding");
  assert.match(screen(), /API 地址[\s\S]*测试连接 \[t\]/);
  assert.equal(view.draft.provider, "openai");
  edit(2, "https://example.test/v1");
  edit(3, "fixture-model");
  view.selected = 4;
  view.handleInput("\r");
  view.handleInput("private-settings-key");
  assert.doesNotMatch(screen(), /private-settings-key/);
  assert.match(screen(), /••••/);
  view.handleInput("\r");
  assert.equal(view.draft.apiKey, "private-settings-key");
  assert.doesNotMatch(screen(), /private-settings-key/);
  edit(5, "SESS_CONFIG_KEY");
  view.handleInput("\x1b");
  view.handleInput("\x1b");
  assert.equal(exits(), 1);
  assert.throws(() => readFileSync(join(dir, "config.json")), /ENOENT/);

  view.page = "embedding";
  view.selected = 3;
  view.handleInput("\r");
  view.handleInput("should-discard");
  view.handleInput("\x1b");
  assert.equal(view.draft.model, "fixture-model");
  view.handleInput("\x1b[A");
  assert.equal(view.selected, 2);
  assert.match(screen(36), /API 地址/);
  await view.apply(true);
  assert.equal(config({ dataDir: dir }).embedding.enabled, false);
  assert.match(view.message, /已关闭/);
});

test("TUI tests without saving, validates before save, and can disable an unavailable service", async (t) => {
  const { dir, view, screen, edit, click } = fixture(t);
  let broken = false;
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    if (broken) {
      res.writeHead(503);
      res.end();
      return;
    }
    const data = JSON.parse(body);
    assert.equal(data.model, "fixture-model");
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        data: data.input.map((_: string, index: number) => ({
          index,
          embedding: [1, 0],
        })),
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  view.handleInput("\r");
  edit(2, `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`);
  edit(3, "fixture-model");
  await view.apply(false);
  assert.match(view.message, /连接成功 · 2 维/);
  assert.throws(() => readFileSync(join(dir, "config.json")), /ENOENT/);
  view.selected = 0;
  view.handleInput("\r");
  click("保存");
  while (view.busy) await new Promise((resolve) => setImmediate(resolve));
  const saved = readFileSync(join(dir, "config.json"), "utf8");
  assert.equal(JSON.parse(saved).embedding.enabled, true);
  assert.equal(calls, 4);
  assert.match(screen(), /已保存/);
  broken = true;
  edit(3, "fixture-model");
  await view.apply(true);
  assert.match(view.message, /未保存/);
  assert.equal(readFileSync(join(dir, "config.json"), "utf8"), saved);
  view.selected = 0;
  view.handleInput("\r");
  const before = calls;
  await view.apply(true);
  assert.equal(calls, before);
  assert.equal(config({ dataDir: dir }).embedding.enabled, false);
});

test("TUI Escape and the clickable cancel action abort pending validation without changing config", async (t) => {
  const { dir, view, click } = fixture(t);
  let arrive!: () => void;
  const server = createServer((req) => {
    req.resume();
    arrive();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const original = JSON.stringify({ embedding: { enabled: false } });
  writeFileSync(join(dir, "config.json"), original);
  view.page = "embedding";
  Object.assign(view.draft, {
    enabled: true,
    provider: "openai",
    model: "fixture-model",
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
  });
  for (const mouse of [false, true]) {
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const operation = view.apply(true);
    await arrived;
    if (mouse) click("取消测试");
    else view.handleInput("\x1b");
    await operation;
    assert.equal(view.busy, false);
    assert.match(view.message, /已取消/);
    assert.equal(readFileSync(join(dir, "config.json"), "utf8"), original);
  }
});
