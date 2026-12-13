/**
 * 系统 B：目标分层注入器。
 *
 * ## 它做什么
 *
 * 在 `agent/pre-step` 里，调 cognitive-investor 的 goal_cli.py `injection` 子命令，
 * 把当前激活的目标按分层方式注入到 Agent 上下文。
 *
 * ## 分层原则
 *
 * | 目标层次 | 上下文管理 |
 * |---|---|
 * | 根目标 + 硬约束 | 始终可见，由外部权威状态提供 |
 * | 当前活动目标 | 随当前任务激活 |
 * | 相关上层目标 | 按需要加载 |
 * | 其他目标 | 自主查询（goal_search 工具） |
 * | 历史目标 | 保留演化记录，不默认注入 |
 *
 * ⚠️ **目标的活跃 ≠ 目标的价值**。某个重要方向可能因暂时缺资源而休眠数月，
 * 等外部条件变化后再激活。所以 suspended 的目标不该默认注入，但也不能被当成"没价值"。
 *
 * ## 与 A1 记忆注入的同构
 *
 * 系统 A（记忆，a1-recall.js）和系统 B（目标，本模块）共享同一套注入骨架：
 *
 *   - pre-step 注入（decision.messages 附加消息）
 *   - 指纹去重（同一会话里内容不变不重复注入）
 *   - 任务切换时旧注入退出（surface replace 占位消息）
 *   - 容错（CLI 挂/超时 ⇒ 本轮不注入，记日志，继续跑）
 *
 * ## 关于 decision.messages 的持久化（同 a1-recall 的实测纠正）
 *
 * `dsh-agent-loop/lib/index.js:1067-1072` 会把 decision.messages
 * append 成持久的 user/message。所以：
 *   - 注入会落进会话日志与 surface ⇒ 之后每一步都能从历史里看到它
 *   - 同一注入的重复必须去重（指纹控制）
 *   - 不同任务之间的旧目标退出由 workset exit 机制解决
 *
 * @module dsh-feishu/plugins/goal-inject
 */
import { Service } from "@deepseek-ai/cordis";
import { readRunScope } from "./run-scope.mjs";
import z from "@deepseek-ai/schemastery";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stillRelevant } from "./a1-workset.js";
import { currentUserText } from "./a1-recall.js";

const execFileAsync = promisify(execFile);

/** 本插件注入的来源标记（v4 要求 producer-owned kind）。 */
export const GOAL_SOURCE_KIND = "plugin:dsh-feishu-goal";

/**
 * 被替换掉的注入留下的占位文本。
 *
 * ⚠️ 必须与任何真实目标内容都不可能相同，且**极短**——
 * 它的作用是"这里曾经有过一批目标，现在已退出工作上下文"，
 * 同时**不能**占太多上下文。
 */
export const GOAL_RETIRED_TEXT = "[已退出工作上下文的目标]";

