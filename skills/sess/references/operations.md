# 操作参考

## 当前会话绑定

`SESS_SESSION_ID=来源:原生ID` 优先；否则读取 Codex 的 `CODEX_THREAD_ID`，或 Pi 的 `PI_SESSION_FILE` / `PI_SESSION_ID`（文件优先）。Codex、Pi 身份变量同时存在时需显式指定；Claude 需显式绑定。只使用用户或宿主提供的身份，切换会话后同步更新。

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

`sess index` 导入全部来源，`sess index --vectors` 补齐已开启的嵌入。`--no-refresh` 读取索引快照。来源缺失或工具结果不可用时报告缺口，不启动历史代理补造结果。

## 读取与筛选

```sh
sess read '<会话ID>' --from 20 --count 6 --text-only
sess read '<会话ID>' --turn 20 --view raw
sess grep '<会话ID>' '关键词' --role user --limit 3
sess grep '<会话ID>' '错误文本' --in tool_results -C 1
sess read '<会话ID>' --turn 20 --include tool_calls,tool_results
```

连续纯工具消息默认合并，`--count` 按展示项计数，工具块算一项；原消息编号不变。工具原文需按消息号或 ref 读取，不能给时间线加工具 include。`grep` 默认固定字符串，正则需加 `--regex`；重叠上下文合并为窗口，`--limit` 按窗口计数。

`--branches all` 包含历史分支。`--source`、`--cwd` 和 `--before` / `--after` 缩小搜索范围；日期筛选作用于检索段，不是逐消息快照。`search --not` 排除检索段，`grep --not` 排除消息，均按忽略大小写的字面子串匹配。

`--view raw` 可与时间线参数合用；`--max-chars` 是一页共享的正文预算，cursor 可从消息中间继续。`--json` 返回结构化结果，后续页在 `nextCursor`。ref / cursor 不跨数据目录通用。

程序缺失时用 `npm install -g harness-session-search` 安装。详细参数见 `sess <命令> --help`。
