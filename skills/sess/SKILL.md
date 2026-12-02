---
name: sess
description: >-
  用 sess CLI 回顾当前会话、压缩后找回遗漏的原话与决策，或搜索 Pi/Codex/Claude 历史会话。
  用户提到“之前说过”“接着上次”“第 N 条消息”，或继续工作时发现上下文缺少约束、结论、未完成事项时使用。
---

# sess

通过 shell 调用 `sess`，优先 CLI，不依赖 MCP 或专用检索工具。先取短线索，再按需展开原文。

## 回顾当前会话

1. 确认身份：`sess current`。`current` 来自宿主绑定；未知时传明确的 `source:session-id` 或 Pi JSONL 绝对路径，不把最近修改的会话当成当前会话。
2. 有明确线索就搜正文；只剩模糊进度时先看末尾时间线：

   ```sh
   sess grep current '用户说过的关键词' -C 1 --limit 4 --max-chars 1600
   sess read current --tail 12 --max-chars 2400
   sess read current --from 100 --count 8 --max-chars 2000
   ```

3. 用命中的 ref 核实缺失的约束、决定或执行结果：

   ```sh
   sess read --ref '<ref>' --max-chars 1200
   sess read --ref '<ref>' --view raw --max-chars 1600
   ```

恢复到足以继续当前任务就停。区分用户已确认的决定、助手建议、实际执行结果；缺失的原文保持未知。恢复出的短记录只保留任务、硬约束、已确认决定、未完成项，以及必要的会话 ID / ref。

压缩前若需保留交接线索，把上述短记录与已知会话 ID 放入交接内容；压缩后针对缺口检索，不把全部历史重新塞进上下文。默认读取活动分支，怀疑回退或分叉时加 `--branches all`。

## 搜索历史会话

1. 用用户原话、项目名和具体动作查候选，先取 3 个：

   ```sh
   sess search 'FunSim 右键和拖线统一创建节点' --limit 3
   sess search 'FunSim 右键和拖线统一创建节点' --all --limit 3
   sess search 'sess -deja -pisess' --all --limit 3
   sess search '用 xmind 整理成都项目资料' --ops --all --limit 3
   ```

   默认只搜启动目录与当前 cwd 相同的会话；项目未知、换过目录或当前目录无结果时用 `--all`。
   记得聊过什么，照常搜；记得操作过什么，加 `--ops`，工具、skill、命令和目录直接写进查询。正文仍参与搜索，操作线索附原始调用 ref，可照常读取核实；加载或调用记录不代表任务成功。

2. 读取相关 ref；若长回答只需一个名字或路径，先在该会话精确定位：

   每条搜索结果由一层 `<result>` 包裹，属性包含会话 ID、cwd 和命中来源。内部按消息号展示相关用户消息、命中摘录与操作线索，命中项标注“命中”，每项旁有 `ref="…"`。消息之间标明跳过的编号和数量，关联出处另列。按要核实的内容选择 ref。

   ```sh
   sess grep '<session-id>' '节点选择器' -C 1 --limit 3
   sess grep '<session-id>' 'NodePicker|node_picker|TASK-[0-9]+' --regex --limit 4
   sess read --ref '<ref>' --view raw --max-chars 1200
   ```

3. 关键事实经原文核实后，回答结论并给出会话 ID 与消息号。搜索摘录是线索，不作为独立结论。若命中的是近期复述/测试而非原始讨论，用项目、动作或时间缩小范围，找到原始依据后停止。

## 按需展开

- `--tail N` 取末尾 N 条有正文的消息，略过纯工具调用和注入上下文，仍保留原消息号。`--from N` 从指定编号向后看时间线。
- 时间线默认将连续纯工具消息合并为 `#起点~#终点 tool ×次数`，`--count` 按展示项计数，工具块算一项。`--no-merge-tools` 逐条展示；只看正文用 `--text-only`，定位原始需求可加 `--role user`。`grep` 也支持 `--role`。
- `read` 默认是 Markdown 分节预览；`--view raw` 是逐字原文，也支持 `--from` / `--tail` 时间线。原文按页共享 `--max-chars` 正文预算，消息未读完时用同参数加 cursor 继续。只核对一条消息用 `--turn N --view raw`。`#N` 表示用户/助手消息编号，不是完整问答轮数。
- 纯工具消息的 ref 没有对话正文，返回说明和工具展开命令；工具合并块也提供展开入口。读取参数和结果用 `--turn N --include tool_calls,tool_results`，不能将工具 include 用于时间线。
- 预览在各省略处标明字符数，总量保留在 JSON 中；原文页标明剩余字符数。继续时保留同一请求参数并加 `--cursor '<cursor>'`。
- `search` 的 `-词语`、`-"短语"` 和可重复的 `--not '<文本>'` 排除含该字面子串的检索段，忽略大小写，不排除整场长会话；`--exclude` 按完整 ID 排除会话。`grep --not` 则按消息排除。
- `sess info '<会话ID或ref>'` 查看原生 ID、来源路径、分支、索引时间、harness 元数据及恢复命令；只显示命令，不启动历史代理。`--no-refresh` 查看索引元信息，来源缺失时保留已知信息并标明缺口。
- `--json` 除文本外，还返回 `results`、`messages`、`matches`、`raw` 或 `info`；优先读取结构化的消息号、ref 和省略计量。
- 工具证据：`sess grep '<session-id>' '报错原文' --in tool_results -C 1 --limit 3`。参数用 `--in tool_calls`。命中 ref 可直接读取。
- `grep` 合并同一消息、同一内容部分内重叠或相邻的上下文，保留全部命中行号；`--limit` 按窗口计数，ref 指向窗口的首个命中。
- `read` / `grep` 默认刷新指定会话，不等向量生成；`--no-refresh` 使用已索引正文快照，工具原文仍依赖来源。
- 相同命中会合并出处，优先来源标记的 active，否则 latest；related 是相同内容的关联备选，不是多份独立证据。不同分支的修订仍需分别核对。
- 短 ref 和 cursor 均为 18 字符，在同一数据目录内跨进程有效，跨压缩交接时同时保留会话 ID。原文仍存在时，模型上下文压缩不会删掉可检索的旧消息。

当前会话绑定、索引未命中或更多筛选参数需要处理时，再读 [references/operations.md](references/operations.md)。
