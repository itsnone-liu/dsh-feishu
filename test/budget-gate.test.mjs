/**
 * budget-gate（预算网关拦截点）的测试。
 *
 * 这些断言守的是实测踩过的坑：
 *   - 监听器**不能是 async**（waterfall 不 await 监听器返回值）
 *   - waterfall 的 next() **不接参数**
 *   - 额度不足 ⇒ 物理请求 0（否决权）
 *   - usage 全 0 / 缺失 ⇒ 按**预留上界**结算，不记 0
 *   - session/title（purpose=session-title）也要计入
 *   - CLI 失败时错误信息可读（原因在 stdout，不在 stderr）
 */
import assert from "node:assert/strict";
import {
  installBudgetGate,
  estimateInputTokens,
  extractCliError,
  BUDGET_GATE_DEFAULTS,
} from "../plugins/budget-gate.js";

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) { pending.push([name, fn]); }

async function runAll() {
  for (const [name, fn] of pending) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}: ${error?.stack ?? error?.message ?? error}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

/** 假 ctx：记录 waterfall 监听器。 */
function fakeCtx() {
  const listeners = [];
  return {
    ctx: {
      on: (name, fn, opts) => {
        listeners.push({ name, fn, opts });
        return () => {};
      },
      logger: { warn: () => {}, info: () => {} },
    },
    listeners,
    listener: () => listeners[0]?.fn,
  };
}

/** 假 CLI：记录调用，按脚本返回。 */
function fakeExec(script) {
  const calls = [];
  const exec = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const reply = script(args) ?? { ok: true };
    if (reply.ok === false) {
      const err = new Error(`Command failed: ${bin} ${args.join(" ")}`);
      err.stdout = JSON.stringify({ ok: false, error: reply.error });
      err.stderr = "";
      throw err;
    }
    return { stdout: JSON.stringify(reply), stderr: "" };
  };
  exec.calls = calls;
  return exec;
}

/** 造一个 chunk 流。 */
async function* chunkStream(chunks) {
  for (const c of chunks) yield c;
}

function options(over = {}) {
  return {
    provider: "mock-a",
    model: "mock-model-a",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    system: "sys",
    maxTokens: 4096,
    ...over,
  };
}

// ── 1. 基本安装与配置 ────────────────────────────────────────────

test("默认配置齐全", () => {
  assert.equal(BUDGET_GATE_DEFAULTS.enabled, true);
  assert.ok(BUDGET_GATE_DEFAULTS.charsPerToken > 0);
  assert.ok(BUDGET_GATE_DEFAULTS.defaultMaxTokens > 0);
  assert.equal(BUDGET_GATE_DEFAULTS.dayOffsetHours, 8);
});

test("监听器挂在 llm/stream 上且是 global", () => {
  const { ctx, listeners } = fakeCtx();
  installBudgetGate(ctx, {});
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].name, "llm/stream");
  assert.equal(listeners[0].opts.global, true);
});

test("监听器**不是** async 函数（waterfall 不 await 监听器返回值）", () => {
  const { ctx, listener } = fakeCtx();
  installBudgetGate(ctx, {});
  const fn = listener();
  assert.equal(fn.constructor.name, "Function", "监听器必须是普通函数");
  assert.notEqual(fn.constructor.name, "AsyncFunction",
    "async 监听器会让 waterfall 返回 Promise ⇒ 下游 for-await 报 'not async iterable'");
});

// ── 2. 输入估算 ─────────────────────────────────────────────────

test("估算输入 token：文本 + system + tools 都算进去", () => {
  const { tokens } = estimateInputTokens({
    messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(400) }] }],
    system: "y".repeat(200),
    tools: [{ name: "t", description: "z".repeat(200) }],
  }, { charsPerToken: 3 });
  // (400 + 200 + 约 220) / 3 ≈ 273
  assert.ok(tokens > 250 && tokens < 320, `估算值 ${tokens} 不在预期区间`);
});

test("估算输入 token：空消息不崩", () => {
  assert.equal(estimateInputTokens({}, { charsPerToken: 3 }).tokens, 0);
  assert.equal(estimateInputTokens({ messages: [] }, { charsPerToken: 3 }).tokens, 0);
});

test("默认系数是 2（保守上界），不是 3", () => {
  // ⚠️ 2026-12-12 用户指出：charsPerToken=3 不是上界 ⇒ 改成 2。
  assert.equal(BUDGET_GATE_DEFAULTS.charsPerToken, 2);
  // 兜底 maxTokens 也调大（options.maxTokens 常为 null ⇒ 真上界看不见）。
  assert.ok(BUDGET_GATE_DEFAULTS.defaultMaxTokens >= 16384);
});

