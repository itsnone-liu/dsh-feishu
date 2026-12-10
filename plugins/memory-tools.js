/**
 * memory_search / memory_get —— Agent 可主动调用的认知查询工具。
 *
 * ## 为什么是两个工具而不是一个"记忆注入"
 *
 * A1 的 pre-step 注入只能覆盖"新任务开局给一次相关认知"。真实任务里，
 * 认知需要会在**推进过程中**变化（修渲染故障 → 发现是字体 → 发现是布局体系），
 * 而用户最初那句话一直没变。所以必须让 Agent **自己**能在需要时查。
 *
 * 这里只做**薄适配**：解析参数 → 调 dsh-learning 的 `cli/memory.mjs` → 把
 * JSON 摘要交给模型。检索、分层、作用域、证据全在 dsh-learning 里，
 * 不把学习引擎复制进桥内。
 *
 * ## 与文档 §3.3 的对应
 *
 * 文档写的是逻辑契约 `memory.search(...)` / `memory.get(...)`。
 * 实际注册名用下划线（`memory_search` / `memory_get`）——OpenAI 兼容端点
 * 的函数名不接受点号，这一点按"以 DSH 实际接口为准"处理。
 *
 * ## 作用域
 *
 * machine / project **只从 Runtime 侧配置取**，工具参数不能扩大访问范围
 * （§3.3 约束 2）。模型想查"别人的机器"是没有入口的。
 *
 * @module dsh-feishu/plugins/memory-tools
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 工具返回值是纯文本（模型直接读）。 */
const stringOutput = {
  schema: { type: "string" },
  render: (_args, value) => [{ type: "text", text: value }],
};

const DEFAULTS = Object.freeze({
  enabled: true,
  /** dsh-learning 的查询入口。 */
  cliPath: "/root/dsh-ws/dsh-learning/cli/memory.mjs",
  /** 记忆库。 */
  dbPath: "/root/.dsh-learning/learning.db",
  /** 可信作用域：由 Runtime 侧给出，工具参数不能改。 */
  machine: "",
  project: "",
  /** 单次查询的默认/最大字符数。 */
  maxChars: 800,
  maxLimit: 8,
  timeoutMs: 45_000,
});

/**
 * 工具的说明文字。
 *
 * 按 §3.2：不要把"何时该召回"写成一堆硬规则，也不要写成长篇记忆提示词。
 * 这里只说明**它是什么、能干什么、空结果意味着什么**。
 */
const SEARCH_DESCRIPTION = [
  "查询自己的长期实践认知（跨会话积累的事实、踩过的坑、有效做法、方法论）。",
  "适合：缺少项目位置/环境/对象状态等真实事实；不确定有效解决路径；",
  "怀疑以前处理过同类问题但记不清细节；现象无法解释；现有概念难以组织多个现象。",
  "也可以不用它——你本身的通用知识同样可用。查询没命中不代表没有答案，",
  "更不代表记忆里的内容就是事实：注意每条结果返回的 status 和 scope。",
].join("");

const GET_DESCRIPTION = [
  "按 id 展开一条认知的完整内容、来源证据和结构关系。",
  "先用 memory_search 拿到 id，再在需要细节、适用边界、反例或相关节点时用这个。",
  "返回里 status 不是 active 的，只能作为待验证思路，不要当成已成立结论。",
  "如果返回 denied：这条认知不在你的可读范围内，系统不会给你正文——",
  "那不是检索问题，是授权问题，别再换个 id 反复试。",
].join("");

/** 把子进程的 JSON 输出解析出来；非 JSON 直接当错误抛出（含 stderr 摘要）。 */
function parseCliOutput(stdout, stderr) {
  const text = String(stdout ?? "").trim();
  try {
    return JSON.parse(text);
  } catch {
    const head = (text || String(stderr ?? "")).split("\n").slice(0, 6).join("\n");
    throw new Error(`memory 查询返回了非 JSON 输出：${head || "(空)"}`);
  }
}

/**
 * ⚠️ **已注册过的工具名**（按 ctx 记，不是模块级）。
 *
 * 实测（2026-12-10，芒种）：DSH 的 `ctx.inject(["tools"], cb)` 回调
 * **会执行多次**（每个 agent / scope 一次）⇒ 同一个插件的 install 函数
 * 被调多次 ⇒ 第二次 `tools.register` 抛
 * `tool "memory_search" is already registered`。
 *
 * 症状很误导：日志看起来像"两个插件打架"，实际是**同一个插件装了两遍**。
 *
 * ⇒ 记在 ctx 上（不是模块级：模块级会跨测试/跨 profile 污染）。
 */
const INSTALLED = Symbol.for("dsh-feishu.memory-tools.installed");