const DEFAULTS = Object.freeze({
  enabled: true,
  /** cognitive-investor 仓库根。 */
  repoRoot: "/root/project/workspace/cognitive-investor",
  /** Python 解释器。 */
  pythonBin: "python3",
  /** 目标数据库路径（env CI_GOALS_DB）。 */
  goalsDb: "",
  /** DSH V3 根路径（env DSH_V3_ROOT）。 */
  dshV3Root: "",
  /** Alpha 活动状态目录（run.json 在这里）。 */
  activityDir: "",
  /** Alpha 的活动工作空间（external_events.jsonl 在这里）。 */
  activityDir: "",
  /** 交接文件（Alpha 自己写的 checkpoint.md）；false = 不注入。 */
  handoffPath: "",
  /** 交接内容最多注入多少字符。 */
  handoffMaxChars: 4000,
  /** 交接段落的标题。 */
  handoffLabel: "## 上次交接（你自己写的参考）",
  /** 注入块的 token 预算。 */
  budgetTokens: 1500,
  /** 最多注入几条目标。 */
  maxGoals: 6,
  /** 注入块的字符上限（超过则截断）。 */
  maxChars: 2000,
  /** 调 CLI 的超时（ms）。 */
  timeoutMs: 30_000,
  /**
   * 没有 active 目标时是否也注入**动态目标分支**。
   *
   * ⚠️ 2026-12-11 审阅修正：这个开关**不再控制根目标**。
   *
   * 原来 `injectEmpty=false` + 没有 active 目标 ⇒ 整个注入块都不给，
   * 于是**根目标也跟着消失了**——而"所有旧目标结束之后"恰恰是
   * Agent 最需要根据根目标重新思考方向的时候。
   *
   * ⇒ 现在：根目标**始终注入**（用户设定的权威状态），
   *   这个开关只管"没有 active 目标时要不要额外给一句分支说明"。
   *   默认 true——那句"当前无激活目标，这恰恰是重新思考方向的时候"
   *   是有用的提示，而不是噪声。
   */
  injectEmpty: true,
  /**
   * 是否在目标集合变化时退出旧注入。
   *
   * ⚠️ 2026-12-11 审阅修正：判据从"新旧 id 有没有交集"改成
   * **"目标库的权威版本号变没变"**（state_version）。
   *
   * 原因：目标与记忆不同。记忆是"召回相关的旧经历"，新旧有交集是合理的；
   * 目标是"当前应该推进什么"，**库是唯一权威**。
   * 交集判据会漏掉这种情况：
   *   第一次注入：A(active) + B(active)
   *   Alpha 放弃 A → A(retired) + B(active)
   *   新旧有交集（B）⇒ 旧注入不退 ⇒ 模型上下文里 A 还写着 active。
   * 那就是**错的**状态。
   *
   * ⇒ 状态一变就整体替换分支部分（保留根目标与会话日志）。
   */
  worksetExit: true,
  /** 一次最多替换多少条旧注入。 */
  worksetMaxReplacements: 20,
  /**
   * 是否用 --strict-root 调 CLI（权威根目标读不到 ⇒ 显式失败，不套用默认值）。
   *
   * ⚠️ 2026-12-11 审阅修正：CLI 侧已经有 --strict-root，但插件一直没传，
   * 所以"严格根目标校验能力已实现、正式自主运行的强制校验尚未接通"。
   *
   * 什么时候该开：
   *   - **自主运行入口（B2-3 自主唤醒）必须开**——那时没有用户在场，
   *     根目标错了就要立刻停下并报告，而不是默默用默认值跑一整天。
   *   - 交互式会话可以先不开（用户在场时他会发现方向不对）。
   *
   * 开着时根目标读不到 ⇒ 本轮不注入目标上下文（但**不阻止回合**），
   * 并打日志提示。这是有意的：注入失败不该让整个会话挂掉。
   */
  strictRoot: false,
});

const CONFIG_KEYS = new Set(Object.keys(DEFAULTS));

/**
 * 按 session 对象弱引用存缓存。
 *
 * 用 WeakMap 而不是 Map：会话结束后缓存自动释放，不会在长跑进程里
 * 无限堆积（飞书桥是常驻进程，一个 Map 就是内存泄漏）。
 */
class GroupStore {
  #map = new WeakMap();
  get(key) { return this.#map.get(key); }
  set(key, value) { this.#map.set(key, value); return this; }
}

function resolveConfig(config = {}) {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(
        `GoalInjectConfig: unknown key "${key}" (allowed: ${[...CONFIG_KEYS].join(", ")})`,
      );
    }
  }
  const resolved = { ...DEFAULTS };
  for (const [k, v] of Object.entries(config)) {
    if (v !== undefined && v !== null) resolved[k] = v;
  }
  return Object.freeze(resolved);
}

/** 从 message 里取纯文本。 */
function textOf(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && typeof block.text === "string") out += block.text;
  }
  return out;
}

/**
 * 从 pre-step payload 的 `messages`（本轮认领的消息）里取用户输入。
 *
 * ⚠️ 同 a1-recall 的 textFromClaimed：agent/pre-step 在第 1 步触发时，
 * 用户消息还没被 append 进 session.surface —— 它是 step() 里才落盘的。
 * 所以只读 surface 的话，第 1 步永远读到空字符串 ⇒ 不注入 ⇒
 * **最该有目标引导的那一步没有目标**。
 */
function textFromClaimed(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const kind = m?.source?.kind;
    if (kind === GOAL_SOURCE_KIND) continue;   // 别把自己的注入当用户输入
    if (kind === "plugin:dsh-feishu-a1") continue; // 也别把 A1 记忆注入当用户输入
    const t = textOf(m);
    if (t.trim()) return t;
  }
  return "";
}

/**
 * 从注入文本中提取目标 id（[gl_xxx] 格式）。
 */
function extractGoalIds(text) {
  const matches = String(text ?? "").matchAll(/\[(gl_[a-f0-9]+)\]/g);
  return [...new Set([...matches].map((m) => m[1]))];
}

// ── 目标专用 workset exit ──────────────────────────────────────────
// 同 a1-workset.js 的机制，但使用 GOAL_SOURCE_KIND 和目标 id（gl_xxx 格式）。

