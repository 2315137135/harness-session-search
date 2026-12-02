# 绑定与维护

## 当前会话身份

`sess current` 输出绑定后的完整会话 ID、项目目录及活动分支消息数。绑定顺序：

1. `SESS_SESSION_ID=pi:<id>` / `codex:<id>` / `claude:<id>`，适用于宿主明确提供身份的场景。
2. Codex shell 工具注入的 `CODEX_THREAD_ID`，绑定为 `codex:<id>`。这不保证在启动 Codex 的外层终端或 MCP 服务环境中可用。
3. Pi 的 `PI_SESSION_FILE`，直接读取该 JSONL，未索引的新会话也可使用；缺省时使用 `PI_SESSION_ID`。

Codex 与 Pi 的身份变量同时存在时不按先后猜测，改用 `SESS_SESSION_ID` 明确指定。只有在宿主明确标识当前会话后才设置环境变量；没有绑定时使用用户/宿主提供的完整 ID 或文件路径。Claude 等宿主需显式绑定。

```sh
sess read /absolute/path/to/pi-session.jsonl --tail 8
SESS_SESSION_ID='codex:<完整ID>' sess current
```

身份绑定来自进程环境，宿主切换/分叉会话后需同步更新。读取其他历史会话使用显式 ID，不覆盖当前绑定。

## 未命中与刷新

历史搜索使用索引快照；新记录尚未导入时，限定来源/ID 更新关键词索引：

```sh
sess index --source pi --ids '<原生ID或片段>' --no-embed
sess index --source codex --ids '<原生ID或片段>' --no-embed
sess index --vectors
```

`current` 和完整 `source:id` 的单会话读取可以按需导入来源记录；目录全量导入不是回顾当前对话的前置步骤。`sess stat` 查看已导入数量与向量缺口。

来源不可用、工具结果未暴露或文件已删除时，报告缺口，不恢复/启动历史代理来制造一次“读取”。

## 筛选和输出

```sh
sess search '关键词' --cwd /absolute/project --source pi,codex --limit 3
sess search '关键词' --all --before '2026-10-15T00:00:00+08:00' --limit 3
sess search '关键词' --all --exclude 'pi:<完整ID>' --limit 3
sess search 'sess -deja -"旧工具"' --all --limit 3
sess search 'sess' --all --not '测试摘录' --not '引用'
sess info 'pi:<完整ID>'
sess info '<ref>' --no-refresh
sess read '<session-id>' --from 100 --count 8 --text-only --role user
sess grep '<session-id>' 'timeout' -i --branches all --limit 4
sess grep '<session-id>' '做一版' --role user --not '引用'
sess --json read current --tail 8
```

日期筛选作用于检索段的时间范围，不能当作逐消息的严格历史快照。JSON 的 `nextCursor` 是后续页标识；CLI 文本直接给出 `cursor=`。`--data-dir` 或 `SESS_DATA_DIR` 指向独立索引，短 ref 不跨索引通用。

内容排除是忽略大小写的字面子串：`search` 过滤检索段，`grep` 过滤消息；整场会话排除仍用 `--exclude`。查询需要正向词；以减号开头的正向内容可在查询字符串内包双引号，例如 `sess search '"--max-chars"' --all`。

时间线的 `--count` 按合并后的展示项计数，纯工具块占一项；`--no-merge-tools` 可逐条展开。`--from` 和 `--turn` 仍使用原始消息编号。翻页时保留角色、正文筛选和合并参数。

`--from` / `--tail` 可搭配 `--view raw` 逐字读取正文。`--max-chars` 是一页内所有消息共享的正文字符预算；一条消息超过预算时，cursor 从该消息的下一个字符继续。翻页保持原视图。纯工具块仍显示摘要，按输出给出的 `--turn N --include tool_calls,tool_results` 展开工具原文。

`grep --limit` 按合并后的上下文窗口计数。同一消息内重叠或相邻的窗口只展示一次，文本和 JSON 均保留命中行号；超出字符预算时可读 ref 核实原文。

`info` 支持完整会话 ID、唯一片段、ref、Pi JSONL 路径和 `current`。恢复命令含工作目录及参数，只供用户复制执行；来源不可用时返回缓存元信息和警告。`native` 保留来源暴露的元数据，文件路径不由目录规则猜测。旧索引的元数据在单会话刷新或导入时补齐。

程序缺失时先确认 `command -v sess`；可通过 `npm install -g https://github.com/2315137135/harness-session-search/releases/download/v0.1.0/harness-session-search-0.1.0.tgz` 安装。参数细节用 `sess <command> --help`。