test("工具调用参数计入估算", () => {
  const withTool = estimateInputTokens({
    messages: [{ role: "assistant", content: [
      { type: "tool-call", id: "t1", name: "read_file", arguments: "y".repeat(600) },
    ] }],
  }, { charsPerToken: 3 });
  const without = estimateInputTokens({
    messages: [{ role: "assistant", content: [] }],
  }, { charsPerToken: 3 });
  assert.ok(withTool.tokens > without.tokens + 150,
    `工具参数应计入：${withTool.tokens} vs ${without.tokens}`);
});

test("工具返回结果计入估算", () => {
  const withResult = estimateInputTokens({
    messages: [{ role: "user", content: [
      { type: "tool-result", toolCallId: "t1", content: "z".repeat(600) },
    ] }],
  }, { charsPerToken: 3 });
  const without = estimateInputTokens({
    messages: [{ role: "user", content: [] }],
  }, { charsPerToken: 3 });
  assert.ok(withResult.tokens > without.tokens + 150);
});

test("图片按保守占位计入", () => {
  const withImage = estimateInputTokens({
    messages: [{ role: "user", content: [{ type: "image", attachment: { id: "a" } }] }],
  }, { charsPerToken: 3, imageTokens: 1500 });
  assert.ok(withImage.tokens >= 1500, `图片应占 ${withImage.tokens} token`);
});

test("估算返回明细（供事后按模型校准）", () => {
  const est = estimateInputTokens({
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    system: "sys",
  }, { charsPerToken: 2 });
  assert.ok(est.breakdown, "必须返回 breakdown");
  assert.equal(est.breakdown.messages, 1);
  assert.ok(est.breakdown.totalChars > 0);
  assert.equal(est.breakdown.charsPerToken, 2);
});

test("每条消息有固定开销", () => {
  const one = estimateInputTokens({
    messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
  }, { charsPerToken: 1000, messageOverhead: 4 }).tokens;
  const three = estimateInputTokens({
    messages: [
      { role: "user", content: [{ type: "text", text: "x" }] },
      { role: "user", content: [{ type: "text", text: "x" }] },
      { role: "user", content: [{ type: "text", text: "x" }] },
    ],
  }, { charsPerToken: 1000, messageOverhead: 4 }).tokens;
  assert.equal(three - one, 8, "多两条消息应多 8 token 开销");
});

// ── 3. 预留 → 结算的完整链路 ────────────────────────────────────

test("正常请求：先预留再结算，参数正确", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") {
      return { ok: true, reservation_id: "r1", reserved: 9096 };
    }
    return { ok: true, status: "settled", charged: 5234, released: 3862 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([
      { type: "text", text: "hi" },
      { type: "usage", usage: { inputTokens: 5222, outputTokens: 12, totalTokens: 5234 } },
      { type: "finish", reason: { kind: "stop" } },
    ]));

  const got = [];
  for await (const c of stream) got.push(c);
  assert.equal(got.length, 3, "chunk 必须原样透传");

  const reserveCall = exec.calls.find((c) => c.args[2] === "reserve");
  const settleCall = exec.calls.find((c) => c.args[2] === "settle");
  assert.ok(reserveCall, "必须调用 reserve");
  assert.ok(settleCall, "必须调用 settle");
  // 顺序：先 reserve 后 settle
  assert.ok(exec.calls.indexOf(reserveCall) < exec.calls.indexOf(settleCall));

  assert.ok(reserveCall.args.includes("--est-input"));
  assert.ok(reserveCall.args.includes("--max-output"));
  assert.equal(settleCall.args[settleCall.args.indexOf("--input-tokens") + 1], "5222");
  assert.equal(settleCall.args[settleCall.args.indexOf("--output-tokens") + 1], "12");
  assert.ok(!settleCall.args.includes("--usage-missing"));
});

test("next() 不接参数（只调用一次且无参）", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec(() => ({ ok: true, reservation_id: "r1", reserved: 100 }));
  installBudgetGate(ctx, {}, { execFile: exec });

  let nextArgs = null;
  let nextCalls = 0;
  const stream = listener()(options(), (...args) => {
    nextCalls += 1;
    nextArgs = args;
    return chunkStream([{ type: "usage", usage: { inputTokens: 10, outputTokens: 1 } }]);
  });
  for await (const _ of stream) { /* drain */ }
  assert.equal(nextCalls, 1);
  assert.deepEqual(nextArgs, [], "next() 必须无参调用");
});

// ── 4. 否决权（额度不足） ────────────────────────────────────────

