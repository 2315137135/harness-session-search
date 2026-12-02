import { appendFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import {
  TuiAltScreen,
  ProcessTerminal,
  HStack,
  VStack,
  ScrollView,
  Text,
  Input,
  Markdown,
  matchesKey,
  truncateToWidth,
} from "@earendil-works/pi-tui";

const log = (event, data = {}) =>
  appendFileSync(
    process.env.SESS_PROBE_LOG,
    JSON.stringify({ event, at: performance.now(), ...data }) + "\n",
  );
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("This validation prototype requires a TTY.");
  process.exit(2);
}
const terminal = new ProcessTerminal();
const tui = new TuiAltScreen(terminal, { mouse: true, copyOnSelect: false });
const clean = (value) => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, "");
const query = new Input({
  prompt: "搜索 > ",
  placeholder: "输入中文、emoji 或关键词",
});
query.capturesViewportInput = true;
const status = new Text("就绪", 0, 0);
const heading = new Text("sess TUI 验证 · 双栏", 0, 0);
const footer = {
  render: (width) => [
    truncateToWidth(
      "Tab 焦点  ↑↓ 列表  PgDn 滚动  Enter 详情  F6 子进程  F7 Pi  F8 Codex  F9 快照  Ctrl+C 退出",
      width,
    ),
  ],
  invalidate() {},
};
const theme = Object.fromEntries(
  [
    "heading",
    "link",
    "linkUrl",
    "code",
    "codeBlock",
    "codeBlockBorder",
    "quote",
    "quoteBorder",
    "hr",
    "listBullet",
    "bold",
    "italic",
    "strikethrough",
    "underline",
  ].map((key) => [key, (text) => text]),
);
const demo = Array.from({ length: 60 }, (_, i) => ({
  title: `会话 ${String(i + 1).padStart(2, "0")} · 中文检索 👩🏽‍💻 é`,
  session: `fixture:${i}`,
  cwd: "/tmp/sess probe 中文/目录",
  excerpt: Array.from(
    { length: 90 },
    (_, j) =>
      `### 消息 ${j + 1}\n中文预览第 ${j + 1} 行，emoji 👨‍👩‍👧‍👦，路径 /tmp/中文 空格，组合字符 é。\n\n\`\`\`ts\nconst selected = ${i + 1};\n\`\`\``,
  ).join("\n\n"),
  seq: 1,
}));
let items = demo,
  selected = 0,
  focus = 0,
  detail = false,
  suspended = false,
  exiting = false;
let latestId = 0,
  busy = false,
  pending,
  searchTimer,
  ready = false,
  worker;
let pasting = false;
let maxHeartbeatGap = 0,
  lastHeartbeat = performance.now();
const heartbeat = setInterval(() => {
  const now = performance.now();
  maxHeartbeatGap = Math.max(maxHeartbeatGap, now - lastHeartbeat);
  lastHeartbeat = now;
}, 10);
const listContent = {
  render(width) {
    return items.flatMap((item, i) => [
      truncateToWidth(
        `${i === selected ? "› " : "  "}${clean(item.title)}`,
        width,
      ),
      truncateToWidth(`  ${clean(item.session)} · ${clean(item.cwd)}`, width),
      "",
    ]);
  },
  invalidate() {},
};
const previewContent = new Markdown(demo[0].excerpt, 0, 0, theme);
const left = new ScrollView(listContent, {
  follow: "none",
  overscroll: "contain",
  scrollbar: "always",
});
const right = new ScrollView(previewContent, {
  follow: "none",
  overscroll: "contain",
  scrollbar: "always",
});
let narrow, layoutKey;
const noFocus = {
  capturesViewportInput: true,
  render: () => [],
  invalidate() {},
};

function layout(force = false) {
  const next = terminal.columns < 100;
  narrow = next;
  heading.setText(
    `sess TUI 验证 · ${narrow ? "单栏" : "双栏"} · 焦点 ${["搜索", "列表", "预览"][focus]}`,
  );
  const key = `${narrow}:${narrow && detail}:${terminal.columns}`;
  if (key === layoutKey) {
    if (force) tui.requestRender();
    return;
  }
  layoutKey = key;
  const body = narrow
    ? detail
      ? right
      : left
    : new HStack(
        [
          {
            component: left,
            basis: Math.floor((terminal.columns - 3) * 0.4),
            shrink: 0,
            minSize: 1,
          },
          { component: new Text("│", 0, 0), basis: 1, shrink: 0 },
          { component: right, basis: 0, grow: 1, minSize: 1 },
        ],
        { gap: 1 },
      );
  tui.setLayoutRoot(
    new VStack([
      { component: heading, basis: 1, shrink: 0 },
      { component: query, basis: 1, shrink: 0 },
      { component: body, basis: 0, grow: 1, minSize: 1 },
      { component: status, basis: 1, shrink: 0 },
      { component: footer, basis: 1, shrink: 0 },
    ]),
  );
  log("layout", {
    width: terminal.columns,
    height: terminal.rows,
    narrow,
    detail,
  });
}

