/**
 * reflection_opportunity —— Agent 自主报告反思机会（方案 §6.2 / §6.3）。
 *
 * ## 它解决什么
 *
 * 反思机会事件（`reflection_opportunity`）的**消费侧**已经建好：
 * 持久保存、去重合并、nightly 优先消费。但**生产侧**没有入口 ——
 * 事件只能靠手工 `cli/reflect.mjs opp add`。
 *
 * 而"项目完成"这种时刻**只有当时才知道**。事后补录会丢材料
 * （交付物在哪、当时的判断是什么、遇到瓶颈时的尝试历史）。
 *
 * ⇒ 这个工具让 Agent 在**正常工作过程中**自己报告。
 *
 * ## 方案 §6.2 的要求（逐条落地）
 *
 * > 不根据文件数量、对话长度、某个用户关键词或固定工具失败次数做最终判定。
 * > 项目完成：主 Agent 结合项目目标、阶段计划、交付物、验收结果、用户反馈判断
 * > 一个真实项目或有意义的阶段是否已经结束。**程序只记录状态转换及证据。**
 * > 结束普通会话、执行 `/new`、完成单个文件修改，不自动等同于项目完成。
 *
 * ⇒ **程序不做任何判定**。这个工具只是 Agent 的一个"记录"入口：
 *   - Agent 自己判断类型（project_completed / milestone_completed /
 *     project_bottleneck / cognitive_lead）
 *   - Agent 自己给摘要与证据引用
 *   - 程序只校验类型合法、存下来、合并重复
 *
 * **不需要**额外增加一个模型专门监控项目进展（方案 §8 的明确要求）。
 *
 * ## 工具说明里的关键引导
 *
 * 描述里必须说清**什么不算**：
 *   - 结束普通会话 ≠ 项目完成
 *   - 完成单个文件修改 ≠ 阶段完成
 *   - 工具失败次数多 ≠ 认知瓶颈（可能是缺权限/缺数据/限流）
 *
 * 这不是"硬编码触发规则"，而是**避免误报**的引导 —— 因为误报会让
 * nightly 拿一份无关的材料去做全局回顾。
 *
 * @module dsh-feishu/plugins/reflection-opportunity
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Service } from "@deepseek-ai/cordis";

const execFileAsync = promisify(execFile);

const DEFAULTS = Object.freeze({
  enabled: true,
  /** dsh-learning 的反思 CLI（opp 子命令）。 */
  cliPath: "/root/dsh-ws/dsh-learning/cli/reflect.mjs",
  /** 记忆库。 */
  dbPath: "/root/.dsh-learning/learning.db",
  /** 可信作用域：由 Runtime 侧给出，工具参数不能改。 */
  machine: "",
  project: "",
  /** 可选：Agent 作用域（多个 Agent 共库时区分事件）。 */
  agentScope: "",
  timeoutMs: 30_000,
});

/** 事件类型（与 store/opportunity.mjs 的 OPPORTUNITY_TYPES 一致）。 */
const TYPES = [
  "project_completed",
  "milestone_completed",
  "project_bottleneck",
  "cognitive_lead",
];

/**
 * 工具说明。
 *
 * ⚠️ 这里写"什么不算"比写"什么算"更重要 ——
 * 误报的代价是 nightly 拿一份无关材料做全局回顾。
 */
export const OPPORTUNITY_DESCRIPTION = [
  "报告一次反思机会：你判断当前工作到了一个值得全局回顾的时刻。",
  "",
  "适合报告的三种：",
  "  project_completed  一个真实项目、或有实质意义的阶段已经完成",
  "  milestone_completed  阶段内的一个里程碑完成",
  "  project_bottleneck  现有方法经过必要探索仍难以推进——可能是体系性问题",
  "  cognitive_lead  发现了一个可能值得深入研究的新认知方向",
  "",
  "**不要**为这些事报告：结束一次普通会话、执行一次压缩、改完一个文件。",
  "也**不要**把工具失败次数多当成瓶颈——那多半是缺权限、缺数据或限流，",
  "不是理解上的问题。",
  "",
  "报告后系统会在下一次低频反思时回顾这件事；它不会立刻打断当前任务。",
  "拿不准就别报——错误的机会比没有机会更糟。",
].join("\n");

