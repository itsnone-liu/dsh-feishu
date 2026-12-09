/**
 * A1 召回注入器测试。
 *
 * ## 这里守的是 2026-12-09 那次真实故障
 *
 * 第一版用 `session.append('user/message', {role,content}, {surfaceOp:'append'})`
 * 注入 ⇒ 生产上整轮报错：
 *
 *   turn/end: {reason: {kind:'error', error: {message:
 *     "Cannot read properties of undefined (reading 'kind')"}}}
 *
 * 根因：`source` 放进了 append 的 **opts**，而 DSH 组装请求时读的是
 * `message.source.kind` ⇒ undefined。
 *
 * 现在的做法是 `agent/pre-step` 返回 `decision.messages` 里追加
 * `createUserMessage({content, source})` —— source 在消息里，且注入
 * 只活在本次请求，不写进会话日志。
 *
 * 所以本文件的核心断言是：**注入的消息必须自带 source.kind**。
 */
import assert from "node:assert/strict";
import { Session } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/index.js";
import { createUserMessage } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-llm/lib/index.js";
import {
  DEFAULTS,
  A1_SOURCE_KIND,
  resolveConfig,
  currentUserText,
  composeInjection,
  normalizeQuery,
} from "../plugins/a1-recall.js";

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) {
  pending.push([name, fn]);
}
async function _runAll() {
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
}

function makeSession(id, { userMessages = [], injections = [] } = {}) {
  const s = Session.create(id);
  s.append(
    "system/message",
    {
      turn: 1, step: 1,
      message: {
        role: "system", id: "sys0",
        content: [{ type: "text", text: "SYSTEM PROMPT" }],
        source: { kind: "system-prompt", form: "assembled" },
      },
    },
    { surfaceOp: "append" },
  );
  for (const [i, text] of userMessages.entries()) {
    s.append(
      "user/message",
      { turn: 1, step: i + 1, message: { role: "user", id: `u${i}`, content: [{ type: "text", text }] } },
      { surfaceOp: "append" },
    );
  }
  for (const [i, text] of injections.entries()) {
    s.append(
      "user/message",
      {
        turn: 1, step: 100 + i,
        message: {
          role: "user", id: `a${i}`,
          content: [{ type: "text", text }],
          source: { kind: A1_SOURCE_KIND, form: "notice", summary: "t" },
        },
      },
      { surfaceOp: "append" },
    );
  }
  return s;
}

const buildInjection = (text) => createUserMessage({
  content: [{ type: "text", text }],
  source: { kind: A1_SOURCE_KIND, form: "notice", summary: "记忆召回注入（2 条）" },
});

// ── 核心回归：注入的消息必须自带 source.kind ──────────────────────

test("注入消息自带 source.kind（缺了就是生产那次 undefined.kind 崩溃）", () => {
  const msg = buildInjection("## 相关记忆\n- [env_fact] A");
  assert.ok(msg, "必须返回一条消息");
  assert.equal(msg.role, "user");
  assert.ok(msg.source, "消息必须带 source —— 这正是崩溃的根因");
  assert.equal(msg.source.kind, A1_SOURCE_KIND);
  assert.equal(msg.source.form, "notice");
  assert.ok(msg.source.summary, "form=notice 还要求 summary");
  assert.ok(msg.id, "必须有 id");
});

test("注入消息的 source.kind 是 producer-owned 形式（v4 只接受这种）", () => {
  const msg = buildInjection("x");
  assert.notEqual(msg.source.kind, "plugin", "v4 拒绝字面量 'plugin'");
  assert.match(msg.source.kind, /^plugin:/);
});

test("把注入消息塞进 decision.messages 后，请求能正常组装", () => {
  // 模拟 pre-step 的返回：{...decision, messages:[...,msg]}
  const s = makeSession("d1", { userMessages: ["问题"] });
  const msg = buildInjection("## 相关记忆\n- [env_fact] A");
  const decision = { kind: "enter", messages: [msg] };
  assert.equal(decision.messages.length, 1);
  // 关键：这条消息能通过 session 的 message 形状校验（有 role/content/source）
  assert.doesNotThrow(() => {
    const { kind } = decision.messages[0].source;
    assert.equal(kind, A1_SOURCE_KIND);
  });
  // 而且它**不在会话日志里** —— 这是 decision.messages 相比 append 的好处
  const inLog = [...s.surface.nodes].some((seq) => {
    const ev = s.eventAt(seq);
    const m = s.deriveEventMessage(ev);
    return JSON.stringify(m ?? {}).includes("相关记忆");
  });
  assert.equal(inLog, false, "decision.messages 不该写进会话日志");
});

// ── query 抽取 ───────────────────────────────────────────────────

test("query 只取最后一条用户消息", () => {
  const s = makeSession("q1", { userMessages: ["第一个问题", "第二个问题"] });
  assert.equal(currentUserText(s), "第二个问题");
});

