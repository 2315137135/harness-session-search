import { existsSync } from "node:fs";
import { join } from "node:path";
import * as pt from "@earendil-works/pi-tui";
import { saveEmbedding, type Config } from "../config.js";
import { queryInstruction, safeUrl, validateEmbedding } from "../embedding-config.js";
import { HitRegions, inlineButtons, onLeftClick } from "./chrome.js";
import { runTui } from "./screen.js";
import { fit, ink, oneLine, paneEdge, shortcut } from "./view.js";

const FIELDS = [
  ["enabled", "语义搜索", "开启后搜索和索引会使用服务；关闭时仅用关键词。"],
  ["provider", "服务类型", "OpenAI 兼容 /embeddings API 或 Ollama。"],
  ["baseUrl", "API 地址", "填写完整基址，包含服务要求的 /v1。"],
  ["model", "模型 ID", "填写嵌入模型 ID，聊天模型不能用于此处。"],
  ["apiKey", "API 密钥", "输入仅显示圆点；清空可删除已保存的密钥。"],
  ["apiKeyEnv", "密钥环境变量", "优先读取此变量；留空使用全局变量或已存密钥。"],
  ["revision", "缓存版本", "同名模型替换权重后，修改版本以区分缓存。"],
  ["queryInstruction", "查询指令", "可选 Qwen 格式检索指令；留空使用原始查询。"],
] as const;

