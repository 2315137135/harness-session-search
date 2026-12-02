import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CURSOR_MARKER,
  Input,
  ProcessTerminal,
  matchesKey,
  visibleWidth,
  type Component,
  type Terminal,
} from "@earendil-works/pi-tui";
import { saveEmbedding, type Config } from "../config.js";
import {
  queryInstruction,
  safeUrl,
  validateEmbedding,
} from "../embedding-config.js";
import { fit, ink, oneLine, paneEdge, shortcut } from "./view.js";
import { SessionTui } from "./screen.js";

const fields = [
  ["enabled", "语义搜索"],
  ["provider", "服务类型"],
  ["baseUrl", "API 地址"],
  ["model", "模型 ID"],
  ["apiKey", "API 密钥"],
  ["apiKeyEnv", "密钥环境变量"],
  ["revision", "缓存版本"],
  ["queryInstruction", "查询指令"],
] as const;
const help = [
  "开启后搜索和索引会使用服务；关闭时仅用关键词。",
  "OpenAI 兼容 /embeddings API 或 Ollama。",
  "填写完整基址，包含服务要求的 /v1。",
  "填写嵌入模型 ID，聊天模型不能用于此处。",
  "输入仅显示圆点；清空可删除已保存的密钥。",
  "优先读取此变量；留空使用全局变量或已存密钥。",
  "同名模型替换权重后，修改版本以区分缓存。",
  "可选 Qwen 格式检索指令；留空使用原始查询。",
];

export class ConfigView implements Component {
  capturesViewportInput = true;
  focused = false;
  page: "home" | "embedding";
  draft: Config["embedding"];
  selected = 0;
  editing = false;
  busy = false;
  dirty = false;
  message = "";
  readonly input = new Input({ prompt: "" });
  private cancel?: AbortController;
  private hits: { y: number; x: number; end: number; action: () => void }[] =
    [];

