import { SOURCES as SESSION_SOURCES } from "../types.js";
import { appendFileSync } from "node:fs";
import spawn from "cross-spawn";
import {
  ProcessTerminal,
  Input,
  ScrollView,
  Markdown,
  HStack,
  VStack,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type OverlayHandle,
} from "@earendil-works/pi-tui";
import type { Config } from "../config.js";
import type { Source } from "../types.js";
import type { SessionMetadata } from "../service.js";
import { TuiClient } from "./client.js";
import { SessionTui } from "./screen.js";
import { FilterBar } from "./filters.js";
import type { Query, SessionRow } from "./protocol.js";
import { copyCommand, resumeEnvironment } from "./platform.js";
import {
  Timeline,
  component,
  fit,
  ink,
  markdownTheme,
  metadataText,
  oneLine,
  rowLines,
  safe,
  shortcut,
  paneEdge,
} from "./view.js";

const SOURCES: (Source | undefined)[] = [undefined, ...SESSION_SOURCES];
type Action =
  | "search"
  | "resume"
  | "copy"
  | "directory"
  | "source"
  | "agent"
  | "refresh"
  | "info"
  | "quit";
type Mode = "list" | "search";

class ReadingView extends ScrollView {
  onScroll?: () => void;
  override updateLayout(
    contentHeight: number,
    viewportHeight: number,
    requestRender: () => void,
  ) {
    // Scrolling also changes the pinned prompt outside the scroll view.
    super.updateLayout(
      contentHeight,
      viewportHeight,
      this.onScroll ?? requestRender,
    );
  }
}