export function installMemoryTools(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...Object.fromEntries(
    Object.entries(config ?? {}).filter(([, v]) => v !== undefined && v !== null),
  ) };
  if (cfg.enabled === false) return null;

  // ⚠️ 两种取法都要防御：cordis 的 Context 是代理，访问**未提供的服务**
  // 可能直接抛异常（实测：`ctx.get?.("tools") ?? ctx.tools` 在 `??` 右侧
  // 就炸了，而且 catch 里再碰 `ctx.logger` 会二次抛，把整段吞掉）。
  // 官方插件的写法是直接 `ctx.tools.register(...)`，这里两种都试。
  let tools = null;
  try { tools = ctx.tools; } catch { /* 未提供 */ }
  if (!tools) { try { tools = ctx.get?.("tools"); } catch { /* 同上 */ } }
  if (!tools || typeof tools.register !== "function") {
    try { ctx.logger?.warn?.("memory tools not registered: tools service unavailable"); } catch { /* ignore */ }
    console.log("[memory-tools] not registered (tools service unavailable)");
    return null;
  }

  const env = () => ({ ...process.env, DSH_LEARNING_DB: cfg.dbPath });

  /** 作用域只从配置来 —— 绝不从工具参数来。 */
  const scopeArgs = () => {
    const out = [];
    if (cfg.machine) out.push("--machine", cfg.machine);
    if (cfg.project) out.push("--project", cfg.project);
    return out;
  };

  async function runCli(args, exec) {
    if (exec?.signal?.aborted) throw new Error("memory 查询已取消");
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [cfg.cliPath, ...args],
        { timeout: cfg.timeoutMs, env: env(), maxBuffer: 1 << 20 },
      );
      return parseCliOutput(stdout, stderr);
    } catch (error) {
      // 查询失败不该让整个回合崩（§9.1）——抛出可读错误，模型自己决定降级。
      if (exec?.signal?.aborted) throw error;
      const msg = error?.stderr ? String(error.stderr).split("\n").slice(0, 4).join(" ") : "";
      throw new Error(`memory 查询失败：${error?.message ?? error}${msg ? ` | ${msg}` : ""}`);
    }
  }

  const searchDef = {
    name: "memory_search",
    description: SEARCH_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "要查的问题或关键词。用自己的话描述也可以——换几种说法往往能查到不同侧面。",
        },
        limit: {
          type: "integer",
          description: `最多返回几条（默认 8，上限 ${cfg.maxLimit}）。`,
          minimum: 1,
          maximum: cfg.maxLimit,
        },
        max_chars: {
          type: "integer",
          description: `正文总字符预算（默认 ${cfg.maxChars}）。结果会按相关性顺序填充。`,
          minimum: 100,
        },
        kind: {
          type: "string",
          description: "可选的类型提示（env_fact/lesson/procedure/preference/insight/methodology/framework）。默认不限。",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("memory_search: query 不能为空");
      const limit = Math.max(1, Math.min(cfg.maxLimit, Number(args.limit) || cfg.maxLimit));
      const chars = Math.max(100, Number(args.max_chars) || cfg.maxChars);
      const cliArgs = ["search", query, "--limit", String(limit), "--chars", String(chars), ...scopeArgs()];
      if (args.kind) cliArgs.push("--kind", String(args.kind));
      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`memory_search: ${out.error}`);
      console.log(`[memory-tools] search "${query.slice(0, 30)}" → ${out.total} 条 / ${out.chars} 字符`);
      return JSON.stringify(out);
    },
  };

  const getDef = {
    name: "memory_get",
    description: GET_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "memory_search 返回的 id（形如 cog_xxx）。" },
        max_chars: {
          type: "integer",
          description: `正文上限（默认 ${cfg.maxChars}）。`,
          minimum: 100,
        },
        relations: {
          type: "boolean",
          description: "是否一并返回结构关系（支持/张力/取代/类比）邻居。默认 false。",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const id = String(args.id ?? "").trim();
      if (!id) throw new Error("memory_get: id 不能为空");
      const chars = Math.max(100, Number(args.max_chars) || cfg.maxChars);
      const cliArgs = ["get", id, "--chars", String(chars), ...scopeArgs()];
      if (args.relations === true) cliArgs.push("--relations");
      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`memory_get: ${out.error}`);
      console.log(`[memory-tools] get ${id} (${out.item?.kind ?? "?"})`);
      return JSON.stringify(out);
    },
  };

  // 幂等：同一个 ctx 上不重复注册（DSH 的 inject 回调会按 agent/scope 执行多次）。
  // 见 cognition-note.js 里的同款说明（芒种上实测踩到）。
  if (!ctx[INSTALLED]) {
    ctx[INSTALLED] = new Set();
  }
  if (ctx[INSTALLED].has("memory_search")) {
    console.log("[memory-tools] already installed — skipped (idempotent)");
    return () => {};
  }
  const disposers = [tools.register(searchDef), tools.register(getDef)];
  ctx[INSTALLED].add("memory_search");
  console.log("[memory-tools] registered memory_search, memory_get");
  return () => {
    for (const d of disposers) if (typeof d === "function") d();
  };
}

export { DEFAULTS as MEMORY_TOOL_DEFAULTS, SEARCH_DESCRIPTION, GET_DESCRIPTION };