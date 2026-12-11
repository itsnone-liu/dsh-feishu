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
  const est = estimateInputTokens({
    messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(400) }] }],
    system: "y".repeat(200),
    tools: [{ name: "t", description: "z".repeat(200) }],
  }, 3);
  // (400 + 200 + 约 220) / 3 ≈ 273
  assert.ok(est > 250 && est < 320, `估算值 ${est} 不在预期区间`);
});

test("估算输入 token：空消息不崩", () => {
  assert.equal(estimateInputTokens({}, 3), 0);
  assert.equal(estimateInputTokens({ messages: [] }, 3), 0);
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