export class ConfigView implements pt.Component {
  capturesViewportInput = true;
  focused = false;
  page: "home" | "embedding";
  draft: Config["embedding"];
  selected = 0;
  editing = false;
  busy = false;
  dirty = false;
  message = "";
  readonly input = new pt.Input({ prompt: "" });
  private cancel?: AbortController;
  private hits = new HitRegions<(x: number) => void>();
  constructor(
    private cfg: Config,
    private redraw: () => void,
    private exit: () => void,
    private rows: () => number,
    page: "home" | "embedding" = "home",
  ) {
    this.page = page;
    this.draft = existsSync(join(cfg.dataDir, "config.json"))
      ? { ...cfg.embedding }
      : {
          ...cfg.embedding,
          provider: "openai",
          baseUrl: "",
          model: "",
          revision: "",
          queryInstruction: "",
        };
  }
  invalidate() {}
  private change() {
    this.dirty = true;
    this.message = "";
    this.redraw();
  }
  private begin() {
    if (this.busy) return;
    const key = FIELDS[this.selected][0];
    if (key === "enabled") {
      this.draft.enabled = !this.draft.enabled;
      return this.change();
    }
    if (key === "provider") {
      const ollama = this.draft.provider === "openai";
      const model = ollama ? "qwen3-embedding:0.6b" : "";
      // Credentials belong to a service, so switching services clears the draft credentials.
      Object.assign(this.draft, {
        provider: ollama ? "ollama" : "openai",
        apiKey: undefined,
        apiKeyEnv: undefined,
        baseUrl: ollama ? "http://127.0.0.1:11434" : "",
        model,
        revision: model,
        queryInstruction: queryInstruction(model),
      });
      return this.change();
    }
    this.input.setValue(this.draft[key] ?? "");
    this.input.handleInput("\x05");
    this.input.focused = true;
    this.editing = true;
    this.redraw();
  }
  private commit() {
    const key = FIELDS[this.selected][0];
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
    const ac = new AbortController();
    this.cancel = ac;
    const emb = { ...this.draft };
    this.message =
      save && !emb.enabled ? "正在保存…" : "正在测试连接（仅发送测试文本，最长 20 秒）…";
    this.redraw();
    try {
      const dim = !save || emb.enabled ? await validateEmbedding(emb, ac.signal) : undefined;
      ac.signal.throwIfAborted();
      if (save) {
        saveEmbedding(this.cfg.dataDir, emb);
        this.cfg = { ...this.cfg, embedding: emb };
        this.dirty = false;
        this.message = emb.enabled
          ? `已保存 · ${dim} 维；运行 sess index --vectors 补齐向量。`
          : "已保存 · 语义搜索已关闭，使用关键词搜索。";
      } else this.message = `连接成功 · ${dim} 维；设置尚未保存。`;
    } catch (err) {
      this.message = ac.signal.aborted
        ? "已取消，配置未改变。"
        : `未保存：${oneLine((err as Error).message)}`;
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
    const k = (n: Parameters<typeof pt.matchesKey>[1]) => pt.matchesKey(data, n);
    if (k("ctrl+c")) {
      this.close();
      this.exit();
    } else if (this.busy) {
      if (k("escape")) this.cancel?.abort();
    } else if (this.editing) {
      if (k("escape")) this.endEdit();
      else if (k("enter")) this.commit();
      else this.input.handleInput(data);
    } else if (k("escape")) {
      if (this.page === "embedding") this.page = "home";
      else this.exit();
    } else if (this.page === "home") {
      if (k("enter")) this.page = "embedding";
    } else if (k("up") || k("down")) {
      this.selected = (this.selected + (k("up") ? FIELDS.length - 1 : 1)) % FIELDS.length;
    } else if (k("enter") || data === " ") this.begin();
    else if (data === "s" || data === "t") void this.apply(data === "s");
    this.redraw();
  }
  handleMouse: pt.Component["handleMouse"] = onLeftClick((e) => {
    this.hits.find(e.x, e.y)?.value(e.x);
    this.redraw();
  });
  private format(key: (typeof FIELDS)[number][0]): string {
    if (key === "enabled") return this.draft.enabled ? "开启" : "关闭";
    if (key === "apiKey") return this.draft.apiKey ? "••••••••（已设置）" : "（未设置）";
    if (key === "baseUrl") return this.draft.baseUrl ? safeUrl(this.draft.baseUrl) : "（未设置）";
    return oneLine(String(this.draft[key] || "（未设置）"));
  }
  render(width: number): string[] {
    this.hits.clear();
    const inner = Math.max(1, width - 2);
    const lines = [paneEdge(width, ink.title("sess · 设置"))];
    const row = (t = "") => lines.push(ink.border("│") + fit(t, inner) + ink.border("│"));
    const btn = (t: string, fn: () => void) => {
      this.hits.add(1, width - 1, lines.length, fn);
      row(t);
    };
    const dirty = this.dirty ? " · 未保存" : "";
    if (this.page === "home") {
      const open = () => (this.page = "embedding");
      const st = this.cfg.embedding.enabled ? "已开启" : "已关闭";
      row();
      btn(ink.selected(fit(` 嵌入 Embedding · ${st}${dirty}`, inner - 2)), open);
      row();
      row(" 为关键词搜索增加可选的语义检索。");
      row(" 支持 OpenAI 兼容 API 和 Ollama。");
      row();
      btn(shortcut("Enter", "打开"), open);
      btn(shortcut("Esc", "退出"), this.exit);
    } else {
      row(` ${ink.blue("嵌入 Embedding")}${dirty ? ink.muted(dirty) : ""}`);
      row(" 服务接收索引正文和查询；连接测试只发送测试文本。");
      row();
      const cap = Math.max(1, Math.min(FIELDS.length, this.rows() - 12));
      const start = Math.max(0, Math.min(this.selected - cap + 1, FIELDS.length - cap));
      for (let i = start; i < start + cap; i++) {
        const [key, label] = FIELDS[i];
        const prefix = ` ${fit(label, 14)} `;
        let val: string;
        if (this.editing && this.selected === i) {
          const avail = Math.max(1, inner - pt.visibleWidth(prefix));
          const n = Math.min(Array.from(this.input.getValue()).length, avail - 1);
          val =
            key === "apiKey"
              ? fit(`${"•".repeat(n)}${pt.CURSOR_MARKER}${ink.selected(" ")}`, avail)
              : this.input.render(avail)[0];
        } else val = ink.blue(this.format(key));
        const text = fit(prefix + val, inner);
        btn(this.selected === i ? ink.sessionSelected(text) : text, () => {
          if (this.editing || this.busy) return;
          this.selected = i;
          this.begin();
        });
      }
      row();
      row(` ${ink.muted(FIELDS[this.selected][2])}`);
      const fb = this.editing ? "回车确认此项，Esc 取消编辑。" : "修改后保存才会生效。";
      row(` ${ink.muted(oneLine(this.message) || fb)}`);
      if (this.editing) {
        btn(shortcut("Enter", "确认"), () => this.commit());
        btn(shortcut("Esc", "取消编辑"), () => this.endEdit());
      } else if (this.busy) btn(shortcut("Esc", "取消测试"), () => this.cancel?.abort());
      else {
        btn(`${shortcut("↑↓", "选择")}  ${shortcut("Enter", "编辑 / 切换")}`, () => this.begin());
        const items: [string, () => void][] = [
          [shortcut("t", "测试连接"), () => void this.apply(false)],
          [shortcut("s", "保存"), () => void this.apply(true)],
          [shortcut("Esc", "返回"), () => (this.page = "home")],
        ];
        row(inlineButtons(items, this.hits, lines.length, " ", "  "));
      }
    }
    lines.push(paneEdge(width, "", true));
    return lines;
  }
}

export async function openConfigTui(
  cfg: Config,
  page: "home" | "embedding" = "home",
  terminal?: pt.Terminal,
) {
  const ttyError = "sess config 需要交互终端；脚本中使用 sess config embedding --help 或 --status";
  await runTui({ terminal, ttyError }, ({ terminal: term, tui, finish }) => {
    const view = new ConfigView(
      cfg,
      () => tui.requestRender(),
      finish,
      () => term.rows,
      page,
    );
    tui.setLayoutRoot(view);
    tui.setFocus(view);
    tui.start();
    return () => view.close();
  });
}
