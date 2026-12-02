# Pi 无历史检索评测

用独立 `pi --no-session` 进程检索真实历史，记录逐次模型 usage、sess 命令、工具返回和最终答案。模型使用本机 Pi 默认配置；运行前检查可用凭据和模型设置。扩展关闭其他程序、文件读取和 shell 拼接，仅允许只读 sess CLI。

```sh
npm run build
node --disable-warning=ExperimentalWarning --import tsx eval/pi-search.ts eval/results/pi-run-unique
node --disable-warning=ExperimentalWarning --import tsx eval/pi-search.ts eval/results/pi-guided-unique --guided
node --import tsx eval/pi-search-summary.ts eval/results/pi-run-unique eval/results/pi-guided-unique
```

比较产品代码时，复用旧评测的题目、完整提示词和索引快照，避免把说明变化算成代码收益：

```sh
node --disable-warning=ExperimentalWarning --import tsx eval/pi-search.ts eval/results/pi-after-unique --baseline eval/results/pi-run-unique
node --import tsx eval/pi-search-summary.ts eval/results/pi-after-unique
```

`--baseline` 不与 `--guided` 合用。manifest 记录基线来源和当前工具文件校验和；同模型的多次运行仍有随机性，答案与来源需要人工核验。

每次使用新的结果目录。运行器复制 SQLite 与向量快照、关闭历史上下文自动加载，对 search 限定题目对应的历史截止时间。`--guided` 对同一创建题增加读取语义和停止条件的说明，工具行为不变。题目、截止时间、模型用量与完整 system prompt 见产物 manifest；截止时间只约束检索段，不是逐消息的时间快照。

输出包括每个代理的 `trace.jsonl`、完成消息与工具事件、逐请求 usage 汇总、最终答案。汇总脚本生成可读的 `trajectory.md` 和跨组指标。工具调用按日志计数；输入按每次响应的 `input + cacheRead + cacheWrite` 累加，末轮上下文单独报告。原始 thinking 内容不写入评测事件。

每题最多 14 次调用尝试，超额调用记录错误。基础四组为创建 sess 的两次重复，以及 L40 / VLA、FunSim 节点入口题；补充约定组重复两次创建题。结果目录不会覆盖已有快照。人工验收应核对核心事实和消息出处，并把工具缺陷、模型多余动作与评测器拒绝分别记录。