/**
 * 把目标 id 集合与权威版本号编码进 source.summary。
 *
 * 格式：`goal:<id1>,<id2>|v:<state_version>`
 *
 * ⚠️ 2026-12-11 审阅修正：版本号也要存进去——
 * 替换判据从"新旧 id 有没有交集"改成"目标库的权威版本变没变"。
 * 只存 id 集合的话，退出时无从知道旧批次对应的是哪个版本。
 */
function encodeGoalIds(ids, stateVersion = "") {
  const base = `goal:${[...ids].join(",")}`;
  return stateVersion ? `${base}|v:${stateVersion}` : base;
}

/** 从 source.summary 解出目标 id 集合；不是我们的格式 ⇒ 空集。 */
function decodeGoalIds(summary) {
  const text = String(summary ?? "");
  if (!text.startsWith("goal:")) return new Set();
  // 去掉 "|v:<version>" 后缀
  const body = text.slice(5).split("|v:")[0];
  if (!body) return new Set();
  return new Set(body.split(",").map((s) => s.trim()).filter(Boolean));
}

/** 从 source.summary 解出权威版本号；没有 ⇒ 空串。 */
function decodeStateVersion(summary) {
  const text = String(summary ?? "");
  const m = text.match(/\|v:([^|]*)$/);
  return m ? m[1] : "";
}

/** 取单个事件（兼容两版）。 */
function eventOf(session, seq) {
  if (typeof session.eventAt === "function") return session.eventAt(seq);
  const events = session.events ?? [];
  for (const event of events) if (event?.seq === seq) return event;
  return null;
}

