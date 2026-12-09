/**
 * A1 召回注入器测试。
 *
 * 覆盖纯逻辑 + **真 Session 的 surface replace 行为**（用生产的
 * dsh-session 0.2.1-rc.3，和 injection-dedupe 测试同一个锁定版本）：
 *
 * - 只取最后一条 user 消息当 query（不取整个历史——否则会泄漏未来）
 * - 只认自己注入的节点（source.kind 精确匹配）
 * - 这一轮没再被选中的旧注入 ⇒ 判为过期
 * - surface replace 真的把旧注入从模型可见的 surface 上移除
 * - 配置校验拒绝未知键
 */
import assert from "node:assert/strict";
import { Session } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/index.js";
import {
  DEFAULTS,
  A1_SOURCE_KIND,
  resolveConfig,
  currentUserText,
  ownInjections,
  staleInjections,
  injectedFingerprints,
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

/** 造一个会话：系统提示 + 若干用户消息 + 若干本插件注入。 */
function makeSession(id, { userMessages = [], injections = [] } = {}) {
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
        turn: 1,
        step: 100 + i,
        message: {
          role: "user",
          id: `a${i}`,
          content: [{ type: "text", text }],
          source: { kind: A1_SOURCE_KIND, form: "notice" },
        },
      },
      { surfaceOp: "append" },
    );
  }
  return s;
}

// ── query 抽取 ───────────────────────────────────────────────────────────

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

// ── 自己的注入识别 ───────────────────────────────────────────────────────

test("只认 source.kind 精确匹配的注入", () => {
  const s = makeSession("o1", {
    userMessages: ["问题"],
    injections: ["## 相关记忆\n- [env_fact] A"],
  });
  const own = ownInjections(s);
  assert.equal(own.length, 1);
  assert.match(own[0].text, /相关记忆/);
});

test("普通用户消息不算自己的注入", () => {
  const s = makeSession("o2", { userMessages: ["普通用户消息"] });
  assert.equal(ownInjections(s).length, 0);
});

// ── 过期判定 ─────────────────────────────────────────────────────────────

test("这一轮没再被选中的注入判为过期", () => {
  const s = makeSession("s1", {
    userMessages: ["问题"],
    injections: ["## 相关记忆\n- [env_fact] 保留的\n- [lesson] 过期的"],
  });
  const own = ownInjections(s);
  const current = new Set(["保留的"]);
  const stale = staleInjections(own, current);
  assert.equal(stale.length, 1);
  assert.match(stale[0].text, /过期的/);
});

test("还在被选中的注入不算过期", () => {
  const s = makeSession("s2", {
    userMessages: ["问题"],
    injections: ["## 相关记忆\n- [env_fact] 还在用"],
  });
  const own = ownInjections(s);
  const stale = staleInjections(own, new Set(["还在用"]));
  assert.equal(stale.length, 0);
});

test("指纹解析：从注入文本里取出逐条记忆", () => {
  const text = "## 相关记忆\n- [env_fact] 第一条\n- [lesson] 第二条";
  const fps = injectedFingerprints(text);
  assert.equal(fps.size, 2);
  assert.ok(fps.has("第一条"));
  assert.ok(fps.has("第二条"));
});

test("指纹忽略空白差异", () => {
  const fps = injectedFingerprints("## 相关记忆\n- [env_fact]  有   空格  ");
  assert.ok(fps.has("有 空格"));
});

// ── surface replace 的真实行为 ───────────────────────────────────────────

test("surface replace 真的把旧注入从模型可见的 surface 上移除", () => {
  const s = makeSession("r1", {
    userMessages: ["问题"],
    injections: ["## 相关记忆\n- [env_fact] 该被替换掉的一条"],
  });
  const before = s.surface.nodes.length;
  const own = ownInjections(s);
  assert.equal(own.length, 1);
  const item = own[0];
  s.append(
    "user/message",
    {
      turn: 1,
      step: 200,
      message: {
        role: "user",
        id: "repl",
        content: [{ type: "text", text: "(本条记忆已被本轮召回取代)" }],
        source: { kind: A1_SOURCE_KIND, form: "notice" },
      },
    },
    {
      surfaceOp: { op: "replace", startSeq: item.seq, endSeq: item.seq },
      sourceEventSeqs: [item.seq],
    },
  );
  // 替换后旧内容不应再出现在 surface 的可见文本里
  const visible = JSON.stringify(s.surface.nodes);
  assert.ok(!visible.includes("该被替换掉的一条"), "旧注入仍留在 surface 上");
  assert.ok(s.surface.nodes.length <= before, "replace 不应增加节点数");
});

// ── 配置校验 ─────────────────────────────────────────────────────────────

test("配置校验拒绝未知键", () => {
  assert.throws(() => resolveConfig({ bogus: 1 }), /unknown key/);
});

test("配置默认值正确", () => {
  const c = resolveConfig({});
  assert.equal(c.enabled, true);
  assert.equal(c.usePlan, true);
  assert.equal(DEFAULTS.cliPath.includes("dsh-learning"), true);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
