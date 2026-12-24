---
name: sess
description: >-
  用 sess CLI 浏览近期或当前工作区的会话、找上一场会话、回顾当前会话，或搜索 Pi、Codex、Claude、Antigravity App／CLI、dsh 历史原话与决策。
  在用户要看历史会话、提到先前讨论，或继续任务时缺少约束、结论和未完成事项时使用。
---

# sess

通过 shell 调用 `sess`。先取少量线索，再按需读取原文；找到足以继续任务的依据就停。

## 具名代理

Pi 已声明当前代理身份时，回忆自己的工作先限定代理并排除本场。先查当前目录，跨目录时加 `--all`。

```sh
sess list --agent self --exclude current --limit 3
sess search '关键词' --agent self --exclude current
sess agents
sess search '关键词' --agent 小河 --all
```

`sess current` 可核对本场归属。`self` 需要宿主绑定的具名会话，临时会话直接用名字。查别人的工作时标明来源，用原文区分提议、用户决定与实际结果。找不到记录时说明已查范围。

## 浏览会话（无需关键词）

```sh
sess list --limit 5                       # 当前目录近期会话
sess list --all --source codex --limit 5  # 跨目录，限定来源
sess list --exclude current --limit 1     # 本目录最近更新的其他会话
sess read '<会话ID>' --tail 8             # 核对标题后按 ID 读取
```

`list` 和 `search` 首页会尝试刷新宿主绑定的当前会话，失败时仍查已有索引。用 `--no-refresh` 跳过刷新，缺其他会话时运行 `sess index`。

按最后更新时间倒序；`--cwd` 指定精确目录，`--after` / `--before` 按更新时间筛选。`--exclude current` 需要明确宿主绑定；“上一场”指最近更新的其他会话。用返回的 cursor 与原参数翻页；期间索引发生变化时，需完整列表就从首页重读。

## 回顾当前会话

```sh
sess current
sess read current --tail 8 --max-chars 2400
sess grep current '关键词' -C 1 --limit 3
sess grep current '关键词A|关键词B' --role user --limit 3
sess grep current -F 'a.b[0]' --limit 3
```

`current` 必须来自宿主绑定；未知时使用明确的 `来源:原生ID` 或 Pi JSONL 路径，不把最近修改的会话当成当前会话。不需要先全库索引。

## 搜索历史

```sh
sess search '关键词' --all --limit 3
sess read --ref '<ref>' --view raw --max-chars 1600
sess grep '<会话ID>' '关键词' -C 1 --limit 3
```

省略 `--all` 只搜当前目录。优先使用用户原话；无结果时调整关键词或范围。`--ops` 加搜工具、skill 和目录的索引摘要，不覆盖完整命令与输出；核对实际行为用 `search '文本' --in tool_calls` 或 `--in tool_results`，按需读取已索引会话的源记录，会更慢。已知会话时优先 `grep SESSION '文本' --in tool_calls`（或 `--in all` 显式同搜对话与工具、`--in tools` 仅搜调用与结果）。`grep` 默认 JavaScript 正则，`a|b` 表示二选一；需要字面匹配时加 `-F`，不接受 `--view`（命中后用 `read --ref <ref> --view raw` 看原文）。调用记录不代表任务成功。

工具调用命中后，`sess read --ref '<ref>' --view tools -C 2` 查看前后各两次调用；`--view raw` 核验原始参数。

搜索摘录和默认 `read` 是预览。关键事实用 `--view raw` 核实，区分用户决定、助手建议和执行结果；引用会话 ID、消息号或 ref。复述、重复出处不算独立证据，缺失内容保持未知。

## 控制读取量

- `--tail N` 取末尾正文消息；`--from N --to M` 限定消息编号范围（含两端）。`--limit N` 限展示项数，合并的工具块算一项；`#N` 不是问答轮数。
- `read SESSION --from N --to M --view tools` 查看紧凑调用列表；加 `--in tool_calls,tool_results`（别名 `--in tools`）按调用 ID 配对展示调用、返回状态与短结果，可配合 `--last N` 直看区间末尾 N 条、或 `--tool bash` / `--errors-only` 过滤。读取助手交付报告时也会附带本轮调用计数与同分支 `Tools:` 入口。原文读取用 `--view raw --in ...`，范围参数同样可用。
- `grep` 同样支持 `--from N --to M` 或 `--message N-M` 限定消息区间，便于只在单轮范围内搜工具原文。
- `--max-chars` 限制正文预算；有后续页时保留原参数并加 `--cursor '<cursor>'`，调整范围或筛选时去掉 `--cursor`。
- `--message 118-122` 等于 `--from 118 --to 122`；`--around 121 -C 2` 读取消息号附近范围。
- `-排除词` 或 `--not '文本'` 过滤检索段；`--exclude` 排除整场会话。
- `sess info '<会话ID或ref>'` 查看源位置和恢复命令。读取历史不需要启动恢复命令。

交接时只保留任务、约束、已确认决定、未完成项及必要引用，不搬运整段历史。ref 和 cursor 只在同一索引内有效。项目简称、黑话或热点目录导航可用 `sess dict`。

绑定失败、索引未命中或需要工具原文时，查 [操作参考](references/operations.md)。其他参数用 `sess <命令> --help`。
