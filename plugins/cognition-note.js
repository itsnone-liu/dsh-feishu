/**
 * cognition_note —— 认知线索的记录接口（方案 §5-2「认知线索的记录」）。
 *
 * ## 它是什么
 *
 * Agent 在**正常任务中**形成的新联想、观察到的矛盾、或"现有框架解释不足"的
 * 感觉，随手存下来。它是**研究材料**，不是新的 active 方法论。
 *
 * 方案原文的关键约束（这里逐条落地）：
 *
 *   - "随现有任务记录或一个轻量的 cognition.note 接口保存线索"
 *     → 这里就是一个**轻量工具**，不是一条长提示词、不要求每次任务填表。
 *   - "它只是研究材料，不是新的 active 方法论"
 *     → 写进的是 dsh-learning 的 `cognition_note` 表，**不进 cognition 表**，
 *       所以它永远不会出现在召回注入里，也不会被当成已成立的认识。
 *   - "不要要求 Agent 每次任务结束填写固定数量的线索"
 *     → 工具描述里明确说不必每次都记；没有线索就不记。
 *   - "认知线索建议记录：关联项目/任务、原始问题、简述、可能相关的已有认知或经历、提出时间"
 *     → 工具参数与存储字段一一对应。
 *
 * ## 为什么是"薄适配"
 *
 * 和 memory_search / memory_get 一样，这里只做：
 *   参数校验 → 调 dsh-learning 的 `cli/note.mjs` → 把结果摘要交给模型。
 *
 * 存储、去重、状态机、作用域全在 dsh-learning 里，不把学习引擎复制进桥内。
 *
 * ## 作用域
 *
 * machine / project **只从 Runtime 侧配置取**，工具参数不能扩大访问范围
 * —— 与 memory 工具同一条约束。模型不能通过"指定别的项目"来把线索写到别处。
 *
 * @module dsh-feishu/plugins/cognition-note
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Service } from "@deepseek-ai/cordis";

const execFileAsync = promisify(execFile);

/** 工具返回值是纯文本（模型直接读）。 */
const stringOutput = {
  schema: { type: "string" },
  render: (_args, value) => [{ type: "text", text: value }],
};

const DEFAULTS = Object.freeze({
  enabled: true,
  /** dsh-learning 的线索 CLI。 */
  cliPath: "/root/dsh-ws/dsh-learning/cli/note.mjs",
  /** 记忆库。 */
  dbPath: "/root/.dsh-learning/learning.db",
  /** 可信作用域：由 Runtime 侧给出，工具参数不能改。 */
  machine: "",
  project: "",
  /** 单条线索的正文上限。 */
  maxChars: 600,
  timeoutMs: 30_000,
});

/**
 * 工具说明。
 *
 * 按 §3.2 的原则：不说"什么时候**必须**记"，只说它是什么、能干什么。
 * 硬塞触发条件会制造机械填表——方案明确反对。
 */
export const NOTE_DESCRIPTION = [
  "记录一条认知线索：你在正常工作里形成的新联想、观察到的矛盾，或\"现有框架解释不足\"的感觉。",
  "适合：遇到一个现象觉得现有做法解释不了；两个看起来无关的事像是一回事；",
  "某个结论你直觉上不踏实但说不出哪里不对。",
  "线索只是研究材料——没人验证过，它可能对也可能错，之后会被研究成一条认识或者被丢掉。",
  "不是每次任务都要记。没有值得记的就不要记，也不要为了凑数写。",
].join("");

/** 列出已有线索。 */
export const NOTE_LIST_DESCRIPTION = [
  "列出你自己记下的认知线索（还没被研究处理过的那些）。",
  "用途：看自己以前在哪些点上卡住过、有过什么联想——它们可能正指向你眼下这个问题。",
  "返回的每条都只是线索，不是已成立的认识。",
].join("");

function parseCliOutput(stdout, stderr) {
  const text = String(stdout ?? "").trim();
  try {
    return JSON.parse(text);
  } catch {
    const head = (text || String(stderr ?? "")).split("\n").slice(0, 6).join("\n");
    throw new Error(`线索接口返回了非 JSON 输出：${head || "(空)"}`);
  }
}

/**
 * ⚠️ **已注册过的工具名**（按 ctx 记，不是模块级）。
 *
 * ## 为什么需要它
 *
 * 实测（2026-12-10，芒种）：DSH 的 `ctx.inject(["tools"], cb)` 回调
 * **会执行多次**（每个 agent / scope 一次）⇒ 同一个插件的 install 函数
 * 被调多次 ⇒ 第二次 `tools.register` 抛
 * `tool "cognition_note" is already registered`。
 *
 * 症状很误导：日志看起来像"两个插件打架"，实际是**同一个插件装了两遍**。
 *
 * ⇒ 记住已注册的名字，重复调用直接跳过（幂等）。
 *
 * ⚠️ 记在 **ctx 上**而不是模块级：模块级会跨测试/跨 profile 污染
 * （测试里换个 fake ctx 就"已经装过了"）。
 */
