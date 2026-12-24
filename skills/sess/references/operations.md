# 操作参考

## 当前会话绑定

`SESS_SESSION_ID=来源:原生ID` 优先；否则读取 Codex 的 `CODEX_THREAD_ID`，或 Pi 的 `PI_SESSION_FILE` / `PI_SESSION_ID`（文件优先）。Codex、Pi 身份变量同时存在时需显式指定；Claude、Antigravity App／CLI、dsh 需显式绑定。只使用用户或宿主提供的身份，切换会话后同步更新。

```sh
SESS_SESSION_ID='codex:<原生ID>' sess current
sess read /absolute/path/session.jsonl --tail 8
```

## 索引与刷新

跨会话搜索使用索引；已知会话的 `read` / `grep` 默认刷新来源，不等待嵌入。未命中时可定向导入：

```sh
sess index --source pi --ids '<原生ID或片段>' --no-embed
sess stat
```

来源名为 `pi`、`codex`、`claude`、`antigravity`、`dsh`。Antigravity App／CLI 共用 `antigravity`，默认扫描 `~/.gemini/antigravity` 和 `~/.gemini/antigravity-cli`，按 ID 合并并跟随 `app_data_dir` 定位正文；dsh 默认读取 `~/.dsh/sessions`。`roots.antigravity` 可改为指定汇总目录，仍跟随记录的正文位置；`roots.dsh` 指定 dsh 会话目录。两者只读本地历史。CLI 恢复使用 `agy --conversation ID`，App 会话需在 App 中打开；dsh 使用 `dsh --profile tui --resume ID`。

`sess index` 导入全部来源，`sess index --vectors` 补齐已开启的嵌入。`--no-refresh` 读取索引快照。来源缺失或工具结果不可用时报告缺口，不启动历史代理补造结果。

## 读取与筛选

```sh
sess read '<会话ID>' --from 20 --limit 6 --text-only
sess read '<会话ID>' --message 20 --view raw
sess grep '<会话ID>' '关键词' --role user --limit 3
sess grep '<会话ID>' '错误文本' --in tool_results -C 1
sess read '<会话ID>' --message 20 --in tool_calls,tool_results
sess read '<会话ID>' --from 20 --to 25 --view tools --in tool_calls,tool_results
sess read '<会话ID>' --from 20 --to 50 --view tools --in tools --last 6
sess read '<会话ID>' --from 20 --to 50 --view tools --in tools --tool bash --errors-only
sess grep '<会话ID>' 'opIndex' --from 20 --to 50 --in tools
sess read --ref '<工具调用 ref>' --view tools -C 3
sess search 'cat AGENTS.md' --all --source pi --in tool_calls --limit 3
```

`--tail` 自行决定数量，不与 `--limit` 合用。

连续纯工具消息默认合并，`--limit` 按展示项计数，工具块算一项；`--to` 限制工具块的终点，原消息编号不变。读取有可靠边界的同分支助手回复时，输出末尾会附带本轮 `Turn tools:` 计数与 `Tools:` 命令。指定 `--in` 的时间线按原始记录分页，`--view tools` 默认只显示调用；同时选择 `tool_calls,tool_results`（或别名 `--in tools` / `--in all`）时按调用 ID 配对并标注并行批次与工具返回状态，可用 `--last N` 按正序取区间末尾 N 条、`--tool <名>` 按工具名过滤、`--errors-only` 仅看报错记录，预览裁剪不改变 ref 指向的原文。工具调用 ref 的 `-C` 按调用次数取上下文，能区分同一消息中的多次调用；`grep -C` 则按行取上下文。

`search --in tool_calls/tool_results` 逐个扫描已索引会话的源记录，按字面子串匹配，忽略大小写；不做语义搜索，不解释查询中的负词，用 `--not` 排除原始记录。每场会话最多显示 3 个命中；更多细节用 `grep`。输出报告本页扫描数与不可读来源数，cursor 继续尚未扫描的会话；没有命中不能排除来源缺失或会话尚未索引。

`grep` 默认 JavaScript 正则（例如 `'关键词A|关键词B'` 表示二选一），需要字面匹配时加 `-F`；`-E` 是正则别名；可用 `--from`/`--to` 或 `--message` 限定消息编号区间；不接受 `--view`（显式搜工具原文用 `--in all` 或 `--in tools`，命中后用 `read --ref <ref> --view raw` 查看）。重叠上下文合并为窗口，`--limit` 按窗口计数。`--branches all` 包含历史分支。跨会话搜索用 `--source`、`--cwd` 和日期缩小范围；日期对索引搜索作用于检索段，对 `--in` 原文扫描作用于记录时间。`search --not` 排除检索段（`--in` 时排除原始记录），`grep --not` 排除消息，均按忽略大小写的字面子串匹配。

`--view raw` 可与时间线参数合用；`--max-chars` 是一页共享的正文预算，cursor 可从消息中间继续；更改范围或筛选条件时需去掉 `--cursor` 重新查询。`--json` 返回结构化结果，后续页在 `nextCursor`。ref / cursor 不跨数据目录通用。

程序缺失时用 `npm install -g harness-session-search` 安装。详细参数见 `sess <命令> --help`。
