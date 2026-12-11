/**
 * Probe plugin for B2-2: measure the **`llm/stream`** interception point.
 *
 * ## Why this probe exists
 *
 * B2-1b verified `agent/request` as the interception point for *coverage* and
 * *authority*. But it also proved `agent/request` is **blind to what a budget
 * gateway needs**:
 *
 *   - payload is exactly `{agent, turn, step, signal}` — no messages,
 *     no maxTokens, no provider/model (the route is decided *after* the
 *     waterfall returns).
 *   - `next()` returns the resolved `LlmCallConfig` — **no usage**.
 *
 * ⇒ You cannot estimate input size there, and you cannot settle there.
 *
 * `llm/stream` is the LLM-service-layer waterfall (`dsh-llm/lib/index.js`):
 *
 *   streamWithRegistration(options, prepared) {
 *     return this.ctx.waterfall(this, "llm/stream", options,
 *                               () => this.adapterStream(options, prepared));
 *   }
 *
 * `options` is the full `GenerateOptions`: provider, model, messages,
 * system, tools, maxTokens, purpose. And because the waterfall wraps the
 * **chunk iterable**, a listener can tap the yielded `{type:"usage"}` chunk.
 *
 * This probe answers, empirically:
 *
 *   Q1. Does every physical request pass `llm/stream`? (coverage)
 *   Q2. Does it carry messages / maxTokens / provider / model / purpose?
 *   Q3. Can a listener observe the usage chunk? (settlement)
 *   Q4. Does `session/title` (purpose === "session-title") pass through it?
 *   Q5. Does a listener that throws actually **stop** the request?
 *       (authority — the budget gateway's "deny" path)
 *
 * ## Output
 *
 * One JSON line per observation to DSH_PROBE_OUT. Never throws into the
 * main flow except when DSH_PROBE_CONTROL asks for a denial.
 */
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import { Service } from "@deepseek-ai/cordis";

const OUT = process.env.DSH_PROBE_OUT || "/tmp/llm-stream.jsonl";
const CONTROL = process.env.DSH_PROBE_CONTROL || "";

function readControl() {
  if (!CONTROL || !existsSync(CONTROL)) return { deny: false };
  try {
    return JSON.parse(readFileSync(CONTROL, "utf8"));
  } catch {
    return { deny: false };
  }
}

function write(entry) {
  try {
    appendFileSync(OUT, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    /* probe failures must never affect the main flow */
  }
}

/** Rough input-size estimate: characters of visible text / 4 (CJK-safe-ish). */
function estimateInputTokens(options) {
  let chars = 0;
  for (const m of options?.messages ?? []) {
    const c = m?.content;
    if (typeof c === "string") chars += c.length;
    else if (Array.isArray(c)) {
      for (const b of c) {
        if (typeof b?.text === "string") chars += b.text.length;
        else if (typeof b?.thinking === "string") chars += b.thinking.length;
      }
    }
  }
  if (typeof options?.system === "string") chars += options.system.length;
  let toolChars = 0;
  for (const t of options?.tools ?? []) toolChars += JSON.stringify(t).length;
  return {
    chars,
    toolChars,
    estTokens: Math.ceil((chars + toolChars) / 4),
  };
}

class LlmStreamProbe extends Service {
  constructor(ctx, config = {}) {
    super(ctx, "llmStreamProbe");
    this.config = config;
    ctx.logger?.info?.("[llm-stream-probe] loaded");

    ctx.on(
      "llm/stream",
      (options, next) => {
        const control = readControl();
        const est = estimateInputTokens(options);
        const entry = {
          at: Date.now(),
          kind: "llm/stream",
          provider: options?.provider ?? null,
          model: options?.model ?? null,
          maxTokens: options?.maxTokens ?? null,
          purpose: options?.purpose ?? null,
          sessionId: options?.sessionId ?? null,
          messageCount: Array.isArray(options?.messages) ? options.messages.length : null,
          hasSystem: typeof options?.system === "string",
          systemChars: typeof options?.system === "string" ? options.system.length : 0,
          toolCount: Array.isArray(options?.tools) ? options.tools.length : null,
          estTokens: est.estTokens,
          denied: Boolean(control.deny),
        };
        write(entry);

        if (control.deny) {
          // Throwing inside a waterfall listener vetoes the chain ⇒ no physical
          // request. This is the budget gateway's "deny" path.
          throw new Error(control.reason || "llm-stream-probe: denied (budget exhausted)");
        }

        // ⚠️⚠️ 两个坑：
        //  1. waterfall 的 next **不接参数**。
        //  2. **监听器不能是 async**：waterfall 直接返回监听器的返回值，
        //     不 await。async 监听器会返回一个 Promise，
        //     而下游 `for await (const chunk of stream)` 要求的是
        //     AsyncIterable ⇒ 报 "stream is not async iterable"。
        //     所以这里必须**同步**拿到流并返回。
        const stream = next();

        // Tap the chunk iterable so we can observe the usage chunk.
        // `stream` is an AsyncIterable<StreamChunk>.
        return (async function* wrapped() {
          let usage = null;
          let sawFinish = false;
          try {
            for await (const chunk of stream) {
              if (chunk?.type === "usage") usage = chunk.usage ?? null;
              if (chunk?.type === "finish") sawFinish = true;
              yield chunk;
            }
          } finally {
            write({
              at: Date.now(),
              kind: "llm/stream:done",
              provider: options?.provider ?? null,
              model: options?.model ?? null,
              purpose: options?.purpose ?? null,
              sessionId: options?.sessionId ?? null,
              usage,
              sawFinish,
            });
          }
        })();
      },
      { global: true },
    );
  }
}

export { LlmStreamProbe };
export default LlmStreamProbe;
