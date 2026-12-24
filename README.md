# harness-session-search

在终端搜索、浏览本机 Pi、Codex、Claude Code、Antigravity App／CLI 和 dsh 会话，也可供 Agent 找回历史上下文；支持恢复有原生启动入口的会话。

## 安装

需要 Node.js 24+。读取 Codex 历史需安装 `codex` CLI，恢复会话需安装对应的原生 CLI。

```sh
npm install -g harness-session-search
sess index
sess
```

`sess index` 增量导入历史；有新记录时重新运行。也可从 [GitHub Release](https://github.com/2315137135/harness-session-search/releases/latest) 下载 `.tgz`，执行 `npm install -g ./下载的文件.tgz`。

支持的来源名为 `pi`、`codex`、`claude`、`antigravity`、`dsh`。`sess index` 默认导入全部来源；也可定向导入：

```sh
sess index --source antigravity,dsh --no-embed
sess list --all --source dsh
sess read 'antigravity:<原生ID>' --tail 8
```

Antigravity 的 App 和 CLI 共用 `antigravity` 来源与正文解析器。默认扫描 `~/.gemini/antigravity` 和 `~/.gemini/antigravity-cli`，按原生会话 ID 合并，跟随汇总记录的 `app_data_dir` 定位正文；重复记录优先使用正文文件存在的副本，再比较更新时间。CLI 会话通过 `agy` 恢复；App 会话支持阅读、搜索和工具记录，需在 App 中打开，`info` 会说明自动恢复不可用的原因。Antigravity IDE 不在默认扫描范围内。

dsh 默认读取 `~/.dsh/sessions`，支持 v0–v4 的官方格式转换，恢复需要 `dsh`。两个来源均只读本地历史，读取时无需启动原生应用。缺少默认数据目录时跳过，格式不兼容或源文件损坏时报告错误。

自定义位置可在索引目录中的 `config.json` 设置 `roots.antigravity` 和 `roots.dsh`，分别指向 Antigravity 汇总数据库所在目录和 dsh 的 `sessions` 目录。设置 `roots.antigravity` 后仅扫描指定汇总目录，仍跟随其中的 `app_data_dir` 引用；相对目录名从汇总目录的父目录解析，绝对路径直接使用。`current` 通过 `SESS_SESSION_ID=antigravity:<原生ID>` 或 `SESS_SESSION_ID=dsh:<原生ID>` 显式绑定。

Windows 下请在运行 sess 的同一终端确认 `codex --version` 可用。Windows 与 WSL 的历史目录通常各自独立；搜索无结果时，先运行 `sess index --source codex --no-embed` 检查导入错误，再用 `sess search '关键词' --all` 排除当前目录筛选的影响。

## 终端界面

直接运行 `sess` 浏览全部目录的会话，通过目录和来源筛选缩小范围。

| 按键        | 操作                       |
| ----------- | -------------------------- |
| `/`         | 编辑搜索，Esc 结束编辑     |
| ↑↓          | 预览时切换会话；正文中滚动 |
| ←→          | 翻页                       |
| Enter / Esc | 进入正文／返回预览         |
| `d` / `s` / `a` | 切换目录／来源／具名代理 |
| `m`         | 查看元信息                 |
| `r` / `c`   | 恢复会话／复制恢复命令     |
| F5          | 刷新索引快照，不导入新历史 |
| Ctrl+C      | 退出                       |

界面上的快捷键标签也可点击。背景固定为深灰色；`NO_COLOR` 关闭配色。

## 具名代理

配合 Pi 的 `named-agent` 扩展使用。`pi --as 阿岚` 开始具名会话，`/agent` 选择或创建名字，`/new` 继承当前名字。用 `/agent bind 阿岚` 将普通匿名旧会话整场归给阿岚。`sess` 根据 Pi 会话内的 `sess.agent` 记录建立索引。

```sh
sess agents
sess list --agent self --exclude current --limit 3
sess search '索引刷新' --agent 小河 --all
```

`self` 依赖宿主绑定的具名会话。其他终端可直接指定名字。`list_sessions` 和 `search_sessions` 支持相同的 `agent` 参数。按代理筛选时目录、来源和时间条件仍生效。

## 命令行

```sh
sess list --limit 5
sess list --exclude current --limit 1
sess search '关键词' --all --limit 3
sess read --ref '<搜索结果中的 ref>' --view raw
sess grep '<会话ID>' '关键词A|关键词B' --role user -C 1
sess grep '<会话ID>' -F 'a.b[0]' -C 1
sess read '<会话ID>' --tail 8
sess info '<会话ID>'
```

无关键词时用 `list` 浏览会话，有关键词时用 `search` 找会话；`grep` 找消息、`read` 看内容、`info` 看来源与恢复命令。`sess <命令> --help` 按用途展示参数与示例。

`list` 和 `search` 首页查询前会尝试索引宿主绑定的当前会话。未绑定或刷新失败时照常查询已有索引；用 `--no-refresh` 跳过刷新（`search --in tool_calls` 等工具原文查询仍需读取源记录）。翻页不会触发当前会话的自动索引。其他会话和最后一次查询后新增的消息可用 `sess index` 补齐。

`list` 默认列当前目录，支持 `--all`、`--cwd`、`--source`、`--exclude` 和日期筛选；固定按最后更新时间倒序，日期两端均包含。`--exclude current --limit 1` 找本目录最近更新的其他会话，需要宿主绑定。默认每页 10 条，上限 50。`latest indexed record` 仅表示最近一条记录的导入时间，不保证全库已更新。保留参数用 cursor 翻页；期间若有并发导入，可能跳过或重复条目，需完整视图时从首页重读。

| 参数                                    | 统一含义                                                      |
| --------------------------------------- | ------------------------------------------------------------- |
| `-n, --limit N`                         | 一页返回多少项：search 是会话，grep 是命中窗口，read 是展示项 |
| `--in dialogue,tool_calls,tool_results` | 选择内容，默认对话；指定后只读取或搜索选中的部分              |
| `--message N` / `--message N-M`         | 单条消息 / 消息范围，范围等价于 `--from N --to M`（含两端）  |
| `--around N`                            | 读前后各 3 个消息号，`-C 0` 至 `-C 10` 可调整范围             |
| `--cursor TOKEN`                        | 保留原参数继续下一页                                          |

CLI 搜索默认只查当前目录，`--all` 查全部目录，`--cwd` 指定一个目录；后两者互斥。`--source pi,codex` 限定来源，`--before` / `--after` 限定日期。查询可用 `-排除词` 或重复的 `--not '文本'` 过滤内容，`--exclude` 排除整场会话。

`grep` 默认使用 JavaScript 正则（`-E` / `--regex`），`'a|b'` 表示二选一，`'a\|b'` 匹配字面竖线。搜索原样文本用 `-F` / `--fixed-strings`。MCP 的 `search_session` 同样默认正则，字面匹配指定 `match=literal`。

`search --ops` 加搜工具、skill 和目录的索引摘要。`search '文本' --in tool_calls` / `--in tool_results` 按字面子串扫描已索引会话的源记录，忽略大小写，会比索引搜索慢；输出报告扫描范围与不可读来源，每场最多显示 3 个命中。已知会话时用 `grep` 查工具原文。

`read` 默认给预览，`--view raw` 读取原文，`--view tools` 显示紧凑工具记录。范围读取按编号顺序分页，`Page` 标明本页实际首尾编号，可能跳号或只展示部分正文。`Next page` 给出下一页命令。全局 `--json` 返回结构化结果，用 `nextCursor` 继续。按需展开：

```sh
sess read '<会话ID>' --from 20 --to 25 --view tools
sess read --ref '<工具调用 ref>' --view tools -C 3
sess read '<会话ID>' --from 20 --to 25 --view raw --in tool_calls,tool_results --max-chars 4000
```

`read --limit` 按展示项计数，合并工具块算一项；`--tail N` 选择末尾 N 条正文消息，自行决定数量，不与 `--limit` 合用。`-C` 在 grep 中是前后各 N 行，在工具 ref 的 tools 视图中是前后各 N 次调用。`--in` 读取工具记录时按原始记录分页；消息与范围使用相同视图：`--view tools` 查看紧凑预览，`--view raw` 读取完整记录。

数字、枚举和互斥参数在 CLI 与 MCP 中遵循相同校验，超出上限会报错。

## Agent skill

```sh
sess skill show             # 查看随包技能
sess skill install          # 安装到 ~/.agents/skills/sess
sess skill install --force  # 覆盖已有技能
sess skill install sess-dict # 可选：安装跨会话导航词典技能
```

安装后重新加载技能或启动新会话，Pi 可用 `/reload`。技能指导 Agent 先搜索、再按需读取原文，见 [SKILL.md](skills/sess/SKILL.md)。

`sess current` 获取宿主绑定的当前会话；未自动绑定时，可设置 `SESS_SESSION_ID=来源:原生ID`。绑定规则见 [操作参考](skills/sess/references/operations.md)。

## 跨会话导航词典

`sess dict` 维护给 Agent 使用的跨会话术语与项目导航词典，区分 `global`（全局）与 `local`（按 git 主仓库共享，包含所有 worktree），词条可记录更具体的目录、检索关键词与简短说明。

```sh
sess dict                              # 查看极简目录（按 @dir 分组去重；global + 当前 git 仓库 local）
sess dict --names                      # 仅列出分组词条名（词条较多时极省 token）
sess dict list --all                   # 查看全局与所有本地项目词条
sess dict get '声呐成像'                # 查看完整卡片、检索提示与最近编辑会话
sess dict set '声呐成像' \
  -s '旋转扫描距离场(RangeScan)，非相机模型' \
  -d '/path/to/worktree/chengdu' \
  -q 'RangeScan,水面模型' \
  -b '核心为 beam 级时间戳的 RangeScan；最新进展用 sess search 搜。'
sess dict set '成都项目' --global -s '管道水下小车仿真' -d '/path/to/worktree/chengdu'
sess dict rm '声呐成像'                 # 删除本地词条（删全局需加 --global）
```

词条独立保存在数据目录的 `dict/` 下（`global.json` 与 `local/<hash>.json`），不依赖会话索引。`summary` 限 120 字符，`body` 默认限 300 个 Unicode 字符（可用正整数环境变量 `SESS_DICT_MAX_CHARS` 调整），支持 `--stdin` 写入正文及局部更新（未传字段原样保留）。每次创建或更新时，工具会自动在 `history` 中记录最近 5 场已绑定的编辑会话（未绑定会话时自动降级，不阻塞写入），方便追溯修改原因；追查最新进展则直接按词条名或检索词执行 `sess search --all`。

安装 `sess-dict` 技能后，Agent 会在新会话或遇到项目黑话时先扫极简目录、按需展开卡片跳转原文；词典未命中或过时且后续查明/澄清含义后，会顺手补录或更新词条。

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

需要 MCP 时，将客户端的服务命令设为 `sess`、参数设为 `["mcp"]`。提供 `list_sessions`、`search_sessions`、`read_session`、`search_session`、`session_info`、`list_dict`、`get_dict`；MCP 不自动导入历史，当前会话绑定来自服务进程环境。

## 开发

```sh
npm ci
npm run build
./bin/sess
```

检查：`npm run typecheck`、`npm test`、`npm run check:package`。交互验证与实现见 [TUI 设计](docs/tui-design.md)，发布见 [发布说明](docs/releasing.md)，第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
