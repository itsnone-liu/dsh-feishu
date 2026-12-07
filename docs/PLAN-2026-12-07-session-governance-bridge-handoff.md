# 桥改造交接文档：自主会话治理（漂移检测 + checkpoint 交接 + 注入淘汰）

> 目标读者：执行改造的人（Hermes 或后续维护者）。
> 本文档是**可执行的施工说明**，不是设计随笔。
> 状态：2026-12-07 已完成前置诊断（见 `DX-2026-12-07-bridge-glm-unexpected-switch.md`），
> 本改造**尚未实施**。

---

## 0. 为什么现在做这件事

实测（生产会话 `session-cca1d4be`，9,509 事件）：

```
plugin:dsh-evolve 注入 124 条，137,624 字符
  被 compaction 影子化    39 条
  仍留在 surface 的       85 条  95,366 字符
  同一条记忆重复注入      17 次
```

两个独立问题：

**问题一（体积/自证）**：evolve 的注入是**一次性快照，从不回收**。
同一条记忆在一个长会话里被注入十几次，模型看到的是自己记忆的十几份拷贝，
而不是一份当前有效的记忆。这就是"记忆管理平面化"的确切形态——
不在存储层，在会话层。

**问题二（漂移）**：compaction 触发于**窗口压力**（`thresholdRatio=0.8`），
即漂移已经发生、上下文膨胀到 80% 才动手。compaction 把中段压成一段
`compact-checkpoint` 摘要——摘要是模型自己写的。对"围绕一个长期目标持续演进"
是致命的：**目标会随摘要逐层漂移**，每次压缩都是一次有损转述，
转述的是模型的理解，不是目标本身。

## 1. 三个问题必须分开，不要混

| 问题 | 现象 | 解法 | 现状 |
|---|---|---|---|
| **体积** | 上下文膨胀 | 淘汰陈旧注入（surface replace） | DSH 有 API，**未用** |
| **漂移** | 长会话里目标/约束被稀释、改写 | 主动 checkpoint + 交接 | **完全缺失** |
| **自证** | 模型用自己的输出当输入，越滚越偏 | 注入去重 + 证据标记 | evolve 注入带 `source.kind='plugin:dsh-evolve'` 标记，**可定位，未清理** |

体积 DSH 已经能做（见 §2）。漂移完全缺失，是本改造的主体。

## 2. DSH 已具备的能力（已核实，0.2.1-rc.3 源码）

### 2.1 上下文不是 append-only

```js
session.append(type, data, {
  surfaceOp: { op: 'replace', startSeq, endSeq },
  sourceEventSeqs: [...]
})
```

`SurfaceOp` 文档原话：*"replaces surface nodes from startSeq (inclusive)
through endSeq (inclusive) with this node. ... **Used by compaction;
any surface-replacing producer may use it.**"*

- 位置：`/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:468`
- 实现：`dsh-session/lib/index.js:465-471`（`state.nodes.splice(...)`）
- 生效原理：`deriveMessages()`（`dsh-session/lib/index.js:1672`）**只从
  `session.surface.nodes` 重建** → 被替换的节点从下一次请求里消失。
- 活例：`dsh-compaction-tool-result-pruner/lib/index.js:137-190` 就是这么干的。

约束（`dsh-session/lib/index.js`）：
- `:314` `assertSourceEventReferences` — `sourceEventSeqs` 必须覆盖**全部**被影子节点。
- `:394` `assertToolResultRewrite` — `tool/result` 替换只许改 content。
  （**`user/message` 没有这个限制**，evolve 注入正是 `user/message`。）
- `:419` `assertSystemHeadRewrite` — surface node 0（系统提示）受保护。
- `:365-369` `replacementRange` — `startSeq`/`endSeq` 都必须在当前 surface 中存在。

### 2.2 第二条路：message projections（不改节点身份，只改内容）

