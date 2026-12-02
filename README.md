# harness-session-search

在终端搜索、浏览和恢复本机 Pi、Codex、Claude Code 会话，也可供 Agent 找回历史上下文。

## 安装

需要 Node.js 24+。读取 Codex 历史需安装 `codex` CLI，恢复会话需安装对应的原生 CLI。

```sh
npm install -g harness-session-search
sess index
sess
```

`sess index` 增量导入历史；有新记录时重新运行。也可从 [GitHub Release](https://github.com/2315137135/harness-session-search/releases/latest) 下载 `.tgz`，执行 `npm install -g ./下载的文件.tgz`。

Windows 下请在运行 sess 的同一终端确认 `codex --version` 可用。Windows 与 WSL 的历史目录通常各自独立；搜索无结果时，先运行 `sess index --source codex --no-embed` 检查导入错误，再用 `sess search '关键词' --all` 排除当前目录筛选的影响。

## 终端界面

直接运行 `sess` 浏览全部目录的会话，通过目录和来源筛选缩小范围。

| 按键        | 操作                       |
| ----------- | -------------------------- |
| `/`         | 编辑搜索，Esc 结束编辑     |
| ↑↓          | 预览时切换会话；正文中滚动 |
| ←→          | 翻页                       |
| Enter / Esc | 进入正文／返回预览         |
| `d` / `s`   | 切换目录／来源             |
| `m`         | 查看元信息                 |
| `r` / `c`   | 恢复会话／复制恢复命令     |
| F5          | 刷新索引快照，不导入新历史 |
| Ctrl+C      | 退出                       |

界面上的快捷键标签也可点击。背景固定为深灰色；`NO_COLOR` 关闭配色。

## 命令行

```sh
sess search '关键词' --all --limit 3
sess read --ref '<搜索结果中的 ref>' --view raw
sess grep '<会话ID>' '关键词' -C 1
sess read '<会话ID>' --tail 8
sess info '<会话ID>'
```

CLI 搜索默认只查当前目录，`--all` 查全部目录，`--source pi,codex` 限定来源。查询可用 `-排除词` 或 `--not '排除文本'` 过滤检索段；记得用过的工具、skill 或目录时，加 `--ops` 搜索操作线索。

`read` 默认显示预览，`--view raw` 读取原文；长内容用输出中的 cursor 继续。全局 `--json` 返回结构化结果。更多参数见 `sess <命令> --help`。

## Agent skill

```sh
sess skill show             # 查看随包技能
sess skill install          # 安装到 ~/.agents/skills/sess
sess skill install --force  # 覆盖已有技能
```

安装后重新加载技能或启动新会话，Pi 可用 `/reload`。技能指导 Agent 先搜索、再按需读取原文，见 [SKILL.md](skills/sess/SKILL.md)。

`sess current` 获取宿主绑定的当前会话；未自动绑定时，可设置 `SESS_SESSION_ID=来源:原生ID`。绑定规则见 [操作参考](skills/sess/references/operations.md)。

## 可选语义搜索

默认使用关键词搜索，无需下载模型。运行 `sess config`，填写 OpenAI 兼容或 Ollama 嵌入服务的地址、模型和可选密钥，开启后保存。

```sh
sess index --vectors            # 为已有索引补齐向量，可中断后继续
sess config embedding --status  # 查看配置，不显示密钥
sess config embedding --disable # 关闭语义搜索
```

配置保存前只发送测试文本验证连接。开启后，服务会接收索引正文和查询；服务不可用时搜索退回关键词结果。更换模型后需重新补齐向量。

## 数据与集成

数据默认保存在 `~/.local/share/session-search`，可用 `SESS_DATA_DIR` 或 `--data-dir` 修改。索引保存问答正文，工具原文依赖源会话。检索和读取不启动代理轮次，不修改源会话；TUI 的恢复操作会启动原生 CLI。

需要 MCP 时，将客户端的服务命令设为 `sess`、参数设为 `["mcp"]`。提供 `search_sessions`、`read_session`、`search_session`、`session_info`；MCP 不自动导入历史，当前会话绑定来自服务进程环境。

## 开发

```sh
npm ci
npm run build
./bin/sess
```

检查：`npm run typecheck`、`npm test`、`npm run check:package`。交互验证与实现见 [TUI 设计](docs/tui-design.md)，发布见 [发布说明](docs/releasing.md)，第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
