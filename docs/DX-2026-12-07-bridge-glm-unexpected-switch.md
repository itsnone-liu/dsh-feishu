# 诊断：桥在会话中途反复把模型切回 GLM（2026-12-07）

> 只读诊断。**未做任何换模型实测**，未改生产配置，未重启桥。
> 所有结论来自源码阅读 + session 事件日志 + 桥日志三方交叉验证。

## 一句话结论

**不是 GLM 额度问题，是 DSH 0.2.1-rc.3 升级时的一个 API 迁移遗漏。**

`driver.js` 的 `SessionDriver.lastModelOf()` 读 `session.events`，
而 **rc.3 删掉了 `Session.events` getter**（rc.7 有）。于是 resume 回来的会话
**永远不保留"上次用的模型"**，一律落回 `config.json` 里的 `glm-coding/glm-5.3`。
GLM 窗口已满 → 又触发 fallback 切 GPT → 桥一重启又回 GLM → 循环。

## 证据链

### 1. API 层面：rc.7 有 `session.events`，rc.3 没有

| 版本 | `Session.events` | 正确替代 |
|---|---|---|
| 0.1.0-rc.7 | `get events()` 存在（`dsh-session/lib/index.js:1401`） | — |
| 0.2.1-rc.3 | **无此 getter** | `session.snapshotEvents()`（已标 `@deprecated`）<br>`session.requestContext()`（**未标 deprecated，推荐**） |

rc.3 的 `Session` 全部 getter：
`replaceGeneration, contentGeneration, nodes, surface, id, seq, messageProjections`

### 2. 运行时实测（rc.3 真实包）

```
$ node -e "Session.create(...) + append('request/context', ...)"
session.events = undefined
typeof session.events = undefined
snapshotEvents().length = 1
lastModelOf 等价结果 = null        ← 永远读不到
requestContext() = {"provider":"llmapi","model":"claude-fable-5-2"}   ← 这个是对的
```

`session.events` 是 `undefined`，不是空数组 → `driver.js` 里
`const events = session.events ?? []` → `[]` → 循环不执行 → 返回 `null`。

### 3. 失效点：`driver.js:151`

```js
const persisted = SessionDriver.lastModelOf(handle.agent.session);  // → null（恒定）
if (this.defaultOverride) sel.current = { ...this.defaultOverride };
else if (persisted) sel.current = { ...persisted };   // ← 永远走不到
```

`persisted` 恒为 `null` → `sel.current` 保持 `#selection()` 的结果
= `config.json` 的 `provider/model` = `glm-coding/glm-5.3`。

### 4. session 事件日志完全对上（`session-c2743f8c-a2c3-4e0b-bd6a-dfcec1cd88e4`）

`request/context` 事件（= 每次模型切换的持久化痕迹）：

```
seq 422  2026-12-07 16:51:22  glm-coding / glm-5.3          ← resume（被强制拉回 GLM）
seq 448  2026-12-07 16:51:40  codex-gpt  / gpt-6-luna       ← fallback 切 GPT
seq 482  2026-12-07 17:07:43  dashscope-tokenplan / deepseek-v4.1-flash-1017
seq 627  2026-12-07 17:23:23  llmapi / claude-fable-5-2     ← 你手动切 fable
seq 1976 2026-12-07 17:54:39  glm-coding / glm-5.3          ← 桥重启 resume → fable 丢失，回 GLM
seq 2002 2026-12-07 17:54:58  codex-gpt  / gpt-6-luna       ← 又 fallback
seq 2021 2026-12-07 17:55:56  llmapi / claude-fable-5-2
seq 2114 2026-12-07 18:12:15  glm-coding / glm-5.3          ← 又重启 → 又回 GLM
seq 2140 2026-12-07 18:12:33  codex-gpt  / gpt-6-luna       ← 又 fallback
seq 2171 2026-12-07 18:12:53  llmapi / claude-fable-5-2
```

### 5. 桥日志时间线

```
16:51:22  agent resumed session-c2743f8c… (glm-coding/glm-5.3)   ← 恢复成 GLM
16:51:40  fallback entered: all sessions -> codex-gpt/gpt-6-luna
17:54:39  agent resumed session-c2743f8c… (glm-coding/glm-5.3)   ← 又一次
17:54:58  fallback entered: all sessions -> codex-gpt/gpt-6-luna
18:12:15  agent resumed session-c2743f8c… (glm-coding/glm-5.3)   ← 又一次
18:12:33  fallback entered: all sessions -> codex-gpt/gpt-6-luna
```

### 6. 桥重启时间（`journalctl -u dsh-bridge`）