`dsh-session/lib/types/surface.d.ts:25`：
```ts
export interface SessionMessageProjection<T extends SessionEventType = SessionEventType> {
    type: T;
    project(event: SessionEvent<T>, context: SessionMessageProjectionContext): ReadonlyMap<SessionSeq, Message>;
}
```
文档：*"Pure interpretation of one plugin-owned event that **changes existing
message content**."*
活例：`dsh-compaction-image-offload`（*"Permanently omit selected input-image
occurrences from subsequent model requests. Message nodes and identities remain
unchanged."*）

### 2.3 hook 的边界（重要）

- `agent/pre-step` 只看**新领到的 inbox 消息**
  （`dsh-agent-loop/lib/index.js:909`，`messages: claimed`），**看不到历史**。
- `agent/request` 明确 *"cannot mutate messages"*
  （`dsh-agent/lib/types/runtime-types.d.ts:322`）。
- 所以要改历史，必须调 `session.append(..., {surfaceOp:{op:'replace',...}})`，
  **不能**在 pre-step 的 messages 数组上就地改。

### 2.4 新会话与交接

- `session.fork` — `dsh-api-session-controller/lib/index.js:2686` 的 `@Remote` 方法，
  进程内插件可调。`lib/index.js:851-855`：*"Create a new ordinary Session from an
  exact event prefix... An open cut receives synthetic fork closers."*
  实现在 `lib/types/commands.js:216`、`lib/index.js:849`，
  内部调 `buildForkSeed`（`dsh-session/lib/types/fork.js:18`）+
  `ctx.agents.create({sessionId: childId, seed, inheritedEventCount, ...})`（`:872-892`）。
- `subagent_fork` — 模型可中途调用（`dsh-tool-subagent/lib/index.js:332`），
  provider `dsh-subagent-fork-in-process/lib/index.js:22-47`，
  种子是父会话"已完成回合"前缀（`completedTurnPrefix`）。
- `seed` 原语：`dsh-agent/lib/types/index.d.ts:73-80`。

### 2.5 关键约束：**agent 不能把自己换成新 session**

没有 `session/new` 这类模型可见工具。`dsh-tool-cordis` 是只读的
（`dsh-tool-cordis/lib/index.js:46`：*"This Tool cannot invoke business Service
methods or modify the runtime."*）。

`dsh-feishu` 的 `/new` 是**桥级**操作（`src/commands.js:292-317`）：
`driver.unload(binding.sessionId)` → `driver.ensure(binding)` → `driver.#create()`
（`src/driver.js:91-122`）→ **新 session id，无交接载荷**。

⇒ **结论：自主会话切换必须过桥。** agent 只能"请求切换"，不能"执行切换"。
这直接决定了下面的架构。

### 2.6 compaction 参数

`dsh-compaction-basic/lib/index.js:15-17`：
```js
const DEFAULT_THRESHOLD_RATIO = .8;
const DEFAULT_RETAIN_RATIO = .16;
```
| 字段 | 默认 | 含义 |
|---|---|---|
| `thresholdRatio` | 0.8 | 压力阈值（占上下文窗口比例） |
| `headroomTokens` | 65536 | 预留输出之外的额外余量 |
| `retainRatio` | 0.16 | 近期尾部原样保留的比例 |
| `compactionRetries` | 1 | 压力仍在时的额外尝试 |
| `maxOverflowRetries` | 1 | 上下文溢出后的重试次数 |

触发点：`agent/pre-step`（压力）与 `agent/request-error`
（`CONTEXT_WINDOW_EXCEEDED_CODE`，供应商确认溢出后重试）。

保留：surface node 0（系统提示，永不压缩）、近期尾部（逐字）、
assistant 工具调用/结果对（永不拆开）。
丢弃：中段 → 压成**一个** `user/message`（`source.kind='compact-checkpoint'`）。
durable log 保留全部，只影子化模型可见部分。

### 2.7 并发约束

`dsh-session-persistence-jsonl/lib/types/lease.d.ts:1-32`：
POSIX `flock(2)` 非阻塞锁 `session.lock`；争用 → `SessionAlreadyOwnedError`；
**内核在持有者 fd 关闭时释放锁，包括进程死亡；活着的持锁者不释放——
设计上没有过期**。读者不碰锁。
⇒ **并行后台工作必须用不同的 session id**（例如 `subagent_fork` 子会话）。

