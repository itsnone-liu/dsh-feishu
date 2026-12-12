/**
 * goal_search / goal_get / goal_propose / goal_revise / goal_set_status
 * goal_activate / goal_deactivate / goal_activated（R1：激活 ≠ 存续状态）
 * —— Agent 可主动调用的目标管理工具（系统 B）。
 *
 * ## 与 memory-tools 的同构
 *
 * 系统 A（记忆）→ dsh-learning（JS）→ memory-tools.js 薄适配
 * 系统 B（目标）→ cognitive-investor/ci/v3/goals.py（Python）→ 这里的薄适配
 *
 * 能力全在 Python 侧（检索、状态机、引用完整性检查），这里只做：
 *   参数校验 → execFile 调 python CLI → 把 JSON 交给模型。
 *
 * ## 工具名
 *
 * 用下划线（`goal_search` 等）——OpenAI 兼容端点的函数名不接受点号。
 *
 * @module dsh-feishu/plugins/goal-tools
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Service } from "@deepseek-ai/cordis";
import { readRunScope } from "./run-scope.mjs";

const execFileAsync = promisify(execFile);

/** 工具返回值是纯文本（模型直接读）。 */
const stringOutput = {
  schema: { type: "string" },
  render: (_args, value) => [{ type: "text", text: value }],
};

const DEFAULTS = Object.freeze({
  enabled: true,
  /**
   * 只读模式：只暴露查询工具，不暴露任何写工具。
   *
   * ## 为什么需要它（2026-12-11 决定）
   *
   * 账本的归属定了：**小白马是唯一权威**，处暑的 feishu profile 改成只读。
   * 只读不能只靠"约定"——处暑这边如果还挂着 goal_propose / goal_revise /
   * goal_set_status，Agent 就**能**写本机那份副本，
   * 于是又出现"两个各自写的账本"（这正是 12-11 分叉的原因）。
   *
   * ⇒ 只读模式下**根本不注册**写工具（不是注册了再拒绝——
   *   模型看不见就不会试，也不会浪费一轮）。
   *
   * 只保留：goal_search / goal_get。
   */
  readOnly: false,
  /** cognitive-investor 仓库根——python -m ci.v3.goal_cli 需要在这里跑。 */
  repoRoot: "/root/project/workspace/cognitive-investor",
  /** Alpha 的活动状态目录（run.json 在这里）。 */
  activityDir: "",
  /** python 解释器。 */
  pythonBin: "python3",
  /** 目标库路径：空则交给 CLI 按 DSH_V3_ROOT/data/goals.db 自己解析。 */
  goalsDb: "",
  /** V3 工作区根。 */
  dshV3Root: "/root/.dsh-v3",
  /** 单次返回的字符上限。 */
  maxChars: 4000,
  timeoutMs: 30_000,
});

/**
 * 工具描述。
 *
 * 按 memory-tools 的原则：不说"何时必须调用"，只说明它是什么、能干什么。
 */

const SEARCH_DESCRIPTION = [
  "搜自己的目标。适合：想找某个方向以前有没有做过；",
  "不确定某个研究方向是不是新的；想看有哪些方向还挂着但暂时没推进。",
  "参数 query 用空格分隔多个关键词，取交集。",
  "返回目标摘要列表（id、标题、状态）。需要详情再用 goal_get。",
].join("");

const GET_DESCRIPTION = [
  "取单个目标的完整详情：当前状态、期望状态、为什么值得做、引用了哪些认知、",
  "什么情况下该退役、子目标、事件流、关联任务。",
  "先用 goal_search 拿到 id，再用这个展开。",
].join("");

const PROPOSE_DESCRIPTION = [
  "提出一个新目标。目标是你自己提出并维护的长期方向，不是用户布置的任务清单。",
  "目标必须建立在某种依据上。依据可以是：",
  "  · cognition_refs —— 已有认知的 id（引用不存在的认知会被拒）；",
  "  · evidence_note  —— 自然语言说明依据（可以来自模型自身知识、外部信息，",
  "                        或一个尚未验证的假设）。",
  "两种形式至少给一种。程序只检查你有没有说明依据，不替你判断值不值得做。",
  "falsifier_or_retire 很重要：想清楚什么情况下这个方向不值得继续，",
  "否则你会无限期耗在一条死胡同上。",
  "activate 设为 true 则直接进入 active 状态，否则保持 proposed 待你自己后续激活。",
  "目标的价值由你自己判断——续跑成本低不等于方向值得做。",
].join("");

