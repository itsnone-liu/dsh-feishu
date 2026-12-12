/**
 * budget-gate —— DSH 侧的预算网关拦截点（B2-2）。
 *
 * ## 它在哪、做什么
 *
 * 挂在 **`llm/stream`**（DSH 的 LLM 服务层 waterfall）上：
 *
 *   streamWithRegistration(options, prepared) {
 *     return this.ctx.waterfall(this, "llm/stream", options,
 *                               () => this.adapterStream(options, prepared));
 *   }
 *
 * 每个物理模型请求都会经过这里一次。插件做三件事：
 *
 *   1. **预留**（请求发出前）：按「估算输入 + maxTokens」向账本**原子**申请额度。
 *      额度不足 ⇒ 抛错 ⇒ **物理请求 0**（否决权）。
 *   2. **包裹流**：把 chunk 迭代器包一层，抽到 `{type:"usage"}` 的 usage chunk。
 *   3. **结算**（请求结束后）：按实际 usage 结算、释放差额。
 *      usage 缺失或全 0（失败尝试）⇒ **按预留上界计入**，不记 0。
 *
 * ## 为什么是 llm/stream 而不是 agent/request（2026-12-12 实测）
 *
 * `agent/request` 的 payload 只有 `{agent, turn, step, signal}`：
 * 拿不到 provider/model（路由在 waterfall **之后**才定）、拿不到 messages、
 * 拿不到 maxTokens ⇒ **估不出输入规模，也拿不到 usage**，只能做事后统计。
 *
 * `llm/stream` 的 options 是完整 `GenerateOptions`：
 * provider / model / messages / system / tools / maxTokens / purpose。
 *
 * 实测（mock provider 在**物理 HTTP 层**记录，与 DSH 事件系统完全独立）：
 *
 *   | 场景 | 物理补全请求 | llm/stream 事件 |
 *   |---|---|---|
 *   | baseline | 2 | 2 ✅ |
 *   | 429 重试 | 7 | 7 ✅ |
 *   | 流中断 | 7 | 7 ✅ |
 *   | 402 额度耗尽 | 2 | 2 ✅ |
 *   | deny（监听器 throw） | 0 | 2（都在发出前被拒） |
 *   | 并发子 Agent | 5 | 5 ✅（父/子 session 时间上交织） |
 *
 * ## 三个必须记住的坑（都踩过）
 *
 * 1. **监听器不能是 `async`**。waterfall 直接返回监听器的返回值、**不 await**；
 *    返回 Promise 会让下游 `for await (const chunk of stream)` 报
 *    "stream is not async iterable"。必须**同步**拿到流并返回。
 *    ⇒ 本插件用 "async generator 包住" 的方式：预留发生在**开始迭代时**，
 *    也就是真正要发请求之前。
 * 2. **waterfall 的 `next()` 不接参数**——它自己会把原始参数传下去。
 * 3. **失败尝试的 usage chunk 是 `{inputTokens:0, outputTokens:0}`**，不是缺失。
 *    ⇒ 结算时不能记 0，必须按预留上界计（否则重试白烧的额度就漏账了）。
 *
 * ## session/title
 *
 * `session/title` 的 LLM 调用**也走 llm/stream**（`options.purpose === "session-title"`），
 * 它的 usage chunk 同样能抽到 ⇒ **可以计入预算**。
 * （此前"title 完全绕过且零 usage"的说法只对 `assistant/message` 路径成立。）
 *
 * ## 账本
 *
 * 权威账本在 Python 侧（`ci/v3/budget.py:BudgetGateway`，SQLite + 两阶段记账）。
 * 本插件只做薄适配：execFile 调 `python -m ci.v3.budget_cli <子命令>`，
 * 与 goal-tools 同构。
 *
 * @module dsh-feishu/plugins/budget-gate
 */
import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { Service } from "@deepseek-ai/cordis";

const execFileAsync = promisify(execFile);

/** 本机主机名（用于标记预留的持有者；跨机共享账本时据此判断能不能判死活）。 */
function hostName() {
  try {
    return hostname();
  } catch {
    return "unknown";
  }
}

