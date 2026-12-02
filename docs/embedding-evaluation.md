# 内置嵌入检索实验

## 结果与建议

2026-12-02 实测：当前 ONNX INT8 方案下，两个小模型均未达到本轮预设的默认替换条件。E5 比 BGE 更适合作为后续中文轻量方案的候选，默认检索仍建议保留 Qwen 的质量水平。

| 模型                       |  纯向量 Hit@1 |  纯向量 Hit@5 | 现有混合 Hit@5 | 现有混合 Hit@10 |
| -------------------------- | ------------: | ------------: | -------------: | --------------: |
| Qwen3-Embedding-0.6B       | 55/72 · 76.4% | 69/72 · 95.8% |  66/72 · 91.7% |   67/72 · 93.1% |
| multilingual-e5-small INT8 | 33/72 · 45.8% | 48/72 · 66.7% |  49/72 · 68.1% |   52/72 · 72.2% |
| bge-small-zh-v1.5 INT8     | 20/72 · 27.8% | 35/72 · 48.6% |  45/72 · 62.5% |   48/72 · 66.7% |

同一语料上的纯关键词搜索 Hit@5 为 32/72（44.4%）。

| 查询类型（各 24 题） | Qwen 纯向量／混合 Hit@5 | E5 纯向量／混合 Hit@5 | BGE 纯向量／混合 Hit@5 |
| -------------------- | ----------------------: | --------------------: | ---------------------: |
| 关键词               |          23/24 ／ 23/24 |        23/24 ／ 24/24 |         16/24 ／ 22/24 |
| 中文改述             |          23/24 ／ 20/24 |        18/24 ／ 18/24 |         16/24 ／ 17/24 |
| 英文找中文记录       |          23/24 ／ 23/24 |          7/24 ／ 7/24 |           3/24 ／ 6/24 |

英文查询占测试集的三分之一，不代表日常查询占比。只看 48 道中文题，混合搜索 Qwen 命中 43 道（89.6%），E5 命中 42 道（87.5%），BGE 命中 39 道（81.3%）。E5 在关键词明确时表现较好，但中文改述的纯向量命中比 Qwen 少 5 道；跨语言检索差距更大。

绕过当前绝对和相对相似度门槛后，E5 混合 Hit@5 仍为 49/72，BGE 仍为 45/72，因此不能仅靠调整这些门槛补足本轮差距。Qwen 在这一诊断下从 66/72 提高到 69/72，说明当前过滤门槛也值得另行验证；本轮未测试无答案查询，尚不能据此修改生产门槛。

以下例子说明损失来自大语料中的排名区分能力：

- E5 查询“播放器菜单配置是替换文件还是临时叠加参数”的中文改述可找到目标，但对应英文查询的纯向量目标排名为 108。
- “讨论插件、模板只有几十个条目，是否需要搜索引擎”的中文改述，E5 纯向量目标排名为 20。
- “把右键和拖线落空统一为节点选择器”的英文查询，BGE 纯向量目标排名为 25。

附加合成自检中，E5 和 BGE 均正确匹配 4/4 组英文查询与中文短文；同一短文单条与批量推理向量的余弦相似度分别为 0.9967、0.9951。自检支持基本检索链路可工作，不代表量化和切块方式已经最优。本轮结果适用于所测 ONNX 权重、运行库和切块方案，不应推广为所有精度或运行后端下的模型结论。

## 资源与时间

硬件为 Intel Core Ultra 9 285K、62 GiB 内存，ONNX 使用 CPU、6 个 intra-op 线程、1 个 inter-op 线程。探针为下载完成后的新 Node.js 进程。

| 模型              | 下载缓存总量 | 加载后 RSS | 短查询中位数／P95 |            全库子块数 |
| ----------------- | -----------: | ---------: | ----------------: | --------------------: |
| BGE INT8          |      24.5 MB |    157 MiB |      2.0 / 2.6 ms |                25,205 |
| E5 INT8           |     135.4 MB |    505 MiB |      2.4 / 3.0 ms |                22,407 |
| EmbeddingGemma Q4 |     218.7 MB |    501 MiB |    20.0 / 24.4 ms | 7,485（仅生成 64 块） |

RSS 包含 Node.js 与推理运行库；完成短查询后，BGE 约为 164 MiB，E5 约为 556 MiB，Gemma 约为 557 MiB。32 个不同长度正文样本按长度分批推理的峰值 RSS，分别约为 464、951、1,325 MiB。模型文件小不等于运行时常驻内存同样小。

本次全库累计嵌入时间，BGE 为 449 秒，E5 为 927 秒，不含分词、下载、向量库写入。两者曾并行运行，不能将该时间当作严格的独占机器速度对比。子块浮点向量文件分别约为 51.6 MB 和 34.4 MB；作为对照，Qwen 的 7,481 个原始块按 1,024 维 float32 计算约为 30.6 MB，短窗口增加的块数会抵消部分低维向量的存储收益。

Gemma 的 64 块试跑累计推理约 146 秒；另一组按长度分批的 32 块样本约 30 秒。长正文吞吐明显低于两个小模型，因此本轮未完成其全库嵌入，也没有 Gemma 的召回率结论。

完整本机结果位于 `eval/results/embedding-recall-20261202/`。

## 测试口径

语料取自本机历史索引的独立快照。只保留更新时间早于 `2026-11-30T00:00:00+08:00` 的会话，以及活动分支的正文块；不使用操作线索。共 1,793 个会话、7,481 个原始正文块，约 1,448 万字符。