/** 取一条 user/message 事件的 Message。 */
function messageOf(session, event) {
  if (!event) return null;
  if (event.type !== "user/message") return null;
  const direct = event.data;
  if (direct && typeof direct === "object") {
    if (direct.source !== undefined || direct.content !== undefined) return direct;
  }
  const nested = event.data?.message;
  if (nested && typeof nested === "object") return nested;
  if (typeof session.deriveEventMessage === "function") {
    try {
      return session.deriveEventMessage(event);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 找出 surface 上属于本插件的注入节点，按**目标 id 集合**分组。
 *
 * 同 a1-workset 的 collectInjectionGroups，但用 GOAL_SOURCE_KIND 和 goal: 前缀。
 */
function collectGoalInjectionGroups(session) {
  const buckets = new Map();
  const order = [];
  for (const seq of [...session.surface.nodes]) {
    const event = eventOf(session, seq);
    const message = messageOf(session, event);
    if (!message) continue;
    const source = message.source ?? {};
    if (source.kind !== GOAL_SOURCE_KIND) continue;
    const text = textOf(message);
    if (!text || text === GOAL_RETIRED_TEXT) continue;
    const ids = decodeGoalIds(source.summary);
    // ⚠️ 2026-12-11 审阅修正：版本号要一起带出来。
    //
    // 恢复会话时（DSH 重启 /resume），进程内的 cache 是空的，
    // 但 surface 里还留着**旧的目标注入**。如果只看内存 cache，
    // 就以为"没有旧注入"，于是新注入会与旧注入**并存**——
    // 而旧注入里的目标状态可能是过期的（比如某个目标已经 retired）。
    //
    // ⇒ 版本号存在 source.summary 里（持久化），恢复后也能读到。
    const version = decodeStateVersion(source.summary);
    const key = ids.size ? [...ids].sort().join(",") : `__no_ids__${seq}`;
    if (!buckets.has(key)) {
      buckets.set(key, { items: [], ids: new Set(ids), version });
      order.push(key);
    }
    const bucket = buckets.get(key);
    bucket.items.push({ seq, message, chars: text.length });
    for (const id of ids) bucket.ids.add(id);
    if (!bucket.version && version) bucket.version = version;
  }
  return order.map((k) => buckets.get(k));
}

/**
 * 从 surface 上找出**最近一次**目标注入所用的版本号。
 *
 * ## 为什么需要它（2026-12-11 审阅修正）
 *
 * 恢复会话时进程内的 cache 是空的，但 surface 里可能仍有旧的目标注入。
 * 如果只看内存 cache，就会以为"没有旧注入"⇒ 不替换 ⇒
 * 新旧注入并存，旧的那份可能写着**过期**的目标状态。
 *
 * ⇒ 恢复后要能从**持久化的 surface** 里读出上一版的版本号，
 * 与当前版本比较：不同 ⇒ 替换旧注入。
 *
 * @returns {string} 版本号；没有旧注入 ⇒ 空串
 */
function lastInjectedStateVersion(session) {
  const groups = collectGoalInjectionGroups(session);
  let latest = "";
  for (const g of groups) {
    if (g.version) latest = g.version;
  }
  return latest;
}

/** replace 操作字段名的缓存（同 a1-workset 的探测机制）。 */
const replaceFieldCache = new WeakMap();

function replaceOpFor(session, seq) {
  const cached = replaceFieldCache.get(session);
  if (cached === "rc3") return { op: "replace", startSeq: seq, endSeq: seq };
  if (cached === "rc8") return { op: "replace", start: seq, end: seq };
  return null;
}

function freezeMessage(msg) {
  // 简单冻结：clone + 冻结 content（避免工具函数依赖）。
  const content = (msg.content ?? []).map((b) => ({ ...b }));
  return { ...msg, content };
}

function detectReplaceFields(session, seq, message) {
  const candidates = [
    { kind: "rc3", op: { op: "replace", startSeq: seq, endSeq: seq } },
    { kind: "rc8", op: { op: "replace", start: seq, end: seq } },
  ];
  for (const candidate of candidates) {
    try {
      session.append(
        "user/message",
        freezeMessage({
          ...message,
          content: [{ type: "text", text: GOAL_RETIRED_TEXT }],
        }),
        { surfaceOp: candidate.op, sourceEventSeqs: [seq] },
      );
      replaceFieldCache.set(session, candidate.kind);
      return candidate.kind;
    } catch {
      // 这个字段名不被这版接受，试下一个
    }
  }
  replaceFieldCache.set(session, "unknown");
  return "unknown";
}

/**
 * 把给定的注入组替换成占位消息，让它们退出工作上下文。
 */
function retireGoalGroups(session, groups, options = {}) {
  const maxReplacements = options.maxReplacements ?? 20;
  const onWarn = options.onWarn ?? (() => {});
  let retired = 0;
  let charsRemoved = 0;
  const surfaceNodes = new Set(session.surface.nodes);

  for (const group of groups) {
    for (const item of group.items) {
      if (retired >= maxReplacements) break;
      if (!surfaceNodes.has(item.seq)) continue;
      try {
        const cached = replaceFieldCache.get(session);
        if (cached === undefined) {
          const kind = detectReplaceFields(session, item.seq, item.message);
          if (kind === "unknown") {
            onWarn(`goal-inject: seq ${item.seq}: 当前 session 不支持 surface replace`);
            continue;
          }
          retired += 1;
          charsRemoved += Math.max(0, item.chars - GOAL_RETIRED_TEXT.length);
          continue;
        }
        const op = replaceOpFor(session, item.seq);
        if (op === null) continue;
        session.append(
          "user/message",
          freezeMessage({
            ...item.message,
            content: [{ type: "text", text: GOAL_RETIRED_TEXT }],
          }),
          { surfaceOp: op, sourceEventSeqs: [item.seq] },
        );
        retired += 1;
        charsRemoved += Math.max(0, item.chars - GOAL_RETIRED_TEXT.length);
      } catch (error) {
        onWarn(`goal-inject: skip seq ${item.seq}: ${error?.message ?? error}`);
      }
    }
  }
  return { retired, charsRemoved };
}

/**
 * 旧目标注入是否已经失去相关性。
 *
 * @param {boolean} [opts.force] 强制替换（目标库权威版本变了）。
 *   目标的时效性很强：同一个目标从 active 变 retired，
 *   上下文里还写着 active 就是**错的**。
 *   ⇒ force 时不看 id 交集，直接判定该换。
 *
 * @returns {{stale:boolean, reason:string, groups?:Array, kept?:number}}
 */
function assessGoalWorkset(session, { currentIds = [], force = false } = {}) {
  const groups = collectGoalInjectionGroups(session);
  if (!groups.length) {
    return { stale: false, reason: "no_injections" };
  }

  // ⚠️ 权威状态源：目标库版本变了 ⇒ 全部旧批次都要换。
  if (force) {
    return {
      stale: true,
      reason: "goal_store_version_changed",
      groups,
      kept: 0,
    };
  }

  const cur = new Set(currentIds);

  // 同 a1-workset 的按批判断：
  // 每一批独立看它与新目标 id 有没有重叠：
  //   有重叠 ⇒ 这批仍然有用 ⇒ 留
  //   无重叠 ⇒ 这批已经失去相关性 ⇒ 退
  const overlapping = groups.filter((g) => stillRelevant(g.ids, cur));
  const staleGroups = groups.filter((g) => g.ids.size && !stillRelevant(g.ids, cur));

  if (!staleGroups.length) {
    const noIdGroups = groups.filter((g) => !g.ids.size);
    let reason = "all_groups_still_relevant";
    if (noIdGroups.length === groups.length) reason = "no_ids_cannot_judge";
    else if (noIdGroups.length > 0) reason = "some_groups_have_no_ids";
    return { stale: false, reason, kept: overlapping.length };
  }
  return {
    stale: true,
    reason: "no_overlap_with_new_goals",
    groups: staleGroups,
    kept: overlapping.length,
  };
}

/**
 * 目标状态变化时替换旧注入。
 *
 * `force: true` ⇒ 目标库权威版本变了，直接整体替换（不看 id 交集）。
 */
function exitStaleGoalWorkset(session, options = {}) {
  const { currentIds = [], maxReplacements = 20, force = false, onWarn = () => {} } = options;
  const assess = assessGoalWorkset(session, { currentIds, force });
  if (!assess.stale) {
    return { retired: 0, charsRemoved: 0, boundary: false, reason: assess.reason };
  }
  const { retired, charsRemoved } = retireGoalGroups(session, assess.groups, { maxReplacements, onWarn });
  return { retired, charsRemoved, boundary: true, reason: assess.reason };
}

// ── 核心注入逻辑 ────────────────────────────────────────────────────

/**
 * 计算注入块的指纹（SHA-256 前 16 字符）。
 */
function fingerprint(text) {
  return createHash("sha256").update(String(text ?? ""), "utf-8").digest("hex").slice(0, 16);
}

/**
 * 组装"本次请求应该携带的目标上下文"。
 *
 * 抽成独立函数是为了**可测**：注入、去重、退出工作集这些逻辑
 * 必须能被回归测试直接打中。
 *
 * @param {object} opts
 * @param {object} opts.session
 * @param {GroupStore} opts.cache
 * @param {Function} opts.cliFn - (subcommand: string, args: string[]) => Promise<object>
 * @param {Array} [opts.claimedMessages]
 * @param {Function} [opts.onTaskBoundary]
 * @param {object} opts.config - { budgetTokens, maxGoals, maxChars, injectEmpty, worksetExit, worksetMaxReplacements }
 * @returns {Promise<object|null>} createUserMessage 的结果，或 null（没有目标或不需要注入）
 */
export async function composeGoalInjection({
  session, cache, cliFn, claimedMessages,
  onTaskBoundary = null,
  config = {},
  handoffText = "",
}) {
  const cfg = { ...DEFAULTS, ...config };

  // 同 a1-recall：先用 claimed messages（第 1 步只有它有用户输入），再退回 surface
  const userInput = textFromClaimed(claimedMessages) || currentUserText(session);
  if (!userInput) return null;

  // 调 CLI 的 injection 子命令拿注入块
  let injectionResult;
  try {
    // ⚠️ 2026-12-12（R1）：注入必须和 `goal_activate` 用**同一个 scope**
    //（= 当前 Session ID），否则注入查的是 default 工作集，
    // 而激活写在 session-id 工作集里 —— **两边对不上**，
    // 表现为"激活了但注入里没有当前激活段"。
    // ⚠️ 作用域是 **Run**（不是 Session）—— 见 run-scope.mjs 的说明。
    const runScope = readRunScope(cfg.activityDir ?? "");
    const scopeArgs = runScope ? ["--scope", runScope] : [];
    injectionResult = await cliFn("injection", [
      "--budget-tokens", String(cfg.budgetTokens),
      "--max-goals", String(cfg.maxGoals),
      ...scopeArgs,
    ]);
  } catch (error) {
    // 注入是增强，不是正确性要求——CLI 挂了 ⇒ 本轮不注入
    console.log(`[goal-inject] CLI injection 失败: ${error?.message ?? error}`);
    return null;
  }

  if (!injectionResult?.ok) {
    console.log(`[goal-inject] CLI injection 返回非 ok: ${JSON.stringify(injectionResult).slice(0, 200)}`);
    return null;
  }

  // ⚠️ 根目标与动态分支分开（2026-12-11 审阅修正）。
  //
  // CLI 现在分开返回 root_text / branch_text / state_version：
  //   root_text   —— 用户设定的权威状态，**永远可见**
  //   branch_text —— 会变的部分（提出/退役/切换）
  //   state_version —— 目标库的权威版本号；变了就说明该换分支了
  //
  // 分开管理才能做到：
  //   · 没有 active 目标时，根目标**仍然**注入（这是最需要它的时刻）
  //   · 目标状态一变就整体替换分支，而不会连带把根目标替换掉
  const rootText = String(injectionResult.root_text ?? "").trim();
  const branchText = String(injectionResult.branch_text ?? "").trim();
  const stateVersion = String(injectionResult.state_version ?? "").trim();

  // ⚠️ 兼容性兜底：旧版 CLI 只返回 text（没有分开）。
  //    那时无法区分根目标与分支，只能整体处理。
  const legacy = !rootText && !branchText;
  let text = legacy
    ? String(injectionResult.text ?? "").trim()
    : `${rootText}\n\n${branchText}`.trim();

  const goalIds = extractGoalIds(legacy ? text : branchText);

  // injectEmpty=false 且没有 active 目标 ⇒ 只给根目标，不给分支说明。
  if (!cfg.injectEmpty && goalIds.length === 0 && !rootText) return null;

  // 字符截断保护（根目标在 CLI 侧优先保证，这里只做上限保护）
  if (text.length > cfg.maxChars) {
    text = text.slice(0, cfg.maxChars) + "\n\n[...目标注入块截断：超出 maxChars 上限]";
  }

  const hit = cache.get(session);

  // ⚠️ 权威状态源：目标库版本变了就整体替换旧分支。
  //
  // 判据是 state_version，不是"新旧 id 有没有交集"——
  // 交集判据会漏掉"目标从 active 变 retired 但 id 还在集合里"的情况，
  // 那会让模型上下文里留着过期的 active 状态（那是错的）。
  //
  // ⚠️ 2026-12-11 审阅修正：**恢复会话**时进程内的 cache 是空的，
  // 但 surface 里还留着旧的目标注入。只看内存 cache 会以为"没有旧注入"
  // ⇒ 不替换 ⇒ 新旧并存，旧的那份可能写着过期状态。
  // ⇒ 所以"上一版版本号"从**持久化的 surface** 里读（source.summary 里有）。
  const previousVersion = hit?.stateVersion || lastInjectedStateVersion(session);
  const versionChanged = Boolean(previousVersion) && Boolean(stateVersion)
    && previousVersion !== stateVersion;
  const needsReplace = versionChanged && cfg.worksetExit && typeof onTaskBoundary === "function";

  if (needsReplace) {
    try {
      const exit = onTaskBoundary({ session, currentIds: goalIds, force: true });
      if (exit?.boundary) {
        console.log(
          `[goal-inject] 目标分支替换 retired=${exit.retired} ` +
          `charsRemoved=${exit.charsRemoved} reason=${exit.reason}`,
        );
      }
    } catch (error) {
      // 替换是优化，不是正确性要求——失败不许影响注入。
      console.log(`[goal-inject] 目标替换失败: ${error?.message ?? error}`);
    }
  }

  // ⚠️ 去重：decision.messages 会落盘成持久的 user/message，
  // 同一组目标重复注入会堆积。指纹是注入文本的 hash。
  // ⚠️ 版本号也参与指纹——版本变了但文本恰好相同（不太可能）时仍要替换。
  const fp = fingerprint(`${stateVersion}|${text}`);
  if (hit && hit.fingerprint === fp) return null;

  // 更新缓存
  cache.set(session, { fingerprint: fp, goalIds, text, stateVersion });


  console.log(
    `[goal-inject] inject goals=${goalIds.length} chars=${text.length} ` +
    `used_tokens=${injectionResult.used_tokens ?? "?"} ` +
    `version=${stateVersion || "?"}${versionChanged ? " (changed)" : ""}`,
  );

  return createUserMessage({
    content: [{ type: "text", text: `## 当前目标\n${text}` }],
    source: {
      kind: GOAL_SOURCE_KIND,
      form: "notice",
      // summary 是持久日志字段，不发给模型（provider 只拿 role+content）。
      // 这里装目标 id 列表 + 权威版本号——退出与替换都靠它判断。
      summary: encodeGoalIds(goalIds, stateVersion),
    },
  });
}

// ── Service 类 ──────────────────────────────────────────────────────

export class GoalInject extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉会让插件静默不挂上。
    super(ctx, "goalInject");
    this.config = resolveConfig(config);
    /** 每个会话的注入缓存。 */
    this.#cache = new GroupStore();
    ctx.logger?.info?.(
      `goal-inject loaded (enabled=${this.config.enabled}, budget=${this.config.budgetTokens})`,
    );
    console.log("[goal-inject] plugin loaded");
    if (!this.config.enabled) return;

    ctx.on("agent/pre-step", async (payload, next) => {
      const decision = await next();
      if (decision?.kind !== "enter") return decision;
      const session = payload?.agent?.session;
      if (!session) return decision;
      try {
        const extra = await this.#buildInjection(session, ctx, payload);
        const handoff = this.#buildHandoff(session);
        const events = this.#buildEvents(session);
        const msgs = [...(decision.messages ?? [])];
        if (events) msgs.push(events);
        if (handoff) msgs.push(handoff);
        if (extra) msgs.push(extra);
        if (msgs.length === (decision.messages ?? []).length) return decision;
        return { ...decision, messages: msgs };
      } catch (error) {
        // 注入是增强，不是正确性要求——失败不许影响回合。
        ctx.logger?.warn?.(`goal-inject: ${error?.message ?? error}`);
        return decision;
      }
    });
  }

  #cache;

  /** 每个会话只注入一次交接。 */
  #handoffSeen = new WeakSet();

  /** session id → 已注入的事件 id 集合（避免同一条重复注入）。 */
  #eventsInjected = new Map();

  /**
   * 读**外部激活事件**（用户消息等）。
   *
   * ⚠️ **必须自动注入**（2026-12-13 Alpha 自己发现的缺陷）：
   *    只提供 `activity_events` 工具是不够的——
   *    Alpha 得先**想到**去调它，而模型不会凭空想到一个工具。
   *    ⇒ 实测：用户连发三条消息，Alpha 完全没看见正文，
   *      最后一条「？」被漏掉（它自己在推理里说
   *      "消息正文不进 prompt，我得手工翻事件日志"）。
   * ⇒ 事件正文必须**直接进上下文**。
   */
  #buildEvents(session) {
    const cfg = this.config;
    if (!cfg.activityDir) return null;
    // ⚠️ **不要按 session 去重**（2026-12-13 实测踩到）：
    //    Alpha 的 Session 会**跨回合存活**，而你可能连发多条消息。
    //    按 session 去重 ⇒ 第二条及以后的消息**永远不被注入**。
    // ⇒ 改成按**已注入的事件 id**去重 ⇒ 每条新消息都会进上下文，
    //    但同一条不会被注入两次。
    const seenKey = `${session?.id ?? "?"}`;
    // ⚠️ **先检查有没有内容，再标记"已注入"**（2026-12-13 实测踩到）：
    //    原来的顺序是「先 add 到 WeakSet，再看有没有待消费事件」。
    //    ⇒ 第一轮调用时通常**没有**待消费事件（上一轮已消费完）
    //    ⇒ 但 session 已被标记 ⇒ **后面到达的新消息永远不会被注入**。
    //    ⇒ 表现为"Alpha 还得手工翻 external_events.jsonl"。
    try {
      const file = join(cfg.activityDir, "external_events.jsonl");
      if (!existsSync(file)) return null;
      const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
      const pending = [];
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          if (!rec?.consumed_at) pending.push(rec);
        } catch { /* 坏行跳过 */ }
      }
      if (!pending.length) return null;
      // ✅ 只注入**还没注入过**的事件（按 id）
      const already = this.#eventsInjected.get(seenKey) ?? new Set();
      const fresh = pending.filter((r) => !already.has(String(r.id ?? r.at ?? "")));
      if (!fresh.length) return null;
      for (const r of fresh) already.add(String(r.id ?? r.at ?? ""));
      this.#eventsInjected.set(seenKey, already);
      const parts = fresh.map((r) => {
        const t = String(r.text ?? "").trim();
        return `- [${r.at ?? ""}] ${t}`;
      });
      return createUserMessage({
        content: [{
          type: "text",
          text: `## 来自外部的激活事件（用户消息等）\n`
            + `这些是**激活**，不是任务指令——你自己决定要不要采纳、怎么用。\n`
            + parts.join("\n"),
        }],
        source: { kind: GOAL_SOURCE_KIND, form: "notice", summary: "external-events" },
      });
    } catch {
      return null;
    }
  }

  /** 读 Alpha 自己写的交接（checkpoint.md）。 */
  #buildHandoff(session) {
    const cfg = this.config;
    if (cfg.handoffPath === false) return null;
    if (!cfg.handoffPath) return null;
    // 每个 session 只注入一次——交接是"上一段工作的收尾"，不是每步都刷。
    if (this.#handoffSeen.has(session)) return null;
    this.#handoffSeen.add(session);
    try {
      if (!existsSync(cfg.handoffPath)) return null;
      const text = readFileSync(cfg.handoffPath, "utf8").trim();
      if (!text) return null;
      const clipped = text.length > cfg.handoffMaxChars
        ? text.slice(0, cfg.handoffMaxChars) : text;
      return createUserMessage({
        content: [{
          type: "text",
          text: `${cfg.handoffLabel}\n${clipped}`,
        }],
        source: { kind: GOAL_SOURCE_KIND, form: "notice",
          summary: "handoff" },
      });
    } catch {
      return null;
    }
  }

  async #buildInjection(session, ctx, payload) {
    const cfg = this.config;
    return composeGoalInjection({
      session,
      cache: this.#cache,
      cliFn: (sub, args) => this.#callCli(sub, args, ctx),
      claimedMessages: payload?.messages,
      onTaskBoundary: cfg.worksetExit
        ? (args) => exitStaleGoalWorkset(args.session, {
          currentIds: args.currentIds,
          // ⚠️ force：目标库权威版本变了 ⇒ 整体替换，不看 id 交集。
          force: args.force === true,
          maxReplacements: cfg.worksetMaxReplacements,
          onWarn: (m) => ctx.logger?.warn?.(m),
        })
        : null,
      config: {
        budgetTokens: cfg.budgetTokens,
        maxGoals: cfg.maxGoals,
        maxChars: cfg.maxChars,
        injectEmpty: cfg.injectEmpty,
      },
    });
  }

  /** 调 cognitive-investor 的 goal_cli.py。 */
  async #callCli(subcommand, args, ctx) {
    const cfg = this.config;
    const env = {
      ...process.env,
      PYTHONUNBUFFERED: "1",
    };
    // 防御：只在配置给出了对应路径时才注入环境变量
    // ⚠️ 配置里的 goalsDb 只在**没设环境变量**时生效——
    // 否则运维想临时指向一个副本（验收/排查）时无法覆盖。
    if (cfg.goalsDb && !env.CI_GOALS_DB) env.CI_GOALS_DB = cfg.goalsDb;
    if (cfg.dshV3Root) env.DSH_V3_ROOT = cfg.dshV3Root;

    const allArgs = ["-m", "ci.v3.goal_cli", subcommand, ...args];
    // ⚠️ 2026-12-11 审阅修正：正式自主运行必须用 --strict-root。
    //
    // 根目标是**用户设定的权威状态**。读不到时 CLI 会静默套用内置默认值，
    // 于是 Agent 会朝一个**不是用户设的**目标自主投入资源，而且这个错误
    // 无法被察觉（§2 的原话）。
    //
    // ⇒ strictRoot=true 时传 --strict-root：读不到就让 CLI 失败。
    //
    // ⚠️⚠️ 2026-12-12 修（小白马 alpha 自主唤醒实测）：这个开关**必须放在
    //    `-m <module>` 之后**。
    //    原来写的是 `allArgs.unshift("--strict-root")` ⇒ 变成
    //        python --strict-root -m ci.v3.goal_cli injection ...
    //    ⇒ Python 把它当成**自己的**命令行选项，命令行是
    //        "Unknown option: --strict-root"，**goal_cli 根本没被调用**。
    //    ⇒ 目标注入静默失效（"CLI injection 返回非 ok: null"），
    //      而根目标也就没被注入——正是 strictRoot 要防的那种"看不见的错误"。
    //    正确位置：`python -m ci.v3.goal_cli --strict-root injection ...`
    //    （goal_cli 的 main() 自己会把 "--strict-root" 从 argv 里摘出来）。
    if (cfg.strictRoot) allArgs.splice(2, 0, "--strict-root");

    try {
      const { stdout } = await execFileAsync(cfg.pythonBin, allArgs, {
        timeout: cfg.timeoutMs,
        cwd: cfg.repoRoot,
        env,
        maxBuffer: 1 << 20,
      });
      return JSON.parse(stdout);
    } catch (error) {
      // 超时/CLI 挂了：吞掉异常，返回 null
      console.log(`[goal-inject] CLI ${subcommand} 失败: ${error?.message ?? error}`);
      return null;
    }
  }
}