const REVISE_DESCRIPTION = [
  "修订已有目标。你可以在推进过程中更新标题、期望状态、为什么值得做、",
  "退役条件、不确定性、依赖、审查条件等任何字段。",
  "至少要给一个要改的字段。修订不会自动改变目标状态——那要用 goal_set_status。",
  "⚠️ cognition_refs 是**替换**不是追加：给了就整体替换原有引用。",
  "清空引用时必须同时给 evidence_note，否则目标会变成没有依据的目标而被拒。",
  "每次修订会生成一条事件记录，保留完整的变更历史。",
].join("");

const REPARENT_DESCRIPTION = [
  "改变一个目标的父目标集合——重组目标之间的层次关系。",
  "用于发现某个目标其实属于另一个方向，或者某个方向该拆成上下两层时。",
  "parent_ids 传逗号分隔的目标 id；传空字符串表示清空父目标（变成顶层目标）。",
  "不能造成环路；每个父目标必须存在。原始会话日志保持完整。",
].join("");

const MERGE_DESCRIPTION = [
  "把若干目标合并进另一个目标：源目标标记为 retired，记录保留（不删）。",
  "用于发现几个方向其实是同一件事，不该各自占一个位置时。",
  "合并前请先看清楚——这是不可逆的结构变更（目标退役后不能复活，",
  "要恢复得新建目标并注明替代关系）。",
].join("");

const SET_STATUS_DESCRIPTION = [
  "改目标状态。六个状态：proposed（刚提出）→ active（正在推进）→",
  "blocked（被外部阻塞）/ suspended（自己暂缓）/ achieved（达成）/ retired（退役）。",
  "一个重要方向可能因为暂时缺资源而休眠（suspended），这不代表它没价值；",
  "外部条件变化后可以再激活它。",
  "放弃一个目标是合法且重要的决定：研究价值不足时应当退役它，",
  "不要因为已经花了很多时间就硬撑。retired 状态必须给 reason。",
].join("");

/** 合法的目标状态。 */
const VALID_STATUSES = new Set([
  "proposed", "active", "blocked", "suspended", "achieved", "retired",
]);

/** 把子进程的 JSON 输出解析出来；非 JSON 直接当错误抛出（含 stderr 摘要）。 */
function parseCliOutput(stdout, stderr) {
  const text = String(stdout ?? "").trim();
  try {
    return JSON.parse(text);
  } catch {
    const head = (text || String(stderr ?? "")).split("\n").slice(0, 6).join("\n");
    throw new Error(`目标 CLI 返回了非 JSON 输出：${head || "(空)"}`);
  }
}

/**
 * 从失败的子进程里取出**真正的**错误原因。
 *
 * ## 为什么需要它
 *
 * goal_cli.py 的契约是：失败时 **stdout** 是 `{"ok":false,"error":"中文原因"}`，
 * 退出码 2。而 execFile 在退出码非 0 时抛错，**stdout 仍然可用**——
 * 但默认的错误处理只取 `error.stderr` 和 `error.message`，
 * 于是那条精心写的中文原因被丢掉了，只剩下一句
 * "Command failed: python3 -m ci.v3.goal_cli propose --title ..."。
 *
 * 实测（2026-12-11 真实链路验证）：反幻觉闸门明明触发了
 * "引用了不存在的认知"，插件抛出的却是命令行回显，模型看不懂发生了什么。
 *
 * ⇒ 所以这里先试 stdout，拿到 `ok:false` 就用它自己的 error 字段。
 */
function extractCliError(error) {
  const stdout = String(error?.stdout ?? "").trim();
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (parsed && parsed.ok === false && parsed.error) return String(parsed.error);
    } catch {
      /* 不是 JSON 就退回 stderr */
    }
  }
  const stderr = String(error?.stderr ?? "").trim();
  return stderr || String(error?.message ?? error);
}

