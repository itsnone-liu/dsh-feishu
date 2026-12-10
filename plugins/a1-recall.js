/**
 * A1 分层召回注入器 —— 隔离试点的第三臂。
 *
 * ## 它做什么
 *
 * 在 `agent/pre-step` 里，按**当前回合的内容**调 dsh-learning 的分层召回，
 * 把结果作为**本次请求的附加消息**交给 DSH。
 *
 * ## 关于 decision.messages 的持久化（**2026-12-09 实测纠正**）
 *
 * 早期注释说"decision.messages 只活在本次请求里，不写进会话日志"——
 * **那是错的**。实测（交接文档 §2.2）：
 *
 *   `dsh-agent-loop/lib/index.js:1067-1072` 会把 decision.messages
 *   **append 成持久的 user/message**。
 *
 * 所以真实机制是：
 *
 *   - 注入**会**落进会话日志与 surface ⇒ 之后每一步都能从历史里看到它
 *     （这其实**解决**了"记忆只活一步"的问题——第 1 步没注入是另一个原因：
 *     pre-step 触发时用户消息还没落进 surface，见 textFromClaimed 的注释）
 *   - 但**同一查询的重复注入**必须去重，否则 25 步的回合堆 25 条一样的记忆
 *     （实测过：24 条）。这由 `hit.injectedKey` 指纹控制。
 *   - 而**不同任务之间的旧记忆退出**是另一个问题，由 `a1-workset.js` 解决
 *     （surface replace：退出工作上下文，但会话日志保持完整）。
 *
 * ## 三臂对照里的位置
 *
 *   臂 none   —— 不挂 evolve、不挂本插件
 *   臂 evolve —— 只挂 evolve（当前生产基线）
 *   臂 a1     —— **不挂 evolve**（否则双份注入）、只挂本插件
 *
 * @module dsh-feishu/plugins/a1-recall
 */
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { installMemoryTools } from "./memory-tools.js";
import { installNoteTools } from "./cognition-note.js";
import { exitStaleWorkset, encodeIds } from "./a1-workset.js";
import { installOpportunityTools } from "./reflection-opportunity.js";

const execFileAsync = promisify(execFile);

/** 本插件注入的来源标记（v4 要求 producer-owned kind）。 */
export const A1_SOURCE_KIND = "plugin:dsh-feishu-a1";

