# baleen-memory · 鲸须记忆

借鲸须的意思：鲸吞进一大口海水，再用须板把能吃的东西滤出来——记忆也一样，不是什么都留，留下的还要一遍遍过滤。

给个人 AI 助理用的**本地记忆闭环**：一条记忆被存下、被召回、被主人认可/否定、慢慢变旧、最后安静退场——整套都在一个 SQLite 文件里，离线可跑。

> v0.1，早期版本。

## 它不是

- 不是企业级知识库，也不是 RAG 全家桶
- 没上任何公开榜单。目前只有一份自跑的盲测（见「评测」），数字不好看，但没作弊
- 默认走**关键词**召回；向量 + RRF 混合是可选的一路（`src/vector.mjs`，要 Ollama）

## 快速开始

只需要 Node.js（>= 22.5，内置 `node:sqlite`）：

```bash
node demo/demo.mjs
```

它会跑一遍完整闭环：存 3 条事实 → 召回（返回命中的真实 id）→ 主人说一句「对呀」→ 那条的 confidence 被巩固 → 另一条旧事实衰减到阈值后软退场。

```bash
npm test   # 单测 20 条：闭环 / 感受 / 双时态 / 反思回看 / 近期权重 / 去重 / 冲突 / 多跳
```

### 向量 / 混合召回（可选）

`src/vector.mjs` 里带了向量那一路：默认调本地 Ollama 的 `qwen3-embedding:8b`（可用 `WHALE_EMBED_MODEL` / `OLLAMA_URL` 改）。

```js
import { vectorizeFacts } from './src/vector.mjs';
await vectorizeFacts(db);                              // 给现行事实补向量
const r = await recall(db, '…', { mode: 'hybrid' });    // 关键词 + 向量，RRF 融合
```

不跑向量也不影响其它功能（默认 `kw`）。

### 反思 · 回看 · 感受层 · 双时态

- `src/reflect.mjs`：从「观察」类事实 + 旧观点里提炼/修正 `观点·推测`（JSON 数组，confidence 门槛 0.55，最多 3 条；修正旧观点走双时态）。`reflect(db, {dry:true})` 先看候选。
- `src/retrospect.mjs`：翻约 30 天前的日记（**「梦」那节去掉，不算证据**）+ 当时的事实/决定 + 旧观点，让模型复盘「应验了没」，最多写 2 条 `观点·推测`。
- `src/feel.mjs`：感受层 `feels` 表——mood / energy / 一句为什么 / tags。事实记「是什么」，这里记「当时什么滋味」。
- `src/revise.mjs`：`supersede(db, oldId, newId)` / `reviseText(db, oldId, '新的说法')` —— 旧事实写 `valid_to` + `superseded_by`，**原文不删**，搜索不再返回它。
- `src/llm.mjs`：`askLLM(prompt)` —— 本机 Strata(8080) 在跑就用它，不在就退回 Ollama（默认 qwen3:14b）。测试里用假的 `ask` 注入，不连模型。

### 评测脚本

`eval/locomo-retrieval.mjs`（不含数据集，需自己下 LoCoMo）+ 结果区间见 `eval/README.md`。

## 闭环

```
 存事实 ──► 召回(查关键词/向量) ──► 注入给模型，同时记下【真正命中的 id】
               ▲                                  │
               │                                  ▼
          置信度/权重  ◄── 强信号反馈 ◄── 主人说「不对/记错了」或「对呀/没错」
               │                （只认同一会话、10 分钟内、最近一次召回）
               ▼
          按周衰减 confidence ──► ≤0.1 且从未被巩固 ──► 写 valid_to 退场（原文不删）
```

## 几个设计决定

1. **事实 = 一句话 + 元数据**。双时态：`valid_from` / `valid_to` / `superseded_by`；失效不删，能回查。
2. **召回留痕要真 id**。不是从注入文本里反查——召回函数自己知道命中了谁，直接写进 `recall-log.jsonl`：`{ts, kind, key, ids}`。`key` 是会话标识，防止 A 会话的「对呀」记到 B 会话头上。
3. **反馈只认强信号**。只认短句（认可 ≤14 字、否定 ≤20 字）；长句、含糊一律不动。同一次召回只记一次。
   - 认可（positive）：`use_ok+1`、`confidence += 0.1×(1−confidence)`、`reinforcements+1`
   - 否定（negative）：`use_bad+1`、`use_score−0.2`、`weight×0.9`、`importance−1`、`confidence−0.2`