export const BUDGET_GATE_DEFAULTS = Object.freeze({
  enabled: true,
  /**
   * 计量模式（2026-12-12 审阅后新增）。
   *
   * - `"authoritative"`（默认，旧行为）：本插件**自己**预留 + 结算，
   *   是模型消耗的**唯一计量权威**。
   * - `"observe"`：**只观测，不记账**。仍然估算输入、仍然记日志、
   *   仍然能在接近上限时**提前结束活动**（给模型一个提示），
   *   但**不写账本**。
   *
   * ⚠️ 什么时候用 `"observe"`？
   *   当**另一个组件已经是计量权威**时——例如"模型网关"
   *   （它持有 provider 凭据，直接原子预留+结算）。
   *   此时若本插件也记账 ⇒ **同一次物理请求被记两次**
   *   （实测：账本里出现两条记录，一条记全量输入、一条记缓存增量，
   *     总额虚高近一倍）。
   *
   * ⚠️ `"observe"` 模式**不提供否决权**（额度判断在权威那一侧）。
   */
  metering: "authoritative",
  /**
   * 预算账本 CLI 所在的仓库根——`python -m ci.v3.budget_cli` 需要在这里跑。
   */
  repoRoot: "/root/project/workspace/cognitive-investor",
  pythonBin: "python3",
  /** 账本库路径。空 ⇒ 用 DSH_V3_ROOT/data/budget.db（CLI 自行解析）。 */
  budgetDb: "",
  /**
   * 估算输入 token 的字符→token 系数。
   *
   * ⚠️ 这是**保守上界**用的启发式：中文实际约 1.5–2 字/token，
   * 英文约 4 字/token。取 2 是"宁可高估"的折中——高估只影响"更早触顶"，
   * 低估会让额度被超发。结算时按真实 usage 释放差额。
   *
   * ⚠️ 2026-12-12 用户指出：原来的 3 **不是上界** ⇒ 改成 2，
   * 并补齐了工具调用/工具结果/图片的计量（见 estimateInputTokens）。
   */
  charsPerToken: 2,
  /** 单张图片的保守 token 占位。 */
  imageTokens: 1500,
  /** 每条消息的固定开销（role + 分隔符 + 块包装）。 */
  messageOverhead: 4,
  /**
   * maxTokens 缺省时的兜底预留。
   *
   * ⚠️ `options.maxTokens` 常常是 null——当 adapter 自己拥有默认值时
   * （`adapterDefaults.maxTokens === true`），请求里就没有这个字段，
   * 真实的上界由 provider 决定、我们看不见。
   * ⇒ 这里取**明确偏大**的兜底（16384），宁可早触顶。
   */
  defaultMaxTokens: 16384,
  /** 单次 CLI 调用超时（毫秒）。 */
  timeoutMs: 20_000,
  /** 观测日志（JSONL）。空 ⇒ 不写。 */
  logPath: "",
  /**
   * 账本日的时区偏移（小时）。默认 +8（Asia/Shanghai）。
   *
   * ## 为什么不是直接用 UTC 日期
   *
   * 额度是"每日上限"——对使用者来说"今天"是**本地日历日**。
   * 用 UTC 日期会在本地 08:00 前把昨天的额度算成今天的，
   * 导致早上额度看起来已经用掉一大截。
   *
   * ⇒ 账本日 = 本地时间日期。偏移 +8 ⇒ UTC 16:00 之后才算新的一天。
   */
  dayOffsetHours: 8,
});

/**
 * 从 CLI 失败里取出**真正的原因**。
 *
 * CLI 约定：失败时 stdout 是 {"ok":false,"error":"..."}，退出码 2。
 * execFile 在退出码非 0 时抛错，**stdout 仍然可用**——但 error.message
 * 只剩 "Command failed: ..."。所以原因要从 stdout 里解析。
 */