function snapshot(reason) {
  log("snapshot", {
    reason,
    query: query.getValue(),
    selected,
    selectedSession: items[selected]?.session,
    focus,
    detail,
    narrow,
    left: left.scrollTop,
    right: right.scrollTop,
    maxHeartbeatGap,
    width: terminal.columns,
    height: terminal.rows,
    raw: process.stdin.isRaw,
  });
}

function setSelection(next, preservePreview = false) {
  selected = Math.max(0, Math.min(next, items.length - 1));
  previewContent.setText(items[selected]?.excerpt ?? "没有结果");
  if (!preservePreview) right.scrollToStart();
  const top = selected * 3;
  if (top < left.scrollTop) left.scrollTo(top);
  else if (top + 2 >= left.scrollTop + left.viewportHeight)
    left.scrollTo(top + 3 - left.viewportHeight);
  tui.requestRender();
}

function pump() {
  if (!ready || busy || !pending || exiting) return;
  busy = true;
  const request = pending;
  pending = undefined;
  log("search-start", { id: request.id, query: request.query });
  worker.postMessage(request);
}

function searchNow() {
  clearTimeout(searchTimer);
  const text = query.getValue().trim();
  pending = undefined;
  if (!text) {
    items = demo;
    setSelection(0);
    return;
  }
  pending = { type: "search", id: latestId, query: text };
  pump();
}

function startWorker() {
  ready = false;
  worker = new Worker(new URL("./worker.mjs", import.meta.url));
  worker.on("message", (response) => {
    if (response.type === "ready") {
      ready = true;
      log("worker-ready");
      pump();
      return;
    }
    if (response.type === "semantic-wait") {
      log("semantic-wait", { query: response.query, id: response.id });
      return;
    }
    if (response.type === "partial") {
      const stale = response.id !== latestId;
      log("keyword-result", {
        query: response.query,
        id: response.id,
        ms: response.ms,
        stale,
        count: response.hits.length,
      });
      if (!stale) {
        items = response.hits;
        setSelection(0);
        status.setText(
          `${items.length} 条关键词结果 · ${Math.round(response.ms)} ms · 语义检索中…`,
        );
        tui.requestRender();
      }
      return;
    }
    if (response.type !== "result") return;
    busy = false;
    const stale = response.id !== latestId;
    log("search-result", {
      id: response.id,
      query: response.query,
      ms: response.ms,
      stale,
      count: response.hits?.length,
      error: response.error,
      warnings: response.warnings,
    });
    if (!stale) {
      const selectedSession = items[selected]?.session;
      items = response.hits ?? [];
      const next = items.findIndex((item) => item.session === selectedSession);
      setSelection(Math.max(0, next), next >= 0);
      status.setText(
        response.error
          ? clean(response.error)
          : `${items.length} 条结果 · ${Math.round(response.ms)} ms`,
      );
      tui.requestRender();
    }
    pump();
  });
  worker.on("error", (error) => log("worker-error", { error: error.message }));
}

async function closeWorker() {
  if (!worker) return;
  // This prototype never indexes; termination abandons only pending read-only retrieval.
  const old = worker;
  worker = undefined;
  ready = false;
  busy = false;
  await old.terminate();
}

