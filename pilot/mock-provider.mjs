#!/usr/bin/env node
/**
 * Mock provider —— B2-1b 的**独立对账依据**。
 *
 * ## 为什么要有它
 *
 * 用户 2026-12-11 指出：
 * > 否则，使用同一个事件接口统计请求和验证请求覆盖率，容易再次出现
 * > 我们之前遇到的"用自己的实现验证自己的"问题。
 *
 * ⇒ 这个服务器在**物理 HTTP 层面**记录每一次到达的请求。
 * 它与 DSH 的事件系统（agent/request、assistant/message）完全无关：
 * 如果 DSH 说发了 3 次请求而这里只收到 2 次，那就是 DSH 的账不可信。
 *
 * ## 它做什么
 *
 * - 记录每次 /v1/chat/completions 的到达：时间、模型、messages 数量、
 *   max_tokens、估算的输入 token 数。
 * - 支持用脚本控制**行为**（见控制文件），用来模拟：
 *   · 429 限流（触发 DSH 重试）
 *   · 5xx 服务端错误
 *   · 切换到另一个 provider（自动 fallback）
 *   · 流式中断（发出部分内容后断开）
 *   · 拒绝（返回 402，模拟额度耗尽）
 *
 * ## 控制文件
 *
 * 默认读取进程环境 MOCK_PROVIDER_CONTROL 指向的 JSON 文件（每次请求重读，
 * 所以外部可以随时改行为）。格式：
 * {
 *   "behaviors": ["429"],        ← 依次施加的行为；用完则回到 "ok"
 *   "usage": {"prompt_tokens": 1000, "completion_tokens": 50}
 * }
 *
 * 行为名：ok | 429 | 500 | 402 | abort | slow
 *
 * ## 输出
 *
 * 每个请求一行 JSON，追加到 MOCK_PROVIDER_LOG（默认 /tmp/mock-provider.log）。
 * 同时打到 stdout（便于实时观察）。
 *
 * 用法：
 *   node mock-provider.mjs --port 18791 --log /tmp/mock.log --control /tmp/ctl.json
 */
import { createServer } from "node:http";
import { appendFileSync, readFileSync, existsSync } from "node:fs";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
}

const PORT = Number(arg("port", "18791"));
const LOG = arg("log", "/tmp/mock-provider.log");
const CONTROL = arg("control", process.env.MOCK_PROVIDER_CONTROL || "");

let requestSeq = 0;
/** toolCallOnce 模式的计次器（控制文件每次重读，计数必须放这里）。 */
let toolCallIssued = 0;
/**
 * behaviors 的游标：行为**用过即消耗**。
 * ⚠️ 控制文件每次请求都重读 ⇒ 计数必须放模块级（放 control 对象里会丢）。
 */
let behaviorCursor = 0;

function readControl() {
  if (!CONTROL || !existsSync(CONTROL)) return { behaviors: [], usage: {} };
  try {
    return JSON.parse(readFileSync(CONTROL, "utf8"));
  } catch {
    return { behaviors: [], usage: {} };
  }
}

function record(entry) {
  const line = `${JSON.stringify(entry)}\n`;
  try { appendFileSync(LOG, line, "utf8"); } catch { /* ignore */ }
  process.stdout.write(line);
}