## 3. 架构决策（已定：触发权归桥）

**决策：切换的触发权归桥，agent 无话语权。**

理由：
1. agent 物理上不能自换 session（§2.5），必须过桥。
2. 触发权在桥 ⇒ 切换一定可靠，不依赖模型是否"想起来"该切。
3. 桥可以在 agent 不响应时照样切（漂移最严重的时候往往正是 agent 卡住的时候）。

代价：agent 不能"我想换个脑子继续"——但这本来也不该由模型自己决定。

**架构分层**（四个独立的东西，不要混）：

```
① 压缩/裁剪   同会话内，把中段压成摘要        DSH 已有
② 淘汰         同会话内，surface replace 掉陈旧注入   【新增】
③ checkpoint   会话外置的持久状态              【新增】
④ 交接         写 checkpoint + 桥切新会话 + 新会话读 checkpoint  【新增】
```

③ 与 ④ 是本改造的主体。② 是独立的、风险最低的、收益立刻可见的一步。

## 4. 施工步骤

### 步骤 1：注入淘汰器（低风险，先做，独立交付）

**做什么**：一个 DSH 插件，在 `agent/pre-step`（evolve 之后）扫描
`session.surface.nodes`，找出 `source.kind === 'plugin:dsh-evolve'` 的节点，
**把同一记忆内容的后续副本用 surface replace 替换掉**，只保留最近一条。

**为什么安全**：
- evolve 注入是 `user/message` → 不受 `assertToolResultRewrite` 的
  "只能改 content"限制，但仍须满足 `sourceEventSeqs` 覆盖全部被影子节点，
  且 node 0 受保护。
- evolve 全部注入都带 `source.kind='plugin:dsh-evolve'`、`form:'notice'`
  （`dsh-evolve/lib/message-source.js`），可精确定位。

**预期收益**：`session-cca1d4be` 的 85 条存活注入 → 预计 10–20 条，
**省 7 万+ 字符**。

**风险与回滚**：
- 风险：替换逻辑写错会破坏 evolve 注入。
- 回滚：`cordis.patch.yml` 删掉该插件行 → 立即失效（插件式，无需重编）。
- **必须先在隔离 profile 跑**（不要直接上生产 `feishu` profile）。

**关键实现约束**：
- `sourceEventSeqs` 必须包含**每一个**被影子化的 surface 节点。
- `startSeq`/`endSeq` 都必须在当前 surface 中存在。
- 一次只能替换连续的 surface 区间（`splice` 语义）。
- 被替换的节点若不在 surface 里（已被 compaction 影子化），跳过。

### 步骤 2：checkpoint 存储（会话外置）

**做什么**：每个 agent 会话旁维护一份持久状态，**独立文件**，
keyed by session id。**不放进会话里**——放进会话就等于放进上下文，
压缩时一起被压掉，失去"外置"的意义。

建议位置：`/root/.dsh/feishu/checkpoints/<sessionId>.json`

```json
{
  "session_id": "session-...",
  "goal_id": "gl_...",
  "objective": "尾盘异常放量过滤阈值的量化标定",
  "constraints": ["不许编造", "只用数据截止日及之前的证据", "..."],
  "data_cutoff": "2026-12-05",
  "confirmed_facts": [{"text": "...", "source": "ep_xxx"}],
  "open_questions": ["..."],
  "pending_actions": ["..."],
  "token_estimate": 62000,
  "updated_at": "2026-12-07T18:00:00"
}
```

**写**：每个 turn 结束时（`agent/turn-stopping` 或等价钩子），用**小模型**
（flash 级）把当前状态压成 checkpoint，写盘。
**读**：新会话开场时（`agent/session-start`），读 checkpoint 注入。

**为什么要小模型**：checkpoint 是"有损压缩"，用主模型压会引入模型的自我美化；
用小模型 + 结构化 schema 约束更稳。成本也低。

### 步骤 3：漂移检测（决定"该不该切"）