/**
 * 按**结构**裁剪结果，而不是按字符切。
 *
 * ## 为什么不能按字符切
 *
 * ⚠️ 实测（2026-12-11，小白马 MINGT）：`JSON.stringify(out).slice(0, maxChars)`
 * 会从 JSON 的**中间**截断，产出**非法 JSON**——
 * "Bad control character in string literal in JSON at position 4000"。
 * 模型拿到一段坏 JSON，只能当噪声丢掉，等于工具白调。
 *
 * ⇒ 改成：裁剪**列表项**（goals / events / tasks），保留 JSON 结构合法，
 *   并在返回里注明"已截断、还有多少条"。
 *
 * @param payload CLI 返回的对象（必须含 ok:true）
 * @param max 单次返回的字符上限
 * @returns 仍然合法的 JSON 字符串
 */
function truncateResult(payload, max) {
  const text = JSON.stringify(payload);
  if (!text || text.length <= max) return text;

  // 先砍掉最长的列表（goals），因为它通常是主体。
  for (const key of ["goals", "events", "tasks", "children"]) {
    if (!Array.isArray(payload[key]) || payload[key].length === 0) continue;
    const list = payload[key];
    let kept = list.length - 1;
    while (kept > 0) {
      const candidate = { ...payload, [key]: list.slice(0, kept) };
      candidate.truncated = {
        field: key,
        shown: kept,
        total: list.length,
        note: `已截断：${key} 只返回前 ${kept} 条（共 ${list.length} 条），可用 goal_search 缩小范围或 goal_get 展开`,
      };
      if (JSON.stringify(candidate).length <= max) return JSON.stringify(candidate);
      kept -= 1;
    }
    // 只剩一条也放不下 ⇒ 先砍列表里每项的**长文本字段**，
    // 再退到"只报摘要"。这两步都保持 JSON 合法。
    if (list.length === 1) {
      const slimItem = slimGoalItem(list[0]);
      const candidate = { ...payload, [key]: [slimItem] };
      candidate.truncated = {
        field: key,
        shown: 1,
        total: list.length,
        note: `结果过大：已省略 ${key} 条目里的长文本字段（可用 goal_get 单独展开单条）`,
      };
      if (JSON.stringify(candidate).length <= max) return JSON.stringify(candidate);
    }
    const summary = {
      ok: true,
      truncated: {
        field: key,
        shown: 0,
        total: list.length,
        note: `结果过大：${key} 共 ${list.length} 条，单条即超过 ${max} 字符上限，请用更精确的查询条件或用 goal_search 缩小范围`,
      },
    };
    return JSON.stringify(summary);
  }

  // 没有列表可砍（单个目标详情）⇒ 只留关键字段
  const slim = {
    ok: true,
    goal: payload.goal ? slimGoalItem(payload.goal) : undefined,
    truncated: { note: `结果超过 ${max} 字符，已省略部分字段（可用 goal_get 单独展开单条）` },
  };
  const slimText = JSON.stringify(slim);
  if (slimText.length <= max) return slimText;
  return JSON.stringify({
    ok: true,
    truncated: { note: `结果超过 ${max} 字符上限，请用更精确的查询条件` },
  });
}

/**
 * 砍掉目标条目里的**长文本字段**，保留标识性字段。
 *
 * id / title / status / parent_ids 是模型识别一条目标必需的；
 * desired_state / why_contributes / falsifier_or_retire 可以事后用 goal_get 展开。
 */
function slimGoalItem(item) {
  if (!item || typeof item !== "object") return item;
  const out = {};
  for (const key of ["id", "title", "status", "revision", "parent_ids", "updated_at"]) {
    if (key in item) out[key] = item[key];
  }
  for (const key of ["desired_state", "why_contributes", "falsifier_or_retire"]) {
    if (key in item && typeof item[key] === "string") {
      out[key] = item[key].length > 200 ? `${item[key].slice(0, 200)}…（已截断）` : item[key];
    }
  }
  return out;
}

/**
 * ⚠️ **已注册过的工具名**（按 ctx 记，不是模块级）。
 *
 * 实测（2026-12-10，芒种）：DSH 的 `ctx.inject(["tools"], cb)` 回调
 * **会执行多次**（每个 agent / scope 一次）⇒ 同一个插件的 install 函数
 * 被调多次 ⇒ 第二次 `tools.register` 抛
 * `tool "goal_search" is already registered`。
 *
 * 症状很误导：日志看起来像"两个插件打架"，实际是**同一个插件装了两遍**。
 *
 * ⇒ 记在 ctx 上（不是模块级：模块级会跨测试/跨 profile 污染）。
 */