const DEFAULTS = Object.freeze({
  enabled: true,
  /** dsh-learning 的召回 CLI。 */
  cliPath: "/root/dsh-ws/dsh-learning/cli/recall.mjs",
  /** dsh-learning 的库。 */
  dbPath: "/root/.dsh-learning/learning.db",
  /** dsh-learning 代码根（用于写回注入计数）。 */
  learningRoot: "/root/dsh-ws/dsh-learning",
  /** 每次注入的字符上限。 */
  maxChars: 1200,
  /** 最多注入几条。 */
  maxRows: 5,
  /** 调 CLI 的超时。 */
  timeoutMs: 90_000,
  /**
   * 是否让模型做层规划。
   *
   * 2026-12-10（用户评审 P1 第 4 条）：**默认改为 false**。
   *
   * 理由：方案 §3.4 说"初始召回优先采用本地检索。主动召回时，主 Agent
   * 已经表达查询意图，默认不再额外调用规划模型。"
   * 初始召回虽然还没有明确意图，但它也只是"猜一个相关查询"——
   * 本地统一检索（BM25 + 作用域 + 分层）已经够用，规划模型带来的
   * 是**额外一次模型调用 + 延迟**，而实测（docs/14 §6）分层规划的增量
   * 并未稳定超过修正后的 BM25 基线。
   *
   * 需要时仍可显式开：`usePlan: true`。
   */
  usePlan: false,
  /** 机器/项目作用域（空 = 不限）。 */
  machine: "",
  project: "",
  /**
   * 是否注册 `memory_search` / `memory_get` 两个主动查询工具。
   *
   * 自动注入只能覆盖"开局给一次"；任务推进中认知需要会变（修渲染故障 →
   * 发现是字体 → 发现是布局体系），那句用户消息却没变。所以必须给 Agent
   * 自己查的入口。
   */
  memoryTools: true,
  /** 查询入口 CLI 与单次字符上限。 */
  memoryCliPath: "/root/dsh-ws/dsh-learning/cli/memory.mjs",
  memoryMaxChars: 800,
  /**
   * 是否注册认知线索工具（方案 §5-2）。
   *
   * 线索是**写**入的：Agent 在正常任务里形成新联想/矛盾感时随手记下，
   * 它是研究材料，不是新的 active 方法论。
   *
   * ⚠️ 2026-12-10（芒种实测）：默认**关**。
   *
   * 原因：这个工具**本来就该独立挂载**（cognition-note.js）。
   * CI profile 不挂 a1-recall 时也需要它；挂了 a1-recall 的 profile
   * 再由 a1-recall 注册一次 ⇒ 撞名（两个插件谁先加载取决于加载顺序）。
   *
   * ⇒ 统一由独立挂载提供。需要时开这个开关（且别再独立挂）。
   */
  noteTools: false,
  /** 线索 CLI 与单条正文上限。 */
  noteCliPath: "/root/dsh-ws/dsh-learning/cli/note.mjs",
  noteMaxChars: 600,
  /**
   * 是否在任务切换时退出旧工作集（用户评审 P0 第 1 条）。
   *
   * `decision.messages` 会落盘成持久的 user/message ⇒ 上一段任务的记忆
   * 不会自己退出上下文。本开关用 DSH 已支持的 surface replace 机制
   * 把它们替换成占位消息：退出**工作上下文**，但**会话日志保持完整**。
   *
   * ## 默认**开启**（2026-12-10 改）
   *
   * 原来默认关闭，理由是"判据只有一个信号，误退代价大"。这个理由**不成立**，
   * 因为现在的判据不是位置或词面，而是**认知 id 重叠**：
   *
   *   - 新召回的 id 与旧注入有交集 ⇒ 仍相关 ⇒ 不退（追问安全）
   *   - 无交集 ⇒ 已失去相关性 ⇒ 退
   *   - **新召回为空 ⇒ 绝不退**（否则"退旧"后没有新记忆顶上，两头落空）
   *
   * 而且它在**真实 session** 上验证过（`test/a1-workset-real.test.mjs`，
   * 8 项：替换真的发生、正文确实省下、日志完整、幂等、
   * 有 tool/result 在场不影响、替换后还能继续 append）。
   *
   * ⚠️ 之前默认关闭 ⇒ 它**永远不会被真实使用验证** —— 那是死代码。
   * 默认开着，让下一个挂载它的 profile 直接获得正确行为，
   * 并在日志里留下 `[a1-workset] retired=N` 供观测。
   *
   * ⚠️ **当前没有运行中的消费者**：a1-recall 只挂在隔离试点的 a1 臂，
   * 而该臂已于 2026-12-09 停止。生产 Linux 桥挂的是 evolve。
   * 所以"默认开"现在不会影响任何生产系统 —— 但它会在下一次挂载时生效。
   */
  worksetExit: true,
  /** 一次最多替换多少条旧注入。 */
  worksetMaxReplacements: 20,
  /**
   * 是否注册反思机会工具（方案 §6.2 / §6.3）。
   *
   * Agent 在**正常工作过程中**自主报告"项目完成了/遇到瓶颈了/想到了新方向"，
   * 系统在下次低频反思时回顾这件事。
   *
   * 为什么需要它：事件能存能消费，但**生产侧**原本没有入口 ——
   * "项目完成"这种时刻只有当时才知道，事后补录会丢材料。
   *
   * 程序**不做任何判定**（方案 §6.2）：类型、摘要、证据都由 Agent 给，
   * 程序只校验合法性、存下来、合并重复。
   *
   * ⚠️ 2026-12-10（芒种实测）：默认**关**。
   *
   * 原因：这个工具**独立挂载**（`plugins/reflection-opportunity.js` 作为一个
   * 独立的 Service）。两边都注册会撞：
   *   `tool "reflection_opportunity" is already registered`
   *
   * 而且**谁先加载不确定**（取决于 patch 的顺序）⇒ 谁都可能失败。
   * ⇒ 职责归独立插件，这里默认关；需要时显式开（且别再独立挂）。
   */
  opportunityTools: false,
  /** 反思 CLI 与 Agent 作用域（多个 Agent 共库时区分事件）。 */
  opportunityCliPath: "/root/dsh-ws/dsh-learning/cli/reflect.mjs",
  opportunityAgentScope: "",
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
        `A1RecallConfig: unknown key "${key}" (allowed: ${[...CONFIG_KEYS].join(", ")})`,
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
 * 取出"当前这一轮用户说了什么"。
 *
 * 只看**最后一条** user 消息：整个历史会让 query 变成一大坨（BM25 失准），
 * 而且会把未来的内容泄漏进当前任务。
 */
/**
 * 从 pre-step payload 的 `messages`（本轮认领的消息）里取用户输入。
 *
 * ⚠️ 为什么需要它：`agent/pre-step` 在第 1 步触发时，**用户消息还没被
 * append 进 session.surface** —— 它是 `step()` 里才落盘的。所以只读 surface
 * 的话，第 1 步永远读到空字符串 ⇒ return null ⇒ **最该有记忆的那一步没有记忆**。
 *
 * 实测（2026-12-09）：事件序里第一次注入出现在 step=2，
 * 而第一次 request/header 在它之前 —— 第 1 步的请求里根本没有记忆。
 */
function textFromClaimed(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const kind = m?.source?.kind;
    if (kind === A1_SOURCE_KIND) continue;   // 别把自己的注入当用户输入
    const t = textOf(m);
    if (t.trim()) return t;
  }
  return "";
}

function currentUserText(session) {
  const seqs = [...(session?.surface?.nodes ?? [])];
  for (let i = seqs.length - 1; i >= 0; i -= 1) {
    let msg = null;
    try {
      const ev = session?.eventAt?.(seqs[i]);
      msg = ev ? (session?.deriveEventMessage?.(ev) ?? ev?.message ?? ev) : null;
    } catch { /* 忽略 */ }
    if (msg?.message && msg.message.content) msg = msg.message;
    if (msg?.role === "user" && msg?.source?.kind !== A1_SOURCE_KIND) {
      const t = textOf(msg);
      if (t.trim()) return t;
    }
  }
  return "";
}

/**
 * 组装"本次请求应该携带的工作记忆"。
 *
 * 抽成独立函数是为了**可测**：这个逻辑里有一个曾经把整个机制废掉的 bug
 * （见下面 `⚠️` 那段），必须能被回归测试直接打中。
 *
 * @returns {Promise<object|null>} createUserMessage 的结果，或 null（没有记忆）
 */
/**
 * 归一化 query，作为缓存键。
 *
 * ⚠️ 实测（2026-12-09）：第 1 步的 query 来自 pre-step 的 claimed messages，
 * 第 2 步来自 session surface —— **同一个问题，但字符串不一定完全相同**
 * （surface 里的用户消息可能带引号/反引号包装）。
 * 不归一化的话缓存永远不命中 ⇒ 每一 step 都重新召回 + 重跑模型规划，
 * 25 步的回合就烧 25 次。这正是审阅 P0 指出的成本。
 */
export function normalizeQuery(raw) {
  return String(raw || "")
    .replace(/[\s\u3000]+/g, " ")     // 折叠空白（含全角空格）
    .replace(/^[`'"「『]+/, "")        // 去掉首部包装
    .replace(/[`'"」』]+$/, "")        // 去掉尾部包装
    .trim();
}

export async function composeInjection({
  session, cache, recallFn, onFreshRecall, claimedMessages,
  onTaskBoundary = null,
}) {
  // 先用 pre-step 认领的消息（第 1 步只有它有用户输入），再退回会话 surface。
  const query = normalizeQuery(textFromClaimed(claimedMessages) || currentUserText(session));
  if (!query) return null;

  let hit = cache.get(session);
  let fresh = false;
  if (!hit || hit.query !== query) {
    fresh = true;
    // 2026-12-10（用户评审 P0 第 1 条）：**旧工作集失去相关性 ⇒ 退出**。
    //
    // 必须在**重新召回之后**做：判据是"新召回的认知 id 与旧注入携带的
    // id 有没有交集"——没有交集就说明旧的已经用不上了。
    //
    // ⚠️ 所以顺序是：先召回 → 拿新 id → 再判 → 再退旧 → 再注入新的。
    const recalled = await recallFn(query);
    const rows = recalled?.picked ?? [];
    const currentIds = rows.map((r) => r.id);

    // ⚠️ **新召回为空时绝不退出**（2026-12-10 实测发现的坑）。
    //
    // 退出发生在"退旧 → 注入新"之间。如果新召回是空的（没召回到任何东西），
    // 那么退旧之后**没有新记忆顶上** ⇒ 模型这一轮既没有旧的、也没有新的
    // ⇒ 两头落空。
    //
    // 所以判据是：**只有真的召回到东西了，才谈得上"旧的被替代了"**。
    if (hit && rows.length > 0 && typeof onTaskBoundary === "function") {
      try {
        const exit = onTaskBoundary({ session, currentIds });
        if (exit?.boundary) {
          console.log(
            `[a1-recall] 旧工作集退出 retired=${exit.retired} ` +
            `charsRemoved=${exit.charsRemoved} reason=${exit.reason}`,
          );
        }
      } catch (error) {
        // 工作集退出是优化，不是正确性要求——失败不许影响召回。
        console.log(`[a1-recall] 工作集退出失败: ${error?.message ?? error}`);
      }
    }
    hit = {
      query,
      rows,
      chars: recalled?.chars ?? 0,
      tiers: recalled?.tiers ?? {},
      plan: recalled?.plan ?? null,
    };
    cache.set(session, hit);
    // 只在**真正重新召回**时记"注入"——按步重复计会把数字刷成假的。
    try { onFreshRecall?.(rows); } catch { /* 计数尽力而为 */ }
    console.log(
      `[a1-recall] recall(新) rows=${hit.rows.length} chars=${hit.chars} ` +
      `tiers=${JSON.stringify(hit.tiers)} plan=${hit.plan?.tier ?? "none"}`,
    );
  }

  if (!hit.rows.length) return null;
  const body = hit.rows.map((r) => `- [${r.kind}] ${r.content}`).join("\n");
  if (!body) return null;

  // ⚠️ 去重是**必要的**：`dsh-agent-loop` 会把 decision.messages append 成
  // 持久的 user/message（lib/index.js:1067-1072）。所以注入一次就够了，
  // 后续每一步都能从历史里看到。不去重的话，一个 25 步的回合会堆 25 条
  // 一模一样的"相关记忆"（实测过：24 条）。
  //
  // 注意这跟"记忆只活一步"是两件事：
  //   - 落盘后它一直在历史里 ⇒ 不去重会堆积
  //   - 但**第 1 步读不到用户消息** ⇒ 那时候压根没注入（真正的问题在上面 query）
  const fingerprint = hit.rows.map((r) => r.id).sort().join(",");
  if (hit.injectedKey === fingerprint) return null;
  hit.injectedKey = fingerprint;

  console.log(
    `[a1-recall] inject rows=${hit.rows.length} chars=${hit.chars} ` +
    `source=${fresh ? "recall" : "cache"}`,
  );

  return createUserMessage({
    content: [{ type: "text", text: `## 相关记忆\n${body}` }],
    source: {
      kind: A1_SOURCE_KIND,
      form: "notice",
      // ⚠️ summary 是**持久日志字段，不发给模型**（provider 只拿 role+content）。
      // 这里装认知 id 列表，是"旧工作集是否仍然相关"的判据来源。
      // 见 a1-workset.js 的 encodeIds/decodeIds。
      summary: encodeIds(hit.rows.map((r) => r.id)),
    },
  });
}


/**
 * 这个错误是不是"工具名已被注册"？
 *
 * dsh-tools 的 `register()` 在重名时抛：
 *   `tool "cognition_note" is already registered (for a per-agent variant, ...)`
 */
function isAlreadyRegistered(error) {
  return /already registered/.test(String(error?.message ?? error));
}

export class A1Recall extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉会让插件静默不挂上。
    super(ctx, "a1Recall");
    this.config = resolveConfig(config);
    /** 每个会话的召回缓存（见 #cache 注释）。 */
    this.#cache = new GroupStore();
    ctx.logger?.info?.(
      `a1-recall loaded (enabled=${this.config.enabled}, db=${this.config.dbPath})`,
    );
    // console.log 走 stdout → 日志文件，是"插件确实挂上了"的决定性证据。
    console.log("[a1-recall] plugin loaded");
    if (!this.config.enabled) return;

    // 主动查询工具（薄适配，实现在 memory-tools.js）。
    //
    // ⚠️ **必须用 ctx.inject**，不能在构造函数里直接取 `tools`：
    // 插件构造发生在服务就绪之前，cordis 的 Context 是代理，
    // 访问未 inject 的服务会抛 "cannot get property ... without inject"，
    // 而 catch 里再碰 ctx.logger 会二次抛，把整段静默吞掉。
    // 实测症状：日志里只有 "plugin loaded"，工具一条都没注册上。
    // 官方插件的写法就是 `ctx.inject(["tools"], (c) => c.tools.register(...))`。
    if (this.config.memoryTools) {
      const toolCfg = {
        cliPath: this.config.memoryCliPath,
        dbPath: this.config.dbPath,
        // 作用域只从配置来，工具参数不能扩大范围。
        // 留空 ⇒ memory-tools 不传 --machine，由 CLI 用本机 machineId() 兜底。
        machine: this.config.machine,
        project: this.config.project,
        maxChars: this.config.memoryMaxChars,
      };
      ctx.inject(["tools"], (toolsCtx) => {
        try {
          installMemoryTools(toolsCtx, toolCfg);
        } catch (error) {
          console.log(`[a1-recall] memory tools failed: ${error?.message ?? error}`);
        }
      });
    }

    // 认知线索工具（方案 §5-2）。与 memory 工具**分开注册**——
    // 一个是只读查询，一个是写入，权限面与失败处理都不同。
    if (this.config.noteTools) {
      const noteCfg = {
        cliPath: this.config.noteCliPath,
        dbPath: this.config.dbPath,
        machine: this.config.machine,
        project: this.config.project,
        maxChars: this.config.noteMaxChars,
      };
      ctx.inject(["tools"], (toolsCtx) => {
        try {
          installNoteTools(toolsCtx, noteCfg);
        } catch (error) {
          // ⚠️ 2026-12-10（实测）：cognition-note / reflection-opportunity 可能已经
          // **独立挂载**（CI profile 就是这样）⇒ 这里再注册一次会失败：
          //   `tool "cognition_note" is already registered`
          // 工具本身仍然装上了（独立挂载那份），所以这**不是故障**，只是重复。
          if (isAlreadyRegistered(error)) {
            console.log("[a1-recall] note tools already registered elsewhere — skipped");
          } else {
            console.log(`[a1-recall] note tools failed: ${error?.message ?? error}`);
          }
        }
      });
    }

    // 反思机会工具（方案 §6.2 / §6.3）：Agent 自主报告"项目完成/瓶颈"。
    //
    // 与 memory / note 工具**分开注册** —— 它们的权限面不同：
    //   memory_*  读认知
    //   cognition_note  写研究材料
    //   reflection_opportunity  写**反思机会**（影响下次全局回顾的焦点）
    if (this.config.opportunityTools) {
      const oppCfg = {
        cliPath: this.config.opportunityCliPath,
        dbPath: this.config.dbPath,
        machine: this.config.machine,
        project: this.config.project,
        agentScope: this.config.opportunityAgentScope,
      };
      ctx.inject(["tools"], (toolsCtx) => {
        try {
          installOpportunityTools(toolsCtx, oppCfg);
        } catch (error) {
          if (isAlreadyRegistered(error)) {
            console.log("[a1-recall] opportunity tools already registered elsewhere — skipped");
          } else {
            console.log(`[a1-recall] opportunity tools failed: ${error?.message ?? error}`);
          }
        }
      });
    }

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
        // 召回是增强，不是正确性要求——失败不许影响回合。
        ctx.logger?.warn?.(`a1-recall: ${error?.message ?? error}`);
        return decision;
      }
    });
  }

  /**
   * 每个会话的**召回缓存**：
   *   { query, rows, chars, tiers, plan }
   *
   * 为什么要有它：`agent/pre-step` **每一步都会触发**。如果每步都调
   * dsh-learning CLI（还带模型层规划），一次 20 步的回合就要烧 20 次规划。
   * 而同一个任务里召回结果通常是稳定的 ⇒ 按「当前用户消息」缓存，
   * 任务没变就复用，任务变了才重新召回。
   */
  #cache;

  async #buildInjection(session, ctx, payload) {
    return composeInjection({
      session,
      cache: this.#cache,
      recallFn: (q) => this.#recall(q, ctx),
      onFreshRecall: (rows) => this.#markInjected(rows.map((r) => r.id), ctx),
      claimedMessages: payload?.messages,
      onTaskBoundary: this.config.worksetExit
        ? (args) => exitStaleWorkset(args.session, {
          currentIds: args.currentIds,
          maxReplacements: this.config.worksetMaxReplacements,
          onWarn: (m) => ctx.logger?.warn?.(m),
        })
        : null,
    });
  }

  /** 调 dsh-learning 的分层召回（含模型层规划）。 */
  async #recall(query, ctx) {
    const args = [
      this.config.cliPath,
      "--json",
      "--chars", String(this.config.maxChars),
      "--limit", String(this.config.maxRows),
    ];
    // 2026-12-10：CLI 侧默认已改成"不规划"，所以**只有显式开时才加 --plan**。
    // （之前是反过来：默认规划，关掉才加 --no-plan。）
    if (this.config.usePlan) args.push("--plan");
    if (this.config.machine) args.push("--machine", this.config.machine);
    if (this.config.project) args.push("--project", this.config.project);
    args.push(query);

    const { stdout } = await execFileAsync(process.execPath, args, {
      timeout: this.config.timeoutMs,
      env: { ...process.env, DSH_LEARNING_DB: this.config.dbPath },
      maxBuffer: 1 << 20,
    });
    return JSON.parse(stdout);
  }

  /** 写回"实际注入"计数（尽力而为，失败不影响回合）。 */
  #markInjected(ids, ctx) {
    if (!ids.length) return;
    // ⚠️ 两个坑都要避开：
    //   ① 不能硬编码 /root/dsh-ws/... —— Windows 上根本没有（实测过）
    //   ② Windows 上 `import('D:/x.mjs')` 会被当成 URL scheme 拒绝
    //      （ERR_UNSUPPORTED_ESM_URL_SCHEME）⇒ 必须转成 file:// URL
    const join = (rel) => pathToFileURL(
      `${this.config.learningRoot.replace(/\\/g, "/")}/${rel}`,
    ).href;
    const mod = join("recall/recall.mjs");
    const dbMod = join("store/db.mjs");
    import(mod).then(async ({ markInjected }) => {
      const { openStore } = await import(dbMod);
      const db = openStore(this.config.dbPath);
      try {
        markInjected(db, ids);
      } finally {
        db.close();
      }
    }).catch((error) => {
      ctx?.logger?.warn?.(`a1-recall: markInjected failed (${error?.message ?? error})`);
    });
  }
}