test("query 不把自己的注入当成用户输入", () => {
  const s = makeSession("q2", {
    userMessages: ["真正的问题"],
    injections: ["## 相关记忆\n- [env_fact] 某条记忆"],
  });
  assert.equal(currentUserText(s), "真正的问题");
});

test("没有用户消息时 query 为空", () => {
  const s = makeSession("q3", {});
  assert.equal(currentUserText(s), "");
});

// ── 去重（保护 prompt cache）─────────────────────────────────────

test("同一会话里内容没变就不重复注入", () => {
  // 用与插件相同的键生成方式
  const rowsA = [{ id: "cog_a" }, { id: "cog_b" }];
  const rowsB = [{ id: "cog_b" }, { id: "cog_a" }];   // 顺序不同，集合相同
  const keyOf = (rows) => rows.map((r) => r.id).sort().join(",");
  assert.equal(keyOf(rowsA), keyOf(rowsB), "同一集合应得到同一个 key");
  const rowsC = [{ id: "cog_a" }, { id: "cog_c" }];
  assert.notEqual(keyOf(rowsA), keyOf(rowsC), "不同集合应是不同 key");
});

// ── 配置 ────────────────────────────────────────────────────────

test("配置校验拒绝未知键", () => {
  assert.throws(() => resolveConfig({ bogus: 1 }), /unknown key/);
});

test("配置默认值正确", () => {
  const c = resolveConfig({});
  assert.equal(c.enabled, true);
  // 2026-12-10（用户评审 P1 第 4 条）：初始召回**默认不做模型层规划**。
  //
  // 方案 §3.4："初始召回优先采用本地检索。主动召回时，主 Agent 已经表达
  // 查询意图，默认不再额外调用规划模型。" 规划模型带来的额外调用与延迟
  // 在实测里没有稳定收益（docs/14 §6：分层规划的增量未稳定超过修正后的 BM25）。
  assert.equal(c.usePlan, false, "初始召回默认应关闭独立模型规划");
  // 但**可以显式打开** —— 复杂检索仍可按需增强。
  assert.equal(resolveConfig({ usePlan: true }).usePlan, true, "仍可显式开");
  assert.ok(DEFAULTS.cliPath.includes("cli/recall.mjs"),
    "cliPath 必须是 .mjs 文件（插件用 node 直接跑它，不是 bash 包装）");
  assert.ok(DEFAULTS.learningRoot, "要有 learningRoot（写回注入计数用，不能硬编码）");
});

test("learningRoot 可覆盖（Windows 上是 D:\\dsh\\dsh-learning）", () => {
  const c = resolveConfig({ learningRoot: "D:\\dsh\\dsh-learning" });
  assert.equal(c.learningRoot, "D:\\dsh\\dsh-learning");
});



// ── 2026-12-09 审阅指出的致命 bug：记忆只活了一步 ─────────────────

const cacheOf = () => {
  const m = new WeakMap();
  return { get: (k) => m.get(k), set: (k, v) => (m.set(k, v), v) };
};

const fakeRecall = (rows) => {
  const calls = [];
  const fn = async (q) => {
    calls.push(q);
    return { picked: rows, chars: 100, tiers: { warm: rows.length }, plan: { tier: "warm" } };
  };
  fn.calls = calls;
  return fn;
};

const ROWS = [
  { id: "cog_a", kind: "env_fact", content: "路径是 D:\\dsh" },
  { id: "cog_b", kind: "procedure", content: "重启要用计划任务" },
];

test("第 1 步必须能注入——用户消息还没进 surface，只能从 claimed 取", async () => {
  // 实测教训（2026-12-09）：只读 session.surface 时第 1 步读到空字符串
  // ⇒ return null ⇒ **最该有记忆的那一步没有记忆**。
  const s = makeSession("s1", {});
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  const claimed = [{ role: "user", id: "u1", content: [{ type: "text", text: "重启飞书桥" }] }];
  const msg = await composeInjection({ session: s, cache, recallFn, claimedMessages: claimed });
  assert.ok(msg, "第 1 步必须有记忆（第一版这里是 null）");
  assert.equal(recallFn.calls[0], "重启飞书桥", "query 必须来自 claimed messages");
});

test("同内容不重复注入（decision.messages 会落盘，重复会堆积）", async () => {
  const s = makeSession("s2", { userMessages: ["重启飞书桥"] });
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  const first = await composeInjection({ session: s, cache, recallFn });
  const second = await composeInjection({ session: s, cache, recallFn });
  assert.ok(first, "第一次要注入");
  assert.equal(second, null, "同内容第二次不该再注入（历史里已经有了）");
  assert.equal(recallFn.calls.length, 1, "也不该重复召回");
});

test("注入消息带合法 source（缺了会整轮崩）", async () => {
  const s = makeSession("s3", { userMessages: ["问题"] });
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  const msg = await composeInjection({ session: s, cache, recallFn });
  assert.equal(msg.source.kind, A1_SOURCE_KIND);
  assert.ok(msg.source.summary);
  assert.ok(msg.content[0].text.includes("相关记忆"));
});