test("额度不足 ⇒ 抛错且**不产生 chunk**（物理请求 0）", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: false, error: "额度不足：上限 2000，本次需 18192" };
    return { ok: true };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  let nextCalled = false;
  const stream = listener()(options(), () => {
    nextCalled = true;
    return chunkStream([{ type: "text", text: "should not happen" }]);
  });

  let thrown = null;
  const got = [];
  try {
    for await (const c of stream) got.push(c);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, "必须抛错");
  assert.equal(got.length, 0, "被否决的请求不能产生任何 chunk");
  assert.ok(!nextCalled, "被否决时不能调用 next()（否则物理请求会发出去）");
  assert.ok(String(thrown.message).includes("预算拒绝"), `错误信息应说明是预算拒绝：${thrown.message}`);
  assert.ok(String(thrown.message).includes("额度不足"), "错误信息必须带上真正的原因");
});

test("CLI 失败时错误原因来自 stdout 而不是命令行回显", () => {
  const err = new Error("Command failed: python3 -m ci.v3.budget_cli reserve --day x");
  err.stdout = JSON.stringify({ ok: false, error: "额度不足：上限 2000" });
  err.stderr = "";
  const reason = extractCliError(err);
  assert.equal(reason, "额度不足：上限 2000");
  assert.ok(!reason.includes("Command failed"));
});

// ── 5. 结算语义 ─────────────────────────────────────────────────

test("usage 全 0（失败尝试）⇒ 按预留上界结算，不记 0", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 18192 };
    return { ok: true, status: "unknown", charged: 18192, released: 0 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([
      { type: "usage", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      { type: "finish", reason: { kind: "error" } },
    ]));
  for await (const _ of stream) { /* drain */ }

  const settleCall = exec.calls.find((c) => c.args[2] === "settle");
  assert.ok(settleCall.args.includes("--usage-missing"),
    "usage 全 0 必须按 usage-missing 结算（保守上界），不能记 0");
});

test("usage chunk 缺失（流中断）⇒ 同样按上界结算", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 5000 };
    return { ok: true, status: "unknown", charged: 5000 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([{ type: "text", text: "partial" }]));  // 没有 usage、没有 finish
  for await (const _ of stream) { /* drain */ }

  const settleCall = exec.calls.find((c) => c.args[2] === "settle");
  assert.ok(settleCall.args.includes("--usage-missing"));
});

test("流抛错 ⇒ 结算后把错误继续抛出去", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 5000 };
    return { ok: true, status: "unknown", charged: 5000 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const boom = new Error("TRANSPORT: Connection error");
  const stream = listener()(options(), () =>
    (async function* failing() {
      yield { type: "text", text: "partial" };
      throw boom;
    })());

  let thrown = null;
  try {
    for await (const _ of stream) { /* drain */ }
  } catch (err) {
    thrown = err;
  }
  assert.equal(thrown, boom, "原始错误必须继续抛出");
  const settleCall = exec.calls.find((c) => c.args[2] === "settle");
  assert.ok(settleCall, "流失败也必须结算（否则漏账）");
  assert.ok(settleCall.args.includes("--usage-missing"));
});

test("结算失败不许把请求搞崩", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 100 };
    return { ok: false, error: "内部错误" };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([
      { type: "usage", usage: { inputTokens: 10, outputTokens: 1 } },
      { type: "finish", reason: { kind: "stop" } },
    ]));
  const got = [];
  for await (const c of stream) got.push(c);
  assert.equal(got.length, 2, "结算失败不应影响 chunk 透传");
});

// ── 5b. 偏差记录（2026-12-12 用户要求） ──────────────────────────

test("结算时记录偏差（实际 vs 预留），并写进 note", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 2000 };
    return { ok: true, status: "settled", charged: 5000, released: -3000 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([
      { type: "usage", usage: { inputTokens: 4500, outputTokens: 500 } },
      { type: "finish", reason: { kind: "stop" } },
    ]));
  for await (const _ of stream) { /* drain */ }

  const settleCall = exec.calls.find((c) => c.args[2] === "settle");
  const note = settleCall.args[settleCall.args.indexOf("--note") + 1] ?? "";
  assert.ok(note.includes("超预留"), `note 应记录超预留：${note}`);
  assert.ok(note.includes("3000"), `note 应写明超了多少：${note}`);
});

test("预留时把估算明细写进 meta（供事后校准）", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 100 };
    return { ok: true, status: "settled", charged: 10 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([{ type: "usage", usage: { inputTokens: 10, outputTokens: 1 } }]));
  for await (const _ of stream) { /* drain */ }

  const reserveCall = exec.calls.find((c) => c.args[2] === "reserve");
  const meta = JSON.parse(reserveCall.args[reserveCall.args.indexOf("--meta") + 1]);
  assert.ok(meta.breakdown, "meta 必须带估算明细");
  assert.ok("totalChars" in meta.breakdown);
  assert.equal(typeof meta.est_input, "number");
});

// ── 5c. 缓存命中的 token 必须计入（2026-12-12 实测发现的漏记） ──

