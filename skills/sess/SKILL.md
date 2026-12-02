---
name: sess
description: >-
  用 sess CLI 回顾当前会话、找回压缩前的原话与决策，或搜索 Pi、Codex、Claude 历史。
  在用户提到先前讨论，或继续任务时缺少约束、结论和未完成事项时使用。
---

# sess

通过 shell 调用 `sess`。先取少量线索，再按需读取原文；找到足以继续任务的依据就停。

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

省略 `--all` 只搜当前目录。优先使用用户原话；无结果时调整关键词或范围。记得操作线索时加 `--ops`，可查询工具、skill 和目录；调用记录不代表任务成功。

搜索摘录和默认 `read` 是预览。关键事实用 `--view raw` 核实，区分用户决定、助手建议和执行结果；引用会话 ID、消息号或 ref。复述、重复出处不算独立证据，缺失内容保持未知。

## 控制读取量

- `--tail N` 取末尾正文消息；`--from N --count N` 分段读取。`#N` 是消息编号，不是问答轮数。
- `--max-chars` 限制正文预算；有后续页时保留参数并加 `--cursor '<cursor>'`。
- `-排除词` 或 `--not '文本'` 过滤检索段；`--exclude` 排除整场会话。
- `sess info '<会话ID或ref>'` 查看源位置和恢复命令。读取历史不需要启动恢复命令。

交接时只保留任务、约束、已确认决定、未完成项及必要引用，不搬运整段历史。ref 和 cursor 只在同一索引内有效。

绑定失败、索引未命中或需要工具原文时，查 [操作参考](references/operations.md)。其他参数用 `sess <命令> --help`。
