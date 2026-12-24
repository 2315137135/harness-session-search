import { appendFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import * as pt from "@earendil-works/pi-tui";
import type { Config } from "../config.js";
import type { SessionMetadata } from "../service.js";
import { SOURCES as SESSION_SOURCES, type Source } from "../types.js";
import * as ui from "./chrome.js";
import { TuiClient } from "./client.js";
import { FilterBar } from "./filters.js";
import { copyCommand, runResumeChild } from "./platform.js";
import type { Query, SessionRow } from "./protocol.js";
import { runTui, type RunTuiContext } from "./screen.js";
import * as v from "./view.js";

const SOURCES: (Source | undefined)[] = [undefined, ...SESSION_SOURCES];
const TTY_ERR = "sess TUI 需要交互终端；脚本中请使用 sess search 或 sess --help";
type KeyName = Parameters<typeof pt.matchesKey>[1];
const ACTIONS = [
  ["search", "编辑搜索", "/", "/"],
  ["resume", "恢复选中会话", "r", "r", "f2"],
  ["copy", "复制完整恢复命令", "c", "c", "f3"],
  ["directory", "切换目录范围", "d", "d", "f4"],
  ["source", "切换会话来源", "s", "s"],
  ["agent", "切换具名代理", "a", "a"],
  ["refresh", "刷新索引快照", "F5", "", "f5"],
  ["info", "查看元信息与源文件", "m", "m"],
  ["quit", "退出 sess", "Ctrl+C", "", "ctrl+c"],
] as const;
type Action = (typeof ACTIONS)[number][0];
const BY_KEY = new Map<string, Action>(ACTIONS.map((a) => [a[2], a[0]]));
const BY_CHAR = new Map<string, Action>(ACTIONS.filter((a) => a[3]).map((a) => [a[3], a[0]]));
const FN_KEYS = ACTIONS.filter((a) => a[4] && a[4] !== "ctrl+c");
interface Host {
  client: TuiClient;
  suspended: boolean;
  child?: ChildProcess;
  terminateAfter: boolean;
  quit?: () => void;
}
const trace = (event: string, fields?: Record<string, unknown>) => {
  const f = process.env.SESS_TUI_TRACE;
  if (f) appendFileSync(f, `${JSON.stringify({ event, at: performance.now(), ...fields })}\n`);
};

function mountApp(
  cfg: Config,
  initial: string,
  host: Host,
  { terminal, tui, finish }: RunTuiContext,
) {
  const input = Object.assign(
    new pt.Input({
      prompt: " › ",
      placeholder: "关键词、项目名，或 -排除词",
      placeholderStyle: v.ink.muted,
    }),
    { capturesViewportInput: true },
  );
  input.setValue(initial);
  input.handleInput("\x05");
  const passive: pt.Component = { ...v.component(() => []), capturesViewportInput: true };
  const timeline = new v.Timeline();
  const right = new ui.ReadingView(timeline, ui.SCROLLBAR);

  let rows: SessionRow[] = [];
  let selected = 0;
  let mode: "list" | "search" = "list";
  let sourceIndex = 0;
  let agent: string | undefined;
  let scope: "cwd" | "all" = "all";
  let page: "preview" | "conversation" = "preview";
  let summary = "正在打开索引…";
  let stats = "";
  let message = summary;
  let busy = false;
  let tick = 0;
  let exiting = false;
  let actionBusy = false;
  let pasting = false;
  let queryId = 0;
  let appliedId = -1;
  let previewId = 0;
  let pageFrom = 1;
  let pageHasNext = false;
  let pageCursor: string | undefined;
  let previewSession = "";
  let previewLoading = false;
  let layoutKey = "";
  let previewCols = 0;
  let menuIndex = 0;
  let menuKind: "help" | "meta" | undefined;
  let overlay: pt.OverlayHandle | undefined;
  let metaView: pt.ScrollView | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let anim: ReturnType<typeof setInterval> | undefined;

  const isNarrow = () => terminal.columns < 100;
  const current = () => rows[selected];
  const render = () => {
    if (!exiting && !host.suspended) tui.requestRender();
  };
  right.onScroll = render;
  const setBusy = (next: boolean) => {
    busy = next;
    if (busy && !exiting && !host.suspended)
      anim ??= setInterval(() => {
        tick++;
        render();
      }, 120);
    else if (anim) {
      clearInterval(anim);
      anim = undefined;
    }
  };
  const clearTimers = () => {
    setBusy(false);
    clearTimeout(debounce);
    clearTimeout(noticeTimer);
    clearTimeout(previewTimer);
  };
  const onErr = (err: unknown) => setMessage((err as Error).message);
  const setMessage = (text: string, transient = false) => {
    clearTimeout(noticeTimer);
    message = v.oneLine(text);
    if (transient)
      noticeTimer = setTimeout(() => {
        message = summary;
        render();
      }, 4000);
    render();
  };
  const setMode = (next: "list" | "search") => {
    mode = next;
    tui.setFocus(mode === "search" ? input : passive);
    layout();
    render();
  };
  const leaveSearch = () => {
    if (mode === "search") setMode("list");
  };
  const list = v.component((w) => {
    if (rows.length) return rows.flatMap((r, i) => v.rowLines(r, i === selected, w));
    const tip = scope === "cwd" ? "   d 切换到全部目录" : "   试试更短的关键词";
    return ["", "   没有找到会话", "", tip, "   首次使用：sess index"].map((l) =>
      l ? v.ink.muted(pt.truncateToWidth(l, w)) : "",
    );
  });
  list.handleMouse = ui.onLeftClick((e) => {
    const i = Math.floor(e.y / 2);
    if (i >= rows.length) return;
    choose(i);
    leaveSearch();
    if (e.clickCount === 2) void setPage("conversation");
  });
  const left = new pt.ScrollView(list, ui.SCROLLBAR);
  const filterValues = (): number[] => [
    scope === "cwd" ? 1 : 0,
    sourceIndex,
    agent ? filters.agents.indexOf(agent) + 1 : 0,
  ];
  const filters = new FilterBar(
    filterValues,
    (g, val) => {
      if (filterValues()[g] === val) return;
      if (g === 0) scope = val ? "cwd" : "all";
      else if (g === 1) sourceIndex = val;
      else agent = filters.agents[val - 1];
      search(true);
    },
    leaveSearch,
  );
  const onShortcut = (key: string, side: -1 | 1) => {
    if (key === "←→") return void flip(side).catch(onErr);
    if (key === "Esc")
      return menuKind ? closeMenu() : mode === "search" ? leaveSearch() : void setPage("preview");
    if (key === "Enter") {
      if (mode !== "search") return void setPage("conversation");
      search(true);
      return leaveSearch();
    }
    const a = BY_KEY.get(key);
    if (a) void perform(a);
  };
  const footer = ui.actionBar(
    (w) => ui.renderFooter(w, busy, tick, stats, message, summary),
    onShortcut,
  );
  const sessActs = (w: number) =>
    `${v.shortcut("r", "恢复")} ${v.shortcut("c", w < 50 ? "复制" : "复制恢复命令")}`;
  const wheelLog = (pane: string) =>
    trace("wheel", {
      pane,
      left: left.scrollTop,
      right: right.scrollTop,
      meta: metaView?.scrollTop ?? 0,
    });
  const bindWheel = (view: pt.ScrollView, pane: string) => {
    (view as pt.Component).handleMouse = (e) => {
      if (e.type !== "wheel") return undefined;
      const rest = view.scrollBy(e.wheelDelta ?? 0);
      if (rest && view === right && page === "conversation")
        void flip(Math.sign(rest)).catch(onErr);
      wheelLog(pane);
      return { handled: true, render: false };
    };
  };
  bindWheel(left, "list");
  bindWheel(right, "timeline");
  const frame = ui.makeFrame(() => terminal.rows, onShortcut);
  const searchDisplay = v.component((w) =>
    mode === "search"
      ? input.render(w)
      : [v.fit(` › ${input.getValue() || v.ink.muted("关键词、项目名，或 -排除词")}`, w)],
  );
  searchDisplay.handleMouse = (e) => {
    if (e.type === "press" || e.type === "click") setMode("search");
    return input.handleMouse(e);
  };
  const focusSearch = ui.onLeftClick(() => setMode("search"));
  const searchTitle = () =>
    `${v.ink.title("搜索")} ${v.shortcut("/", "")}${mode === "search" ? `  ${v.shortcut("Esc", "返回")} ${v.shortcut("Enter", "结果")}` : ""}`;
  const searchFrame = frame(searchDisplay, searchTitle, () => "");
  searchFrame.handleMouse = focusSearch;
  const compactSearch: pt.Component = new pt.HStack([
    ui.fixed(
      ui.actionBar(() => [`${v.shortcut(mode === "search" ? "Esc" : "/", "")} `], onShortcut),
      6,
    ),
    ui.flex(searchDisplay),
  ]);
  compactSearch.handleMouse = focusSearch;
  const listFrame = frame(
    left,
    () =>
      `${v.ink.green(rows.length ? String(selected + 1) : "0")}${v.ink.muted(`/${rows.length}`)}`,
    (w) => (isNarrow() ? sessActs(w) : ""),
    () => (isNarrow() ? "full" : "left"),
  );
  const recentPrompt = v.component((w) => {
    const u = timeline.promptAt(right.scrollTop);
    const txt = u ? v.oneLine(u.text).replace(/\s+/g, " ").trim() : "";
    const body = u
      ? ` ${v.ink.accent("↪")} ${v.ink.blue("最近提问")} ${v.ink.green(`#${u.seq}`)} ${v.ink.text(txt)}`
      : ` ${v.ink.muted(previewLoading ? "正在读取最近提问…" : "此处之前没有用户消息")}`;
    return [v.ink.userMessage(v.fit(body, w))];
  });
  recentPrompt.handleMouse = ui.onLeftClick(() => void jumpToUserPrompt().catch(onErr));
  const previewFrame = () =>
    frame(
      right,
      () => {
        const c = page === "conversation";
        return `${v.ink.title(c ? "正文" : "预览")} ${c ? v.shortcut("Esc", "预览") : v.shortcut("Enter", "正文")} ${v.shortcut("←→", "翻页")}`;
      },
      (w) => `${v.shortcut("m", "信息")} ${sessActs(w)}`,
      () => (isNarrow() ? "full" : "right"),
      page === "conversation" ? recentPrompt : undefined,
    );
  function layout(force = false) {
    const narrow = isNarrow();
    const detail = page === "conversation";
    const key = `${terminal.columns}:${terminal.rows}:${narrow && detail}:${page}`;
    if (!force && layoutKey === key) return;
    layoutKey = key;
    const compact = terminal.rows < 14;
    filters.compact = compact;
    const leftW = Math.max(1, Math.floor((terminal.columns - 1) * 0.4));
    const body = narrow
      ? detail
        ? previewFrame()
        : listFrame
      : new pt.HStack([ui.fixed(listFrame, leftW), ui.flex(previewFrame())]);
    const root: pt.Component = new pt.VStack([
      ui.fixed(compact ? compactSearch : searchFrame, compact ? 1 : 3),
      ui.fixed(filters, filters.height(terminal.columns)),
      ui.flex(body),
      ui.fixed(footer),
    ]);
    root.handleMouse = (e) => {
      if (e.type !== "wheel") return undefined;
      wheelLog("outside");
      return { handled: true, render: false };
    };
    tui.setLayoutRoot(root);
  }
  function ensureVisible() {
    if (!rows.length) return;
    const top = selected * 2;
    const h = Math.max(1, left.viewportHeight);
    if (top < left.scrollTop) left.scrollTo(top);
    else if (top + Math.min(2, h) > left.scrollTop + h) left.scrollTo(top + Math.min(2, h) - h);
  }
  const previewWidth = () =>
    Math.max(
      1,
      (isNarrow()
        ? terminal.columns
        : terminal.columns - Math.floor((terminal.columns - 1) * 0.4)) - 2,
    );
  const syncScroll = (seq: number, offset = 0, w = previewWidth()) => {
    timeline.render(right.getContentWidth(w));
    right.scrollTo(timeline.lineFor(seq) + offset);
  };
  function updateReadingLayout() {
    const over =
      (terminal.rows < 14 ? 1 : 3) +
      filters.height(terminal.columns) +
      3 +
      (page === "conversation" ? 1 : 0);
    right.updateLayout(
      timeline.render(right.getContentWidth(previewWidth())).length,
      Math.max(1, terminal.rows - over),
      render,
    );
  }
  async function loadPreview(
    row: SessionRow,
    from = 1,
    placement: "replace" | "append" | "prepend" = "replace",
  ) {
    clearTimeout(previewTimer);
    const id = ++previewId;
    const cursor = placement === "append" ? pageCursor : undefined;
    previewSession = row.sessionId;
    previewLoading = true;
    if (placement === "replace") {
      pageFrom = from;
      pageCursor = undefined;
      pageHasNext = false;
      timeline.compact = page === "preview";
      timeline.placeholder(page === "conversation" ? "正在读取完整对话…" : "正在读取预览…");
      right.scrollToStart();
    }
    render();
    try {
      const res = await host.client.request(
        page === "preview"
          ? { type: "preview", session: row.sessionId }
          : {
              type: "read",
              session: row.sessionId,
              from: placement === "prepend" ? from : pageFrom,
              cursor,
              full: true,
            },
      );
      if (id !== previewId || exiting || host.suspended) return;
      const anchor = placement !== "replace" ? timeline.anchor(right.scrollTop) : undefined;
      const msgs = res.messages ?? [];
      const prevLast = timeline.lastSeq;
      timeline.set(
        placement === "prepend" ? msgs.filter((m) => m.lastSeq < timeline.firstSeq) : msgs,
        placement,
      );
      if (placement !== "prepend") {
        pageCursor = res.nextCursor;
        pageHasNext = !!pageCursor;
      } else if (timeline.lastSeq < prevLast) {
        pageCursor = undefined;
        pageFrom = timeline.lastSeq + 1;
        pageHasNext = true;
      }
      updateReadingLayout();
      if (anchor) syncScroll(anchor.seq, anchor.offset);
      trace("reading", { first: timeline.firstSeq, last: timeline.lastSeq, more: pageHasNext });
    } catch (err) {
      if (id === previewId && !host.suspended && !exiting) {
        timeline.placeholder(`读取失败：${(err as Error).message}`);
        setMessage("读取失败，按 F5 刷新后重试");
      }
    } finally {
      if (id === previewId) previewLoading = false;
      render();
    }
  }
  async function loadConv(
    row: SessionRow,
    from: number,
    placement: "replace" | "append" | "prepend" = "replace",
  ) {
    const ver = previewId + 1;
    await loadPreview(row, from, placement);
    return previewId === ver && current()?.sessionId === row.sessionId && page === "conversation";
  }
  async function jumpToUserPrompt() {
    const row = current();
    const user = timeline.promptAt(right.scrollTop);
    if (!row || !user || page !== "conversation") return;
    leaveSearch();
    if (!(await loadConv(row, user.seq))) return;
    syncScroll(user.seq);
    trace("jump", { seq: user.seq, top: right.scrollTop });
    render();
  }
  async function flip(dir: number, lines?: number) {
    const row = current();
    if (!row || previewLoading) return;
    updateReadingLayout();
    const rest = right.scrollBy(dir * (lines ?? Math.max(1, right.viewportHeight - 2)));
    const canPage =
      page === "conversation" && ((rest > 0 && pageHasNext) || (rest < 0 && timeline.firstSeq > 1));
    if (rest && canPage) {
      const from = rest < 0 ? Math.max(1, timeline.firstSeq - 24) : pageFrom;
      if (
        !(await loadConv(
          { ...row, messageNumber: undefined },
          from,
          rest < 0 ? "prepend" : "append",
        ))
      )
        return;
      right.scrollBy(rest);
    }
    render();
    trace("page", { direction: dir, page, top: right.scrollTop, selected });
  }
  function resetPreview(empty: string, delayMs = 0) {
    clearTimeout(previewTimer);
    page = "preview";
    layout();
    const row = current();
    if (!row) {
      ++previewId;
      previewSession = "";
      return timeline.placeholder(empty);
    }
    if (delayMs <= 0) return void loadPreview(row);
    previewSession = "";
    previewTimer = setTimeout(() => {
      if (
        current()?.sessionId === row.sessionId &&
        page === "preview" &&
        !exiting &&
        !host.suspended
      )
        void loadPreview(row);
    }, delayMs);
  }
  function choose(next: number) {
    const prev = current()?.sessionId;
    selected = Math.max(0, Math.min(rows.length - 1, next));
    ensureVisible();
    if (current()?.sessionId !== prev || previewSession !== current()?.sessionId)
      resetPreview("选择一个会话，查看预览", 40);
    render();
  }
  function bindClient(client: TuiClient) {
    host.client = client;
    client.onAgents = (names) => {
      filters.agents = agent && !names.includes(agent) ? [agent, ...names] : names;
      render();
    };
    client.onSearch = (res) => {
      if (res.id !== queryId || host.suspended || exiting) return;
      const same = appliedId === res.id;
      const old = current();
      rows = res.rows;
      if (
        same &&
        old &&
        page === "conversation" &&
        !rows.some((r) => r.sessionId === old.sessionId)
      )
        rows = [old, ...rows];
      const idx = old ? rows.findIndex((r) => r.sessionId === old.sessionId) : -1;
      selected = same && idx >= 0 ? idx : 0;
      trace("results", { id: res.id, phase: res.phase, count: rows.length, ms: res.ms, selected });
      appliedId = res.id;
      ensureVisible();
      setBusy(res.phase === "keyword" && cfg.embedding.enabled);
      const kind =
        res.phase === "recent" ? "最近会话" : res.phase === "keyword" ? "关键词结果" : "搜索结果";
      stats = `${rows.length} 条${kind} · ${Math.round(res.ms)} ms`;
      summary = `${stats}${busy ? " · 正在补充语义结果…" : ""}${res.warnings?.length ? " · 语义不可用，已保留关键词结果" : ""}`;
      setMessage(summary);
      const empty =
        scope === "cwd" ? "当前目录没有结果，按 d 切换目录范围" : "没有结果，试试其他关键词";
      if (!current() || !same || previewSession !== current()!.sessionId) resetPreview(empty);
      render();
    };
    client.onError = (err, id) => {
      if (exiting || host.suspended || (id !== undefined && id !== queryId)) return;
      setBusy(false);
      setMessage(err);
    };
  }
  function search(immediate = false) {
    clearTimeout(debounce);
    host.client.cancel();
    queryId = host.client.nextId();
    trace("query", { id: queryId });
    setBusy(true);
    setMessage("等待搜索…");
    const q: Query = {
      query: input.getValue().trim(),
      cwd: process.cwd(),
      scope,
      agent,
      sources: SOURCES[sourceIndex] ? [SOURCES[sourceIndex]!] : undefined,
      ops: false,
    };
    const launch = () => host.client.search(queryId, q, immediate);
    if (immediate || !q.query) launch();
    else debounce = setTimeout(launch, 150);
  }
  function closeMenu() {
    overlay?.hide();
    overlay = menuKind = metaView = undefined;
    tui.setFocus(mode === "search" ? input : passive);
    render();
  }
  function showMenu() {
    closeMenu();
    menuKind = "help";
    menuIndex = 0;
    const menu = ui.helpOverlay(
      () => terminal.rows,
      ACTIONS,
      () => menuIndex,
      (a) => void perform(a),
      closeMenu,
    );
    overlay = tui.showOverlay(menu, { width: 62, maxHeight: "95%", margin: 0 });
    render();
  }
  async function getInfo(): Promise<SessionMetadata | undefined> {
    const row = current();
    if (!row) return void setMessage("先选择一个会话");
    return (await host.client.request({ type: "info", session: row.sessionId })).info;
  }
  async function showInfo() {
    const id = previewId;
    const info = await getInfo();
    if (!info || id !== previewId || exiting) return;
    closeMenu();
    leaveSearch();
    menuKind = "meta";
    const { modal, view } = ui.metaOverlay(() => terminal.rows, info, render, closeMenu);
    metaView = view;
    bindWheel(view, "meta");
    overlay = tui.showOverlay(modal, {
      width: Math.min(90, terminal.columns),
      maxHeight: "95%",
      margin: 0,
    });
    trace("meta", { session: info.sessionId });
    render();
  }
  async function setPage(next: "preview" | "conversation") {
    if (page === next || (next === "conversation" && !current())) return;
    if (next === "conversation") leaveSearch();
    page = next;
    layout();
    if (current()) await loadPreview(current()!);
  }
  async function handoff(info: SessionMetadata) {
    if (!info.resume)
      return setMessage(info.resumeUnavailableReason ?? "源会话不可用，请按 m 查看元信息");
    host.suspended = true;
    clearTimers();
    host.client.cancel();
    const reload = previewLoading;
    previewLoading = false;
    ++previewId;
    const noop = () => {};
    process.on("SIGINT", noop);
    try {
      await host.client.close();
      tui.stop({ preserveScreen: true });
      if (host.terminateAfter) return;
      message = await runResumeChild(info.resume, (c) => (host.child = c));
    } finally {
      host.child = undefined;
      process.off("SIGINT", noop);
      host.suspended = false;
      if (host.terminateAfter) quit();
      else if (!exiting) {
        bindClient(new TuiClient(cfg));
        tui.start();
        tui.setFocus(mode === "search" ? input : passive);
        layout(true);
        if (reload && current()) void loadPreview(current()!);
        render();
      }
    }
  }
  async function perform(action: Action) {
    closeMenu();
    if (actionBusy || exiting || host.suspended) return;
    if (action === "search") return setMode("search");
    if (action === "quit") return quit();
    const group = ["directory", "source", "agent"].indexOf(action);
    if (group >= 0) {
      leaveSearch();
      return filters.cycle(group);
    }
    actionBusy = true;
    try {
      if (action === "refresh") {
        await host.client.close();
        bindClient(new TuiClient(cfg));
        previewSession = "";
        appliedId = -1;
        search(true);
      } else if (action === "info") await showInfo();
      else {
        const target = current()?.sessionId;
        setMessage(action === "resume" ? "正在检查恢复信息…" : "正在复制恢复命令…");
        const info = await getInfo();
        if (!info || exiting) return;
        if (current()?.sessionId !== target)
          return setMessage("选择已改变，请在目标会话上再次执行操作");
        if (!info.resume)
          return setMessage(info.resumeUnavailableReason ?? "来源不可用，按 m 查看源文件信息");
        if (action === "resume") await handoff(info);
        else {
          const route = await copyCommand(info.resume.command);
          setMessage(
            route === "local" ? "已复制完整恢复命令" : "已发送终端剪贴板请求；是否接收由终端决定",
            true,
          );
        }
      }
    } catch (err) {
      onErr(err);
    } finally {
      actionBusy = false;
      render();
    }
  }
  function quit() {
    if (exiting) return;
    exiting = true;
    ++previewId;
    clearTimers();
    closeMenu();
    finish();
  }
  host.quit = quit;
  function resized() {
    trace("resize", { columns: terminal.columns, rows: terminal.rows });
    const anchor = timeline.anchor(right.scrollTop);
    const old = previewCols;
    layout();
    previewCols = previewWidth();
    if (anchor && old !== previewCols) syncScroll(anchor.seq, anchor.offset, previewCols);
    render();
    setTimeout(() => {
      ensureVisible();
      render();
    }, 30);
  }
  function handleKey(data: string) {
    if (host.suspended || exiting) return;
    const k = (n: KeyName) => pt.matchesKey(data, n);
    // Bracketed paste is text even if it contains shortcut-like bytes.
    if (data.includes("\x1b[200~")) pasting = true;
    if (pasting) {
      if (!menuKind && mode === "search") {
        const before = input.getValue();
        input.handleInput(data.replace(/\r\n|\r|\n/g, " "));
        if (before !== input.getValue()) search();
      }
      if (data.includes("\x1b[201~")) pasting = false;
      return render();
    }
    if (k("ctrl+c")) return quit();
    if (menuKind === "meta") {
      if (k("escape") || data === "m") closeMenu();
      else if (metaView) ui.handleScrollKey(data, metaView);
      return render();
    }
    if (menuKind) {
      if (k("escape") || k("f1") || k("ctrl+p")) closeMenu();
      else if (k("up") || k("down")) {
        menuIndex = (menuIndex + (k("up") ? -1 : 1) + ACTIONS.length) % ACTIONS.length;
        render();
      } else if (k("enter")) void perform(ACTIONS[menuIndex][0]);
      return;
    }
    if (k("f1") || k("ctrl+p")) return showMenu();
    for (const a of FN_KEYS) if (k(a[4] as KeyName)) return void perform(a[0]);
    if (k("tab") || k("shift+tab")) return;
    if (k("escape")) return mode === "search" ? leaveSearch() : void setPage("preview");
    if (mode === "search") {
      if (k("enter")) {
        search(true);
        setMode("list");
      } else {
        const before = input.getValue();
        input.handleInput(data);
        if (input.getValue() !== before) search();
        render();
      }
      return;
    }
    const charAct = BY_CHAR.get(data);
    if (charAct) return void perform(charAct);
    const line = (d: -1 | 1) =>
      page === "conversation" ? void flip(d, 1).catch(onErr) : choose(selected + d);
    const scrolled = ui.handleScrollKey(
      data,
      {
        line,
        page: (d) => void flip(d).catch(onErr),
        start: () => right.scrollToStart(),
        end: () => right.scrollToEnd(),
      },
      true,
    );
    if (!scrolled && k("enter")) return void setPage("conversation").catch(onErr);
    render();
  }
  tui.addInputListener((data) => {
    handleKey(data);
    return { consume: true };
  });
  timeline.handleMouse = (e) => {
    if (e.type === "press") leaveSearch();
    return undefined;
  };
  process.stdout.on("resize", resized);
  bindClient(host.client);
  layout(true);
  previewCols = previewWidth();
  tui.start();
  trace("started", { pid: process.pid });
  tui.setFocus(passive);
  search(true);
  return async () => {
    exiting = true;
    ++previewId;
    clearTimers();
    process.stdout.off("resize", resized);
    await host.client.close();
  };
}

export async function openTui(cfg: Config, initial = "", _all?: boolean): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(TTY_ERR);
  // Start the worker thread immediately so index opening overlaps TUI setup.
  const host: Host = { client: new TuiClient(cfg), suspended: false, terminateAfter: false };
  const onSigint = () => {
    if (!host.suspended) host.quit?.();
  };
  const onSigterm = () => {
    if (!host.suspended) return host.quit?.();
    host.terminateAfter = true;
    host.child?.kill("SIGTERM");
  };
  try {
    await runTui({ ttyError: TTY_ERR, preserveScreen: true, onSigint, onSigterm }, (ctx) =>
      mountApp(cfg, initial, host, ctx),
    );
  } finally {
    await host.client.close();
  }
}