**关键：不能只靠 token 阈值。** 纯阈值只能治体积，治不了漂移。

判据（任一触发即建议切换）：

| 判据 | 计算方式 | 说明 |
|---|---|---|
| **目标漂移** | `checkpoint.objective` 与外部权威源（goal store 的 objective）措辞漂移超阈值 | 用 embedding 或 bigram Jaccard（CI 侧已有 `jaccard` 实现可参考） |
| **事实漂移** | `checkpoint.confirmed_facts` 与外部权威源（认知库 active 节点）矛盾 | 需要事实级比对 |
| **体量** | surface token 估计超阈值 | 阈值应**低于** compaction 的 0.8，建议 0.35–0.4 |
| **轮数** | 单会话 turn 数超 N | 可选兜底 |

**注意**：目标漂移检测需要"外部权威源"。对 CI 来说是 `goals.db` 的 objective；
对通用 agent 来说需要一个声明式的目标存储。建议做成插件配置项
（`driftCheck.authoritySource`），不硬编码。

### 步骤 4：交接（切会话）

**流程**（agent 不能自切，所以是"agent 请求 → 桥执行"）：

```
[agent] 判定该切（漂移检测命中 或 体量超限）
   ↓
[agent] 调用新工具 tool/session_handoff
   ↓  写入 checkpoint.json（已写）+ 返回交接摘要
[bridge] 收到请求 → 停当前 turn（driver.stop）
   ↓
[bridge] driver.unload(sessionId) → driver.ensure()（新会话）
   ↓  或 driver.fork()（带 seed 的子会话）
[new session] session/start → 读 checkpoint.json → 注入
```

**改哪里**：`src/commands.js` 的 `cmdNew`（`/root/dsh-ws/dsh-feishu/src/commands.js:292-317`）
现在是**裸切**（unload + create，无交接），要改成：
- 切之前先触发 checkpoint 落盘；
- 新会话创建后注入 checkpoint；
- 可选：把 checkpoint 作为 `extra` 注入，或作为 seed 的第一个 user/message。

**改哪里（agent 侧）**：新增 `tool/session_handoff`（新插件），
或复用现有 `dsh-tool-*` 模式，挂到 `cordis.patch.yml`。

### 步骤 5：compaction 参数调优（放最后）

`thresholdRatio` 0.8 → 0.4，`retainRatio` 0.16 → 0.30。
**依赖步骤 2/3 已完成**——先有交接，再提前压缩才有意义
（否则压缩完就丢，信息没落到 checkpoint 里）。

## 5. 部署与验证纪律

### 5.1 桥重启（既有教训，必须遵守）

- **桥一死会话即断。**
- 重启脚本必须**在桥进程树之外**：`setsid` **不够**——
  旧桥退出清理会连带杀掉 setsid 过的后代脚本。
  必须用 `systemd-run` 挂临时单元。
- 先 `sleep` 宽限期，让当前回复发出去再切。
- 清理双实例，验 `bridge_processes=1`。

本次实际使用的脚本（可复用）：
```bash
cat > /tmp/bridge-restart.sh <<'EOF'
#!/bin/bash
sleep 20
systemctl restart dsh-bridge
sleep 15
systemctl show dsh-bridge -p MainPID -p NRestarts
pgrep -fa "dsh --profile feishu"
EOF
chmod +x /tmp/bridge-restart.sh
systemd-run --unit=dsh-bridge-restart-XXXX --on-active=5s /tmp/bridge-restart.sh
```

### 5.2 验证清单（每一步都要过）

| 项 | 通过标准 |
|---|---|
| 插件加载无错 | 桥日志无新 ERROR |
| 注入淘汰生效 | 目标会话 surface 内 `plugin:dsh-evolve` 节点数下降，且**内容不丢失**（最近一条还在） |
| checkpoint 落盘 | `checkpoints/<sessionId>.json` 存在，字段完整 |
| 交接生效 | 切会话后新会话第一条消息里含 checkpoint 内容 |
| 目标不漂移 | 连续 3 次交接后，`objective` 措辞与权威源一致 |
| 无双实例 | `pgrep -fa "dsh --profile feishu"` 只有 1 条 |