4. **置信度衰减借自 [agentmemory](https://github.com/rohitg00/agentmemory)**（`src/functions/lessons.ts`）：weekly `−0.05`，不足一周不动；`confidence ≤ 0.1` 且 `reinforcements === 0` 就退场。我们只保留它的机制，不搬它的代码。
5. **底色不衰减**。`pinned`、`tier=core`、`importance ≥ 4`、`expire_at` 非空，以及 规则/偏好/关系/决定/边界 类，一律不参与自动衰减；带「身份/人设/边界/核心/锚/规则/名字/主人」字样的事实也会被保护。
6. **每次改动留痕**：`fact_audit`（op、旧值、新值、原因）。

## 向别人学的两招（已落地，想法来自 dsh-meow-memory，代码自己写）

看了 [Phant0Meow/dsh-meow-memory](https://github.com/Phant0Meow/dsh-meow-memory)（MITNC-1.0，只学思路不抄代码）之后加的两条：

1. **召回分 × 近期权重**（`src/store.mjs`）：`score = 原始分 × (0.5 + 0.5·e^(−闲置天数/30))`；`last_used` 没有就用 `created_at`（看多久没用过，不看多久没被编辑）。
   豁免：`importance ≥ 3` 或 **超级匹配**（原始分 ≥ 本轮最高分 85%）的不打折。
2. **已见 id 不重复注入**（`src/inject.mjs`）：`createSessionInjector(db, {sessionKey, seenFile})`
   - `longTerm()`：首轮整块给 pinned / core 的常驻记忆，只给一次；
   - `onMessage(q)`：之后每条消息只注入「这个会话没见过」的命中，id 记在 seen 文件里；
   - `reset()`：上下文压缩后释放已见，让它们能被重新召回。
   不同会话各有一张已见表。

## 冲突自动失效 & 图谱多跳（实验阶段，代码已写）

- `src/conflict.mjs`：新事实找候选（**关键词重叠 ≥2**，top-8；向量余弦只做排序参考——真库上无关事实的余弦也常 >0.9，不能当门槛）→ 小模型判 `contradict | update | duplicate | unrelated`。
  **置信 ≥0.75 且模型明确说 keep=B（留新的）才**把旧的写 `valid_to` + `superseded_by`，写 `fact_audit` 和 `edges(supersedes)`；pinned / core / importance≥4 / 规则 / 边界 / 观点 只报告；0.5~0.75 只报告；`rollbackConflict(db, ts)` 可按批次回滚。**默认干跑**。
  `node src/conflict.mjs --db ./mem.db --since-hours 24`（干跑）加 `--apply` 才写。
- `src/graph.mjs`：`buildSemanticEdges`（向量近邻建边）、`subgraph`（≤2 跳、≤200 节点）、`ppr`（α=0.15）、`multiHopRecall(db, q)` —— 基础召回当种子，PPR 重排取 top-k；非种子命中带 `vianote`（「经 #id（semantic）关联」）。
- **2026-12-30 真库干跑校准**：① 向量余弦在真实短事实上普遍 >0.9（无关的也高）→ 不能当门槛，候选只认「关键词重叠 ≥2」，余弦只做排序参考（并修掉 NaN）；② judge prompt 收紧：「B 只是补充、可以同时成立」一律 unrelated，只有取代/矛盾才 contradict/update——否则模型会把补充误判成 update；③ 拷贝实库干跑 7 天 208 对，抽前 12 对全是 unrelated（没有误杀）；在副本里伪造「三分糖 → 现在要全糖」→ judge 判 contradict 0.95 → would-supersede。**仍未对实库 --apply**。
- **多跳第二轮校准（2026-12-30，真库 6 题）**：种子不能只看分数比例（Q1 低分全是噪声要丢，Q5 好命中也是一半分要留）→ 加「图上有没有边」：基础分 ≥ 最高×0.6 或（≥×0.3 且度数 ≥2）才当种子；`beta` 0.5→0.25；PPR 转移乘 `度^-0.3` 抑制 hub；`decodeVec` 支持 float16（真库 fact_vec 是 f16 存的，之前当 f32 解出假余弦）。结果：「显卡被干崩了之后怎么处理的」从杂项堆里拉出 #1058→排第 2；「显存不够的时候怎么办」的 #1058/#1013 稳在 4/5 名（但前三名的基础噪声未清）。
- 状态：都只有假模型 / 合成链的单测（冲突 4 条、多跳 4 条），**没在真实库上跑过，阈值未调**；`buildSemanticEdges` 是 O(n²)，先只对近 7 天的新事实做。
- 设计稿：[docs/DESIGN-conflict-and-multihop.md](./docs/DESIGN-conflict-and-multihop.md)

## 评测（如实说话）

- 我一开始自己出题、拿自己的 14B 从事实里造句来测召回，跑了 40 题，向量 R@1 82.5%——**不盲，虚高**（题目会抄原词）。
- 后来换成外部盲测：LoCoMo（snap-research/locomo）单对话逐回合当记忆，用我们的向量模型 qwen3-embedding:8b 做 top-k，看金标证据有没有进 top-k。5 个对话、997 题：

| 指标 | 结果 |
|---|---|
| Recall@1 | 28.8% |
| Recall@5 | 56.1% |
| Recall@10 | 65.7% |
| Recall@20 | 74.5% |
| MRR | 0.414 |

（英文数据 + 仅向量一路 + 原始对话回合当记忆，不是中文事实整理的全链路；但它是盲的，所以拿它说话。）

## Roadmap

- [x] 向量 + 关键词混合召回（RRF）——权重还没调
- [x] `reflect`（从观察里提炼观点）/ `retrospect`（回看一个月前的判断应验了没）
- [x] 感受层 `feel` / 双时态修订 `revise` / 测试 20 条
- [x] LoCoMo 评测脚本（数据不随仓库分发）
- [x] 学 dsh-meow-memory：召回分 × 近期权重（高重要/强匹配豁免）+ 已见 id 去重（`src/inject.mjs`）
- [x] 冲突自动失效基础版（`src/conflict.mjs`，默认干跑；阈值待真库验证）
- [x] 多跳基础版（`src/graph.mjs`，PPR 有单测，未在真库实测）——设计稿在 [docs/DESIGN-conflict-and-multihop.md](./docs/DESIGN-conflict-and-multihop.md)

## License

MIT（见 [LICENSE](./LICENSE)）。
