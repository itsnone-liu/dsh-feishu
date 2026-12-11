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
import z from "@deepseek-ai/schemastery";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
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
  /** 注入块的 token 预算。 */
  budgetTokens: 1500,
  /** 最多注入几条目标。 */
  maxGoals: 6,
  /** 注入块的字符上限（超过则截断）。 */
  maxChars: 2000,
  /** 调 CLI 的超时（ms）。 */
  timeoutMs: 30_000,
  /**
   * 没有 active 目标时是否也注入。
   *
   * 默认 false："今天没有值得推进的目标"这句话本身不该占上下文。
   * 模型可以用 goal_search 查。
   */
  injectEmpty: false,
  /**
   * 是否在目标集合变化时退出旧注入。
   *
   * 同 a1-workset 的判据：新旧目标 id 有交集 ⇒ 仍相关，不退；
   * 无交集 ⇒ 退出旧注入。新结果为空 ⇒ 绝不退。
   */
  worksetExit: true,
  /** 一次最多替换多少条旧注入。 */
  worksetMaxReplacements: 20,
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

/** 把目标 id 集合编码进 source.summary（格式：`goal:<id1>,<id2>`）。 */
function encodeGoalIds(ids) {
  return `goal:${[...ids].join(",")}`;
}

/** 从 source.summary 解出目标 id 集合；不是我们的格式 ⇒ 空集。 */
function decodeGoalIds(summary) {
  const text = String(summary ?? "");
  if (!text.startsWith("goal:")) return new Set();
  const body = text.slice(5);
  if (!body) return new Set();
  return new Set(body.split(",").map((s) => s.trim()).filter(Boolean));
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
    const key = ids.size ? [...ids].sort().join(",") : `__no_ids__${seq}`;
    if (!buckets.has(key)) {
      buckets.set(key, { items: [], ids: new Set(ids) });
      order.push(key);
    }
    const bucket = buckets.get(key);
    bucket.items.push({ seq, message, chars: text.length });
    for (const id of ids) bucket.ids.add(id);
  }
  return order.map((k) => buckets.get(k));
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
 * @returns {{stale:boolean, reason:string, groups?:Array, kept?:number}}
 */
function assessGoalWorkset(session, { currentIds = [] } = {}) {
  const groups = collectGoalInjectionGroups(session);
  if (!groups.length) {
    return { stale: false, reason: "no_injections" };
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
 * 目标集合变化时退出旧注入。
 */
function exitStaleGoalWorkset(session, options = {}) {
  const { currentIds = [], maxReplacements = 20, onWarn = () => {} } = options;
  const assess = assessGoalWorkset(session, { currentIds });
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
}) {
  const cfg = { ...DEFAULTS, ...config };

  // 同 a1-recall：先用 claimed messages（第 1 步只有它有用户输入），再退回 surface
  const userInput = textFromClaimed(claimedMessages) || currentUserText(session);
  if (!userInput) return null;

  // 调 CLI 的 injection 子命令拿注入块
  let injectionResult;
  try {
    injectionResult = await cliFn("injection", [
      "--budget-tokens", String(cfg.budgetTokens),
      "--max-goals", String(cfg.maxGoals),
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

  let text = String(injectionResult.text ?? "").trim();
  const goalIds = extractGoalIds(text);

  // injectEmpty=false 且没有 active 目标 ⇒ 不注入
  if (!cfg.injectEmpty && goalIds.length === 0) return null;

  // 字符截断保护（根目标在 CLI 侧优先保证，这里只做上限保护）
  if (text.length > cfg.maxChars) {
    text = text.slice(0, cfg.maxChars) + "\n\n[...目标注入块截断：超出 maxChars 上限]";
  }

  // ⚠️ 任务切换时旧目标退出（必须在注入新目标之前）。
  // 判据：新旧目标 id 有无交集。
  const hit = cache.get(session);
  if (hit && goalIds.length > 0 && typeof onTaskBoundary === "function") {
    try {
      const exit = onTaskBoundary({ session, currentIds: goalIds });
      if (exit?.boundary) {
        console.log(
          `[goal-inject] 旧目标退出 retired=${exit.retired} ` +
          `charsRemoved=${exit.charsRemoved} reason=${exit.reason}`,
        );
      }
    } catch (error) {
      // 工作集退出是优化，不是正确性要求——失败不许影响注入。
      console.log(`[goal-inject] 目标退出失败: ${error?.message ?? error}`);
    }
  }

  // ⚠️ 去重：decision.messages 会落盘成持久的 user/message，
  // 同一组目标重复注入会堆积。指纹是注入文本的 hash。
  const fp = fingerprint(text);
  if (hit && hit.fingerprint === fp) return null;

  // 更新缓存
  cache.set(session, { fingerprint: fp, goalIds, text });

  console.log(
    `[goal-inject] inject goals=${goalIds.length} chars=${text.length} ` +
    `used_tokens=${injectionResult.used_tokens ?? "?"}`,
  );

  return createUserMessage({
    content: [{ type: "text", text: `## 当前目标\n${text}` }],
    source: {
      kind: GOAL_SOURCE_KIND,
      form: "notice",
      // summary 是持久日志字段，不发给模型（provider 只拿 role+content）。
      // 这里装目标 id 列表，是"旧目标集合是否仍然相关"的判据来源。
      summary: encodeGoalIds(goalIds),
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
        if (!extra) return decision;
        return { ...decision, messages: [...(decision.messages ?? []), extra] };
      } catch (error) {
        // 注入是增强，不是正确性要求——失败不许影响回合。
        ctx.logger?.warn?.(`goal-inject: ${error?.message ?? error}`);
        return decision;
      }
    });
  }

  #cache;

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
});

export default GoalInject;
export { DEFAULTS, resolveConfig, extractGoalIds, encodeGoalIds, decodeGoalIds,
  collectGoalInjectionGroups, assessGoalWorkset, exitStaleGoalWorkset, fingerprint };