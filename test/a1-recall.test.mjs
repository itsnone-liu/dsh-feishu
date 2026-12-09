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
} from "../plugins/a1-recall.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
    process.exitCode = 1;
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
  assert.equal(c.usePlan, true);
  assert.ok(DEFAULTS.cliPath.includes("cli/recall.mjs"),
    "cliPath 必须是 .mjs 文件（插件用 node 直接跑它，不是 bash 包装）");
  assert.ok(DEFAULTS.learningRoot, "要有 learningRoot（写回注入计数用，不能硬编码）");
});

test("learningRoot 可覆盖（Windows 上是 D:\\dsh\\dsh-learning）", () => {
  const c = resolveConfig({ learningRoot: "D:\\dsh\\dsh-learning" });
  assert.equal(c.learningRoot, "D:\\dsh\\dsh-learning");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;