test("缓存命中的 token 计入结算（--cache-tokens）", async () => {
  // ⚠️ DSH 的 TokenUsage 里 inputTokens/cacheReadTokens/cacheWriteTokens
  //   是**互斥**的，billed input = 三者之和。
  //   真实 usage：{inputTokens:58, outputTokens:3, totalTokens:10557,
  //              cacheReadTokens:10496} ⇒ 只算 input+output 会少记 ~170 倍。
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 20316 };
    return { ok: true, status: "settled", charged: 10557, released: 9759 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([
      { type: "usage", usage: { inputTokens: 58, outputTokens: 3,
                               totalTokens: 10557, cacheReadTokens: 10496 } },
      { type: "finish", reason: { kind: "stop" } },
    ]));
  for await (const _ of stream) { /* drain */ }

  const settleCall = exec.calls.find((c) => c.args[2] === "settle");
  assert.ok(settleCall.args.includes("--cache-tokens"),
    "缓存命中的 token 必须传给账本");
  assert.equal(settleCall.args[settleCall.args.indexOf("--cache-tokens") + 1], "10496");
});

test("全缓存命中的调用**不算** usage 缺失", async () => {
  // inputTokens/outputTokens 都是 0，但 cacheReadTokens 很大 ⇒ 真实消耗，
  // 不能当成"usage 缺失按预留上界计"。
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 20316 };
    return { ok: true, status: "settled", charged: 10496 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([
      { type: "usage", usage: { inputTokens: 0, outputTokens: 0,
                               totalTokens: 10496, cacheReadTokens: 10496 } },
      { type: "finish", reason: { kind: "stop" } },
    ]));
  for await (const _ of stream) { /* drain */ }

  const settleCall = exec.calls.find((c) => c.args[2] === "settle");
  assert.ok(!settleCall.args.includes("--usage-missing"),
    "有缓存命中就不该按 usage 缺失处理");
  assert.ok(settleCall.args.includes("--cache-tokens"));
});

test("预留 meta 记 owner_pid/owner_host（供回收陈旧 held）", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "r1", reserved: 100 };
    return { ok: true, status: "settled", charged: 10 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(options(), () =>
    chunkStream([{ type: "usage", usage: { inputTokens: 10, outputTokens: 1 } }]));
  for await (const _ of stream) { /* drain */ }

  const reserveCall = exec.calls.find((c) => c.args[2] === "reserve");
  const meta = JSON.parse(reserveCall.args[reserveCall.args.indexOf("--meta") + 1]);
  assert.equal(typeof meta.owner_pid, "number", "必须记持有者 pid");
  assert.ok(meta.owner_host, "必须记持有者主机");
});

// ── 6. session/title 也要计入 ────────────────────────────────────

test("session-title 调用同样预留并结算", async () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec((args) => {
    if (args[2] === "reserve") return { ok: true, reservation_id: "rt", reserved: 4300 };
    return { ok: true, status: "settled", charged: 318, released: 3982 };
  });
  installBudgetGate(ctx, {}, { execFile: exec });

  const stream = listener()(
    options({ purpose: "session-title", maxTokens: 4096,
              messages: [{ role: "user", content: [{ type: "text", text: "title me" }] }] }),
    () => chunkStream([
      { type: "usage", usage: { inputTokens: 306, outputTokens: 12, totalTokens: 318 } },
      { type: "finish", reason: { kind: "stop" } },
    ]));
  for await (const _ of stream) { /* drain */ }

  const reserveCall = exec.calls.find((c) => c.args[2] === "reserve");
  const meta = JSON.parse(reserveCall.args[reserveCall.args.indexOf("--meta") + 1]);
  assert.equal(meta.purpose, "session-title", "purpose 必须记进账本");
  assert.ok(exec.calls.find((c) => c.args[2] === "settle"), "title 调用也要结算");
});

// ── 7. 账本日 ────────────────────────────────────────────────────

test("账本日用本地日历日（+8 区偏移），不是 UTC 日期", () => {
  const { ctx, listener } = fakeCtx();
  const exec = fakeExec(() => ({ ok: true, reservation_id: "r1", reserved: 1 }));
  installBudgetGate(ctx, {}, { execFile: exec, now: () => Date.parse("2026-12-11T17:00:00Z") });

  const stream = listener()(options(), () => chunkStream([{ type: "usage", usage: { inputTokens: 1, outputTokens: 1 } }]));
  const p = (async () => { for await (const _ of stream) { /* drain */ } })();
  return p.then(() => {
    const reserveCall = exec.calls.find((c) => c.args[2] === "reserve");
    const day = reserveCall.args[reserveCall.args.indexOf("--day") + 1];
    // 2026-12-11T17:00Z + 8h = 2026-12-12 01:00（本地）⇒ 账本日应是 12-12
    assert.equal(day, "2026-12-12", `账本日应为本地日期，实际 ${day}`);
  });
});

await runAll();