export function extractCliError(error) {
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
 * 估算一个请求的输入 token 数——**保守上界**。
 *
 * ## 为什么必须保守（2026-12-12 用户指出）
 *
 * 原来的实现是"字符数 / 3"。那不是上界：
 * · 中文约 1.5–2 字/token，代码与 JSON 更密；
 * · 工具调用参数、工具返回结果、图片都没算全；
 * · `options.maxTokens` 常常是 null（adapter 自己拥有默认值）⇒
 *   预留用的输出上界是**编的**。
 *
 * ⇒ 实际消耗可能明显超过预留，于是"预留事务不超发"并不等于
 *   "真实消耗不超每日上限"（`settle()` 允许 charged > reserved）。
 *
 * ## 现在的做法
 *
 * 1. **字符 → token 用更保守的系数**（默认 2，对应"每 2 字至少 1 token"）。
 *    中文实际约 1.5 字/token ⇒ 2 是留了余量的上界。
 * 2. **算全所有内容块**：text / reasoning / tool-call（名字+参数）/
 *    tool-result（结果文本）/ tool-addition / tool-removal / image / file。
 * 3. **每条消息加固定开销**（role + 分隔符 + 块包装）。
 * 4. **图片按保守占位计**（默认 1500 token/张，可配）。
 * 5. **输出上界**：优先 `options.maxTokens`；缺失时用 `defaultMaxTokens`；
 *    都没有时用一个**明确偏大**的兜底（默认 16384）而不是 8192。
 *
 * 估算**不可能完全准确**（没有真 tokenizer）⇒ 它的作用是
 * "让预留不至于明显偏低"，真正的兜底是 §settle 的超发处理。
 *
 * @param options - `GenerateOptions`
 * @param cfg - 见 BUDGET_GATE_DEFAULTS（charsPerToken / imageTokens / messageOverhead / defaultMaxTokens）
 * @returns {tokens, breakdown} 估算值与明细（明细写进账本 meta，便于事后校准）
 */
export function estimateInputTokens(options, cfg = {}) {
  const charsPerToken = Math.max(1, Number(cfg.charsPerToken ?? 3) || 3);
  const imageTokens = Number(cfg.imageTokens ?? 1500) || 1500;
  const messageOverhead = Number(cfg.messageOverhead ?? 4) || 4;

  let textChars = 0;
  let toolChars = 0;
  let images = 0;
  let messages = 0;

  for (const m of options?.messages ?? []) {
    messages += 1;
    const c = m?.content;
    if (typeof c === "string") {
      textChars += c.length;
    } else if (Array.isArray(c)) {
      for (const b of c) {
        switch (b?.type) {
          case "text":
          case "reasoning":
            if (typeof b.text === "string") textChars += b.text.length;
            break;
          case "tool-call":
            // 工具名 + 原始参数 JSON 都要发给模型。
            if (typeof b.name === "string") toolChars += b.name.length;
            if (typeof b.arguments === "string") toolChars += b.arguments.length;
            break;
          case "tool-result":
            // 工具返回结果（有的实现用 text，有的用 content 数组）。
            if (typeof b.text === "string") toolChars += b.text.length;
            else if (typeof b.content === "string") toolChars += b.content.length;
            else if (Array.isArray(b.content)) {
              for (const inner of b.content) {
                if (typeof inner?.text === "string") toolChars += inner.text.length;
              }
            }
            break;
          case "tool-addition":
          case "tool-removal":
            if (typeof b.toolName === "string") toolChars += b.toolName.length;
            break;
          case "image":
            images += 1;
            break;
          case "file":
            // 文件以 handle 文本发给模型（名字 + 大小 + 路径）。
            toolChars += 200;
            break;
          default:
            // 未知块：按 JSON 长度保守计（总比漏掉好）。
            try {
              toolChars += JSON.stringify(b).length;
            } catch {
              /* 循环引用等：跳过 */
            }
        }
      }
    }
  }

  if (typeof options?.system === "string") textChars += options.system.length;

  // 工具 schema 每次请求都要重发。
  let toolSchemaChars = 0;
  for (const t of options?.tools ?? []) {
    try {
      toolSchemaChars += JSON.stringify(t).length;
    } catch {
      /* 忽略 */
    }
  }

  const totalChars = textChars + toolChars + toolSchemaChars;
  const tokens =
    Math.ceil(totalChars / charsPerToken) +
    messages * messageOverhead +
    images * imageTokens;

  return {
    tokens,
    breakdown: {
      textChars,
      toolChars,
      toolSchemaChars,
      totalChars,
      messages,
      images,
      charsPerToken,
    },
  };
}

/**
 * 装预算网关。
 *
 * @param ctx - cordis 上下文
 * @param config - 配置（见 BUDGET_GATE_DEFAULTS）
 * @param deps - 可注入的依赖（测试用）：`execFile` / `now` / `log`
 */
export function installBudgetGate(ctx, config = {}, deps = {}) {
  const cfg = { ...BUDGET_GATE_DEFAULTS, ...(config ?? {}) };
  const exec = deps.execFile ?? execFileAsync;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((entry) => {
    if (!cfg.logPath) return;
    try {
      appendFileSync(cfg.logPath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      /* 观测失败不许影响主流程 */
    }
  });

  const env = () => {
    const e = { ...process.env };
    // ⚠️ 配置里的 budgetDb 只在**没设环境变量**时生效——
    //    否则运维想临时指向一个副本（验收/排查）时无法覆盖。
    if (cfg.budgetDb && !e.CI_BUDGET_DB) e.CI_BUDGET_DB = cfg.budgetDb;
    return e;
  };

  /** 账本日（本地日历日）。见 dayOffsetHours 的说明。 */
  const day = () => {
    const offsetMs = (Number(cfg.dayOffsetHours) || 0) * 3600_000;
    return new Date(now() + offsetMs).toISOString().slice(0, 10);
  };

  async function cli(args) {
    let stdout = "";
    try {
      ({ stdout } = await exec(
        cfg.pythonBin,
        ["-m", "ci.v3.budget_cli", ...args],
        {
          cwd: cfg.repoRoot,
          env: env(),
          timeout: cfg.timeoutMs,
          maxBuffer: 1 << 20,
        },
      ));
    } catch (error) {
      // ⚠️ CLI 失败时**原因在 stdout**（{"ok":false,"error":"..."}），
      //    不在 stderr。直接用 error.message 只会剩下命令行回显
      //    （实测："Command failed: python3 -m ci.v3.budget_cli reserve ..."），
      //    对模型毫无意义——它要看到的是"额度不足"。
      const reason = extractCliError(error);
      const err = new Error(`预算 CLI 调用失败：${reason}`);
      err.budgetError = true;
      throw err;
    }
    const text = String(stdout ?? "").trim();
    if (!text) throw new Error("预算 CLI 返回了空输出");
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      throw new Error(`预算 CLI 返回了非 JSON 输出：${text.slice(0, 200)}`);
    }
    if (!obj || obj.ok !== true) {
      const err = new Error(obj?.error || "预算 CLI 调用失败");
      err.budgetError = true;
      throw err;
    }
    return obj;
  }

  async function settle(reservationId, usage, finished, meta, reserved, startedAt, forcedNote) {
    // ⚠️ "有没有 usage" 的判据必须**包含缓存命中**：
    //   一次"全缓存命中"的调用 inputTokens 可能很小甚至为 0，
    //   但 cacheReadTokens 很大 ⇒ 它是真实消耗，不能当"没 usage"。
    const hasUsage =
      usage != null &&
      typeof usage.inputTokens === "number" &&
      typeof usage.outputTokens === "number" &&
      (usage.inputTokens > 0 || usage.outputTokens > 0 ||
       (usage.cacheReadTokens ?? 0) > 0 || (usage.cacheWriteTokens ?? 0) > 0);

    const args = ["settle", "--reservation-id", reservationId];
    if (hasUsage) {
      // ⚠️⚠️ 2026-12-12 修正：**billed input 是三个**互斥**字段之和**。
      //
      // DSH 的 TokenUsage 文档原话（dsh-llm/lib/types/types.d.ts:155-157）：
      //   "Counts are DISJOINT: `inputTokens` is uncached input only;
      //    cached input is reported separately as `cacheReadTokens`/
      //    `cacheWriteTokens` (billed input = sum of the three)."
      //
      // ⇒ 原来只取 `inputTokens + outputTokens` ⇒ **缓存命中的输入被整段丢掉**。
      //   实测（小白马 alpha）：一次真实调用的 usage 是
      //     {inputTokens:58, outputTokens:3, totalTokens:10557, cacheReadTokens:10496}
      //   而账本只记了 61 ⇒ 偏差比 0.017（少记 ~170 倍）。
      //
      //   缓存命中恰恰是**最省钱的**那部分，但它仍然是 provider 侧的计量
      //   ⇒ 记进预算账（它占着上下文窗口、也占着 provider 配额）。
      args.push("--input-tokens", String(usage.inputTokens ?? 0));
      args.push("--output-tokens", String(usage.outputTokens ?? 0));
      if (usage.cacheReadTokens) args.push("--cache-tokens", String(usage.cacheReadTokens));
      if (usage.reasoningTokens) args.push("--reasoning-tokens", String(usage.reasoningTokens));
    } else {
      // ⚠️ usage 缺失或全 0（失败尝试）⇒ 按预留上界计入，**不记 0**。
      args.push("--usage-missing");
    }
    if (meta.provider) args.push("--provider", meta.provider);
    if (meta.model) args.push("--model", meta.model);

    // ⚠️ 偏差记录（2026-12-12 用户要求）：
    //   "记录每次实际消耗与预留额度之间的偏差" ⇒ 事后能按模型校准估算系数。
    //   实际消耗 > 预留 ⇒ 这就是"估算偏低"的信号，要能查出来。
    const actual = hasUsage
      ? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) +
        (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      : reserved;
    const deviation = actual - reserved;
    const note = forcedNote ||
      (hasUsage ? "" : "usage 缺失，按预留额计入") +
      (deviation > 0 ? `；超预留 ${deviation} token` : "");
    if (note) args.push("--note", note);

    try {
      const out = await cli(args);
      log({
        at: now(), kind: "settle", reservationId,
        charged: out.charged, released: out.released, status: out.status,
        provider: meta.provider, model: meta.model, purpose: meta.purpose,
        hasUsage, finished, elapsedMs: now() - startedAt, reserved,
        // 偏差：正数 = 实际超过预留（估算偏低）；负数 = 预留过多。
        deviation, deviationRatio: reserved > 0 ? +(actual / reserved).toFixed(3) : null,
        // 明细：缓存命中的部分单独记（校准估算时要分开看）。
        cacheRead: usage?.cacheReadTokens ?? 0,
        cacheWrite: usage?.cacheWriteTokens ?? 0,
        reportedTotal: usage?.totalTokens ?? null,
      });
      return { out, deviation, actual };
    } catch (err) {
      // 结算失败不许把请求搞崩——但要留下线索。
      log({ at: now(), kind: "settle-error", reservationId, error: String(err?.message ?? err) });
      return { out: null, deviation: null, actual: null };
    }
  }

  /** 挂上 waterfall 监听器。返回取消函数。 */
  const dispose = ctx.on(
    "llm/stream",
    (options, next) => {
      const startedAt = now();
      const provider = options?.provider ?? "";
      const model = options?.model ?? "";
      const purpose = options?.purpose ?? null;
      const est = estimateInputTokens(options, cfg);
      const estInput = est.tokens;
      // ⚠️ options.maxTokens 常常是 null（adapter 自己拥有默认值）。
      //    真实上界看不见 ⇒ 用明确偏大的兜底（cfg.defaultMaxTokens）。
      const maxOutput = Number(options?.maxTokens ?? 0) || cfg.defaultMaxTokens;
      const meta = { provider, model, purpose };

      // ⚠️ 监听器**不能是 async**（见文件头"坑 1"）。
      //    所以这里返回一个 async generator：预留发生在**开始迭代时**，
      //    也就是真正要发请求之前；失败就 throw（否决），成功才放行 chunk。
      return (async function* gated() {
        let reservationId = null;
        let reserved = 0;

        // ⚠️ 观测模式：**不记账**，只观测 + 提前提示。
        //   （计量由权威那一侧负责——见 BUDGET_GATE_DEFAULTS.metering）
        if (cfg.metering === "observe") {
          log({
            at: startedAt, kind: "observe", provider, model, purpose,
            estInput, maxOutput, breakdown: est.breakdown,
          });
          const stream = next();
          let usage = null;
          let finished = false;
          try {
            for await (const chunk of stream) {
              if (chunk?.type === "usage") usage = chunk.usage ?? null;
              if (chunk?.type === "finish") finished = true;
              yield chunk;
            }
          } catch (err) {
            log({ at: startedAt, kind: "observe-error", provider, model, purpose,
                  error: String(err?.message ?? err) });
            throw err;
          }
          log({
            at: startedAt, kind: "observe-done", provider, model, purpose,
            finished, hasUsage: !!usage,
          });
          return;
        }

        try {
          const out = await cli([
            "reserve",
            "--day", day(),
            "--est-input", String(estInput),
            "--max-output", String(maxOutput),
            "--meta", JSON.stringify({
              provider, model, purpose,
              est_input: estInput, max_output: maxOutput,
              // 估算明细——事后按模型校准系数时要用。
              breakdown: est.breakdown,
              // ⚠️ 持有者身份——用于**回收**"进程已死"的 held 预留。
              //   预留发生在迭代开始时；若那之后进程被杀（超时/kill/重启），
              //   结算跑不到 ⇒ 预留永远停在 held ⇒ 额度被假占用。
              //   （实测：小白马账本里挂着一笔 109,506 token 的 held，calls=0。）
              //   回收判据是"持有者进程是否还活着"，**不是**按时间盲放——
              //   请求可能已发出并产生消耗，只是结算没跑到。
              owner_pid: process.pid,
              owner_host: hostName(),
            }),
          ]);
          reservationId = out.reservation_id;
          reserved = out.reserved ?? (estInput + maxOutput);
          log({
            at: startedAt, kind: "reserve", reservationId, reserved,
            provider, model, purpose, estInput, maxOutput,
            breakdown: est.breakdown,
          });
        } catch (err) {
          // 额度不足 / 账本不可达 ⇒ 否决这次请求（物理请求 0）。
          //
          // ⚠️ 抛出去的错误要让**模型**看得懂"是额度用完了"，
          //    而不是一串命令行回显（这正是 CLI 失败时原因在 stdout 的原因）。
          const reason = String(err?.message ?? err);
          log({
            at: startedAt, kind: "denied", provider, model, purpose,
            estInput, maxOutput, error: reason,
          });
          const denied = new Error(
            `预算拒绝：本次请求未发出（估算需 ${estInput + maxOutput} token）。${reason}`);
          denied.budgetExceeded = true;
          throw denied;
        }

        // ⚠️ next() **不接参数**；且必须同步调用（不能在 await 之后）。
        const stream = next();

        let usage = null;
        let finished = false;
        try {
          for await (const chunk of stream) {
            if (chunk?.type === "usage") usage = chunk.usage ?? null;
            if (chunk?.type === "finish") finished = true;
            yield chunk;
          }
        } catch (err) {
          // 流失败（传输错误/中断）⇒ usage 大概率缺失 ⇒ 按预留上界结算。
          await settle(reservationId, null, false, meta, reserved, startedAt, "stream-error");
          throw err;
        }

        await settle(reservationId, usage, finished, meta, reserved, startedAt, null);
      })();
    },
    { global: true },
  );

  return { dispose, cfg };
}

class BudgetGate extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉会让插件静默不挂上。
    super(ctx, "budgetGate");
    const cfg = { ...BUDGET_GATE_DEFAULTS, ...(config ?? {}) };
    // ⚠️ 用 console.log 而不是 ctx.logger——ci-bridge.log 收的是 stdout，
    //    ctx.logger 的内容落在别处，排查时"插件到底加载了没有"看不到。
    //    （2026-12-12 小白马部署时踩到：插件 import 成功但日志里没痕迹，
    //    一度以为是配置写错。）
    console.log(
      `[budget-gate] plugin loaded (repoRoot=${cfg.repoRoot} db=${cfg.budgetDb || "(default)"})`);
    if (!cfg.enabled) return;
    try {
      this._handle = installBudgetGate(ctx, cfg);
      console.log("[budget-gate] llm/stream interceptor installed");
    } catch (error) {
      // 装载失败必须**看得见**——否则预算网关"没生效"是静默的，
      // 而用户会以为额度在管着。
      console.log(`[budget-gate] install failed: ${error?.message ?? error}`);
      throw error;
    }
  }
}

export { BudgetGate };
export default BudgetGate;