const INSTALLED = Symbol.for("dsh-feishu.goal-tools.installed");

export function installGoalTools(ctx, config = {}) {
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
    try { ctx.logger?.warn?.("goal tools not registered: tools service unavailable"); } catch { /* ignore */ }
    console.log("[goal-tools] not registered (tools service unavailable)");
    return null;
  }

  // ⚠️ 2026-12-12（R1，用户指出）：激活是**认知活动的临时属性**——
  //    今天激活的目标不该泄漏到明天的会话。
  //    ⇒ 激活/查询都带 **scope**（= 当前 session id）。
  //    scope 由 `agent/pre-step` 捕获（那里拿得到 session）。
  // ⚠️ scope = **Run**（不是 Session）。
  //    R2-1：同一个 Run 切换 Session 时激活要延续；
  //    开启独立的新 Run ⇒ 默认空工作集。
  //    ⇒ 权威是 run.json 里的 run_id。
  let currentScope = "";
  try {
    ctx.on("agent/pre-step", (payload, next) => {
      currentScope = readRunScope(cfg);
      return next();
    });
  } catch { /* 没有这个事件就用默认 scope */ }

  const scopeArg = () => (currentScope ? ["--scope", currentScope] : []);


  /** CLI 所需的环境变量。 */
  const env = () => {
    const e = { ...process.env, DSH_V3_ROOT: cfg.dshV3Root };
    // ⚠️ 配置里的 goalsDb 只在**没设环境变量**时生效——
    // 否则运维想临时指向一个副本（验收/排查）时无法覆盖。
    if (cfg.goalsDb && !e.CI_GOALS_DB) e.CI_GOALS_DB = cfg.goalsDb;
    return e;
  };

  async function runCli(args, exec) {
    if (exec?.signal?.aborted) throw new Error("目标 CLI 已取消");
    try {
      const { stdout, stderr } = await execFileAsync(
        cfg.pythonBin,
        ["-m", "ci.v3.goal_cli", ...args],
        {
          cwd: cfg.repoRoot,
          timeout: cfg.timeoutMs,
          env: env(),
          maxBuffer: 1 << 20,
        },
      );
      return parseCliOutput(stdout, stderr);
    } catch (error) {
      if (exec?.signal?.aborted) throw error;
      // ⚠️ CLI 失败时**原因在 stdout**（{"ok":false,"error":"..."}），
      //    不在 stderr。直接用 error.message 会只剩命令行回显，模型看不懂。
      const reason = extractCliError(error);
      throw new Error(`目标 CLI 调用失败：${reason}`);
    }
  }

  // ── 1. goal_search ────────────────────────────────────────────────

  const searchDef = {
    name: "goal_search",
    description: SEARCH_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "搜索关键词（空格分隔多个词时取交集）。",
        },
        limit: {
          type: "integer",
          description: "最多返回几条（默认 10，上限 50）。",
          minimum: 1,
          maximum: 50,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("goal_search: query 不能为空");
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 10));
      const out = await runCli(["search", "--query", query, "--limit", String(limit)], exec);
      if (out?.ok === false) throw new Error(`goal_search: ${out.error}`);
      console.log(`[goal-tools] search "${query.slice(0, 30)}" → ${out.goals?.length ?? 0} 条`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  // ── 2. goal_get ───────────────────────────────────────────────────

  const getDef = {
    name: "goal_get",
    description: GET_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        goal_id: {
          type: "string",
          description: "目标 id（形如 gl_xxx）。",
        },
      },
      required: ["goal_id"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const goalId = String(args.goal_id ?? "").trim();
      if (!goalId) throw new Error("goal_get: goal_id 不能为空");
      if (!goalId.startsWith("gl_")) throw new Error("goal_get: goal_id 格式不对，应以 gl_ 开头");
      const out = await runCli(["get", "--id", goalId], exec);
      if (out?.ok === false) throw new Error(`goal_get: ${out.error}`);
      console.log(`[goal-tools] get ${goalId} (${out.goal?.status ?? "?"})`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  // ── 3. goal_propose ───────────────────────────────────────────────

  const proposeDef = {
    name: "goal_propose",
    description: PROPOSE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "目标标题，简洁描述要达成什么。",
        },
        desired_state: {
          type: "string",
          description: "期望状态：具体、可验证的状态描述。",
        },
        why_contributes: {
          type: "string",
          description: "这个目标怎么服务于根本目标（net_NAV_CAGR 之类）。",
        },
        cognition_refs: {
          type: "string",
          description: "可选：支撑这个目标的认知 id（逗号分隔）。引用不存在的认知会被拒。",
        },
        evidence_basis: {
          type: "string",
          description: "可选：依据类型。cognition（已有认知）/ model_knowledge（模型自身知识）/ external_info（外部信息）/ hypothesis（待验证的假设）。",
        },
        evidence_note: {
          type: "string",
          description: "可选：依据的自然语言说明。不引用认知 id 时必须给这个（说明这个方向从哪里来、为什么值得试）。",
        },
        falsifier_or_retire: {
          type: "string",
          description: "什么情况下这个目标应该退役（可证伪的判据）。",
        },
        parent_ids: {
          type: "string",
          description: "可选：父目标 id（逗号分隔）。",
        },
        uncertainty: {
          type: "string",
          description: "可选：你对这个目标的确定性评估。",
        },
        dependencies: {
          type: "string",
          description: "可选：缺少什么资源（逗号分隔）。",
        },
        review_condition: {
          type: "string",
          description: "可选：什么情况触发重新审查。",
        },
        activate: {
          type: "boolean",
          description: "是否直接激活（默认 false，保持 proposed）。",
        },
      },
      required: ["title", "desired_state", "why_contributes", "falsifier_or_retire"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const title = String(args.title ?? "").trim();
      const desiredState = String(args.desired_state ?? "").trim();
      const whyContributes = String(args.why_contributes ?? "").trim();
      const cognitionRefs = String(args.cognition_refs ?? "").trim();
      const evidenceNote = String(args.evidence_note ?? "").trim();
      const falsifierOrRetire = String(args.falsifier_or_retire ?? "").trim();

      if (!title) throw new Error("goal_propose: title 不能为空");
      if (!desiredState) throw new Error("goal_propose: desired_state 不能为空");
      if (!whyContributes) throw new Error("goal_propose: why_contributes 不能为空");
      // ⚠️ 2026-12-11 审阅修正：依据有两种形态，不强制用已有认知。
      //    给了 id 就必须验真（引用不存在的会被拒）；没给 id 就必须说明依据。
      if (!cognitionRefs && !evidenceNote) {
        throw new Error(
          "goal_propose: 需要给出依据——要么 cognition_refs（已有认知 id），" +
          "要么 evidence_note（说明这个方向从哪里来、为什么值得试）",
        );
      }
      if (!falsifierOrRetire) throw new Error("goal_propose: falsifier_or_retire 不能为空");

      const cliArgs = [
        "propose",
        "--title", title,
        "--desired-state", desiredState,
        "--why-contributes", whyContributes,
        "--falsifier-or-retire", falsifierOrRetire,
      ];
      if (cognitionRefs) cliArgs.push("--cognition-refs", cognitionRefs);
      if (args.evidence_basis) cliArgs.push("--evidence-basis", String(args.evidence_basis));
      if (evidenceNote) cliArgs.push("--evidence-note", evidenceNote);
      if (args.parent_ids) cliArgs.push("--parent-ids", String(args.parent_ids));
      if (args.uncertainty) cliArgs.push("--uncertainty", String(args.uncertainty));
      if (args.dependencies) cliArgs.push("--dependencies", String(args.dependencies));
      if (args.review_condition) cliArgs.push("--review-condition", String(args.review_condition));
      if (args.activate === true) cliArgs.push("--activate");

      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`goal_propose: ${out.error}`);
      console.log(`[goal-tools] propose → ${out.goal?.id ?? "?"} (${out.goal?.status ?? "?"})`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  // ── 4. goal_revise ────────────────────────────────────────────────

  const reviseDef = {
    name: "goal_revise",
    description: REVISE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        goal_id: {
          type: "string",
          description: "要修订的目标 id。",
        },
        title: {
          type: "string",
          description: "可选：新的目标标题。",
        },
        desired_state: {
          type: "string",
          description: "可选：新的期望状态描述。",
        },
        why_contributes: {
          type: "string",
          description: "可选：更新为什么值得做。",
        },
        cognition_refs: {
          type: "string",
          description: "可选：新的认知 id（逗号分隔）。⚠️ 这是**替换**不是追加——给了就整体替换原有引用。想追加就把旧的一并写上。清空时必须同时给 evidence_note。",
        },
        falsifier_or_retire: {
          type: "string",
          description: "可选：新的退役条件。",
        },
        uncertainty: {
          type: "string",
          description: "可选：更新确定性评估。",
        },
        dependencies: {
          type: "string",
          description: "可选：更新依赖资源列表（逗号分隔）。",
        },
        review_condition: {
          type: "string",
          description: "可选：更新审查触发条件。",
        },
        evidence_basis: {
          type: "string",
          description: "可选：依据类型。cognition / model_knowledge / external_info / hypothesis。",
        },
        evidence_note: {
          type: "string",
          description: "可选：依据的自然语言说明。清空 cognition_refs 时必须给这个。",
        },
        reason: {
          type: "string",
          description: "可选：修订原因（会记录在事件流里）。",
        },
      },
      required: ["goal_id"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const goalId = String(args.goal_id ?? "").trim();
      if (!goalId) throw new Error("goal_revise: goal_id 不能为空");
      if (!goalId.startsWith("gl_")) throw new Error("goal_revise: goal_id 格式不对，应以 gl_ 开头");

      const cliArgs = ["revise", "--id", goalId];
      const fields = [
        "title", "desired_state", "why_contributes", "cognition_refs",
        "falsifier_or_retire", "uncertainty", "dependencies", "review_condition",
        "evidence_basis", "evidence_note",
      ];
      let atLeastOne = false;
      for (const f of fields) {
        if (args[f] !== undefined && args[f] !== null && String(args[f]).trim() !== "") {
          cliArgs.push(`--${f.replace(/_/g, "-")}`, String(args[f]));
          atLeastOne = true;
        }
      }
      if (!atLeastOne) throw new Error("goal_revise: 至少要给一个要修订的字段");

      if (args.reason) cliArgs.push("--reason", String(args.reason));

      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`goal_revise: ${out.error}`);
      console.log(`[goal-tools] revise ${goalId} revision=${out.goal?.revision ?? "?"}`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  // ── R1：goal_activate / goal_deactivate / goal_activated ──────────
  //
  // ⚠️ 为什么要有"激活"这个独立动作（用户 2026-12-12）：
  //   目标的**存续状态**（值得长期追求）与**激活状态**（这次认知活动在关注）
  //   是两件事。`goal_set_status` 改的是存续；`goal_activate` 改的是激活。
  //   ⇒ 模型可以表达"这次先做这个"，而**不必**因此宣称它长期有效。

  const ACTIVATE_DESCRIPTION =
    "把目标放进当前工作集（激活）——表示这次认知活动在关注它。" +
    "⚠️ 激活**不改变**目标的存续状态（goal_set_status 才是那个）：" +
    "一个目标可以长期有效但这次不激活，也可以这次关注而尚未确认长期有效。" +
    "退役的目标不能激活。";

  const DEACTIVATE_DESCRIPTION =
    "把目标移出当前工作集（取消激活）——这次不再关注它。" +
    "⚠️ 同样**不改变**存续状态：长期有效的目标可以不激活。";

  const ACTIVATED_DESCRIPTION =
    "列出当前工作集（本次认知活动在关注哪些目标）。" +
    "空的也是合法状态——不代表没有长期目标，只代表这次没选。";

  const activateDef = {
    name: "goal_activate",
    description: ACTIVATE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        goal_id: { type: "string", description: "目标 id（以 gl_ 开头）。" },
        reason: { type: "string", description: "可选：为什么这次关注它。" },
      },
      required: ["goal_id"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const goalId = String(args.goal_id ?? "").trim();
      if (!goalId) throw new Error("goal_activate: goal_id 不能为空");
      if (!goalId.startsWith("gl_")) throw new Error("goal_activate: goal_id 格式不对，应以 gl_ 开头");
      const cliArgs = ["activate", "--id", goalId, ...scopeArg()];
      if (args.reason) cliArgs.push("--reason", String(args.reason));
      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`goal_activate: ${out.error}`);
      console.log(`[goal-tools] activate ${goalId} (status=${out.status ?? "?"})`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  const deactivateDef = {
    name: "goal_deactivate",
    description: DEACTIVATE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        goal_id: { type: "string", description: "目标 id（以 gl_ 开头）。" },
        reason: { type: "string", description: "可选：为什么不关注它了。" },
      },
      required: ["goal_id"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const goalId = String(args.goal_id ?? "").trim();
      if (!goalId) throw new Error("goal_deactivate: goal_id 不能为空");
      if (!goalId.startsWith("gl_")) throw new Error("goal_deactivate: goal_id 格式不对，应以 gl_ 开头");
      const cliArgs = ["deactivate", "--id", goalId, ...scopeArg()];
      if (args.reason) cliArgs.push("--reason", String(args.reason));
      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`goal_deactivate: ${out.error}`);
      console.log(`[goal-tools] deactivate ${goalId}`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  const activatedDef = {
    name: "goal_activated",
    description: ACTIVATED_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        limit: { type: "string", description: "可选：最多返回几个（默认 20）。" },
      },
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const cliArgs = ["activated", ...scopeArg()];
      if (args.limit) cliArgs.push("--limit", String(args.limit));
      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`goal_activated: ${out.error}`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  // ── 5. goal_set_status ────────────────────────────────────────────

  const setStatusDef = {
    name: "goal_set_status",
    description: SET_STATUS_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        goal_id: {
          type: "string",
          description: "目标 id。",
        },
        status: {
          type: "string",
          description: "目标状态：proposed / active / blocked / suspended / achieved / retired。",
        },
        reason: {
          type: "string",
          description: "可选：变更原因。retired 时必须给。",
        },
      },
      required: ["goal_id", "status"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const goalId = String(args.goal_id ?? "").trim();
      const status = String(args.status ?? "").trim().toLowerCase();

      if (!goalId) throw new Error("goal_set_status: goal_id 不能为空");
      if (!goalId.startsWith("gl_")) throw new Error("goal_set_status: goal_id 格式不对，应以 gl_ 开头");
      if (!status) throw new Error("goal_set_status: status 不能为空");
      if (!VALID_STATUSES.has(status)) {
        throw new Error(`goal_set_status: 非法的 status "${status}"，只能是 ${[...VALID_STATUSES].join("/")}`);
      }
      if (status === "retired") {
        const reason = String(args.reason ?? "").trim();
        if (!reason) throw new Error("goal_set_status: retired 必须给 reason");
      }

      const cliArgs = ["set_status", "--id", goalId, "--status", status];
      if (args.reason) cliArgs.push("--reason", String(args.reason));

      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`goal_set_status: ${out.error}`);
      console.log(`[goal-tools] set_status ${goalId} → ${status} (was ${out.goal?.status ?? "?"})`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  // ── 6. goal_reparent ──────────────────────────────────────────────

  const reparentDef = {
    name: "goal_reparent",
    description: REPARENT_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        goal_id: {
          type: "string",
          description: "要改父目标的目标 id。",
        },
        parent_ids: {
          type: "string",
          description: "新的父目标 id（逗号分隔）。传空字符串表示清空父目标（变成顶层目标）。",
        },
        reason: {
          type: "string",
          description: "可选：重组原因（会记录在事件流里）。",
        },
      },
      required: ["goal_id", "parent_ids"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const goalId = String(args.goal_id ?? "").trim();
      if (!goalId) throw new Error("goal_reparent: goal_id 不能为空");
      if (!goalId.startsWith("gl_")) throw new Error("goal_reparent: goal_id 格式不对，应以 gl_ 开头");
      // ⚠️ parent_ids 允许为空字符串（= 清空父目标），所以不能用"空则报错"来判断。
      if (args.parent_ids === undefined || args.parent_ids === null) {
        throw new Error("goal_reparent: parent_ids 不能省略（传空字符串表示清空父目标）");
      }

      const cliArgs = ["reparent", "--id", goalId, "--parent-ids", String(args.parent_ids)];
      if (args.reason) cliArgs.push("--reason", String(args.reason));

      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`goal_reparent: ${out.error}`);
      console.log(`[goal-tools] reparent ${goalId} → parents=[${out.goal?.parent_ids ?? []}]`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  // ── 7. goal_merge ─────────────────────────────────────────────────

  const mergeDef = {
    name: "goal_merge",
    description: MERGE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "string",
          description: "要被合并的目标 id（逗号分隔）。它们会被标记为 retired，记录保留。",
        },
        into: {
          type: "string",
          description: "合并到的目标 id。",
        },
        reason: {
          type: "string",
          description: "可选：合并原因（会记录在事件流里）。",
        },
      },
      required: ["ids", "into"],
      additionalProperties: false,
    },
    output: stringOutput,
    async execute(args, exec) {
      const ids = String(args.ids ?? "").trim();
      const into = String(args.into ?? "").trim();
      if (!ids) throw new Error("goal_merge: ids 不能为空");
      if (!into) throw new Error("goal_merge: into 不能为空");
      if (!into.startsWith("gl_")) throw new Error("goal_merge: into 格式不对，应以 gl_ 开头");
      for (const one of ids.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (!one.startsWith("gl_")) throw new Error(`goal_merge: 目标 id 格式不对：${one}`);
      }

      const cliArgs = ["merge", "--ids", ids, "--into", into];
      if (args.reason) cliArgs.push("--reason", String(args.reason));

      const out = await runCli(cliArgs, exec);
      if (out?.ok === false) throw new Error(`goal_merge: ${out.error}`);
      console.log(`[goal-tools] merge ${ids} → ${into}`);
      return truncateResult(out, cfg.maxChars);
    },
  };

  // ── 幂等注册 ─────────────────────────────────────────────────────

  // 幂等：同一个 ctx 上不重复注册（DSH 的 inject 回调会按 agent/scope 执行多次）。
  // 见 cognition-note.js 里的同款说明（芒种上实测踩到）。
  if (!ctx[INSTALLED]) {
    ctx[INSTALLED] = new Set();
  }
  if (ctx[INSTALLED].has("goal_search")) {
    console.log("[goal-tools] already installed — skipped (idempotent)");
    return () => {};
  }
  // ⚠️ 只读模式：只注册查询工具（见 DEFAULTS.readOnly 的说明）。
  const readOnly = cfg.readOnly === true;
  const disposers = [
    tools.register(searchDef),
    tools.register(getDef),
  ];
  if (!readOnly) {
    disposers.push(
      tools.register(proposeDef),
      tools.register(reviseDef),
      tools.register(setStatusDef),
      tools.register(reparentDef),
      tools.register(mergeDef),
      tools.register(activateDef),
      tools.register(deactivateDef),
      tools.register(activatedDef),
    );
  }
  ctx[INSTALLED].add("goal_search");
  console.log(
    readOnly
      ? "[goal-tools] registered goal_search, goal_get (readOnly — 写工具未注册)"
      : "[goal-tools] registered goal_search, goal_get, goal_propose, goal_revise, " +
        "goal_set_status, goal_reparent, goal_merge, " +
        "goal_activate, goal_deactivate, goal_activated",
  );
  return () => {
    for (const d of disposers) if (typeof d === "function") d();
  };
}

/**
 * 独立可挂载的 Service。
 *
 * 为什么需要它：和 cognition-note 一样，goal-tools 既能被 profile 独立挂载，
 * 也能被其他插件当作子模块调用。
 *
 * ⚠️ cordis 的 Context 是代理，访问未 inject 的服务会抛异常。
 * 所以**必须用 ctx.inject**，不能在构造函数里直接取 `tools`。
 */
export class GoalTools extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉会让插件静默不挂上。
    super(ctx, "goalTools");
    const cfg = {
      ...DEFAULTS,
      ...Object.fromEntries(
        Object.entries(config ?? {}).filter(([, v]) => v !== undefined && v !== null),
      ),
    };
    this.config = cfg;
    console.log(`[goal-tools] plugin loaded (repoRoot=${cfg.repoRoot})`);
    if (cfg.enabled === false) return;

    ctx.inject(["tools"], (toolsCtx) => {
      try {
        installGoalTools(toolsCtx, cfg);
      } catch (error) {
        // ⚠️ 2026-12-10（芒种实测）：这个插件可能与别处**同时**注册同一批工具
        //   ⇒ 撞车。工具已经装上了（另一份），所以这不是故障，只是重复。
        if (/already registered/i.test(String(error?.message ?? error))) {
          console.log("[goal-tools] tools already registered elsewhere — skipped");
        } else {
          console.log(`[goal-tools] tool install failed: ${error?.message ?? error}`);
        }
      }
    });
  }
}

export default GoalTools;
export { DEFAULTS as GOAL_TOOL_DEFAULTS, truncateResult };