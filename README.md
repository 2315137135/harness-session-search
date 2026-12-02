# harness-session-search

本机 Pi、Codex、Claude Code 历史的混合检索、原文读取和会话内搜索。索引保留问答关系，工具输出按需读取；检索与读取不启动代理轮次、不修改源会话。TUI 可由用户选择恢复原生会话。

## 使用

需要 Node.js 24+；读取 Codex 历史时需要本机 `codex` CLI。默认使用关键词搜索，语义搜索通过 `sess config` 可选配置，不需要随 sess 安装模型或推理服务。Claude 历史通过官方 Agent SDK 读取，不要求 Claude CLI 已登录或正在运行。

```sh
npm install -g harness-session-search
sess skill install
sess index --source pi,codex,claude

sess
sess tui 'sess 创建' --all

sess search '之前统一蓝图创建节点入口的重构' --all
sess search 'sess -deja -pisess' --all
sess search '用 xmind 整理成都项目资料' --ops --all
sess search 'sess' --all --not '测试摘录' --not '旧工具'
sess info pi:<session-id>
sess read pi:<session-id>
sess read pi:<session-id> --from 100 --count 8 --text-only
sess read pi:<session-id> --role user
sess read --ref '<搜索返回的 ref>'
sess read --ref '<ref>' --view raw --max-chars 1200
sess grep pi:<session-id> 'node_picker' -C 1
sess grep pi:<session-id> '做一版' --role user --not '引用'
sess grep codex:<session-id> 'Connection refused' --in tool_results
sess stat
```