export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled),
  repoRoot: z.string().default(DEFAULTS.repoRoot),
  pythonBin: z.string().default(DEFAULTS.pythonBin),
  goalsDb: z.string().default(DEFAULTS.goalsDb),
  dshV3Root: z.string().default(DEFAULTS.dshV3Root),
  budgetTokens: z.number().step(1).min(1).default(DEFAULTS.budgetTokens),
  maxGoals: z.number().step(1).min(1).default(DEFAULTS.maxGoals),
  maxChars: z.number().step(1).min(100).default(DEFAULTS.maxChars),
  timeoutMs: z.number().step(1).min(1).default(DEFAULTS.timeoutMs),
  injectEmpty: z.boolean().default(DEFAULTS.injectEmpty),
  worksetExit: z.boolean().default(DEFAULTS.worksetExit),
  worksetMaxReplacements: z.number().step(1).min(0).default(DEFAULTS.worksetMaxReplacements),
  strictRoot: z.boolean().default(DEFAULTS.strictRoot),
});

export default GoalInject;
export { DEFAULTS, resolveConfig, extractGoalIds, encodeGoalIds, decodeGoalIds,
  decodeStateVersion, lastInjectedStateVersion,
  collectGoalInjectionGroups, assessGoalWorkset, exitStaleGoalWorkset, fingerprint };