### 5.3 回滚

- 步骤 1（插件）：`cordis.patch.yml` 删插件行 → 立即回滚。
- 步骤 2–4（checkpoint/交接）：新增配置开关 `sessionGovernance.enabled`，
  关掉即回到现状（bridge 行为不变，只是 checkpoint 不再写）。
- 步骤 5（compaction 参数）：改回 `thresholdRatio=0.8` / `retainRatio=0.16`。

## 6. 与 CI（cognitive-investor）的关系

CI 侧**没有** DSH 会话治理，但有等价的问题：

- `ci/v3/runtime.py` 的 `transcript` 是**纯 append**（6 处 `transcript.append`，
  无任何删除）→ 长任务里工具结果全堆在里面。
- `tasks.checkpoint` 字段**在用但语义没用**：5 条任务全写成"今天没有值得推进的"，
  没有真正的续跑状态。

⇒ CI 侧对应改造（可并行，但优先级低于 A 学习闭环）：
1. transcript 改成有界（保留最近 N 步 + 摘要）；
2. `tasks.checkpoint` 存**结构化续跑状态**（下一步做什么、已排除什么、
   数据截止日），不是一句话。

## 7. 待定项（需要拍板）

1. **切会话用 unload+create 还是 fork？**
   - unload+create：上下文彻底干净，但要重建系统提示、preset 等。
   - fork：保留前缀（`buildForkSeed`），但**前缀也会占上下文**——
     跟"治漂移"的目标冲突。
   - 建议：unload+create + checkpoint 注入（真正干净）。
2. **checkpoint 由谁写？** 桥内插件（小模型）还是 agent 自己调用工具写？
   建议桥内插件（不受模型忘记影响），agent 只负责"请求切换"。
3. **checkpoint 保留多久？** 建议 7 天 + 归档。
4. **体量阈值取多少？** 建议 0.35–0.4（远低于 compaction 的 0.8）。
5. **这次改造是否要求"通用"，还是要 CI 专用？**
   通用的话，漂移检测的"外部权威源"要做成可插拔。

## 8. 附：本文档引用的源码位置

| 主题 | 位置 |
|---|---|
| `SurfaceOp` 类型 | `/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:468` |
| `session.append` 签名 | `.../dsh-session/lib/types/index.d.ts:277` |
| replace 实现 | `.../dsh-session/lib/index.js:465-471` |
| 守卫（source refs / tool result / system head / range） | `.../dsh-session/lib/index.js:314 / 394 / 419 / 365-369` |
| `deriveMessages`（只读 surface） | `.../dsh-session/lib/index.js:1672` |
| message projection | `.../dsh-session/lib/types/surface.d.ts:25` |
| `session.fork` | `.../dsh-api-session-controller/lib/index.js:2686 / 849` |
| `buildForkSeed` | `.../dsh-session/lib/types/fork.js:18` |
| `subagent_fork` | `.../dsh-tool-subagent/lib/index.js:332` |
| fork provider | `.../dsh-subagent-fork-in-process/lib/index.js:22-47` |
| compaction 阈值 | `.../dsh-compaction-basic/lib/index.js:15-17` |
| compaction 保留策略 | `.../dsh-compaction-basic/lib/types/region.d.ts:31-38` |
| 会话写租约（flock） | `.../dsh-session-persistence-jsonl/lib/types/lease.d.ts:1-32` |
| evolve 注入标记 | `/root/.dsh/profiles/feishu/node_modules/dsh-evolve/lib/message-source.js` |
| evolve 注入点 | `.../dsh-evolve/lib/index.js:1379-1438`（per-step）、`:1471-1494`（tier-1） |
| 工具裁剪活例 | `.../dsh-compaction-tool-result-pruner/lib/index.js:137-190` |
| 桥 `/new` | `/root/dsh-ws/dsh-feishu/src/commands.js:292-317` |
| 桥 driver 创建 | `/root/dsh-ws/dsh-feishu/src/driver.js:91-122` |