  constructor(
    private cfg: Config,
    private redraw: () => void,
    private exit: () => void,
    private rows: () => number,
    page: "home" | "embedding" = "home",
  ) {
    this.page = page;
    this.draft = { ...cfg.embedding };
    if (!existsSync(join(cfg.dataDir, "config.json"))) {
      this.draft = {
        ...this.draft,
        provider: "openai",
        baseUrl: "",
        model: "",
        revision: "",
        queryInstruction: "",
      };
    }
  }
  invalidate() {}
  private status() {
    return this.cfg.embedding.enabled ? "已开启" : "已关闭";
  }
  private change() {
    this.dirty = true;
    this.message = "";
    this.redraw();
  }
  private begin() {
    if (this.busy) return;
    const key = fields[this.selected][0];
    if (key === "enabled") {
      this.draft.enabled = !this.draft.enabled;
      this.change();
    } else if (key === "provider") {
      this.draft.provider =
        this.draft.provider === "openai" ? "ollama" : "openai";
      // Credentials belong to a service, so switching services clears the draft credentials.
      this.draft.apiKey = undefined;
      this.draft.apiKeyEnv = undefined;
      this.draft.baseUrl =
        this.draft.provider === "ollama" ? "http://127.0.0.1:11434" : "";
      this.draft.model =
        this.draft.provider === "ollama" ? "qwen3-embedding:0.6b" : "";
      this.draft.revision = this.draft.model;
      this.draft.queryInstruction = queryInstruction(this.draft.model);
      this.change();
    } else {
      this.input.setValue(this.draft[key] ?? "");
      this.input.handleInput("\x05");
      this.input.focused = true;
      this.editing = true;
      this.redraw();
    }
  }
  private commit() {
    const key = fields[this.selected][0];
    if (key === "enabled" || key === "provider") return;
    const value = oneLine(this.input.getValue()).trim();
    if (key === "model" && value !== this.draft.model) {
      this.draft.revision = value;
      this.draft.queryInstruction = queryInstruction(value);
    }
    this.draft[key] = value;
    this.endEdit();
    this.change();
  }
  private endEdit() {
    this.editing = false;
    this.input.focused = false;
    this.input.setValue("");
  }
  async apply(save: boolean) {
    if (this.busy || this.editing) return;
    this.busy = true;
    const cancellation = new AbortController();
    this.cancel = cancellation;
    const embedding = { ...this.draft };
    this.message =
      save && !embedding.enabled
        ? "正在保存…"
        : "正在测试连接（仅发送测试文本，最长 20 秒）…";
    this.redraw();
    try {
      const dimension =
        !save || embedding.enabled
          ? await validateEmbedding(embedding, cancellation.signal)
          : undefined;
      cancellation.signal.throwIfAborted();
      if (save) {
        saveEmbedding(this.cfg.dataDir, embedding);
        this.cfg = { ...this.cfg, embedding };
        this.dirty = false;
        this.message = embedding.enabled
          ? `已保存 · ${dimension} 维；运行 sess index --vectors 补齐向量。`
          : "已保存 · 语义搜索已关闭，使用关键词搜索。";
      } else this.message = `连接成功 · ${dimension} 维；设置尚未保存。`;
    } catch (error) {
      this.message = cancellation.signal.aborted
        ? "已取消，配置未改变。"
        : `未保存：${oneLine((error as Error).message)}`;
    } finally {
      this.busy = false;
      this.cancel = undefined;
      this.redraw();
    }
  }
  close() {
    this.cancel?.abort();
    this.endEdit();
  }
  handleInput(data: string) {
    const key = (name: Parameters<typeof matchesKey>[1]) =>
      matchesKey(data, name);
    if (key("ctrl+c")) {
      this.close();
      this.exit();
    } else if (this.busy) {
      if (key("escape")) this.cancel?.abort();
    } else if (this.editing) {
      if (key("escape")) this.endEdit();
      else if (key("enter")) this.commit();
      else this.input.handleInput(data);
    } else if (key("escape")) {
      if (this.page === "embedding") this.page = "home";
      else this.exit();
    } else if (this.page === "home") {
      if (key("enter")) this.page = "embedding";
    } else if (key("up") || key("down")) {
      this.selected =
        (this.selected + (key("up") ? fields.length - 1 : 1)) % fields.length;
    } else if (key("enter") || data === " ") this.begin();
    else if (data === "s") void this.apply(true);
    else if (data === "t") void this.apply(false);
    this.redraw();
  }
  handleMouse: Component["handleMouse"] = (event) => {
    if (event.button !== "left" || !["press", "click"].includes(event.type))
      return;
    if (event.type === "click") {
      const hit = this.hits.find(
        (h) => event.y === h.y && event.x >= h.x && event.x < h.end,
      );
      if (hit) hit.action();
      this.redraw();
    }
    return { handled: true };
  };
  render(width: number): string[] {
    this.hits = [];
    const inner = Math.max(1, width - 2);
    const lines = [paneEdge(width, ink.title("sess · 设置"))];
    const row = (text = "") => {
      lines.push(ink.border("│") + fit(text, inner) + ink.border("│"));
    };
    const button = (text: string, action: () => void) => {
      this.hits.push({ x: 1, end: width - 1, y: lines.length, action });
      row(text);
    };
    if (this.page === "home") {
      row();
      button(
        ink.selected(
          fit(
            ` 嵌入 Embedding · ${this.status()}${this.dirty ? " · 未保存" : ""}`,
            inner - 2,
          ),
        ),
        () => {
          this.page = "embedding";
        },
      );
      row();
      row(" 为关键词搜索增加可选的语义检索。");
      row(" 支持 OpenAI 兼容 API 和 Ollama。");
      row();
      button(shortcut("Enter", "打开"), () => {
        this.page = "embedding";
      });
      button(shortcut("Esc", "退出"), this.exit);
    } else {
      row(
        ` ${ink.blue("嵌入 Embedding")}${this.dirty ? ink.muted(" · 未保存") : ""}`,
      );
      row(" 服务接收索引正文和查询；连接测试只发送测试文本。");
      row();
      const capacity = Math.max(1, Math.min(fields.length, this.rows() - 12));
      const start = Math.max(
        0,
        Math.min(this.selected - capacity + 1, fields.length - capacity),
      );
      for (let i = start; i < start + capacity; i++) {
        const [key, label] = fields[i];
        let value: string;
        if (key === "enabled") value = this.draft.enabled ? "开启" : "关闭";
        else if (key === "apiKey")
          value = this.draft.apiKey ? "••••••••（已设置）" : "（未设置）";
        else if (key === "baseUrl")
          value = this.draft.baseUrl
            ? safeUrl(this.draft.baseUrl)
            : "（未设置）";
        else value = oneLine(String(this.draft[key] || "（未设置）"));
        const prefix = ` ${fit(label, 14)} `;
        if (this.editing && this.selected === i) {
          const available = Math.max(1, inner - visibleWidth(prefix));
          value =
            key === "apiKey"
              ? fit(
                  "•".repeat(
                    Math.min(
                      Array.from(this.input.getValue()).length,
                      available - 1,
                    ),
                  ) +
                    CURSOR_MARKER +
                    ink.selected(" "),
                  available,
                )
              : this.input.render(available)[0];
        } else value = ink.blue(value);
        const text = fit(prefix + value, inner);
        button(this.selected === i ? ink.sessionSelected(text) : text, () => {
          if (this.editing || this.busy) return;
          this.selected = i;
          this.begin();
        });
      }
      row();
      row(` ${ink.muted(help[this.selected])}`);
      row(
        ` ${ink.muted(oneLine(this.message) || (this.editing ? "回车确认此项，Esc 取消编辑。" : "修改后保存才会生效。"))}`,
      );
      if (this.editing) {
        button(shortcut("Enter", "确认"), () => this.commit());
        button(shortcut("Esc", "取消编辑"), () => this.endEdit());
      } else if (this.busy) {
        button(shortcut("Esc", "取消测试"), () => this.cancel?.abort());
      } else {
        button(
          `${shortcut("↑↓", "选择")}  ${shortcut("Enter", "编辑 / 切换")}`,
          () => this.begin(),
        );
        // Separate hit regions keep all displayed actions clickable.
        let actions = " ";
        for (const [label, key, action] of [
          [
            "测试连接",
            "t",
            () => {
              void this.apply(false);
            },
          ],
          [
            "保存",
            "s",
            () => {
              void this.apply(true);
            },
          ],
          [
            "返回",
            "Esc",
            () => {
              this.page = "home";
            },
          ],
        ] as const) {
          const text = shortcut(key, label);
          this.hits.push({
            x: 1 + visibleWidth(actions),
            end: 1 + visibleWidth(actions + text),
            y: lines.length,
            action,
          });
          actions += text + "  ";
        }
        row(actions);
      }
    }
    lines.push(paneEdge(width, "", true));
    return lines;
  }
}

export async function openConfigTui(
  cfg: Config,
  page: "home" | "embedding" = "home",
  terminal?: Terminal,
) {
  if (!terminal && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new Error(
      "sess config 需要交互终端；脚本中使用 sess config embedding --help 或 --status",
    );
  const term = terminal ?? new ProcessTerminal();
  const tui = new SessionTui(term, true, undefined, {
    mouse: true,
    copyOnSelect: false,
  });
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const view = new ConfigView(
    cfg,
    () => tui.requestRender(),
    finish,
    () => term.rows,
    page,
  );
  const exit = () => {
    view.close();
    finish();
  };
  process.once("SIGINT", exit);
  process.once("SIGTERM", exit);
  try {
    tui.setLayoutRoot(view);
    tui.setFocus(view);
    tui.start();
    await done;
  } finally {
    view.close();
    tui.stop();
    process.off("SIGINT", exit);
    process.off("SIGTERM", exit);
    process.stdin.pause();
  }
}