export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled),
  cliPath: z.string().default(DEFAULTS.cliPath),
  dbPath: z.string().default(DEFAULTS.dbPath),
  learningRoot: z.string().default(DEFAULTS.learningRoot),
  maxChars: z.number().step(1).min(1).default(DEFAULTS.maxChars),
  maxRows: z.number().step(1).min(1).default(DEFAULTS.maxRows),
  timeoutMs: z.number().step(1).min(1).default(DEFAULTS.timeoutMs),
  usePlan: z.boolean().default(DEFAULTS.usePlan),
  machine: z.string().default(DEFAULTS.machine),
  project: z.string().default(DEFAULTS.project),
  memoryTools: z.boolean().default(DEFAULTS.memoryTools),
  memoryCliPath: z.string().default(DEFAULTS.memoryCliPath),
  memoryMaxChars: z.number().step(1).min(100).default(DEFAULTS.memoryMaxChars),
  noteTools: z.boolean().default(DEFAULTS.noteTools),
  noteCliPath: z.string().default(DEFAULTS.noteCliPath),
  noteMaxChars: z.number().step(1).min(100).default(DEFAULTS.noteMaxChars),
  worksetExit: z.boolean().default(DEFAULTS.worksetExit),
  worksetMaxReplacements: z.number().step(1).min(0).default(DEFAULTS.worksetMaxReplacements),
  opportunityTools: z.boolean().default(DEFAULTS.opportunityTools),
  opportunityCliPath: z.string().default(DEFAULTS.opportunityCliPath),
  opportunityAgentScope: z.string().default(DEFAULTS.opportunityAgentScope),
});

export default A1Recall;
export { DEFAULTS, resolveConfig, currentUserText };