export async function openTui(
  cfg: Config,
  initial = "",
  _all = true,
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      "sess TUI 需要交互终端；脚本中请使用 sess search 或 sess --help",
    );
  const terminal = new ProcessTerminal();
  const tui = new SessionTui(terminal, true, undefined, {
    mouse: true,
    copyOnSelect: false,
  });
  const input = Object.assign(
    new Input({
      prompt: " › ",
      placeholder: "关键词、项目名，或 -排除词",
      placeholderStyle: ink.muted,
    }),
    { capturesViewportInput: true },
  );
  input.setValue(initial);
  input.handleInput("\x05");
  input.capturesViewportInput = true;
  const passive: Component = {
    ...component(() => []),
    capturesViewportInput: true,
  };
  const timeline = new Timeline();
  const scrollbar = {
    follow: "none" as const,
    overscroll: "contain" as const,
    scrollbar: "auto" as const,
    scrollbarTrackStyle: ink.faint,
    scrollbarThumbStyle: ink.muted,
  };
  const right = new ReadingView(timeline, scrollbar);
  let client: TuiClient;
  let rows: SessionRow[] = [],
    selected = 0;
  let mode: Mode = "list";
  let narrow = terminal.columns < 100,
    sourceIndex = 0,
    agent: string | undefined,
    scope: "cwd" | "all" = "all";
  let page: "preview" | "conversation" = "preview";
  let summary = "正在打开索引…",
    resultStats = "";
  let message = summary,
    busy = true,
    tick = 0,
    exiting = false,
    suspended = false,
    actionBusy = false;
  let queryId = 0,
    appliedId = -1,
    previewId = 0,
    pageCursor: string | undefined,
    pageHasNext = false,
    pageFrom = 1,
    previewSession = "",
    previewLoading = false;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined,
    debounce: ReturnType<typeof setTimeout> | undefined;
  let layoutKey = "",
    overlay: OverlayHandle | undefined,
    menuKind: "help" | "meta" | undefined,
    menuIndex = 0;
  let pasting = false,
    currentPreviewWidth = 0;
  let activeChild: ReturnType<typeof spawn> | undefined,
    terminateAfterChild = false;
  let completed!: () => void;
  const done = new Promise<void>((resolve) => {
    completed = resolve;
  });
  const current = () => rows[selected];
  let metaView: ScrollView | undefined;
  const activeView = () => right;
  const render = () => {
    if (!exiting && !suspended) tui.requestRender();
  };
  right.onScroll = render;
  const trace = (event: string, fields: Record<string, unknown> = {}) => {
    if (process.env.SESS_TUI_TRACE)
      appendFileSync(
        process.env.SESS_TUI_TRACE,
        JSON.stringify({ event, at: performance.now(), ...fields }) + "\n",
      );
  };
  const query = (): Query => ({
    query: input.getValue().trim(),
    cwd: process.cwd(),
    scope,
    agent,
    sources: SOURCES[sourceIndex] ? [SOURCES[sourceIndex]!] : undefined,
    ops: false,
  });
  const setMessage = (text: string, transient = false) => {
    clearTimeout(noticeTimer);
    message = oneLine(text);
    if (transient)
      noticeTimer = setTimeout(() => {
        message = summary;
        render();
      }, 4000);
    render();
  };
  const setMode = (next: Mode) => {
    mode = next;
    tui.setFocus(mode === "search" ? input : passive);
    layout();
    render();
  };
  const leaveSearch = () => {
    if (mode === "search") setMode("list");
  };
  const list = component((width) => {
    if (!rows.length)
      return [
        "",
        ink.muted(truncateToWidth("   没有找到会话", width)),
        "",
        ink.muted(
          truncateToWidth(
            scope === "cwd" ? "   d 切换到全部目录" : "   试试更短的关键词",
            width,
          ),
        ),
        ink.muted(truncateToWidth("   首次使用：sess index", width)),
      ];
    return rows.flatMap((row, index) =>
      rowLines(row, index === selected, width),
    );
  });
  list.handleMouse = (event) => {
    if (event.button === "left" && event.type === "press")
      return { handled: true };
    if (event.button === "left" && event.type === "click") {
      const index = Math.floor(event.y / 2);
      if (index < rows.length) {
        choose(index);
        leaveSearch();
        if (event.clickCount === 2) void openConversation();
      }
      return { handled: true };
    }
    return undefined;
  };
  const left = new ScrollView(list, scrollbar);
  const filterValues = (): number[] => [
    scope === "cwd" ? 1 : 0,
    sourceIndex,
    agent ? filters.agents.indexOf(agent) + 1 : 0,
  ];
  const filters = new FilterBar(
    filterValues,
    (group, value) => {
      const previous = filterValues()[group];
      if (previous === value) return;
      if (group === 0) scope = value ? "cwd" : "all";
      else if (group === 1) sourceIndex = value;
      else agent = filters.agents[value - 1];
      search(true);
    },
    leaveSearch,
  );
  function actionLine(
    draw: (width: number) => readonly string[],
    paginate = (direction: number) => {
      void flip(direction).catch((error) => setMessage(error.message));
    },
  ): Component {
    let hits: { x: number; end: number; y: number; key: string }[] = [];
    return {
      invalidate() {},
      render(width) {
        const lines = draw(width);
        hits = [];
        lines.forEach((line, y) => {
          const text = safe(line);
          for (const match of text.matchAll(/(?:[^\s│╭╰─]+ )?\[([^\]]+)\]/g)) {
            hits.push({
              x: visibleWidth(text.slice(0, match.index)),
              end: visibleWidth(text.slice(0, match.index! + match[0].length)),
              y,
              key: match[1],
            });
          }
        });
        return lines;
      },
      handleMouse(event) {
        if (event.button !== "left") return undefined;
        if (event.type === "press") return { handled: true };
        if (event.type !== "click") return undefined;
        const hit = hits.find(
          (hit) => hit.y === event.y && event.x >= hit.x && event.x < hit.end,
        );
        if (!hit) return undefined;
        if (hit.key === "←→")
          paginate(event.x < (hit.x + hit.end) / 2 ? -1 : 1);
        else if (hit.key === "Esc") {
          if (menuKind) closeMenu();
          else if (mode === "search") leaveSearch();
          else void closeConversation();
        } else if (hit.key === "Enter") {
          if (mode === "search") {
            search(true);
            leaveSearch();
          } else void openConversation();
        } else {
          const action = (
            {
              "/": "search",
              r: "resume",
              c: "copy",
              m: "info",
              F5: "refresh",
              "Ctrl+C": "quit",
            } as Record<string, Action>
          )[hit.key];
          if (action) void perform(action);
        }
        return { handled: true };
      },
    };
  }
  const footer = actionLine((width) => {
    const controls = ` ${shortcut("F5", "刷新")}  ${shortcut("Ctrl+C", "退出")}`;
    const signal = busy ? ["◐", "◓", "◑", "◒"][tick % 4] : "●";
    const showControls = width >= 60;
    const stats =
      width < 60
        ? resultStats.replace(/ 条(?:最近会话|关键词结果|搜索结果)/, " 条")
        : resultStats;
    const text = truncateToWidth(
      `${signal} ${stats || message}`,
      Math.max(0, width - (showControls ? visibleWidth(controls) + 2 : 1)),
    );
    const notice =
      message === summary
        ? summary.slice(resultStats.length).replace(/^ · /, "")
        : message;
    const leftText = showControls
      ? truncateToWidth(
          controls + (notice && resultStats ? `  ${ink.muted(notice)}` : ""),
          Math.max(0, width - visibleWidth(text) - 2),
        )
      : "";
    return [
      leftText +
        " ".repeat(
          Math.max(0, width - visibleWidth(leftText) - visibleWidth(text) - 1),
        ) +
        (resultStats
          ? text
              .split(/(\d+)/)
              .map((part) =>
                /^\d+$/.test(part) ? ink.green(part) : ink.muted(part),
              )
              .join("")
          : ink.muted(text)) +
        " ",
    ];
  });
  const sessionActions = (width: number) =>
    `${shortcut("r", "恢复")} ${shortcut("c", width < 50 ? "复制" : "复制恢复命令")}`;
  function independentWheel(view: ScrollView, pane: string) {
    (view as Component).handleMouse = (event) => {
      if (event.type !== "wheel") return undefined;
      const rest = view.scrollBy(event.wheelDelta ?? 0);
      if (rest && view === right && page === "conversation")
        void flip(Math.sign(rest)).catch((error) => setMessage(error.message));
      trace("wheel", {
        pane,
        left: left.scrollTop,
        right: right.scrollTop,
        meta: metaView?.scrollTop ?? 0,
      });
      return { handled: true, render: false };
    };
  }
  independentWheel(left, "list");
  independentWheel(right, "timeline");
  function frame(
    view: Component,
    title: (width: number) => string,
    hint: (width: number) => string,
    edges: () => "full" | "left" | "right" = () => "full",
    pinned?: Component,
  ): Component {
    const edge = (width: number, label: string, bottom = false) =>
      paneEdge(
        width,
        label,
        bottom,
        edges() === "left"
          ? { right: "" }
          : edges() === "right"
            ? { left: bottom ? "┴" : "┬" }
            : {},
      );
    const side = () =>
      component(() =>
        Array.from({ length: terminal.rows }, () => ink.border("│")),
      );
    const contentRow = (content: Component) =>
      new HStack([
        { component: side(), basis: 1, shrink: 0 },
        { component: content, basis: 0, grow: 1, minSize: 1 },
        {
          component: side(),
          basis: 1,
          shrink: 0,
          visible: () => edges() !== "left",
        },
      ]);
    return new VStack([
      {
        component: actionLine((width) => [edge(width, title(width))]),
        basis: 1,
        shrink: 0,
      },
      ...(pinned
        ? [{ component: contentRow(pinned), basis: 1, shrink: 0 }]
        : []),
      {
        component: contentRow(view),
        basis: 0,
        grow: 1,
        minSize: 1,
      },
      {
        component: actionLine((width) => [edge(width, hint(width), true)]),
        basis: 1,
        shrink: 0,
      },
    ]);
  }
  const searchDisplay: Component = component((width) =>
    mode === "search"
      ? input.render(width)
      : [
          fit(
            ` › ${input.getValue() || ink.muted("关键词、项目名，或 -排除词")}`,
            width,
          ),
        ],
  );
  searchDisplay.handleMouse = (event) => {
    if (event.type === "press" || event.type === "click") setMode("search");
    return input.handleMouse(event);
  };
  const searchFrame = frame(
    searchDisplay,
    () =>
      `${ink.title("搜索")} ${shortcut("/", "")}${mode === "search" ? `  ${shortcut("Esc", "返回")} ${shortcut("Enter", "结果")}` : ""}`,
    () => "",
  );
  searchFrame.handleMouse = (event) => {
    if (event.button === "left" && event.type === "press")
      return { handled: true };
    if (event.button === "left" && event.type === "click") {
      setMode("search");
      return { handled: true };
    }
    return undefined;
  };
  const compactSearch: Component = new HStack([
    {
      component: actionLine(() => [
        shortcut(mode === "search" ? "Esc" : "/", "") + " ",
      ]),
      basis: 6,
      shrink: 0,
    },
    { component: searchDisplay, basis: 0, grow: 1, minSize: 1 },
  ]);
  compactSearch.handleMouse = searchFrame.handleMouse;
  const listFrame = frame(
    left,
    () =>
      `${ink.green(rows.length ? String(selected + 1) : "0")}${ink.muted("/" + rows.length)}`,
    (width) => (narrow ? sessionActions(width) : ""),
    () => (narrow ? "full" : "left"),
  );
  const recentPrompt = component((width) => {
    const user = timeline.promptAt(right.scrollTop);
    return [
      ink.userMessage(
        fit(
          user
            ? ` ${ink.accent("↪")} ${ink.blue("最近提问")} ${ink.green("#" + user.seq)} ${ink.text(oneLine(user.text).replace(/\s+/g, " ").trim())}`
            : ` ${ink.muted(previewLoading ? "正在读取最近提问…" : "此处之前没有用户消息")}`,
          width,
        ),
      ),
    ];
  });
  recentPrompt.handleMouse = (event) => {
    if (event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true };
    if (event.type === "click") {
      void jumpToUserPrompt().catch((error) => setMessage(error.message));
      return { handled: true };
    }
    return undefined;
  };
  const previewFrame = () =>
    frame(
      right,
      () =>
        `${ink.title(page === "conversation" ? "正文" : "预览")} ${page === "conversation" ? shortcut("Esc", "预览") : shortcut("Enter", "正文")} ${shortcut("←→", "翻页")}`,
      (width) => `${shortcut("m", "信息")} ${sessionActions(width)}`,
      () => (narrow ? "full" : "right"),
      page === "conversation" ? recentPrompt : undefined,
    );
  function layout(force = false) {
    narrow = terminal.columns < 100;
    const detail = page === "conversation";
    const key = `${terminal.columns}:${terminal.rows}:${narrow && detail}:${page}`;
    if (!force && layoutKey === key) return;
    layoutKey = key;
    const compact = terminal.rows < 14;
    filters.compact = compact;
    const body = narrow
      ? detail
        ? previewFrame()
        : listFrame
      : new HStack([
          {
            component: listFrame,
            basis: Math.max(1, Math.floor((terminal.columns - 1) * 0.4)),
            shrink: 0,
            minSize: 1,
          },
          { component: previewFrame(), basis: 0, grow: 1, minSize: 1 },
        ]);
    const root: Component = new VStack([
      {
        component: compact ? compactSearch : searchFrame,
        basis: compact ? 1 : 3,
        shrink: 0,
      },
      {
        component: filters,
        basis: filters.height(terminal.columns),
        shrink: 0,
      },
      { component: body, basis: 0, grow: 1, minSize: 1 },
      { component: footer, basis: 1, shrink: 0 },
    ]);
    root.handleMouse = (event) => {
      if (event.type !== "wheel") return undefined;
      trace("wheel", {
        pane: "outside",
        left: left.scrollTop,
        right: right.scrollTop,
        meta: metaView?.scrollTop ?? 0,
      });
      return { handled: true, render: false };
    };
    tui.setLayoutRoot(root);
  }
  function ensureVisible() {
    if (!rows.length) return;
    const top = selected * 2;
    const height = Math.max(1, left.viewportHeight);
    if (top < left.scrollTop) left.scrollTo(top);
    else if (top + Math.min(2, height) > left.scrollTop + height)
      left.scrollTo(top + Math.min(2, height) - height);
  }
  async function loadPreview(
    row: SessionRow,
    from = 1,
    placement: "replace" | "append" | "prepend" = "replace",
  ) {
    const id = ++previewId;
    const cursor = placement === "append" ? pageCursor : undefined;
    previewSession = row.sessionId;
    previewLoading = true;
    if (placement === "replace") {
      pageFrom = from;
      pageCursor = undefined;
      pageHasNext = false;
      timeline.hitSeq = undefined;
      timeline.compact = page === "preview";
      timeline.placeholder(
        page === "conversation" ? "正在读取完整对话…" : "正在读取预览…",
      );
      right.scrollToStart();
    }
    render();
    try {
      const result = await client.request(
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
      if (id !== previewId || exiting || suspended) return;
      const anchor =
        placement !== "replace" ? timeline.anchor(right.scrollTop) : undefined;
      const messages = result.messages ?? [];
      const previousLast = timeline.lastSeq;
      timeline.set(
        placement === "prepend"
          ? messages.filter((item) => item.lastSeq < timeline.firstSeq)
          : messages,
        placement,
      );
      if (placement !== "prepend") {
        pageCursor = result.nextCursor;
        pageHasNext = !!pageCursor;
      } else if (timeline.lastSeq < previousLast) {
        pageCursor = undefined;
        pageFrom = timeline.lastSeq + 1;
        pageHasNext = true;
      }
      updateReadingLayout();
      if (anchor) {
        timeline.render(right.getContentWidth(previewWidth()));
        right.scrollTo(timeline.lineFor(anchor.seq) + anchor.offset);
      }
      trace("reading", {
        first: timeline.firstSeq,
        last: timeline.lastSeq,
        more: pageHasNext,
      });
    } catch (error) {
      if (id === previewId && !suspended && !exiting) {
        timeline.placeholder(`读取失败：${(error as Error).message}`);
        setMessage("读取失败，按 F5 刷新后重试");
      }
    } finally {
      if (id === previewId) previewLoading = false;
      render();
    }
  }
  function previewWidth() {
    return Math.max(
      1,
      (narrow
        ? terminal.columns
        : terminal.columns - Math.floor((terminal.columns - 1) * 0.4)) - 2,
    );
  }
  function updateReadingLayout() {
    const compact = terminal.rows < 14;
    const height = Math.max(
      1,
      terminal.rows -
        (compact ? 1 : 3) -
        filters.height(terminal.columns) -
        3 -
        (page === "conversation" ? 1 : 0),
    );
    const view = right;
    const content = timeline;
    view.updateLayout(
      content.render(view.getContentWidth(previewWidth())).length,
      height,
      render,
    );
  }
  async function jumpToUserPrompt() {
    const row = current();
    const user = timeline.promptAt(right.scrollTop);
    if (!row || !user || page !== "conversation") return;
    leaveSearch();
    const version = previewId + 1;
    await loadPreview(row, user.seq);
    if (
      previewId !== version ||
      current()?.sessionId !== row.sessionId ||
      page !== "conversation"
    )
      return;
    timeline.render(right.getContentWidth(previewWidth()));
    right.scrollTo(timeline.lineFor(user.seq));
    trace("jump", { seq: user.seq, top: right.scrollTop });
    render();
  }
  async function flip(direction: number, lines?: number) {
    const row = current();
    if (!row || previewLoading) return;
    updateReadingLayout();
    const view = activeView();
    const rest = view.scrollBy(
      direction * (lines ?? Math.max(1, view.viewportHeight - 2)),
    );
    if (
      rest &&
      page === "conversation" &&
      ((rest > 0 && pageHasNext) || (rest < 0 && timeline.firstSeq > 1))
    ) {
      const version = previewId + 1;
      await loadPreview(
        { ...row, messageNumber: undefined },
        rest < 0 ? Math.max(1, timeline.firstSeq - 24) : pageFrom,
        rest < 0 ? "prepend" : "append",
      );
      if (
        previewId !== version ||
        current()?.sessionId !== row.sessionId ||
        page !== "conversation"
      )
        return;
      right.scrollBy(rest);
    }
    render();
    trace("page", { direction, page, top: activeView().scrollTop, selected });
  }
  function choose(next: number) {
    const previous = current()?.sessionId;
    selected = Math.max(0, Math.min(rows.length - 1, next));
    ensureVisible();
    if (
      current()?.sessionId !== previous ||
      previewSession !== current()?.sessionId
    ) {
      page = "preview";
      layout();
      if (current()) void loadPreview(current()!);
      else {
        ++previewId;
        previewSession = "";
        timeline.placeholder("选择一个会话，查看预览");
      }
    }
    render();
  }
  function connect() {
    client = new TuiClient(cfg);
    client.onAgents = (names) => {
      filters.agents =
        agent && !names.includes(agent) ? [agent, ...names] : names;
      render();
    };
    client.onSearch = (response) => {
      if (response.id !== queryId || suspended || exiting) return;
      const sameQuery = appliedId === response.id;
      const old = current();
      rows = response.rows;
      if (
        sameQuery &&
        old &&
        !rows.some((row) => row.sessionId === old.sessionId) &&
        page === "conversation"
      )
        rows = [old, ...rows];
      const found = old
        ? rows.findIndex((row) => row.sessionId === old.sessionId)
        : -1;
      selected = sameQuery && found >= 0 ? found : 0;
      trace("results", {
        id: response.id,
        phase: response.phase,
        count: rows.length,
        ms: response.ms,
        selected,
      });
      appliedId = response.id;
      ensureVisible();
      busy = response.phase === "keyword" && cfg.embedding.enabled;
      resultStats = `${rows.length} 条${response.phase === "recent" ? "最近会话" : response.phase === "keyword" ? "关键词结果" : "搜索结果"} · ${Math.round(response.ms)} ms`;
      summary = `${resultStats}${busy ? " · 正在补充语义结果…" : ""}${response.warnings?.length ? " · 语义不可用，已保留关键词结果" : ""}`;
      setMessage(summary);
      if (
        current() &&
        (!sameQuery || previewSession !== current()!.sessionId)
      ) {
        page = "preview";
        layout();
        void loadPreview(current()!);
      } else if (!current()) {
        page = "preview";
        layout();
        ++previewId;
        previewSession = "";
        timeline.placeholder(
          scope === "cwd"
            ? "当前目录没有结果，按 d 切换目录范围"
            : "没有结果，试试其他关键词",
        );
      }
      render();
    };
    client.onError = (error, id) => {
      if (exiting || suspended || (id !== undefined && id !== queryId)) return;
      busy = false;
      setMessage(error);
    };
  }
  function search(immediate = false) {
    clearTimeout(debounce);
    client.cancel();
    queryId = client.nextId();
    trace("query", { id: queryId });
    busy = true;
    setMessage("等待搜索…");
    const launch = () => client.search(queryId, query());
    if (immediate || !input.getValue().trim()) launch();
    else debounce = setTimeout(launch, 150);
  }
  function closeMenu() {
    overlay?.hide();
    overlay = undefined;
    menuKind = undefined;
    metaView = undefined;
    tui.setFocus(mode === "search" ? input : passive);
    render();
  }
  const actions: { label: string; key: string; action: Action }[] = [
    { label: "编辑搜索", key: "/", action: "search" },
    { label: "恢复选中会话", key: "r", action: "resume" },
    { label: "复制完整恢复命令", key: "c", action: "copy" },
    { label: "切换目录范围", key: "d", action: "directory" },
    { label: "切换会话来源", key: "s", action: "source" },
    { label: "切换具名代理", key: "a", action: "agent" },
    { label: "刷新索引快照", key: "F5", action: "refresh" },
    { label: "查看元信息与源文件", key: "m", action: "info" },
    { label: "退出 sess", key: "Ctrl+C", action: "quit" },
  ];
  function showMenu() {
    closeMenu();
    menuKind = "help";
    menuIndex = 0;
    let menuStart = 0;
    const menu: Component = {
      capturesViewportInput: true,
      invalidate() {},
      handleMouse(event) {
        if (event.type === "wheel") return { handled: true };
        if (event.button !== "left") return undefined;
        if (event.type === "click") {
          const index = menuStart + event.y - 3;
          const line = safe(
            menu.render(Math.min(62, terminal.columns))[event.y] ?? "",
          );
          if (
            index >= menuStart &&
            index < actions.length &&
            line.includes("[")
          )
            void perform(actions[index].action);
          else if (line.includes("执行 [Enter]")) {
            if (event.x < visibleWidth("│执行 [Enter] "))
              void perform(actions[menuIndex].action);
            else closeMenu();
          } else if (line.includes("搜索 [/]")) {
            if (event.x < visibleWidth("│搜索 [/] ")) void perform("search");
            else closeMenu();
          }
        }
        return { handled: true };
      },
      render(width) {
        const content = actions.map((action) =>
          shortcut(action.key, action.label),
        );
        const line = (text: string) =>
          ink.border("│") + fit(text, Math.max(0, width - 2)) + ink.border("│");
        const available = Math.max(1, Math.floor(terminal.rows * 0.95) - 6);
        const start = Math.max(
          0,
          Math.min(
            menuIndex - Math.floor(available / 2),
            content.length - available,
          ),
        );
        menuStart = start;
        return [
          paneEdge(width),
          line(`  ${ink.title("帮助与操作")}`),
          line(""),
          ...content
            .slice(start, start + available)
            .map((text, index) =>
              line(
                index + start === menuIndex
                  ? ink.selected(fit(` ▸ ${text}`, width - 2))
                  : `   ${text}`,
              ),
            ),
          line(""),
          line(`${shortcut("Enter", "执行")} ${shortcut("Esc", "返回")}`),
          ...(terminal.rows > 24
            ? [
                line(""),
                line(
                  `${shortcut("/", "搜索")} · ${shortcut("Esc", "返回")} · PgUp/PgDn 滚动`,
                ),
                line(ink.muted(" ↑↓ 预览切换会话／正文滚动 · ←→ 翻页")),
              ]
            : []),
          paneEdge(width, "", true),
        ];
      },
    };
    overlay = tui.showOverlay(menu, { width: 62, maxHeight: "95%", margin: 0 });
    render();
  }
  async function getInfo(): Promise<SessionMetadata | undefined> {
    const row = current();
    if (!row) {
      setMessage("先选择一个会话");
      return;
    }
    const result = await client.request({
      type: "info",
      session: row.sessionId,
    });
    return result.info;
  }
  async function showInfo() {
    const id = previewId;
    const info = await getInfo();
    if (!info || id !== previewId || exiting) return;
    closeMenu();
    leaveSearch();
    menuKind = "meta";
    const text = new Markdown(metadataText(info), 1, 0, markdownTheme);
    metaView = new ScrollView(text, scrollbar);
    independentWheel(metaView, "meta");
    const view = metaView;
    const modal = actionLine(
      (width) => {
        const height = Math.max(3, Math.floor(terminal.rows * 0.85));
        const lines = text.render(Math.max(1, width - 2));
        view.updateLayout(lines.length, height - 2, render);
        return [
          paneEdge(
            width,
            `${ink.title("会话元信息")} ${shortcut("Esc", "关闭")}`,
          ),
          ...Array.from(
            { length: height - 2 },
            (_, i) =>
              ink.border("│") +
              fit(lines[view.scrollTop + i] ?? "", Math.max(0, width - 2)) +
              ink.border("│"),
          ),
          paneEdge(width, shortcut("←→", "翻页"), true),
        ];
      },
      (direction) => {
        view.scrollBy(direction * Math.max(1, view.viewportHeight - 2));
        render();
      },
    );
    modal.capturesViewportInput = true;
    const click = modal.handleMouse!;
    modal.handleMouse = (event) => {
      if (event.type === "wheel") {
        view.scrollBy(event.wheelDelta ?? 0);
        render();
        return { handled: true };
      }
      return click(event) ?? { handled: true };
    };
    overlay = tui.showOverlay(modal, {
      width: Math.min(90, terminal.columns),
      maxHeight: "95%",
      margin: 0,
    });
    trace("meta", { session: info.sessionId });
    render();
  }
  async function openConversation() {
    if (!current() || page === "conversation") return;
    leaveSearch();
    page = "conversation";
    layout();
    await loadPreview(current()!);
  }
  async function closeConversation() {
    if (page !== "conversation") return;
    page = "preview";
    layout();
    if (current()) await loadPreview(current()!);
  }
  async function handoff(info: SessionMetadata) {
    if (!info.resume) {
      setMessage(
        info.resumeUnavailableReason ?? "源会话不可用，请按 m 查看元信息",
      );
      return;
    }
    suspended = true;
    clearTimeout(debounce);
    client.cancel();
    const reloadPreview = previewLoading;
    previewLoading = false;
    ++previewId;
    const resume = info.resume;
    const ignoreInterrupt = () => {};
    process.on("SIGINT", ignoreInterrupt);
    try {
      await client.close();
      tui.stop({ preserveScreen: true });
      if (terminateAfterChild) return;
      await new Promise<void>((resolve) => {
        const child = spawn(resume.argv[0], resume.argv.slice(1), {
          cwd: resume.cwd || process.cwd(),
          env: resumeEnvironment(process.env),
          stdio: "inherit",
          shell: false,
        });
        activeChild = child;
        child.once("error", (error) => {
          message = `启动失败：${error.message}`;
          resolve();
        });
        child.once("exit", (code, signal) => {
          message = signal
            ? `会话已退出 (${signal})`
            : code
              ? `会话已退出 (${code})`
              : "已返回 sess，搜索与阅读位置已保留";
          resolve();
        });
      });
    } finally {
      activeChild = undefined;
      process.off("SIGINT", ignoreInterrupt);
      if (terminateAfterChild) {
        suspended = false;
        await quit();
      } else if (!exiting) {
        connect();
        suspended = false;
        busy = false;
        tui.start();
        tui.setFocus(mode === "search" ? input : passive);
        layout(true);
        if (reloadPreview && current()) void loadPreview(current()!);
        render();
      }
    }
  }
  async function perform(action: Action) {
    closeMenu();
    if (actionBusy || exiting || suspended) return;
    if (action === "search") {
      setMode("search");
      return;
    }
    const group = ["directory", "source", "agent"].indexOf(action);
    if (group >= 0) {
      leaveSearch();
      filters.cycle(group);
      return;
    }
    if (action === "quit") {
      await quit();
      return;
    }
    actionBusy = true;
    try {
      if (action === "refresh") {
        await client.close();
        connect();
        previewSession = "";
        appliedId = -1;
        search(true);
      } else if (action === "info") await showInfo();
      else {
        const target = current()?.sessionId;
        setMessage(
          action === "resume" ? "正在检查恢复信息…" : "正在复制恢复命令…",
        );
        const info = await getInfo();
        if (!info || exiting) return;
        if (current()?.sessionId !== target) {
          setMessage("选择已改变，请在目标会话上再次执行操作");
          return;
        }
        if (!info.resume) {
          setMessage(
            info.resumeUnavailableReason ?? "来源不可用，按 m 查看源文件信息",
          );
          return;
        }
        if (action === "resume") await handoff(info);
        else {
          const route = await copyCommand(info.resume.command);
          setMessage(
            route === "local"
              ? "已复制完整恢复命令"
              : "已发送终端剪贴板请求；是否接收由终端决定",
            true,
          );
        }
      }
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      actionBusy = false;
      render();
    }
  }
  async function quit() {
    if (exiting) return;
    exiting = true;
    ++previewId;
    clearTimeout(debounce);
    clearTimeout(noticeTimer);
    clearInterval(animation);
    closeMenu();
    tui.stop({ preserveScreen: true });
    process.stdout.off("resize", resized);
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
    await client?.close();
    process.stdin.pause();
    completed();
  }
  function resized() {
    trace("resize", { columns: terminal.columns, rows: terminal.rows });
    const anchor = timeline.anchor(right.scrollTop);
    const oldWidth = currentPreviewWidth;
    layout();
    currentPreviewWidth = previewWidth();
    if (anchor && oldWidth !== currentPreviewWidth) {
      timeline.render(right.getContentWidth(currentPreviewWidth));
      right.scrollTo(timeline.lineFor(anchor.seq) + anchor.offset);
    }
    render();
    setTimeout(() => {
      ensureVisible();
      render();
    }, 30);
  }
  function terminate() {
    if (suspended) {
      terminateAfterChild = true;
      activeChild?.kill("SIGTERM");
    } else void quit();
  }
  function interrupt() {
    if (!suspended) void quit();
  }
  const animation = setInterval(() => {
    if (busy && !exiting && !suspended) {
      tick++;
      render();
    }
  }, 120);
  tui.addInputListener((data) => {
    if (suspended || exiting) return { consume: true };
    const key = (name: Parameters<typeof matchesKey>[1]) =>
      matchesKey(data, name);
    // Bracketed paste is text even if it contains shortcut-like bytes.
    if (data.includes("\x1b[200~")) pasting = true;
    if (pasting) {
      if (!menuKind && mode === "search") {
        const before = input.getValue();
        input.handleInput(data.replace(/\r\n|\r|\n/g, " "));
        if (before !== input.getValue()) search();
      }
      if (data.includes("\x1b[201~")) pasting = false;
      render();
      return { consume: true };
    }
    if (key("ctrl+c")) {
      void quit();
      return { consume: true };
    }
    if (menuKind === "meta") {
      if (key("escape") || data === "m") closeMenu();
      else if (key("up") || key("down")) metaView?.scrollBy(key("up") ? -1 : 1);
      else if (key("left") || key("right") || key("pageUp") || key("pageDown"))
        metaView?.scrollBy(
          (key("left") || key("pageUp") ? -1 : 1) *
            Math.max(1, (metaView?.viewportHeight ?? 2) - 2),
        );
      else if (key("home")) metaView?.scrollToStart();
      else if (key("end")) metaView?.scrollToEnd();
      render();
      return { consume: true };
    }
    if (menuKind) {
      const count = actions.length;
      if (key("escape") || key("f1") || key("ctrl+p")) closeMenu();
      else if (key("up") || key("down")) {
        menuIndex = (menuIndex + (key("up") ? -1 : 1) + count) % count;
        render();
      } else if (key("enter")) void perform(actions[menuIndex].action);
      return { consume: true };
    }
    if (key("f1") || key("ctrl+p")) {
      showMenu();
      return { consume: true };
    }
    for (const [name, action] of [
      ["f2", "resume"],
      ["f3", "copy"],
      ["f4", "directory"],
      ["f5", "refresh"],
    ] as const) {
      if (key(name)) {
        void perform(action);
        return { consume: true };
      }
    }
    if (key("tab") || key("shift+tab")) return { consume: true };
    if (key("escape")) {
      if (mode === "search") leaveSearch();
      else void closeConversation();
      return { consume: true };
    }
    if (data === "/" && mode !== "search") {
      setMode("search");
      return { consume: true };
    }
    if (mode === "search") {
      if (key("enter")) {
        search(true);
        setMode("list");
      } else {
        const before = input.getValue();
        input.handleInput(data);
        if (input.getValue() !== before) search();
        render();
      }
      return { consume: true };
    }
    const group = ["d", "s", "a"].indexOf(data);
    if (group >= 0) {
      filters.cycle(group);
      return { consume: true };
    }
    if (data === "m") {
      void perform("info");
      return { consume: true };
    }
    if (data === "c" || data === "r") {
      void perform(data === "r" ? "resume" : "copy");
      return { consume: true };
    }
    if (key("up") || key("down")) {
      const direction = key("up") ? -1 : 1;
      if (page === "conversation")
        void flip(direction, 1).catch((error) => setMessage(error.message));
      else choose(selected + direction);
      return { consume: true };
    }
    if (
      key("left") ||
      key("right") ||
      key("pageUp") ||
      key("pageDown") ||
      data === "[" ||
      data === "]"
    ) {
      void flip(key("left") || key("pageUp") || data === "[" ? -1 : 1).catch(
        (error) => setMessage(error.message),
      );
      return { consume: true };
    }
    if (key("enter")) {
      void openConversation().catch((error) => setMessage(error.message));
      return { consume: true };
    }
    if (key("home")) right.scrollToStart();
    else if (key("end")) right.scrollToEnd();
    render();
    return { consume: true };
  });
  const inputMouse = input.handleMouse.bind(input);
  input.handleMouse = (event) => {
    if (event.type === "press" || event.type === "click") setMode("search");
    return inputMouse(event);
  };
  timeline.handleMouse = (event) => {
    if (event.type === "press") leaveSearch();
    return undefined;
  };
  process.stdout.on("resize", resized);
  process.on("SIGTERM", terminate);
  process.on("SIGINT", interrupt);
  try {
    connect();
    layout(true);
    currentPreviewWidth = previewWidth();
    tui.start();
    trace("started", { pid: process.pid });
    tui.setFocus(passive);
    search(true);
    await done;
  } finally {
    if (!exiting) await quit();
  }
}
