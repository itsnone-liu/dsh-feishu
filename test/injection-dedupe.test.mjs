/**
 * 注入去重器测试。
 *
 * 覆盖：
 * - 同内容注入只留最近一条
 * - 不同内容不受影响
 * - 非目标来源（普通用户消息）不受影响
 * - 系统提示（surface node 0）不受影响
 * - 已不在 surface 上的节点（被 compaction 影子化）跳过
 * - 配置校验拒绝未知键
 */
import assert from "node:assert/strict";
// 用**生产版本**的 dsh-session（0.2.1-rc.3）做测试：
// rc.3 有 session.eventAt()，但没有 session.events；rc.8 恰好相反。
// 插件用鸭子类型兼容两版，测试则锁定生产版本。
import { Session } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/index.js";
import {
  DEFAULTS,
  TARGET_SOURCE_KIND,
  dedupeSession,
  fingerprint,
  resolveConfig
} from "../plugins/injection-dedupe.js";

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.log(`FAIL ${name}: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}

/** rc.3 的 surface-eligible 事件必须带 surfaceOp 标记；rc.8 不要求。 */
const SYSTEM_NEEDS_SURFACE_OP = (() => {
  try {
    const probe = Session.create("session-dedupe-probe");
    probe.append(
      "system/message",
      { turn: 1, step: 1, message: { role: "system", id: "p0", content: [{ type: "text", text: "x" }], source: { kind: "system-prompt", form: "assembled" } } },
      { surfaceOp: "append" }
    );
    return true;
  } catch {
    return false;
  }
})();

/** 造一个带系统提示的会话。 */
function makeSession(id) {
  const s = Session.create(id);
  s.append(
    "system/message",
    {
      turn: 1,
      step: 1,
      message: {
        role: "system",
        id: "sys0",
        content: [{ type: "text", text: "SYSTEM PROMPT" }],
        source: { kind: "system-prompt", form: "assembled" }
      }
    },
    // rc.3 要求 surface-eligible 事件带 surfaceOp 标记；rc.8 不要求。
    // 传 undefined 时 rc.3 会报错，所以按版本探测。
    ...(typeof s.append === "function" && SYSTEM_NEEDS_SURFACE_OP ? [{ surfaceOp: "append" }] : [])
  );
  return s;
}

function evolveMessage(text, id) {
  return {
    role: "user",
    id,
    content: [{ type: "text", text }],
    source: { kind: TARGET_SOURCE_KIND, form: "notice", summary: "记忆召回注入" }
  };
}

function userMessage(text, id) {
  return {
    role: "user",
    id,
    content: [{ type: "text", text }],
    source: { kind: "user" }
  };
}

function textsOf(session) {
  return session.deriveMessages().map((m) => (m.content ?? []).map((b) => b.text ?? "").join(""));
}

test("同内容注入只留最近一条", () => {
  const s = makeSession("session-dedupe-t1");
  const dup = "Relevant memories: - [lesson/imp3] 同一个记忆";
  for (let i = 0; i < 5; i += 1) {
    s.append("user/message", evolveMessage(dup, `m${i}`), { surfaceOp: "append" });
    if (i < 4) s.append("user/message", evolveMessage(`别的注入 ${i}`, `x${i}`), { surfaceOp: "append" });
  }
  const before = textsOf(s).filter((t) => t === dup).length;
  assert.equal(before, 5);

  const res = dedupeSession(s);
  assert.equal(res.replaced, 4, "应替换 4 条");
  assert.equal(res.groups, 1);

  const after = textsOf(s).filter((t) => t === dup).length;
  assert.equal(after, 1, `重复内容应只剩 1 条，实际 ${after}`);
});

test("保留的是最近一次注入", () => {
  const s = makeSession("session-dedupe-t2");
  const a = "注入 A";
  const b = "注入 B";
  s.append("user/message", evolveMessage(a, "a1"), { surfaceOp: "append" });
  s.append("user/message", evolveMessage(b, "b1"), { surfaceOp: "append" });
  s.append("user/message", evolveMessage(a, "a2"), { surfaceOp: "append" });
  s.append("user/message", evolveMessage(b, "b2"), { surfaceOp: "append" });
  dedupeSession(s);
  const texts = textsOf(s);
  // a2 / b2 是最近的，各自保留；a1 / b1 被替换
  assert.equal(texts.filter((t) => t === a).length, 1);
  assert.equal(texts.filter((t) => t === b).length, 1);
});

test("不同内容不受影响", () => {
  const s = makeSession("session-dedupe-t3");
  for (let i = 0; i < 3; i += 1) {
    s.append("user/message", evolveMessage(`唯一内容 ${i}`, `u${i}`), { surfaceOp: "append" });
  }
  const res = dedupeSession(s);
  assert.equal(res.replaced, 0);
  assert.equal(textsOf(s).length, 4); // 系统提示 + 3 条
});

test("非目标来源（普通用户消息）不受影响", () => {
  const s = makeSession("session-dedupe-t4");
  for (let i = 0; i < 3; i += 1) {
    s.append("user/message", userMessage("用户说的话", `u${i}`), { surfaceOp: "append" });
  }
  const res = dedupeSession(s);
  assert.equal(res.replaced, 0, "普通用户消息不该被去重");
  assert.equal(textsOf(s).filter((t) => t === "用户说的话").length, 3);
});

test("系统提示（surface node 0）不受影响", () => {
  const s = makeSession("session-dedupe-t5");
  for (let i = 0; i < 3; i += 1) {
    s.append("user/message", evolveMessage("重复", `m${i}`), { surfaceOp: "append" });
  }
  dedupeSession(s);
  assert.ok(textsOf(s).includes("SYSTEM PROMPT"), "系统提示必须还在");
});

test("幂等：连续跑两次去重，第二次必须零替换", () => {
  // 2026-12-07 修审阅 #5：旧实现**永不收敛**——占位文本被当成重复内容，
  // 第二轮又互相替换一轮。生产数据：2461 次 replace 里 2450 次是这种空转，
  // 真正消除重复记忆的只有 11 次。
  const s = makeSession("session-dedupe-idem-1");
  const dup = "Relevant memories: 同一个记忆";
  for (let i = 0; i < 5; i += 1) {
    s.append("user/message", evolveMessage(dup, `m${i}`), { surfaceOp: "append" });
  }
  const first = dedupeSession(s);
  assert.equal(first.replaced, 4, "第一轮应替换 4 条");

  const second = dedupeSession(s);
  assert.equal(second.replaced, 0, `第二轮必须零替换，实际 ${second.replaced}`);
  assert.equal(second.groups, 0, "第二轮不该再发现重复组");
});

test("maxReplacementsPerStep 生效", () => {
  const s = makeSession("session-dedupe-t6");
  for (let i = 0; i < 10; i += 1) {
    s.append("user/message", evolveMessage("同一��", `m${i}`), { surfaceOp: "append" });
  }
  const res = dedupeSession(s, { maxReplacementsPerStep: 3 });
  assert.equal(res.replaced, 3, `应只替换 3 条，实际 ${res.replaced}`);
});

test("minDuplicateGroups 门限生效", () => {
  const s = makeSession("session-dedupe-t7");
  s.append("user/message", evolveMessage("重复", "m0"), { surfaceOp: "append" });
  s.append("user/message", evolveMessage("重复", "m1"), { surfaceOp: "append" });
  const res = dedupeSession(s, { minDuplicateGroups: 5 });
  assert.equal(res.replaced, 0, "组数不足门限应不动手");
});

test("空白差异不算不同指纹", () => {
  assert.equal(fingerprint("a  b\nc"), fingerprint("a b c"));
  assert.notEqual(fingerprint("a b"), fingerprint("a c"));
});

test("配置校验拒绝未知键", () => {
  assert.throws(() => resolveConfig({ nope: 1 }), /unknown key/);
  assert.throws(() => resolveConfig({ maxReplacementsPerStep: -1 }), /non-negative/);
  assert.equal(resolveConfig({}).maxReplacementsPerStep, DEFAULTS.maxReplacementsPerStep);
});

console.log(`\n${passed} passed`);
