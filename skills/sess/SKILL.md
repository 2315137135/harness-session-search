---
name: sess
description: >-
  用 sess CLI 浏览近期或当前工作区的会话、找上一场会话、回顾当前会话，或搜索 Pi、Codex、Claude、Antigravity App／CLI、dsh 历史原话与决策。
  在用户要看历史会话、提到先前讨论，或继续任务时缺少约束、结论和未完成事项时使用。
---

# sess

通过 shell 调用 `sess`。先取少量线索，再按需读取原文；找到足以继续任务的依据就停。

## 浏览会话（无需关键词）

```sh
sess list --limit 5                       # 当前目录近期会话
sess list --all --source codex --limit 5  # 跨目录，限定来源
sess list --exclude current --limit 1     # 本目录最近更新的其他会话
sess read '<会话ID>' --tail 8             # 核对标题后按 ID 读取
```

按最后更新时间倒序；`--cwd` 指定精确目录，`--after` / `--before` 按更新时间筛选。只列已索引记录，缺新会话时运行 `sess index`。`--exclude current` 需要明确宿主绑定；“上一场”指最近更新的其他会话。用返回的 cursor 与原参数翻页；期间索引发生变化时，需完整列表就从首页重读。

## 回顾当前会话

```sh
sess current
sess read current --tail 8 --max-chars 2400
sess grep current '关键词' -C 1 --limit 3
```

`current` 必须来自宿主绑定；未知时使用明确的 `来源:原生ID` 或 Pi JSONL 路径，不把最近修改的会话当成当前会话。不需要先全库索引。

## 搜索历史

```sh
sess search '关键词' --all --limit 3
sess read --ref '<ref>' --view raw --max-chars 1600
sess grep '<会话ID>' '关键词' -C 1 --limit 3
```

省略 `--all` 只搜当前目录。优先使用用户原话；无结果时调整关键词或范围。`--ops` 加搜工具、skill 和目录的索引摘要，不覆盖完整命令与输出；核对实际行为用 `search '文本' --in tool_calls` 或 `--in tool_results`，按需读取已索引会话的源记录，会更慢。已知会话时优先 `grep SESSION '文本' --in tool_calls`。调用记录不代表任务成功。

工具调用命中后，`sess read --ref '<ref>' --view tools -C 2` 查看前后各两次调用；`--view raw` 核验原始参数。

搜索摘录和默认 `read` 是预览。关键事实用 `--view raw` 核实，区分用户决定、助手建议和执行结果；引用会话 ID、消息号或 ref。复述、重复出处不算独立证据，缺失内容保持未知。

## 控制读取量

- `--tail N` 取末尾正文消息；`--from N --to M` 限定消息编号范围（含两端）。`--limit N` 限展示项数，合并的工具块算一项；`#N` 不是问答轮数。
- `read SESSION --from N --to M --view tools` 查看紧凑调用列表；加 `--in tool_calls,tool_results` 查看短结果。原文读取用 `--view raw --in ...`，范围参数同样可用。
- `--max-chars` 限制正文预算；有后续页时保留参数并加 `--cursor '<cursor>'`。
- `-排除词` 或 `--not '文本'` 过滤检索段；`--exclude` 排除整场会话。
- `sess info '<会话ID或ref>'` 查看源位置和恢复命令。读取历史不需要启动恢复命令。

交接时只保留任务、约束、已确认决定、未完成项及必要引用，不搬运整段历史。ref 和 cursor 只在同一索引内有效。项目简称、黑话或热点目录导航可用 `sess dict`。

绑定失败、索引未命中或需要工具原文时，查 [操作参考](references/operations.md)。其他参数用 `sess <命令> --help`。
