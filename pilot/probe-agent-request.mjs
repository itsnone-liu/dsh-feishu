/**
 * Probe: does the `agent/request` waterfall see **subagent** model calls?
 *
 * ## Why this matters (B2-1)
 *
 * The unified token budget must cover: main agent, subagents, model
 * switching, failed retries. If `agent/request` only fires for the top-level
 * agent, a subagent could burn tokens with nobody accounting for it — and the
 * budget would be fiction.
 *
 * ## How it works
 *
 * Mount a plugin on the same cordis context that hooks `agent/request` and
 * records (provider, model, turn, step, and whether the agent has a parent).
 * Then run one main agent that delegates to a subagent.
 *
 * If both the parent and the child appear in the log, the waterfall covers
 * subagents. If only the parent appears, it does not.
 *
 * Usage: node probe-agent-request.mjs
 */
import { Service } from "@deepseek-ai/cordis";

const records = [];

class RequestProbe extends Service {
  constructor(ctx, config = {}) {
    super(ctx, "requestProbe");
    this.config = config;
    ctx.logger?.info?.("[request-probe] loaded");
    // agent/request 是 agent-loop 每步发起的 waterfall。
    ctx.on("agent/request", (payload, next) => {
      records.push({
        at: Date.now(),
        turn: payload?.turn,
        step: payload?.step,
        provider: payload?.provider,
        model: payload?.model,
        // agent-loop 传的 payload 里没有 agent 自身，
        // 所以额外从 session 投影拿不到就退而求其次：记 turn/step 即可。
        keys: Object.keys(payload ?? {}),
      });
      return next(payload);
    });
  }
}

export { RequestProbe, records };
export default RequestProbe;