/** 列出已有机会。 */
export const OPPORTUNITY_LIST_DESCRIPTION = [
  "列出你已经报告过的、还没被回顾的反思机会。",
  "用途：确认某件事是否已经报过了（重复报告会被合并，不会重复处理）。",
].join("\n");

function parseCliOutput(stdout, stderr) {
  const text = String(stdout ?? "").trim();
  try {
    return JSON.parse(text);
  } catch {
    const head = (text || String(stderr ?? "")).split("\n").slice(0, 6).join("\n");
    throw new Error(`反思机会接口返回了非 JSON 输出：${head || "(空)"}`);
  }
}

/**
 * ⚠️ **已注册过的工具名**（按 ctx 记，不是模块级）。
 *
 * 实测（2026-12-10，芒种）：DSH 的 `ctx.inject(["tools"], cb)` 回调
 * **会执行多次**（每个 agent / scope 一次）⇒ 第二次 `tools.register` 抛
 * `tool "reflection_opportunity" is already registered`。
 *
 * 症状很误导：日志看起来像"两个插件打架"，实际是**同一个插件装了两遍**。
 */
const INSTALLED = Symbol.for("dsh-feishu.reflection-opportunity.installed");

export function installOpportunityTools(ctx, config = {}) {
  const cfg = {
    ...DEFAULTS,
    ...Object.fromEntries(
      Object.entries(config ?? {}).filter(([, v]) => v !== undefined && v !== null),
    ),
  };
  if (cfg.enabled === false) return null;

  // ⚠️ 两种取法都要防御：cordis 的 Context 是代理，访问**未提供的服务**
  // 可能直接抛异常（实测：`ctx.get?.("tools") ?? ctx.tools` 在 `??` 右侧
  // 就炸了，而且 catch 里再碰 `ctx.logger` 会二次抛，把整段吞掉）。
  let tools = null;
  try { tools = ctx.tools; } catch { /* 未提供 */ }
  if (!tools) { try { tools = ctx.get?.("tools"); } catch { /* 同上 */ } }
  if (!tools || typeof tools.register !== "function") {
    try { ctx.logger?.warn?.("reflection opportunity tools not registered: tools service unavailable"); } catch { /* ignore */ }
    console.log("[reflection-opportunity] not registered (tools service unavailable)");
    return null;
  }

  const env = () => ({ ...process.env, DSH_LEARNING_DB: cfg.dbPath });

  async function runCli(args, exec) {
    if (exec?.signal?.aborted) throw new Error("反思机会接口已取消");
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [cfg.cliPath, ...args],
        { timeout: cfg.timeoutMs, env: env(), maxBuffer: 1 << 20 },
      );
      return parseCliOutput(stdout, stderr);
    } catch (error) {
      if (exec?.signal?.aborted) throw error;
      const msg = error?.stderr ? String(error.stderr).split("\n").slice(0, 4).join(" ") : "";
      throw new Error(`反思机会接口失败：${error?.message ?? error}${msg ? ` | ${msg}` : ""}`);
    }
  }

  const addDef = {
    name: "reflection_opportunity",
    description: OPPORTUNITY_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: TYPES,
          description: "机会的类型。",
        },
        summary: {
          type: "string",
          description: "说清发生了什么：完成了什么 / 卡在哪里 / 想到了什么。",
        },
        evidence: {
          type: "string",
          description: "可选：证据引用（会话 id、文件、交付物等），逗号分隔。",
        },
        stage: {
          type: "string",
          description: "可选：这是哪个阶段/任务的。同一阶段的重复报告会合并。",
        },
      },
      required: ["type", "summary"],
      additionalProperties: false,
    },
    output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
    async execute(args, exec) {
      const type = String(args.type ?? "").trim();
      const summary = String(args.summary ?? "").trim();
      if (!TYPES.includes(type)) {
        throw new Error(`reflection_opportunity: type 必须是 ${TYPES.join(" / ")}`);
      }
      if (!summary) throw new Error("reflection_opportunity: summary 不能为空");
      if (summary.length > 800) {
        throw new Error("reflection_opportunity: summary 超过 800 字符，请写得更简练");
      }
      const cliArgs = ["opp", "add", "--type", type, "--summary", summary];
      // 作用域只从 Runtime 配置来 —— 工具参数里**没有** project/machine，
      // 模型不能自行指定写到哪个项目/机器（与 memory 工具同一条约束）。
      if (cfg.machine) cliArgs.push("--machine", cfg.machine);
      if (cfg.project) cliArgs.push("--project", cfg.project);
      if (cfg.agentScope) cliArgs.push("--scope", cfg.agentScope);
      if (args.evidence) cliArgs.push("--evidence", String(args.evidence));
      if (args.stage) cliArgs.push("--stage", String(args.stage));

      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`reflection_opportunity: ${out.error}`);
      console.log(`[reflection-opportunity] ${type} → ${out.action} ${out.id}`);
      return JSON.stringify({
        ...out,
        note: out.action === 'reinforced'
          ? '这件事之前报过了——已合并，没有新建。'
          : (out.action === 'updated'
            ? '这件事的内容有变化（有了新实践/结果），已更新。'
            : null),
      });
    },
  };

  const listDef = {
    name: "reflection_opportunity_list",
    description: OPPORTUNITY_LIST_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "最多返回几条（默认 8，上限 20）。",
          minimum: 1,
          maximum: 20,
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
    async execute(args, exec) {
      const limit = Math.max(1, Math.min(20, Number(args.limit) || 8));
      const out = await runCli(["opp", "list", "--limit", String(limit)], exec);
      if (out?.ok === false) throw new Error(`reflection_opportunity_list: ${out.error}`);
      console.log(`[reflection-opportunity] list → ${out.total} 条`);
      return JSON.stringify(out);
    },
  };

  // 幂等：同一个 ctx 上不重复注册（DSH 的 inject 回调会按 agent/scope 执行多次）。
  // 见 cognition-note.js 里的同款说明（芒种上实测踩到）。
  if (!ctx[INSTALLED]) {
    ctx[INSTALLED] = new Set();
  }
  if (ctx[INSTALLED].has("reflection_opportunity")) {
    console.log("[reflection-opportunity] already installed — skipped (idempotent)");
    return () => {};
  }
  const disposers = [tools.register(addDef), tools.register(listDef)];
  ctx[INSTALLED].add("reflection_opportunity");
  console.log("[reflection-opportunity] registered reflection_opportunity, reflection_opportunity_list");
  return () => {
    for (const d of disposers) if (typeof d === "function") d();
  };
}