const INSTALLED = Symbol.for("dsh-feishu.cognition-note.installed");

export function installNoteTools(ctx, config = {}) {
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
    try { ctx.logger?.warn?.("cognition note tools not registered: tools service unavailable"); } catch { /* ignore */ }
    console.log("[cognition-note] not registered (tools service unavailable)");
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
    if (exec?.signal?.aborted) throw new Error("线索接口已取消");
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
      throw new Error(`线索接口失败：${error?.message ?? error}${msg ? ` | ${msg}` : ""}`);
    }
  }

  const addDef = {
    name: "cognition_note",
    description: NOTE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "触发这条线索的原始问题：当时在解决什么？",
        },
        content: {
          type: "string",
          description: "你的想法本身，一两句话说清。",
        },
        related: {
          type: "string",
          description: "可选：可能相关的已有认知 id 或经历 id（逗号分隔）。没把握就留空。",
        },
        task_ref: {
          type: "string",
          description: "可选：关联的任务/会话标识。",
        },
      },
      required: ["question", "content"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const question = String(args.question ?? "").trim();
      const content = String(args.content ?? "").trim();
      if (!question) throw new Error("cognition_note: question 不能为空");
      if (!content) throw new Error("cognition_note: content 不能为空");
      if (content.length > cfg.maxChars) {
        throw new Error(`cognition_note: content 超过 ${cfg.maxChars} 字符，请写得更简练`);
      }
      const cliArgs = [
        "add",
        "--question", question,
        "--content", content,
        ...scopeArgs(),
      ];
      if (args.related) cliArgs.push("--related", String(args.related));
      if (args.task_ref) cliArgs.push("--task", String(args.task_ref));
      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`cognition_note: ${out.error}`);
      console.log(`[cognition-note] add "${question.slice(0, 30)}" → ${out.action} ${out.id}`);
      return JSON.stringify(out);
    },
  };

  const listDef = {
    name: "cognition_note_list",
    description: NOTE_LIST_DESCRIPTION,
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
    output: stringOutput,
    async execute(args, exec) {
      const limit = Math.max(1, Math.min(20, Number(args.limit) || 8));
      const out = await runCli(["list", "--limit", String(limit), ...scopeArgs()], exec);
      if (out?.ok === false) throw new Error(`cognition_note_list: ${out.error}`);
      console.log(`[cognition-note] list → ${out.total} 条`);
      return JSON.stringify(out);
    },
  };

  // 幂等：同一个 ctx 上不重复注册（DSH 的 inject 回调会按 agent/scope 执行多次）。
  if (!ctx[INSTALLED]) {
    ctx[INSTALLED] = new Set();
  }
  if (ctx[INSTALLED].has("cognition_note")) {
    console.log("[cognition-note] already installed — skipped (idempotent)");
    return () => {};
  }
  const disposers = [tools.register(addDef), tools.register(listDef)];
  ctx[INSTALLED].add("cognition_note");
  console.log("[cognition-note] registered cognition_note, cognition_note_list");
  return () => {
    for (const d of disposers) if (typeof d === "function") d();
  };
}

/**
 * 独立可挂载的 Service。
 *
 * 为什么需要它：`a1-recall` 只在记忆试点臂上挂了。CI profile（`--profile ci`）
 * **既不挂 evolve 也不挂 a1-recall** —— 但方案 §5-2 的线索机制对它同样适用
 * （CI 是"专业目标 Agent"，它的洞察最需要变成研究材料）。
 *
 * 所以这里既能被 a1-recall 当作子模块调用，也能**单独挂到 profile 上**。
 *
 * ⚠️ 与 a1-recall 同一个坑：插件构造发生在服务就绪之前，cordis 的 Context
 * 是代理，访问未 inject 的服务会抛 "cannot get property ... without inject"。
 * 所以**必须用 ctx.inject**，不能在构造函数里直接取 `tools`。
 */
export class CognitionNote extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉会让插件静默不挂上。
    super(ctx, "cognitionNote");
    const cfg = {
      ...DEFAULTS,
      ...Object.fromEntries(
        Object.entries(config ?? {}).filter(([, v]) => v !== undefined && v !== null),
      ),
    };
    this.config = cfg;
    console.log(`[cognition-note] plugin loaded (db=${cfg.dbPath})`);
    if (cfg.enabled === false) return;

    ctx.inject(["tools"], (toolsCtx) => {
      try {
        installNoteTools(toolsCtx, cfg);
      } catch (error) {
        // ⚠️ 2026-12-10（芒种实测）：这个插件可能与别处**同时**注册同一批工具
        //   （比如 a1-recall 也注册 cognition_note）⇒ 撞车。
        //   工具已经装上了（另一份），所以这不是故障，只是重复。
        if (/already registered/i.test(String(error?.message ?? error))) {
          console.log("[cognition-note] tools already registered elsewhere — skipped");
        } else {
          console.log(`[cognition-note] tool install failed: ${error?.message ?? error}`);
        }
      }
    });
  }
}

export default CognitionNote;
export { DEFAULTS as NOTE_TOOL_DEFAULTS };
