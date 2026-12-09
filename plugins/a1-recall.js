/**
 * A1 分层召回注入器 —— 隔离试点的第三臂。
 *
 * ## 它做什么
 *
 * 在 `agent/pre-step` 里，**按当前回合的内容**调 dsh-learning 的分层召回，
 * 把结果注入上下文；同时把**上一轮注入的、这一轮没再被选中的**记忆从 surface
 * 上替换掉（"新召回的记忆可以替换已失去相关性的工作记忆，而不是持续追加"）。
 *
 * ## 为什么要单独做一个插件
 *
 * evolve 的注入是**一次性快照，从不回收**——长会话里同一条记忆会被注入十几次，
 * 模型看到的是自己记忆的十几份拷贝（实测生产会话 124 条注入 / 137,624 字符，
 * 同一条重复 17 次）。
 *
 * dsh-learning 的分层召回是**每回合重新决定**的：注入什么、注入多少、
 * 哪些该被替换掉，都在这一次决定里。所以它天然是"工作记忆"而不是"快照"。
 *
 * ## 三臂对照里的位置
 *
 *   臂 1  无长期记忆       —— evolve 不挂，本插件不挂
 *   臂 2  evolve           —— evolve 挂，本插件不挂
 *   臂 3  dsh-learning A1 —— evolve **不挂**（否则双份注入），本插件挂
 *
 * ## API 依据
 *
 * `session.append(type, data, opts)` 的 `opts` 必须是：
 *   { surfaceOp: {op:'replace', startSeq, endSeq} | 'append', sourceEventSeqs: [...] }
 * —— 见 `@deepseek-ai/dsh-session/lib/types/types.d.ts` 的 `SurfaceIntent`。
 * `sourceEventSeqs` 必须**完整覆盖**被影子化的每一个 surface 节点，
 * 否则 session 会拒绝整个 append（所以本插件逐条替换，每条只覆盖自己）。
 *
 * @module dsh-feishu/plugins/a1-recall
 */
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { freezeMessage } from "@deepseek-ai/dsh-llm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 本插件自己注入的来源标记——必须能被精确识别，才能被替换掉。 */
export const A1_SOURCE_KIND = "plugin:dsh-feishu-a1";

/** 被替换掉的旧注入留下的占位文本（尽量短）。 */
const REPLACEMENT_TEXT = "(本条记忆已被本轮召回取代)";

