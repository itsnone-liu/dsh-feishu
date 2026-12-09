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
});

const CONFIG_KEYS = new Set(Object.keys(DEFAULTS));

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

export class A1Recall extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉会让插件静默不挂上。
    super(ctx, "a1Recall");
    this.config = resolveConfig(config);
    /** 每个会话上一次注入的指纹：内容没变就不重复注入（保护 prompt cache）。 */
    this.#lastKey = new WeakMap();
    ctx.logger?.info?.(
      `a1-recall loaded (enabled=${this.config.enabled}, db=${this.config.dbPath})`,
    );
    // console.log 走 stdout → 日志文件，是"插件确实挂上了"的决定性证据。
    console.log("[a1-recall] plugin loaded");
    if (!this.config.enabled) return;

    ctx.on("agent/pre-step", async (payload, next) => {
      const decision = await next();
      if (decision?.kind !== "enter") return decision;
      const session = payload?.agent?.session;
      if (!session) return decision;
      try {
        const extra = await this.#buildInjection(session, ctx);
        if (!extra) return decision;
        return { ...decision, messages: [...(decision.messages ?? []), extra] };
      } catch (error) {
        // 召回是增强，不是正确性要求——失败不许影响回合。
        ctx.logger?.warn?.(`a1-recall: ${error?.message ?? error}`);
        return decision;
      }
    });
  }

  /** 每个会话上次注入的指纹。 */
  #lastKey;

  async #buildInjection(session, ctx) {
    const query = currentUserText(session);
    if (!query) return null;

    const recalled = await this.#recall(query, ctx);
    const rows = recalled?.picked ?? [];
    if (!rows.length) return null;

    const body = rows.map((r) => `- [${r.kind}] ${r.content}`).join("\n");
    if (!body) return null;

    // 同一会话里内容没变就不重复注入（保护 prompt cache，与 evolve 同策略）。
    const key = rows.map((r) => r.id).sort().join(",");
    if (this.#lastKey.get(session) === key) return null;
    this.#lastKey.set(session, key);

    // 实际注入计数（与"实际运用"分开记录——审阅意见）。
    this.#markInjected(rows.map((r) => r.id), ctx);

    console.log(
      `[a1-recall] inject rows=${rows.length} chars=${recalled.chars} ` +
      `tiers=${JSON.stringify(recalled.tiers)} plan=${recalled.plan?.tier ?? "none"}`,
    );

    // ⚠️ `source` 必须在**消息里**（不是 append 的 opts 里）——
    // DSH 组装请求时读 `message.source.kind`，缺了就是
    // "Cannot read properties of undefined (reading 'kind')"。
    // `createUserMessage` 会生成 id 并把 source 放进消息，这是唯一正确的路子。
    return createUserMessage({
      content: [{ type: "text", text: `## 相关记忆\n${body}` }],
      source: {
        kind: A1_SOURCE_KIND,
        form: "notice",
        summary: `记忆召回注入（${rows.length} 条）`,
      },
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
});

export default A1Recall;
export { DEFAULTS, resolveConfig, currentUserText };