function estimateTokens(messages) {
  // 粗估：字符数/2。够用来做量级判断，不是精确计费。
  let chars = 0;
  for (const m of messages ?? []) {
    const c = m?.content;
    if (typeof c === "string") chars += c.length;
    else if (Array.isArray(c)) {
      for (const b of c) if (typeof b?.text === "string") chars += b.text.length;
    }
  }
  return Math.max(1, Math.floor(chars / 2));
}

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let parsed = {};
    try { parsed = JSON.parse(body || "{}"); } catch { /* ignore */ }

    const control = readControl();
    const behaviors = Array.isArray(control.behaviors) ? control.behaviors : [];
    // ⚠️ 行为按顺序施加，**用过即消耗**（否则 ["429","429","ok"] 会让每一次
    //    请求都拿到 behaviors[0]="429" ⇒ 永远走不到 "ok"）。
    //    2026-12-12 实测踩到：retry-429 场景 7 次请求全部 429，DSH 一直重试。
    //    ⇒ 用模块级游标记录"已经施加到第几个"。
    let behavior = "ok";
    // ⚠️ 行为只施加到**补全请求**（POST /v1/chat/completions）。
    //    GET /v1/models 是模型发现握手——让它吃 429 会把行为序列提前消耗掉
    //    （2026-12-12 实测：retry 场景的第一个 429 被 GET 吃掉，
    //    真正的对话请求反而拿到 "ok"，测不到重试）。
    const isCompletionReq = req.url.includes("/chat/completions");
    if (behaviors.length && isCompletionReq) {
      behavior = behaviors[Math.min(behaviorCursor, behaviors.length - 1)];
      behaviorCursor += 1;
    }

    const messages = parsed.messages ?? [];
    const entry = {
      seq: ++requestSeq,
      at: Date.now(),
      method: req.method,
      url: req.url,
      model: parsed.model ?? null,
      stream: Boolean(parsed.stream),
      messageCount: messages.length,
      maxTokens: parsed.max_tokens ?? null,
      estimatedInputTokens: estimateTokens(messages),
      behavior,
      // 用来分辨是哪个 provider 发来的（测试里起两个实例，不同端口）。
      port: PORT,
    };

    if (behavior === "429") {
      record({ ...entry, outcome: "429" });
      res.writeHead(429, { "Content-Type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: { code: "rate_limit", message: "mock 429" } }));
      return;
    }
    if (behavior === "500") {
      record({ ...entry, outcome: "500" });
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "server_error", message: "mock 500" } }));
      return;
    }
    if (behavior === "402") {
      record({ ...entry, outcome: "402" });
      res.writeHead(402, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "quota_exhausted", message: "mock quota exhausted" } }));
      return;
    }
    if (behavior === "abort") {
      record({ ...entry, outcome: "abort" });
      // 发出一个不完整的 SSE 就断开——模拟流式中断。
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: {"choices":[{"delta":{"content":"partial-`);
      res.destroy();
      return;
    }
    if (behavior === "slow") {
      record({ ...entry, outcome: "slow" });
      // 迟迟不返回——用来测超时与取消。
      setTimeout(() => {
        try {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "late" } }] }));
        } catch { /* 已断开 */ }
      }, 120_000);
      return;
    }

    // 正常响应
    const usage = control.usage ?? {};
    const promptTokens = usage.prompt_tokens ?? entry.estimatedInputTokens;
    const completionTokens = usage.completion_tokens ?? 12;
    const content = usage.content ?? "mock-ok";
    // ⚠️ 2026-12-12 修：tool-call 分支会**再记一条** ok+toolcall。
    //   原实现在这里先记了一条 "ok"，导致同一个物理请求在日志里出现两条
    //   ⇒ 对账时"物理请求数"翻倍，看起来像 llm/stream 漏计。
    //   ⇒ 记账统一放到最后：这里只准备字段，不写日志。
    const baseEntry = { ...entry, usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } };

    // ⚠️ 可选的"工具调用"模式：让 mock 像模型一样请求调用 subagent 工具。
    // 用法：control.toolCall = { name: "subagent", arguments: {...} }
    // 这让"并发子 Agent"场景能被真实触发（否则模型只会回一句 mock-ok）。
    //
    // ⚠️⚠️ 2026-12-12 踩坑：`toolCall` 是**粘性**的——每次请求都返回同一个
    // tool call ⇒ 父 Agent 每轮都再拉一批子 Agent ⇒ 无限循环
    // （实测 13,298 次物理请求，把会话撑到 1,491 条 message）。
    // ⇒ 新增 `toolCallOnce`：只在**前 N 次**请求返回 tool call，之后回到普通回答。
    // 并发场景用它限制子 Agent 数量。
    const toolCallAll = control.toolCall ?? null;
    const toolCallOnceN = Number(control.toolCallOnce ?? 0);
    let toolCall = null;
    // ⚠️ 只对**真正的补全请求**发 tool call。
    //   GET /v1/models 是模型发现（provider 握手），不是对话；
    //   若对它也发 tool call，会把 toolCallOnce 的额度提前用光
    //   （2026-12-12 实测：并发场景一次都没触发子 Agent）。
    const isCompletion = req.url.includes("/chat/completions");
    if (toolCallAll && isCompletion) {
      if (toolCallOnceN > 0) {
        // ⚠️ 控制文件每次请求都重读 ⇒ 计数不能放在 control 对象里
        //（会随重读丢失）。用模块级计数器。
        if (toolCallIssued < toolCallOnceN) {
          toolCall = toolCallAll;
          toolCallIssued += 1;
        }
      } else {
        toolCall = toolCallAll;
      }
    }
    if (toolCall) {
      // ⚠️ 每个物理请求只记**一条**日志（2026-12-12 修：
      //   原来这里记一条 ok+toolcall，上面又记了一条 ok ⇒ 同一个请求两条日志）。
      record({ ...baseEntry, outcome: "ok+toolcall" });
      const chunk = (delta, finish) => ({
        id: `mock-${entry.seq}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: parsed.model ?? "mock-model",
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const tc = {
        index: 0,
        id: `call_${entry.seq}`,
        type: "function",
        function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments ?? {}) },
      };
      if (parsed.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify(chunk({ role: "assistant", tool_calls: [tc] }, null))}\n\n`);
        res.write(`data: ${JSON.stringify(chunk({}, "tool_calls"))}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: `mock-${entry.seq}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: parsed.model ?? "mock-model",
        choices: [{
          index: 0,
          message: { role: "assistant", content: null, tool_calls: [tc] },
          finish_reason: "tool_calls",
        }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      }));
      return;
    }

    if (parsed.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      record({ ...baseEntry, outcome: "ok" });
      // ⚠️ 格式要照 OpenAI 兼容端点：choices[0].delta.content 逐块，
      //    最后一块带 finish_reason + usage
      //    （pi-ai 从 finish_reason 读 stop reason、从末块读用量）。
      res.write(`data: ${JSON.stringify({
        id: `mock-${entry.seq}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: parsed.model ?? "mock-model",
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: `mock-${entry.seq}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: parsed.model ?? "mock-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    record({ ...baseEntry, outcome: "ok" });
    res.end(JSON.stringify({
      id: `mock-${entry.seq}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: parsed.model ?? "mock-model",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  process.stdout.write(`mock-provider listening on 127.0.0.1:${PORT} log=${LOG}\n`);
});