const DEFAULTS = Object.freeze({
  enabled: true,
  /** dsh-learning 的召回 CLI。 */
  cliPath: "/root/dsh-ws/dsh-learning/cli/recall.mjs",
  /** dsh-learning 的库。 */
  dbPath: "/root/.dsh-learning/learning.db",
  /** 每次注入的字符上限。 */
  maxChars: 1200,
  /** 最多注入几条。 */
  maxRows: 5,
  /** 调 CLI 的超时。 */
  timeoutMs: 90_000,
  /** 是否让模型做层规划（这是 A1 的核心，默认开）。 */
  usePlan: true,
  /** 机器/项目作用域（空 = 不限，由 dsh-learning 按可见性过滤）。 */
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

/**
 * 读一个 surface 节点的消息。
 *
 * ⚠️ 两个真实的坑（实测）：
 * 1. `session.surface.nodes` 是**seq 数字数组**，不是消息对象数组
 *    （nodes = [0, 1]）。早期版本把 nodes 当对象用 ⇒ 恒为 0 条 ⇒ 静默无效。
 * 2. `deriveEventMessage(event)` 对 user/message 返回的是**事件数据包装**
 *    `{turn, step, message}`，而对 system/message 返回**裸消息**。
 *    ⇒ 必须再剥一层 `.message`。
 */
function messageAt(session, seq) {
  let candidate = null;
  if (typeof session?.eventAt === "function") {
    const event = session.eventAt(seq);
    if (!event) return null;
    if (typeof session?.deriveEventMessage === "function") {
      try {
        candidate = session.deriveEventMessage(event);
      } catch { /* 落到下面的兜底 */ }
    }
    if (!candidate) candidate = event?.message ?? event;
  }
  if (!candidate) {
    const node = session?.surface?.nodes?.[seq];
    candidate = node?.message ?? node ?? null;
  }
  // 剥掉 {turn, step, message} 包装（如果还有）。
  if (candidate?.message && candidate.message.content) candidate = candidate.message;
  return candidate;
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

/** 指纹：规范化空白后的文本。 */
function fingerprint(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/**
 * 从会话里取出"当前这一轮用户说了什么"。
 *
 * 只取最后一条 user 消息——不取整个历史：
 *   - 整个历史会让 query 变成一大坨，BM25 完全失准；
 *   - 而且会把**未来**的泄漏带进当前任务（审阅要求"避免未来经历泄漏到历史任务"）。
 */
function currentUserText(session) {
  const seqs = [...(session?.surface?.nodes ?? [])];
  for (let i = seqs.length - 1; i >= 0; i -= 1) {
    const message = messageAt(session, seqs[i]);
    if (message?.role === "user" && message?.source?.kind !== A1_SOURCE_KIND) {
      const text = textOf(message);
      if (text.trim()) return text;
    }
  }
  return "";
}

/** 找出本插件此前注入的节点。 */
function ownInjections(session) {
  const seqs = [...(session?.surface?.nodes ?? [])];
  const out = [];
  for (const seq of seqs) {
    const message = messageAt(session, seq);
    if (message?.source?.kind === A1_SOURCE_KIND) {
      out.push({ seq, message, text: textOf(message) });
    }
  }
  return out;
}

/**
 * 把注入文本拆成**逐条**记忆的指纹。
 *
 * 注入块是 `## 相关记忆\n- [kind] 内容\n- [kind] 内容`，
 * 所以比对必须**逐条**做——拿整块文本的指纹去比召回结果的指纹，
 * 永远对不上（实测：整块指纹 "## 相关记忆 - [env_fact] 还在用"
 * ≠ 召回行指纹 "还在用"）。
 */
function injectedFingerprints(text) {
  const out = new Set();
  for (const line of String(text ?? "").split("\n")) {
    const m = line.match(/^- \[[^\]]+\]\s*(.*)$/);
    if (m) out.add(fingerprint(m[1]));
  }
  return out;
}

/**
 * 判断"上一轮注入的记忆"里哪些已经失去相关性。
 *
 * 判据（保守）：这一轮的召回**没有再选它** ⇒ 它已被取代。
 *
 * 这不是"相关性判断"，而是"这次召回没有再选它"的**事实**——
 * 分层召回每回合重新决定，模型点了别的族，它就是过期的。
 *
 * @param {Array} own - ownInjections() 的结果
 * @param {Set<string>} currentFingerprints - 这一轮召回的逐条指纹
 * @returns {Array} 过期的那几条（每条带它自己的行指纹）
 */
function staleInjections(own, currentFingerprints) {
  return own.filter((o) => {
    const fps = injectedFingerprints(o.text);
    if (!fps.size) return false;
    // 这一块的每一条都还在被选 ⇒ 整块还新鲜。
    for (const fp of fps) {
      if (!currentFingerprints.has(fp)) return true;
    }
    return false;
  });
}

export class A1Recall extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉它会让插件静默不挂上。
    super(ctx, "a1Recall");
    this.config = resolveConfig(config);
    ctx.logger?.info?.(
      `a1-recall loaded (enabled=${this.config.enabled}, db=${this.config.dbPath})`,
    );
    // console.log 走 stdout → journald，是"插件确实挂上了"的决定性证据。
    console.log("[a1-recall] plugin loaded");
    if (!this.config.enabled) return;

    ctx.on("agent/pre-step", async (payload, next) => {
      const decision = await next();
      if (decision?.kind !== "enter") return decision;
      const session = payload?.agent?.session;
      if (!session) return decision;
      try {
        await this.#handleTurn(session, ctx);
      } catch (error) {
        // 召回是增强，不是正确性要求——失败不许影响回合。
        ctx.logger?.warn?.(`a1-recall: ${error?.message ?? error}`);
      }
      return decision;
    });
  }

  async #handleTurn(session, ctx) {
    const query = currentUserText(session);
    if (!query) return;

    const recalled = await this.#recall(query, ctx);
    if (!recalled?.picked?.length) return;

    const rows = recalled.picked;
    const currentFingerprints = new Set(rows.map((r) => fingerprint(r.content)));

    // ── 1) 先替换掉这一轮没再被选中的旧注入 ───────────────────
    const own = ownInjections(session);
    const stale = staleInjections(own, currentFingerprints);
    if (stale.length) {
      await this.#replaceStale(session, stale, ctx);
    }

    // ── 2) 注入本轮的召回结果 ──────────────────────────────
    const body = rows.map((r) => `- [${r.kind}] ${r.content}`).join("\n");
    if (!body) return;
    await this.#inject(session, body, recalled, ctx);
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

  /** 把已失效的注入从 surface 上替换掉。 */
  async #replaceStale(session, stale, ctx) {
    let replaced = 0;
    let charsRemoved = 0;
    for (const item of stale) {
      try {
        session.append(
          "user/message",
          freezeMessage({
            ...item.message,
            content: [{ type: "text", text: REPLACEMENT_TEXT }],
          }),
          {
            surfaceOp: { op: "replace", startSeq: item.seq, endSeq: item.seq },
            sourceEventSeqs: [item.seq],
          },
        );
        replaced += 1;
        charsRemoved += Math.max(0, item.text.length - REPLACEMENT_TEXT.length);
      } catch (error) {
        // 守卫不满足（sourceEventSeqs 覆盖不足 / seq 不在 surface）→ 跳过这一条。
        ctx?.logger?.warn?.(
          `a1-recall: skip seq ${item.seq}: ${error?.message ?? error}`,
        );
      }
    }
    if (replaced) {
      console.log(
        `[a1-recall] replaced=${replaced} stale injections charsRemoved=${charsRemoved}`,
      );
    }
  }

  /** 注入本轮召回结果，并记录"实际注入"计数。 */
  async #inject(session, body, recalled, ctx) {
    const text = `## 相关记忆\n${body}`;
    session.append(
      "user/message",
      freezeMessage({
        role: "user",
        content: [{ type: "text", text }],
      }),
      {
        surfaceOp: "append",
        source: { kind: A1_SOURCE_KIND, form: "notice" },
      },
    );
    console.log(
      `[a1-recall] injected rows=${recalled.picked.length} chars=${recalled.chars} ` +
      `tiers=${JSON.stringify(recalled.tiers)} plan=${recalled.plan?.tier ?? "none"}`,
    );
    // 实际注入计数（与"实际运用"分开记录——审阅意见）。
    await this.#markInjected(recalled.picked.map((r) => r.id), ctx);
  }

  /** 写回"实际注入"计数。 */
  async #markInjected(ids, ctx) {
    if (!ids.length) return;
    try {
      const { markInjected } = await import(
        "/root/dsh-ws/dsh-learning/recall/recall.mjs"
      );
      const { openStore } = await import("/root/dsh-ws/dsh-learning/store/db.mjs");
      const db = openStore(this.config.dbPath);
      markInjected(db, ids);
      db.close();
    } catch (error) {
      ctx?.logger?.warn?.(`a1-recall: markInjected failed (${error?.message ?? error})`);
    }
  }
}

export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled),
  cliPath: z.string().default(DEFAULTS.cliPath),
  dbPath: z.string().default(DEFAULTS.dbPath),
  // schemastery 的 number 没有 .int()/.positive()——用 .step(1).min(n)。
  // （实测踩过：z.number().int is not a function，插件直接 import 失败，
  //   而 DSH 把这种失败收进 diagnostics 不打 stderr ⇒ 插件静默不挂上。）
  maxChars: z.number().step(1).min(1).default(DEFAULTS.maxChars),
  maxRows: z.number().step(1).min(1).default(DEFAULTS.maxRows),
  timeoutMs: z.number().step(1).min(1).default(DEFAULTS.timeoutMs),
  usePlan: z.boolean().default(DEFAULTS.usePlan),
  machine: z.string().default(DEFAULTS.machine),
  project: z.string().default(DEFAULTS.project),
});

export default A1Recall;
export { DEFAULTS, resolveConfig, injectedFingerprints, currentUserText, ownInjections, staleInjections };
