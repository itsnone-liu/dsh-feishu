/**
 * A1 分层召回注入器 —— 隔离试点的第三臂。
 *
 * ## 它做什么
 *
 * 在 `agent/pre-step` 里，按**当前回合的内容**调 dsh-learning 的分层召回，
 * 把结果作为**本次请求的附加消息**交给 DSH。
 *
 * ## 为什么用 decision.messages 而不是 session.append
 *
 * 第一版写错了（2026-12-09 实测炸了）：
 *
 *   我 `session.append('user/message', {role,content}, {surfaceOp:'append'})`
 *   ⇒ ① 消息缺 `source.kind`，DSH 组装请求时读 `message.source.kind` 得到
 *        undefined ⇒ `Cannot read properties of undefined (reading 'kind')`
 *        ⇒ 整轮 turn/end: error
 *      ② 注入的事件落进了**会话日志**，夹在 step1 和 step2 之间，
 *        成为永久记录 ⇒ 长会话里越堆越多（这正是 evolve 的老毛病）
 *      ③ pre-step **每一步都触发** ⇒ 每一 step 都注入一次
 *
 * 正确的做法（学 evolve 的 recall 注入，`dsh-evolve/lib/index.js:1434`）：
 * `agent/pre-step` 返回的 `decision.messages` 追加一条消息 ——
 * 这条消息**只活在本次请求里**，不写进会话日志，也不跨 step 累积。
 *
 * 这样"新召回的记忆替换失效的工作记忆"是**天然成立**的：
 * 每个 step 只携带**当前**召回结果，没有任何历史残留要清理。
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
  /** 是否让模型做层规划（A1 的核心，默认开）。 */
  usePlan: true,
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
   * 默认开——不记线索就永远没有原材料给反思/重构用。
   */
  noteTools: true,
  /** 线索 CLI 与单条正文上限。 */
  noteCliPath: "/root/dsh-ws/dsh-learning/cli/note.mjs",
  noteMaxChars: 600,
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

export async function composeInjection({ session, cache, recallFn, onFreshRecall, claimedMessages }) {
  // 先用 pre-step 认领的消息（第 1 步只有它有用户输入），再退回会话 surface。
  const query = normalizeQuery(textFromClaimed(claimedMessages) || currentUserText(session));
  if (!query) return null;

  let hit = cache.get(session);
  let fresh = false;
  if (!hit || hit.query !== query) {
    fresh = true;
    const recalled = await recallFn(query);
    const rows = recalled?.picked ?? [];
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
      summary: `记忆召回注入（${hit.rows.length} 条）`,
    },
  });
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
          console.log(`[a1-recall] note tools failed: ${error?.message ?? error}`);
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
    if (!this.config.usePlan) args.push("--no-plan");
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
});

export default A1Recall;
export { DEFAULTS, resolveConfig, currentUserText };