```
16:22:04  Stopped/Started → pid 1171331
17:50:53  Stopped/Started → pid 1196972
17:57:21  Stopped/Started → pid 1198792
18:01:52  Stopped/Started → pid 1200058
```

**每次 fallback 都紧跟一次桥重启之后**——完全符合"重启 → resume 丢模型 → 回 GLM → GLM 满 → fallback"。

### 7. 旁证：`fallback exited` 自 2026-10-28 后再未出现

探针 `#probePrimary()` 打的是：

```js
url: 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions',
model: 'glm-5-turbo',        // ← 探的是另一个模型
```

而主模型是 **`glm-5.3`**。探针探的是 `glm-5-turbo` 的额度窗口，
主模型的窗口状态探不到 → 永远探不通 → 永远不回切。
（`cordis.patch.yml:434-436` 注释也承认 `glm-5-turbo` 是"历史遗留模型 id"，
contextWindow 200000 未经验证。）

## 附带发现（同源的第二处）

`src/commands.js:487` 和 `:659` 也读 `session.events`：

```js
487:  return service.current(session.events);          // 权限预设查询
659:  const events = agent.session?.events ?? [];      // 另一处事件扫描
```

`:487` 已被 try/catch 包住（有 fallback 分支），`:659` 用 `?? []` 兜底，
所以不会崩，但同样**静默返回空**——这两处也是同类迁移遗漏，应一并修。

## 修法

### 主修（driver.js）

`Session.requestContext()` 是 rc.3 里**未标 deprecated** 的正解，
直接返回折叠后的最新路由元数据，正好是 `lastModelOf` 要的东西：

```js
// src/driver.js
static lastModelOf(session) {
  // rc.3 移除了 Session.events（rc.7 的 get events()）。requestContext()
  // 是 rc.3 保留的 request/context 折叠结果，未标 deprecated。
  const ctx = session?.requestContext?.();
  if (ctx?.provider && ctx?.model) return { provider: ctx.provider, model: ctx.model };
  // 兼容 rc.7 老会话（若仍需支持 rc.7）
  const events = session?.events ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'request/context' && events[i].data?.provider) {
      return { provider: events[i].data.provider, model: events[i].data.model };
    }
  }
  return null;
}
```

**为什么不用 `snapshotEvents()`**：它在 rc.3 的 d.ts 里被明确标了
`@deprecated … new calls are prohibited`，并指向架构说明
`2026-09-09-deprecate-synchronous-session-event-reads.md`。

### 次修（commands.js 两处）

`:487` 的 `service.current(session.events)` 在 rc.3 传 `undefined`。
应改为先试 `service.current(session)`（本来就有的第一分支），失败再退到
`session.snapshotEvents?.()`，而不是直接 `session.events`。

### 第三修（probe 模型错配）

`config.js` 的 `fallbackProbe.model` 从 `glm-5-turbo` 改成 `glm-5.3`，
否则探针探的是另一个模型的额度窗口，主模型恢复了也探不出来。

### 第四修（可选，`/model` 与 fallback 状态机互斥）

现在 `/model claude-fable-5-2` 走 `driver.setModel()`（`commands.js:639`），
**不经过 fallback 状态机**，也不设置 `driver.defaultOverride`。
所以下一次 fallback 触发时，`applyModelToAll` 会把用户手动选的模型一起覆盖掉。
建议手动切模型时同步 `this.autoContinue.manualSwitch(...)` 或至少置 manual 模式。

## 修复顺序与风险

| 步骤 | 风险 | 说明 |
|---|---|---|
| 1. 改 `driver.js lastModelOf` | 低 | 纯读路径；改对后 resume 保留上次模型 |
| 2. 改 `commands.js` 两处 | 低 | 兜底路径 |
| 3. 改 `config.js` probe model | 低 | 影响探针目标模型 |
| 4. 重启桥 | **中** | 桥死会话即断（已知教训）。必须进程外 setsid/systemd-run 脚本 |

**重启纪律**（沿用既有教训）：
- 先 `sleep` 宽限期让当前回复发出去
- 用 `systemd-run` 挂临时单元把重启脚本移出桥进程树
  （`setsid` 不够——旧桥退出清理会连带杀掉 setsid 过的后代脚本）
- 验 `bridge_processes=1`，验 `/model` 显示正确模型，验 resume 保留模型

## 待确认（本诊断未覆盖）

- rc.3 是否还有别的 `session.events` 用法在别的插件里（需全量 grep `/opt/dsh-021/node_modules`）
- `permissionPresets.current(session)` 与 `current(events)` 的确切签名差异
- rc.3 的 `Session.requestContext()` 返回的 `contextWindow` 字段是否也需带上