也可从 [GitHub Release](https://github.com/2315137135/harness-session-search/releases/latest) 下载 `.tgz`，然后执行 `npm install -g ./harness-session-search-0.1.0.tgz`。

从源码运行：在仓库目录执行 `npm ci && npm run build`，然后使用 `./bin/sess`。发布包只包含 Pi SDK 中读取历史需要的解析函数，不需要安装完整 Pi 运行时；第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。恢复 Pi 会话仍需要单独安装 Pi CLI。

### 可选的语义搜索

运行 `sess config` 打开设置，选择“嵌入 Embedding”。上下选择设置项，回车编辑或切换；填写服务类型、API 地址、嵌入模型 ID 和可选密钥，并将语义搜索切换为开启。按 `t` 测试连接，按 `s` 保存，Esc 返回。鼠标可直接点击设置项和操作。支持 OpenAI 兼容 Embeddings API 与 Ollama；sess 不安装、启动服务或下载模型。服务会接收用于索引的正文和搜索查询。

```sh
sess config                       # 设置界面
sess config embedding             # 直接进入嵌入配置
sess index                        # 导入历史，并在已开启时生成嵌入
sess index --vectors              # 只补齐已有索引的嵌入，可中断后继续
sess optimize                     # 嵌入较多时建立向量检索索引
sess config embedding --status    # 查看配置，不显示密钥
sess config embedding --disable   # 关闭语义搜索，保留设置和已有向量
```

开启语义搜索时，保存前用中英文短文本验证 API、批量返回和向量维度，成功后才保存，不读取或上传历史会话。测试中按 Esc 可取消，失败保留原配置；关闭嵌入不需要连接服务。密钥输入显示为圆点，保存的 `config.json` 权限为 `0600`。也可填写已有的密钥环境变量名；之后运行索引和搜索的进程都需能读取该变量。

脚本中可直接传参数，密钥通过环境变量提供：

```sh
sess config embedding --provider openai \
  --url https://your-service.example/v1 \
  --model your-embedding-model \
  --api-key-env MY_EMBED_API_KEY

sess config embedding --provider ollama \
  --url http://127.0.0.1:11434 \
  --model qwen3-embedding:0.6b
```

OpenAI 兼容地址可以是 API 基址或完整 `/embeddings` 地址；包含服务要求的路径，例如 `/v1`，sess 不猜测服务路径。无鉴权的服务可省略密钥。只有嵌入接口可用的模型才能用于此配置，聊天模型不能替代。

`SESS_EMBED_API_KEY` 可直接作为密钥环境变量；配置了 `apiKeyEnv` 时优先读取指定变量，否则优先使用 `SESS_EMBED_API_KEY`，再使用本地保存的密钥。更换服务、模型或 `--revision` 后，运行 `sess index --vectors` 生成对应缓存。OpenAI 兼容服务没有通用模型权重指纹；服务在同名模型下替换权重时，用 `--revision` 区分。Qwen3 Embedding 默认添加检索指令，其他模型默认使用原始查询；需要时可用 `--query-instruction` 指定 Qwen 格式指令，传空字符串可关闭。

未开启嵌入时，索引、CLI 和 TUI 搜索均不请求嵌入服务。已开启但服务临时不可用时，搜索返回关键词结果和提示；`index --no-embed` 可独立更新关键词索引。

### 终端界面

在交互终端直接运行 `sess`，默认浏览全部目录的最近会话。目录和来源各有独立筛选框，可收窄到当前目录或某个 harness。按 `/` 编辑搜索，输入时实时更新结果，Esc 结束编辑并保留查询。未编辑时不显示光标。

预览时 ↑↓ 切换会话，进入正文后 ↑↓ 逐行滚动正文；←→ 翻当前内容。预览展示首条和末条用户消息，以及最后的助手回复；Enter 在同一位置切换为完整正文，Esc 切回预览。正文顶部固定显示当前阅读位置之前最近一条用户提问，随滚动更新，点击可跳到对应原消息；正文按需续读全部用户和助手文字，工具调用折叠成摘要，不画消息分割线。窄屏用 Enter 从列表进入正文，Esc 返回。

边框使用白色，列表和内容共用一条中间分隔线。红色表达交互，用于快捷键和选中会话的低饱和底色；蓝色表达归属，用于 harness、消息中的“你／助手”及选中的筛选值，筛选方括号保持白色；绿色突出当前位置、结果数量和耗时等数值。列表每项两行：harness 和标题在第一行，简写 cwd 和时间在第二行。结果数量和耗时固定在右下角。

| 按键                   | 操作                                  |
| ---------------------- | ------------------------------------- |
| `/`                    | 编辑搜索；搜索中作为普通查询字符      |
| ↑↓                     | 预览切换会话；正文逐行滚动            |
| ←→ / PageUp / PageDown | 当前内容翻页，并按需加载前后段        |
| Enter / Esc            | 切到正文／返回预览；搜索中结束编辑    |
| `d` / `s`              | 切换目录范围／来源                    |
| `m`                    | 元信息弹窗；Esc 或 m 关闭             |
| `r` / `c`              | 使用原 cwd 恢复会话／复制完整恢复命令 |
| F5                     | 刷新索引快照与查询                    |
| Ctrl+P / F1            | 帮助与操作菜单                        |
| Ctrl+C                 | 退出                                  |

所有显示的快捷键标签均可鼠标点击，文字在前、按键在后。点击筛选项直接应用，点击组标题循环切换；点击会话选中，双击进入正文。滚轮只滚动所在栏，到边缘不带动其他栏。正文点击及 Tab 均不切换焦点。搜索中普通字母不触发快捷操作。

元信息使用独立弹窗，不替换正文、不显示原始 harness JSON。操作线索在 TUI 中固定关闭，需要时使用 CLI 的 `--ops`。F5 不导入历史；新历史通过 `sess index` 导入。TUI 启动不等待嵌入模型，关键词检索可独立使用。最多显示 20 个搜索候选，最近列表最多 60 条。

复制优先使用本地剪贴板；SSH／无图形环境通过 OSC 52 请求终端复制，显示“已发送”而非假定接收成功。`SESS_CLIPBOARD_OSC52=1` 可显式启用终端路径；tmux 与客户端终端需要允许 OSC 52。`NO_COLOR` 可关闭界面配色。

恢复需要对应的 Pi／Codex／Claude CLI；登录、目录信任等步骤由原生 CLI 处理。脚本或管道中无参数的 `sess` 显示帮助，显式 `sess tui` 要求 TTY。检索子命令与 `--json` 继续用于自动化。

实现与交互约定见 [TUI 设计](docs/tui-design.md)。可用 `npm run build && python3 eval/tui-check.py` 在隔离索引和 tmux 中检查正式界面，测试恢复使用回显程序，不调用模型。

### 检索与读取

- 默认跨会话搜索范围是**会话启动目录与当前 cwd 完全相同**；`--all` 搜所有项目。
- 搜索输出标明范围、检索段起止编号、摘录所在消息号，并在可用时附上该段的用户请求。
- 查询中的 `-word`、`-"literal phrase"` 或可重复的 `--not <text>`，按不区分大小写的字面子串排除**检索段**，不排除整场会话。连字符在词内保持原义；查询中用双引号包住 `"-flag"` 可搜索以减号开头的内容。仍需至少一个正向搜索词。`--exclude` 按完整会话 ID 排除整个会话。
- `--source pi,codex` 限定来源；`--branches all` 包含 Pi 的历史分支。
- 相同检索段在多个会话中出现时合并展示：来源明确标记 `active` 的优先，否则选最近更新的会话。其他出处列为 `related` 备选，不占 `limit`；不同正文仍可独立命中。
- 长度显示用户/助手消息条数（含纯工具调用消息）及正文字符数，不含工具结果大小；这是整个会话的长度，不是摘录长度。分叉关系来自来源元数据，`latest` 只是展示首选，不代表旧分支已被废弃。
- `read` 不带定位返回时间线；`--turn N` 读取按本工具编号的消息。各来源的编号不互相对应。
- 时间线将连续、同分支且无正文的工具消息合并为 `#275~#277 tool ×3 · bash×3`，工具次数来自实际调用数。`--count N` 按展示项计数，一个工具块算一项；原消息编号保持不变。`--no-merge-tools` 逐条展示，`--turn N --include tool_calls,tool_results` 读取某条消息的工具原文。Codex 公共接口中的工具调用附着在前一条对话消息上，不另造编号或工具块。
- `read --text-only` 跳过纯工具消息和注入上下文；`read --role user` 只看用户消息，可与 `--from`、`--tail` 合用。`--tail N` 按正文消息计数。
- 对话默认显示预览，长回答按 Markdown 标题分节裁剪，每节带原文 ref；省略处标明字符数；省略总量和整节数保留在 JSON 的 preview 字段中。`--view raw`（MCP：`view: "raw"`）逐字读取，也适用于 `--from` / `--tail` 时间线；时间线原文按页共享 `--max-chars` 正文预算，消息内翻页保留字符位置。预览不是完整原文。
- 纯工具消息没有对话正文；读取其 ref 会解释这一点，并提供 `--turn N --include tool_calls,tool_results` 命令。合并工具块也提供展开入口，块内各消息按原编号读取。工具原文依赖来源可用；时间线不接受工具 `--include`，需指定 ref 或消息号。
- 原文分页返回，`--cursor` 延续同一请求；输出标明字符范围。JSON 的游标只在 `nextCursor` 字段返回。
- 字符数和原文偏移沿用 JavaScript UTF-16 单位；省略量按未展示的原始字符计算，包含被预览去掉的格式字符。原文页显示剩余字符数，预览的省略量与原文分页分别标注。
- `r.` 开头的短 ref 与 `c.` 开头的短 cursor 均为 18 字符，在同一数据目录内跨进程、重启有效；清空索引后需要重新请求。cursor 继续校验原请求参数。引用包含内容类型，工具命中可直接回读。
- 读取和会话内搜索默认刷新该会话；`--no-refresh` 使用已索引快照。工具原文仍从来源按需读取。
- `grep` 默认固定字符串、对话正文；`--regex` 开启正则，`-i` 忽略大小写。工具命中返回的 ref 可以直接读取。
- `grep` 将同一消息、同一内容部分内重叠或相邻的上下文合并为一个窗口，保留全部命中行号；`--limit` 按窗口计数，翻页继续下一个窗口。JSON 的 `line` / `ref` 指向窗口首个命中，`lines` 包含全部命中行号，`startLine` / `endLine` 表示上下文范围。
- `grep --role user` 按消息角色筛选；可重复的 `grep --not <text>` 排除含该字面子串的**消息**，不区分大小写。
- `index --no-embed` 先建立关键词索引；`index --vectors` 随后补齐向量。重新执行 `index` 是增量更新。
- `index` 自动收集工具调用、加载的 skill、主要命令与 cwd 外目录，单独生成操作线索块。升级后的首次索引会补采已有会话，之后未变化的会话仍直接跳过。只采调用参数，不补取工具结果；skill 简介取索引时本地文件的说明，最多 96 字符。
- 记得聊过什么，照常 `search`；记得操作过什么，加 `--ops`，正文仍参与检索。同一会话只返回一项，线索附原始调用 ref，可直接 `read --ref` 核实。shell 和 codemode 按静态文本识别，动态参数可能遗漏，循环调用次数也可能低估；调用和加载记录不代表执行成功，目录提取也不是完整的文件访问审计。
- 搜索文本每项用一层 `<result>` 包裹：会话 ID、标题、cwd、消息数、字符数和命中来源放在属性中。内部按消息号排列相关用户消息、命中摘录与操作线索，每项旁标明 `ref="…"`，命中项标注“命中”。消息之间标明省略的编号和数量，消息内部标明省略字符数；关联出处另列，不嵌套子标签。属性和正文按 XML 转义；搜索范围和分页提示各显示一次。`--json` 的结构化字段可直接读取，无需解析文本。
- 索引进度按来源统计：`new` 是新增会话，`updated` 是已有会话更新，`skipped` 是未变更而直接跳过。Codex 仅按列表中的会话 ID 和 `updatedAt` 判断：ID 相同且时间相同就跳过，不读取详情或检查文件；同一时间戳内的内容、状态或元信息变化不触发更新。`--force` 显式重新导入。同一会话按 ID 更新，不会追加成多份；相同内容的嵌入可复用缓存。
- Pi 扫描先比较文件修改时间（mtime）；与索引记录相同时直接跳过，不解析 JSONL 正文。保留相同 mtime 的内容修改不触发更新；`--force` 重新读取文件。
- Codex 导入保留问答正文、工具名称与从调用参数提取的操作线索，不补取延迟工具结果，也不构造工具原文。读取工具结果时再获取并验证可用性，失败会明确报错。
- 嵌入请求按 `batchTokens` 预算、每批最多 32 条发送；向量每累计最多 256 条写入 LanceDB，缓存命中不占嵌入请求。已生成的向量先存入缓存，写入中断后可复用，无需重新嵌入。
- 全来源完整扫描会移除已消失会话的索引；限定 ID、数量或目录的扫描不清理其他会话。

全局 `--json` 保留 `text`，同时提供结构化数据：搜索的 `scope` / `results[]`、时间线的 `messages[]`、会话内搜索的 `matches[]`、原文页的 `raw`、元信息的 `info`。预览包含原文范围、省略计量和分节 ref；工具块包含起止编号、消息数、实际调用数、各工具计数及首尾 ref。`SESS_DATA_DIR` 设置独立数据目录，默认 `~/.local/share/session-search`。

`sess info <会话ID|ref|Pi路径|current>` 返回来源、原生 ID、启动目录、原始定位符、来源提供的文件路径、时间、分支、能力、索引时间和 `native` 元数据。恢复命令同时提供 `cwd`、`argv` 和可复制的 shell 命令，只显示、不执行。来源失效时返回缓存元信息和警告；`--no-refresh` 不加载来源历史，文件是否可读仍单独检查。未暴露的文件路径标为未知。旧索引中的 `native` 字段在该会话下次刷新或导入后补齐。

## Agent 技能（CLI 优先）

技能入口：[`skills/sess/SKILL.md`](skills/sess/SKILL.md)，负责压缩后的当前会话回顾与历史检索。随 npm 包携带，无需另外下载。安装到 `~/.agents/skills/sess`：

```sh
sess skill show                  # 查看随包技能的内容
sess skill install               # 复制技能及参考文档
sess skill install --force       # 升级或覆盖已有技能
```

重复安装相同内容不会改写文件；已有不同内容时需要 `--force`。安装后在 Agent 中重新加载技能或启动新会话，Pi 可用 `/reload`。

```sh
sess current
sess read current --tail 12 --max-chars 2400
sess grep current '先前确认的关键词' -C 1 --limit 4
sess read current --from 100 --count 8
```

`current` 优先使用 `SESS_SESSION_ID=source:session-id`；否则读取 Codex shell 工具注入的 `CODEX_THREAD_ID`，或 Pi 的 `PI_SESSION_FILE` / `PI_SESSION_ID`（文件优先）。Codex 与 Pi 的身份变量同时存在时明确报冲突，需用 `SESS_SESSION_ID` 指定；身份未知时不猜测，Claude 等其他宿主需显式绑定或传完整 ID。新 Pi 会话可直接按文件加载，不依赖全库索引或向量更新。`--tail` 只看有正文的消息，略过纯工具调用与注入上下文。

## MCP（可选）

```json
{
  "mcpServers": {
    "sessions": {
      "command": "/absolute/path/to/session-search/bin/sess",
      "args": ["mcp"]
    }
  }
}
```

提供 `search_sessions`、`read_session`、`search_session`、`session_info`，返回文本和 `structuredContent`。`ops: true` 对应 CLI 的 `--ops`；`not` 对应 CLI 的 `--not`；`textOnly`、`role`、`mergeTools` 对应时间线筛选和合并。客户端和服务端的工作目录可能不同；未知项目时用 `scope: "all"`，或显式传 `cwd`。`current` 绑定的是 MCP 服务进程环境，客户端身份需显式传递；跨客户端共用服务时使用完整 ID。与同名旧工具同时启用时，客户端需要区分工具命名空间。

## 配置与数据

配置保存在数据目录的 `config.json`，建议通过 `sess config` 修改嵌入设置。手动配置示例：

```json
{
  "roots": {},
  "embedding": {
    "enabled": true,
    "provider": "ollama",
    "baseUrl": "http://127.0.0.1:11434",
    "model": "qwen3-embedding:0.6b",
    "revision": "qwen3-embedding:0.6b"
  }
}
```

不含嵌入设置的新配置默认关闭语义搜索；已有的 `embedding.enabled: true` 设置保持启用。未声明 `provider` 的旧配置按 Ollama 处理。OpenAI 兼容服务使用 `provider: "openai"`，并可通过 `apiKeyEnv` 引用密钥环境变量。

`roots.pi` 是会话存储根目录；`roots.codex`、`roots.claude` 是官方接口的项目目录过滤器，不是原始文件存储位置。Pi、Claude 各自的标准环境变量仍由官方 SDK 解析。

- SQLite 是索引状态的权威记录；LanceDB 向量可以重建。内容哈希和输入处理版本隔离嵌入缓存；Ollama 使用模型 digest，OpenAI 兼容服务使用地址、模型、revision 和查询指令区分缓存。
- 问答正文会复制到 SQLite；工具参数和结果保留在来源中。删除来源后，缓存无法恢复工具原文。配置远程 embedding URL 会把索引正文和查询发送到该地址。
- 同一数据目录的索引写入通过 SQLite 跨进程串行；崩溃自动释放锁，未完成向量任务可继续执行。
- 索引和查询分开运行；MCP 不自动扫描全部历史。大批导入后执行 `optimize` 建立 ANN 索引。
- Claude 公共 SDK 不提供完整分支树；Codex 分支以各 thread 呈现。来源未提供的工具结果会明确报错，而不是伪装成“没有命中”。

## 验证

```sh
npm run typecheck
npm test
npm run check:package
```

`check:package` 会打包后在临时目录安装真实 npm 包，验证命令入口、Pi 导入、检索、读取、配置和 TUI worker，并检查安装依赖；临时目录在结束后清理。GitHub CI 在 Linux 和 macOS 执行这些检查。

单元测试覆盖适配器、分支、原文回跳、输出预算、并发刷新、增量更新和真实 LanceDB/MCP 往返。`eval/prompt.txt` 与 `eval/tool.ts` 用于独立代理对照；原工具仅作为只读基线，评测日志写入 `SESS_EVAL_LOG`。检索回归脚本使用本机历史和固定截止时间，不包含跨机器通用语料。

入口：`src/adapters/` 来源接入，`src/segments.ts` 问答投影，`src/store.ts` 元数据与关键词索引，`src/vectors.ts` 嵌入及向量检索，`src/service.ts` 检索与元信息的共享实现，`src/presentation.ts` Markdown 预览与文本呈现。
