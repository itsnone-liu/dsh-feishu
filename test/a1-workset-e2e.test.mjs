/**
 * 端到端：a1-recall 驱动工作集退出（真实 session）。
 *
 * ## 为什么还需要这个
 *
 * 前面两个测试各自验证一块：
 *   - `a1-workset.test.mjs`        —— 判据与分组（mock 形状）
 *   - `a1-workset-real.test.mjs`   —— replace 在真实 session 上真的能用
 *
 * 但**没人验证这两块接在一起是对的**：
 *   a1-recall 召回 → 判据 → 退旧 → 注入新，这个顺序在真实 session 上
 *   能不能跑通、结果对不对。
 *
 * 这个文件就是那个验证。
 */
import assert from "node:assert/strict";
import { Session } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/index.js";
import { createUserMessage } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-llm/lib/index.js";
import { composeInjection, A1_SOURCE_KIND } from "../plugins/a1-recall.js";
import { collectInjectionGroups, exitStaleWorkset, RETIRED_TEXT } from "../plugins/a1-workset.js";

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
      console.log(`FAIL ${name}: ${error?.message ?? error}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

function textOf(message) {
  return (message?.content ?? []).map((c) => c.text ?? "").join("");
}

/** 简单缓存（与插件里的 GroupStore 同形状）。 */
function cacheOf() {
  const m = new Map();
  return {
    get: (k) => m.get(k),
    set: (k, v) => { m.set(k, v); return this; },
  };
}

/** 假召回：按 query 返回指定的认知 id。 */
function fakeRecall(plan) {
  const calls = [];
  const fn = async (query) => {
    calls.push(query);
    const ids = plan[query] ?? [];
    return {
      picked: ids.map((id) => ({ id, kind: "env_fact", content: `内容 ${id}` })),
      chars: ids.length * 20,
      tiers: { cold: ids.length },
    };
  };
  fn.calls = calls;
  return fn;
}

/** 真实形状的会话（system 用 data.message，user 用 data 本体）。 */
function makeSession(id) {
  const s = Session.create(id);
  s.append(
    "system/message",
    { message: { role: "system", id: "sys0", content: [{ type: "text", text: "SYS" }], source: { kind: "system-prompt", form: "assembled" } } },
    { surfaceOp: "append" },
  );
  return s;
}

/** 模拟一次"注入落盘"（decision.messages 会 append 成持久的 user/message）。 */
function persistInjection(session, message) {
  session.append("user/message", message, { surfaceOp: "append" });
}

/**
 * 模拟插件里的接线（a1-recall.js 的 #buildInjection）。
 *
 * ⚠️ 必须显式传 —— `composeInjection` 的 `onTaskBoundary` 默认是 null
 * （不传就不退出）。这正是插件里的实际行为，所以测试要照抄。
 */
function boundaryFor(session) {
  return (args) => exitStaleWorkset(args.session, { currentIds: args.currentIds });
}

test("端到端：换任务 ⇒ 旧记忆退出，新记忆顶上", async () => {
  const s = makeSession("e2e-1");
  const cache = cacheOf();
  const recallFn = fakeRecall({
    "任务A": ["cog_A1", "cog_A2"],
    "任务B": ["cog_B1"],
  });

  // 第一轮：任务A
  const msgA = await composeInjection({
    session: s, cache, recallFn,
    claimedMessages: [{ role: "user", id: "u1", content: [{ type: "text", text: "任务A" }] }],
    onTaskBoundary: boundaryFor(s),
  });
  assert.ok(msgA, "第一轮要注入");
  persistInjection(s, msgA);

  const groupsAfterA = collectInjectionGroups(s);
  assert.equal(groupsAfterA.length, 1);
  assert.deepEqual([...groupsAfterA[0].ids].sort(), ["cog_A1", "cog_A2"]);

  // 第二轮：任务B（无交集 ⇒ 旧的该退）
  const msgB = await composeInjection({
    session: s, cache, recallFn,
    claimedMessages: [{ role: "user", id: "u2", content: [{ type: "text", text: "任务B" }] }],
    onTaskBoundary: boundaryFor(s),
  });
  assert.ok(msgB, "第二轮要注入");
  persistInjection(s, msgB);

  // 旧的那批已经退成占位
  const groups = collectInjectionGroups(s);
  const ids = groups.flatMap((g) => [...g.ids]);
  assert.ok(!ids.includes("cog_A1"), "任务A的记忆应退出");
  assert.ok(!ids.includes("cog_A2"), "任务A的记忆应退出");

  // 模型看到的：任务A 的正文没了，任务B 的在
  const joined = s.deriveMessages().map((m) => textOf(m)).join("\n");
  assert.ok(!joined.includes("内容 cog_A1"), "旧正文不该再出现");
  assert.ok(joined.includes("内容 cog_B1"), "新正文必须在");
  assert.ok(joined.includes(RETIRED_TEXT), "占位标记应保留");
});

test("端到端：追问（id 有交集）⇒ 旧记忆保留", async () => {
  const s = makeSession("e2e-2");
  const cache = cacheOf();
  const recallFn = fakeRecall({
    "问题一": ["cog_X", "cog_Y"],
    "问题二": ["cog_Y", "cog_Z"],
  });

  const m1 = await composeInjection({
    session: s, cache, recallFn,
    claimedMessages: [{ role: "user", id: "u1", content: [{ type: "text", text: "问题一" }] }],
    onTaskBoundary: boundaryFor(s),
  });
  persistInjection(s, m1);

  // 追问：cog_Y 重叠 ⇒ 不退
  const m2 = await composeInjection({
    session: s, cache, recallFn,
    claimedMessages: [{ role: "user", id: "u2", content: [{ type: "text", text: "问题二" }] }],
    onTaskBoundary: boundaryFor(s),
  });
  persistInjection(s, m2);

  const joined = s.deriveMessages().map((m) => textOf(m)).join("\n");
  assert.ok(joined.includes("内容 cog_X"), "追问不该把共享的记忆退掉");
  assert.ok(joined.includes("内容 cog_Y"));
  assert.ok(joined.includes("内容 cog_Z"), "新召回的也要在");
});

test("端到端：新召回为空 ⇒ 旧记忆保留（不两头落空）", async () => {
  const s = makeSession("e2e-3");
  const cache = cacheOf();
  const recallFn = fakeRecall({ "有结果": ["cog_A"] });

  const m1 = await composeInjection({
    session: s, cache, recallFn,
    claimedMessages: [{ role: "user", id: "u1", content: [{ type: "text", text: "有结果" }] }],
    onTaskBoundary: boundaryFor(s),
  });
  persistInjection(s, m1);

  // 第二次召回返回空
  const emptyRecall = async () => ({ picked: [], chars: 0, tiers: {} });
  const m2 = await composeInjection({
    session: s, cache, recallFn: emptyRecall,
    claimedMessages: [{ role: "user", id: "u2", content: [{ type: "text", text: "没结果" }] }],
    onTaskBoundary: boundaryFor(s),
  });
  assert.equal(m2, null, "空召回不注入");

  const joined = s.deriveMessages().map((m) => textOf(m)).join("\n");
  assert.ok(joined.includes("内容 cog_A"),
    "新召回为空时旧记忆必须保留（否则两头落空）");
});

runAll();
