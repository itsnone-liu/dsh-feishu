/**
 * Probe plugin: record every `agent/request` waterfall event to a JSONL file.
 *
 * ## Why (B2-1)
 *
 * The unified token budget must account for the main agent, subagents,
 * model switching and failed retries. The question is whether the
 * `agent/request` waterfall fires for **subagent** calls too — if not,
 * subagent tokens go unaccounted and the budget is fiction.
 *
 * The probe deliberately records which session/agent each request came
 * from, so a parent request and a child request can be told apart.
 *
 * Output: one JSON object per line, appended to DSH_LEARNING_PROBE_OUT
 * (default D:\dsh\ci\_requests.jsonl).
 */
import { appendFileSync } from "node:fs";
import { Service } from "@deepseek-ai/cordis";

const OUT = process.env.DSH_PROBE_OUT || "D:/dsh/ci/_requests.jsonl";

class RequestProbe extends Service {
  constructor(ctx, config = {}) {
    super(ctx, "requestProbe");
    this.config = config;
    ctx.logger?.info?.("[request-probe] loaded");

    ctx.on("agent/request", async (payload, next) => {
      try {
        appendFileSync(OUT, `${JSON.stringify({
          at: Date.now(),
          turn: payload?.turn ?? null,
          step: payload?.step ?? null,
          provider: payload?.provider ?? null,
          model: payload?.model ?? null,
          // agent 对象的 id 能区分主 Agent 与子 Agent。
          agentId: payload?.agent?.id ?? null,
          hasParent: Boolean(payload?.agent?.parentAgent ?? payload?.agent?.parent),
        })}\n`, "utf8");
      } catch {
        /* 探针失败不许影响主流程 */
      }
      // ⚠️ waterfall 的 next **不接参数**——它自己会把原始参数传下去。
      //    传 next(payload) 会多塞一个参数进去。
      return next();
    });
  }
}

export { RequestProbe };
export default RequestProbe;