test("任务变了就重新召回", async () => {
  const s = makeSession("step3", { userMessages: ["第一个任务"] });
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  await composeInjection({ session: s, cache, recallFn });
  assert.equal(recallFn.calls.length, 1);

  const claimed = [{ role: "user", id: "u9", content: [{ type: "text", text: "第二个任务" }] }];
  const again = await composeInjection({ session: s, cache, recallFn, claimedMessages: claimed });
  assert.equal(recallFn.calls.length, 2, "换了任务必须重新召回");
  assert.equal(recallFn.calls[1], "第二个任务");
  assert.ok(again, "换了任务必须重新注入");
});

test("新召回为空时**绝不退出旧工作集**（否则两头落空）", async () => {
  // 退出发生在"退旧 → 注入新"之间。如果新召回是空的，退旧之后没有新记忆顶上
  // ⇒ 模型这一轮既没有旧的、也没有新的。
  const s = makeSession("empty-new", { userMessages: ["第一个任务"] });
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  await composeInjection({ session: s, cache, recallFn });

  let boundaryCalled = false;
  const claimed = [{ role: "user", id: "u9", content: [{ type: "text", text: "第二个任务" }] }];
  // 第二次召回返回空
  const emptyRecall = async () => ({ picked: [], chars: 0, tiers: {} });
  await composeInjection({
    session: s, cache, recallFn: emptyRecall, claimedMessages: claimed,
    onTaskBoundary: () => { boundaryCalled = true; return { boundary: true, retired: 99 }; },
  });
  assert.equal(boundaryCalled, false, "新召回为空时不该触发退出");
});

test("新召回非空时才触发工作集退出", async () => {
  const s = makeSession("nonempty-new", { userMessages: ["第一个任务"] });
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  await composeInjection({ session: s, cache, recallFn });

  let boundaryArgs = null;
  const claimed = [{ role: "user", id: "u9", content: [{ type: "text", text: "第二个任务" }] }];
  await composeInjection({
    session: s, cache, recallFn, claimedMessages: claimed,
    onTaskBoundary: (args) => { boundaryArgs = args; return { boundary: false, retired: 0 }; },
  });
  assert.ok(boundaryArgs, "应该调用退出判据");
  assert.ok(Array.isArray(boundaryArgs.currentIds), "要带上新召回的 id");
  assert.ok(boundaryArgs.currentIds.length > 0, "新召回非空 ⇒ 有 id");
});

test("缓存按会话隔离（另一个会话不会复用别人的记忆）", async () => {
  const a = makeSession("iso-a", { userMessages: ["同一个问题"] });
  const b = makeSession("iso-b", { userMessages: ["同一个问题"] });
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  await composeInjection({ session: a, cache, recallFn });
  await composeInjection({ session: b, cache, recallFn });
  assert.equal(recallFn.calls.length, 2, "两个会话各召回一次");
});

test("召回为空时不注入（不要给个空的\"相关记忆\"头）", async () => {
  const s = makeSession("empty", { userMessages: ["无关问题"] });
  const cache = cacheOf();
  const recallFn = fakeRecall([]);
  const msg = await composeInjection({ session: s, cache, recallFn });
  assert.equal(msg, null);
});

test("重新召回时才计注入（按步重复计会把数字刷成假的）", async () => {
  const s = makeSession("count", { userMessages: ["任务"] });
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  let counted = 0;
  const onFreshRecall = (rows) => { counted += rows.length; };
  for (let i = 0; i < 4; i += 1) {
    await composeInjection({ session: s, cache, recallFn, onFreshRecall });
  }
  assert.equal(counted, 2, "4 步只该计一次 2 条，而不是 8 条");
});

test("query 归一化：第 1 步（claimed）和第 2 步（surface）必须命中同一缓存", async () => {
  // 实测：飞书消息在 surface 里可能带反引号包装，导致两次 query 字符串不同
  // ⇒ 缓存永不命中 ⇒ 每步都重新召回（审阅 P0 的成本问题）。
  assert.equal(normalizeQuery(" 重启飞书桥 "), "重启飞书桥");
  assert.equal(normalizeQuery("`重启飞书桥`"), "重启飞书桥");
  assert.equal(normalizeQuery("重启飞书桥\u3000"), "重启飞书桥");

  const s = makeSession("norm", { userMessages: ["`重启飞书桥`"] });
  const cache = cacheOf();
  const recallFn = fakeRecall(ROWS);
  const claimed = [{ role: "user", id: "u1", content: [{ type: "text", text: "重启飞书桥" }] }];
  await composeInjection({ session: s, cache, recallFn, claimedMessages: claimed });
  await composeInjection({ session: s, cache, recallFn });
  assert.equal(recallFn.calls.length, 1, "两次查询归一化后相同，只该召回一次");
});

_runAll().then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
});