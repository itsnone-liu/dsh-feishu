/**
 * Probe plugin for B2-1b: record every `agent/request` waterfall event,
 * and optionally **deny** requests to test whether this interface can
 * actually stop a model request from being sent.
 *
 * ## Why (B2-1b)
 *
 * The unified token budget must account for the main agent, subagents,
 * model switching and failed retries. Two things must be true:
 *
 *   1. **Coverage** — every physical request passes the interception point.
 *   2. **Authority** — refusing at that point actually stops the request.
 *
 * The `agent/request` waterfall was verified to fire per retry attempt.
 * This probe adds the second half: when it refuses, does DSH still send
 * the request?
 *
 * ## Deny control
 *
 * Reads a JSON file every time (so an external script can flip it):
 *   { "deny": true, "reason": "budget exhausted" }
 * When deny is on, the listener **throws** instead of calling next() —
 * a waterfall listener that throws aborts the request preparation.
 *
 * ## Output
 *
 * One JSON line per event to DSH_PROBE_OUT.
 */
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import { Service } from "@deepseek-ai/cordis";

const OUT = process.env.DSH_PROBE_OUT || "/tmp/agent-request.jsonl";
const CONTROL = process.env.DSH_PROBE_CONTROL || "";

function readControl() {
  if (!CONTROL || !existsSync(CONTROL)) return { deny: false };
  try {
    return JSON.parse(readFileSync(CONTROL, "utf8"));
  } catch {
    return { deny: false };
  }
}

class RequestProbe extends Service {
  constructor(ctx, config = {}) {
    super(ctx, "requestProbe");
    this.config = config;
    ctx.logger?.info?.("[request-probe] loaded");

    ctx.on("agent/request", async (payload, next) => {
      const control = readControl();
      const entry = {
        at: Date.now(),
        turn: payload?.turn ?? null,
        step: payload?.step ?? null,
        provider: payload?.provider ?? null,
        model: payload?.model ?? null,
        agentId: payload?.agent?.id ?? null,
        denied: Boolean(control.deny),
      };
      try {
        appendFileSync(OUT, `${JSON.stringify(entry)}\n`, "utf8");
      } catch {
        /* 探针失败不许影响主流程 */
      }

      if (control.deny) {
        // ⚠️ 关键：拒绝时**不调用 next()**。
        //    waterfall 语义是"不调用 next 就等于否决整条链"。
        //    抛错比 return 更强——它会让这一轮直接失败，
        //    而不是悄悄用 seedConfig 继续。
        throw new Error(control.reason || "probe: denied (budget exhausted)");
      }

      // ⚠️ waterfall 的 next **不接参数**——它自己会把原始参数传下去。
      return next();
    });
  }
}

export { RequestProbe };
export default RequestProbe;