/**
 * 独立挂载的 Service（和 `cognition-note.js` 同样的形状）。
 *
 * ## 为什么需要它
 *
 * CI profile（MINGT）**不挂 a1-recall**（它既不挂 evolve 也不挂注入），
 * 只挂独立的 `cognition-note`。如果反思机会工具只能通过 a1-recall 挂载，
 * 它在 CI 上就不可用 —— 而 CI 恰恰是最需要它的（专业目标 Agent）。
 *
 * ⚠️ 教训（2026-12-10）：插件挂载的**位置**和工具的**可用性**是两件事。
 * 我第一版只把工具接进 a1-recall，写完就说"Agent 能报告机会了"——
 * 实际上 CI 上根本没有这个工具。
 */
export class ReflectionOpportunity extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉会让插件静默不挂上。
    super(ctx, "reflectionOpportunity");
    const cfg = {
      ...DEFAULTS,
      ...Object.fromEntries(
        Object.entries(config ?? {}).filter(([, v]) => v !== undefined && v !== null),
      ),
    };
    this.config = cfg;
    console.log(`[reflection-opportunity] plugin loaded (db=${cfg.dbPath})`);
    if (cfg.enabled === false) return;

    ctx.inject(["tools"], (toolsCtx) => {
      try {
        installOpportunityTools(toolsCtx, cfg);
      } catch (error) {
        // ⚠️ 2026-12-10（芒种实测）：与别处同时注册同一批工具 ⇒ 撞车。
        //   工具已经装上了（另一份），这不是故障，只是重复。
        if (/already registered/i.test(String(error?.message ?? error))) {
          console.log("[reflection-opportunity] tools already registered elsewhere — skipped");
        } else {
          console.log(`[reflection-opportunity] tool install failed: ${error?.message ?? error}`);
        }
      }
    });
  }
}

export default ReflectionOpportunity;
export { DEFAULTS as OPPORTUNITY_TOOL_DEFAULTS, TYPES };