async function handoff(kind) {
  if (suspended || exiting) return;
  let fixture;
  if (kind !== "child" && kind !== "missing") {
    fixture = process.env.SESS_PROBE_HARNESSES
      ? JSON.parse(readFileSync(process.env.SESS_PROBE_HARNESSES, "utf8"))[kind]
      : undefined;
    if (!fixture) {
      status.setText(`未配置 ${kind} 隔离测试会话`);
      tui.requestRender();
      return;
    }
  }
  suspended = true;
  clearTimeout(searchTimer);
  pending = undefined;
  latestId++;
  snapshot("before-handoff");
  tui.stop({ preserveScreen: true });
  await closeWorker();
  const env = { ...process.env };
  for (const key of [
    "SESS_SESSION_ID",
    "CODEX_THREAD_ID",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
  ])
    delete env[key];
  let command = process.execPath;
  let args = [new URL("./child.mjs", import.meta.url).pathname];
  let cwd = process.env.SESS_PROBE_CHILD_CWD ?? process.cwd();
  if (fixture) {
    command = fixture.command;
    args = fixture.args;
    cwd = fixture.cwd;
    Object.assign(env, fixture.env ?? {});
  }
  if (kind === "missing") command = "/does-not-exist/sess-probe";
  const ignoreParentInterrupt = () => log("parent-sigint-during-child");
  process.on("SIGINT", ignoreParentInterrupt);
  log("handoff", {
    kind,
    raw: process.stdin.isRaw,
    cleanBindings: [
      "SESS_SESSION_ID",
      "CODEX_THREAD_ID",
      "PI_SESSION_ID",
      "PI_SESSION_FILE",
    ].every((key) => !env[key]),
  });
  try {
    await new Promise((resolve) => {
      const child = spawn(command, args, {
        cwd,
        env,
        stdio: "inherit",
        shell: false,
      });
      child.once("error", (error) => {
        log("child-error", { kind, error: error.message });
        resolve();
      });
      child.once("exit", (code, signal) => {
        log("child-exit", { kind, code, signal });
        resolve();
      });
    });
  } finally {
    process.off("SIGINT", ignoreParentInterrupt);
    startWorker();
    tui.start();
    tui.setFocus(focus === 0 ? query : noFocus);
    layout(true);
    status.setText("子进程已退出，已返回 sess");
    suspended = false;
    tui.requestRender();
    snapshot("after-handoff");
  }
}

async function quit() {
  if (exiting) return;
  exiting = true;
  clearTimeout(searchTimer);
  clearInterval(heartbeat);
  tui.stop({ preserveScreen: true });
  await closeWorker();
  snapshot("quit");
  process.stdin.pause();
}

tui.addInputListener((data) => {
  if (matchesKey(data, "ctrl+c")) {
    void quit();
    return { consume: true };
  }
  if (matchesKey(data, "f6")) {
    void handoff("child");
    return { consume: true };
  }
  if (matchesKey(data, "f7")) {
    void handoff("pi");
    return { consume: true };
  }
  if (matchesKey(data, "f8")) {
    void handoff("codex");
    return { consume: true };
  }
  if (matchesKey(data, "f10")) {
    void handoff("missing");
    return { consume: true };
  }
  if (matchesKey(data, "f9")) {
    snapshot("key");
    return { consume: true };
  }
  if (matchesKey(data, "tab")) {
    focus = (focus + 1) % 3;
    if (narrow && focus !== 0) detail = focus === 2;
    tui.setFocus(focus === 0 ? query : noFocus);
    layout(true);
    tui.requestRender();
    return { consume: true };
  }
  if (matchesKey(data, "escape")) {
    detail = false;
    focus = 0;
    tui.setFocus(query);
    layout(true);
    tui.requestRender();
    return { consume: true };
  }
  if (matchesKey(data, "up") || matchesKey(data, "down")) {
    if (focus === 2) right.scrollBy(matchesKey(data, "up") ? -1 : 1);
    else setSelection(selected + (matchesKey(data, "up") ? -1 : 1));
    tui.requestRender();
    return { consume: true };
  }
  if (matchesKey(data, "pageDown") || matchesKey(data, "pageUp")) {
    const view = focus === 2 ? right : left;
    view.scrollBy(
      (matchesKey(data, "pageUp") ? -1 : 1) *
        Math.max(1, view.viewportHeight - 1),
    );
    tui.requestRender();
    return { consume: true };
  }
  if (matchesKey(data, "enter")) {
    if (focus === 0) searchNow();
    else {
      detail = true;
      focus = 2;
      layout(true);
      tui.requestRender();
    }
    return { consume: true };
  }
  if (focus === 0) {
    const before = query.getValue();
    if (data.includes("\x1b[200~")) pasting = true;
    query.handleInput(pasting ? data.replace(/\r\n|\r|\n/g, " ") : data);
    if (data.includes("\x1b[201~")) pasting = false;
    if (before !== query.getValue()) {
      latestId++;
      pending = undefined;
      if (busy && process.env.SESS_PROBE_STAGED === "1")
        worker.postMessage({ type: "cancel" });
      status.setText("等待搜索…");
      clearTimeout(searchTimer);
      searchTimer = setTimeout(searchNow, 150);
      log("input", { query: query.getValue(), id: latestId });
    }
    tui.requestRender();
    return { consume: true };
  }
  return { consume: true };
});
process.stdout.on("resize", () => {
  layout();
  log("layout", {
    width: terminal.columns,
    height: terminal.rows,
    narrow,
    detail,
  });
  tui.requestRender();
});
process.on("SIGTERM", () => {
  void quit();
});
startWorker();
layout(true);
tui.start();
tui.setFocus(query);
log("started");