测试集有 24 个主题，每个主题三道题：关键词、中文改述、英文查询，共 72 道题。题目和原始目标会话在生成候选模型向量之前确定，标注文件通过 `--tasks` 指定，内容为含 `id`、`target` 和三条 `queries` 的数组；`target` 为原始会话 ID 的唯一片段。个人历史标注不随仓库发布。模型下载之外，实验数据均在本机处理。

主指标是严格的目标会话 `Hit@1/5/10`：预先指定的原始会话是否进入前 k 个结果。它衡量找回特定历史会话的能力，不是对所有相关会话做穷尽标注后的召回率。24 个主题是人工选择，同一主题的三种查询存在相关性，不应将 72 题当作 72 个独立随机样本。

这轮的初步接受条件是：现有混合搜索 `Hit@5 ≥ 90%`，且比当前 Qwen 下降不超过 5 个百分点。该条件用于候选筛选，不代表对其他用户历史库的质量保证。

## 模型与切块

| 模型                  | 运行方式                        | 文档与查询处理                                                    |
| --------------------- | ------------------------------- | ----------------------------------------------------------------- |
| Qwen3-Embedding-0.6B  | 当前 Ollama Q8_0 缓存，1,024 维 | 使用已有完整正文块；查询使用 sess 当前的检索指令                  |
| bge-small-zh-v1.5     | ONNX INT8，512 维               | CLS 池化；查询加中文检索指令                                      |
| multilingual-e5-small | ONNX INT8，384 维               | Masked mean 池化；文档加 `passage: `，查询加 `query: `            |
| EmbeddingGemma 300M   | ONNX Q4，768 维，仅速度试跑     | 使用导出的 `sentence_embedding`；文档和查询使用模型要求的检索前缀 |

E5 和 BGE 按各自分词器切成最多 448 个正文 tokens 的窗口，相邻窗口重叠 64 tokens。加前缀、特殊 token 后逐块检查不超过 512 tokens，不依靠截断压缩输入。Gemma 使用 1,900-token 窗口、128-token 重叠，检查上限为 2,048。

子块得分取最大值回收到原始正文块；纯向量的会话排名再取会话内最高分。所有向量归一化，使用精确余弦计算，不混入 ANN 近似索引误差。

混合搜索把前 200 个原始正文块候选交给正式的 `SessionService.search`，复用当前关键词索引、相似度门槛、RRF 融合、内容去重和会话排名。实验没有修改正式搜索逻辑。比较包含模型各自需要的切块和量化方式，不是只隔离模型参数的实验。

结果另保留两项诊断：

- `rankOnlyHybridIds`：保持向量排名，将候选余弦值替换为接近 0.99 的递减分数，绕过当前绝对值和相对值门槛，其他正式搜索行为保留。它只用于定位门槛影响。
- `rankRrfIds`：对关键词前 20 个会话与向量前 200 个会话做等权 RRF，是单独的排名诊断，不代表正式混合搜索。

测试集没有“历史中不存在答案”的查询，不能据此证明降低门槛后的误召回可接受。

## 复跑

要求 Node.js 24、独立的查询标注文件，当前历史库已有完整的 Qwen 向量缓存。实验运行库单独安装，不改变产品依赖：

```bash
npm run build
npm install --prefix /tmp/sess-embed-experiment --no-audit --no-fund @huggingface/transformers@4.3.2

node eval/embedding-recall.mjs --stage prepare --tasks /path/to/tasks.json --out eval/results/embedding-recall
node eval/embedding-recall.mjs --stage embed --model bge --out eval/results/embedding-recall
node eval/embedding-recall.mjs --stage embed --model e5 --out eval/results/embedding-recall
node eval/embedding-recall.mjs --stage score --model all --out eval/results/embedding-recall

node eval/embedding-probe.mjs --model bge --out eval/results/embedding-recall
node eval/embedding-probe.mjs --model e5 --out eval/results/embedding-recall
```

可用 `--data` 指定原始索引目录，`--runtime` 指定独立运行库，`--threads` 指定 ONNX CPU 线程数。`prepare` 会复制 SQLite，随后只裁剪实验副本；原库不写入。重复执行 `embed` 会从批次检查点继续，复用同一目录前应保持语料、模型和切块参数一致。

Gemma 可选试跑：

```bash
node eval/embedding-recall.mjs --stage embed --model gemma --limit 64 --out eval/results/embedding-recall
node eval/embedding-probe.mjs --model gemma --out eval/results/embedding-recall
```

下载的是本地模型缓存。每次探针使用新 Node.js 进程，加载时间不含下载；RSS 包含 Node.js、分词器和推理运行库，不能等同于权重大小。全库嵌入曾并行运行不同模型，累计嵌入时间只作为该次实测记录，不作为严格的跨模型速度基准。

`manifest.json` 记录语料 hash 和测试口径，`results.json` 记录逐题排名，`summary.json` 记录分组指标，`*.performance.json` 记录下载文件、切块与批处理，`*.probe-results.json` 记录查询延迟和内存。实验目录包含私人会话正文和数据库，位于 Git 忽略的 `eval/results/` 下。

## 模型资料

- [BGE-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5) · [ONNX 权重](https://huggingface.co/Xenova/bge-small-zh-v1.5)
- [Multilingual E5-small](https://huggingface.co/intfloat/multilingual-e5-small) · [ONNX 权重](https://huggingface.co/Xenova/multilingual-e5-small)
- [EmbeddingGemma ONNX](https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX)
