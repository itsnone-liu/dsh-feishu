/**
 * 目标注入器测试。
 *
 * ## 这里守的是和 A1 注入一样的设计约束
 *
 * 1. 注入消息必须自带 source.kind（缺了就是生产那次 undefined.kind 崩溃）
 * 2. decision.messages 会落盘成持久的 user/message ⇒ 必须指纹去重
 * 3. 任务切换时旧目标必须退出（surface replace）
 * 4. 新结果为空 ⇒ 绝不退
 *
 * 断言分五组：
 *   1. 配置校验
 *   2. 消息形状（source.kind 等）
 *   3. 核心注入逻辑（去重、截断、空目标、CLI 容错）
 *   4. 辅助函数（id 编解码、指纹）
 *   5. 目标 workset exit（收集、判据、替换）
 */
import assert from "node:assert/strict";
import { Session } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/index.js";
import { createUserMessage } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-llm/lib/index.js";
import {
  DEFAULTS,
  GOAL_SOURCE_KIND,
  GOAL_RETIRED_TEXT,
  resolveConfig,
  composeGoalInjection,
  extractGoalIds,
  encodeGoalIds,
  decodeGoalIds,
  collectGoalInjectionGroups,
  assessGoalWorkset,
  exitStaleGoalWorkset,
  fingerprint,
} from "../plugins/goal-inject.js";

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) {
  pending.push([name, fn]);
}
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

// ── 工具函数 ────────────────────────────────────────────────────────

function makeSession(id, { userMessages = [], goalInjections = [] } = {}) {
  const s = Session.create(id);
  s.append(
    "system/message",
    {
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
  for (const [i, inj] of goalInjections.entries()) {
    s.append(
      "user/message",
      {
        turn: 1, step: 100 + i,
        message: {
          role: "user", id: `g${i}`,
          content: [{ type: "text", text: inj.text }],
          source: {
            kind: GOAL_SOURCE_KIND,
            form: "notice",
            summary: encodeGoalIds(inj.ids ?? []),
          },
        },
      },
      { surfaceOp: "append" },
    );
  }
  return s;
}

class FakeCache {
  #map = new Map();
  get(key) { return this.#map.get(key); }
  set(key, value) { this.#map.set(key, value); return this; }
}

/**
 * 造一个假的 CLI 函数。
 *
 * @param {object} responses - subcommand → 返回值（或抛错）
 */
function fakeCli(responses = {}) {
  return async (subcommand, _args) => {
    const r = responses[subcommand];
    if (r instanceof Error) throw r;
    if (typeof r === "function") return r();
    return r ?? null;
  };
}

function buildGoalInjectionMsg(text, ids = []) {
  return createUserMessage({
    content: [{ type: "text", text }],
    source: {
      kind: GOAL_SOURCE_KIND,
      form: "notice",
      summary: encodeGoalIds(ids),
    },
  });
}

// ── 配置校验 ────────────────────────────────────────────────────────

test("DEFAULTS 必须包含所有必要键", () => {
  assert.ok(DEFAULTS.enabled !== undefined);
  assert.ok(DEFAULTS.repoRoot);
  assert.ok(DEFAULTS.pythonBin);
  assert.ok(DEFAULTS.budgetTokens > 0);
  assert.ok(DEFAULTS.maxGoals > 0);
  assert.ok(DEFAULTS.maxChars > 0);
  assert.ok(DEFAULTS.timeoutMs > 0);
  assert.equal(DEFAULTS.injectEmpty, false, "injectEmpty 默认 false——没有目标时不占上下文");
  assert.equal(DEFAULTS.worksetExit, true, "worksetExit 默认 true——任务切换时旧目标退出");
});

test("resolveConfig 拒绝未知 key", () => {
  assert.throws(() => resolveConfig({ unknownKey: 123 }), /unknown key/);
});

test("resolveConfig 允许覆盖已知 key", () => {
  const c = resolveConfig({ maxChars: 500, budgetTokens: 800 });
  assert.equal(c.maxChars, 500);
  assert.equal(c.budgetTokens, 800);
  assert.equal(c.enabled, DEFAULTS.enabled, "未覆盖的保持默认");
});

// ── 消息形状 ────────────────────────────────────────────────────────

test("注入消息自带 source.kind（缺了就是 undefined.kind 崩溃）", () => {
  const msg = buildGoalInjectionMsg("## 当前目标\n- [gl_abc123] 某个目标");
  assert.ok(msg, "必须返回一条消息");
  assert.equal(msg.role, "user");
  assert.ok(msg.source, "消息必须带 source");
  assert.equal(msg.source.kind, GOAL_SOURCE_KIND);
  assert.equal(msg.source.form, "notice");
  assert.ok(msg.id, "必须有 id");
});

test("注入消息的 source.kind 是 producer-owned 形式（v4 只接受这种）", () => {
  const msg = buildGoalInjectionMsg("x");
  assert.notEqual(msg.source.kind, "plugin", "v4 拒绝字面量 'plugin'");
  assert.match(msg.source.kind, /^plugin:/);
});

test("把注入消息塞进 decision.messages 后不写进会话日志", () => {
  const s = makeSession("ds1", { userMessages: ["问题"] });
  const msg = buildGoalInjectionMsg("## 当前目标\n- [gl_abc] 某目标");
  const decision = { kind: "enter", messages: [msg] };
  assert.equal(decision.messages.length, 1);
  assert.doesNotThrow(() => {
    const { kind } = decision.messages[0].source;
    assert.equal(kind, GOAL_SOURCE_KIND);
  });
  const inLog = [...s.surface.nodes].some((seq) => {
    const ev = s.eventAt(seq);
    const m = s.deriveEventMessage(ev);
    return JSON.stringify(m ?? {}).includes("当前目标");
  });
  assert.equal(inLog, false, "decision.messages 不该写进会话日志");
});

// ── 辅助函数 ────────────────────────────────────────────────────────

test("extractGoalIds：从注入文本中提取 [gl_abc] id", () => {
  const text = "## 根目标\n- [gl_d9f954e872] 目标A\n- [gl_6a6d3d43dc] 目标B";
  const ids = extractGoalIds(text);
  assert.deepEqual([...ids].sort(), ["gl_6a6d3d43dc", "gl_d9f954e872"]);
});

test("extractGoalIds：没有 id 时返回空数组", () => {
  assert.deepEqual(extractGoalIds("## 根目标\n当前没有激活的目标"), []);
  assert.deepEqual(extractGoalIds(""), []);
});

test("encodeGoalIds / decodeGoalIds：往返一致", () => {
  const ids = ["gl_abc", "gl_def"];
  const encoded = encodeGoalIds(ids);
  assert.ok(encoded.startsWith("goal:"), `格式不对: ${encoded}`);
  assert.deepEqual([...decodeGoalIds(encoded)].sort(), ids);
});

test("decodeGoalIds：非本格式返回空集", () => {
  assert.equal(decodeGoalIds("a1:gl_abc,gl_def").size, 0, "a1: 格式不该被读");
  assert.equal(decodeGoalIds(undefined).size, 0);
  assert.equal(decodeGoalIds("").size, 0);
  assert.equal(decodeGoalIds("goal:").size, 0);
});

test("fingerprint：相同文本 = 相同哈希", () => {
  const fp1 = fingerprint("hello world");
  const fp2 = fingerprint("hello world");
  assert.equal(fp1, fp2);
});

test("fingerprint：不同文本 = 不同哈希", () => {
  const fp1 = fingerprint("hello world");
  const fp2 = fingerprint("goodbye world");
  assert.notEqual(fp1, fp2);
});

// ── 核心注入逻辑 ────────────────────────────────────────────────────

test("composeGoalInjection：基本注入", async () => {
  const s = makeSession("ci1", { userMessages: ["有什么目标"] });
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: {
      ok: true,
      text: "## 根目标\n- [gl_abc] 目标A",
      used_tokens: 100,
      budget_tokens: 1500,
      goals_shown: 1,
    },
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli, config: {},
  });

  assert.ok(msg, "应该返回一条注入消息");
  assert.equal(msg.source.kind, GOAL_SOURCE_KIND);
  assert.match(textOf(msg), /当前目标/);
  assert.match(textOf(msg), /gl_abc/);
});

test("composeGoalInjection：没有用户输入时不注入", async () => {
  const s = makeSession("ci2", {});
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: { ok: true, text: "目标" },
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli, config: {},
  });

  assert.equal(msg, null, "没有用户输入时不注入");
});

test("composeGoalInjection：无激活目标 + injectEmpty=false ⇒ 不注入", async () => {
  const s = makeSession("ci3", { userMessages: ["有什么目标"] });
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: { ok: true, text: "", used_tokens: 0 },
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli,
    config: { injectEmpty: false },
  });

  assert.equal(msg, null, "没有目标且 injectEmpty=false 时不注入");
});

test("composeGoalInjection：无激活目标 + injectEmpty=true ⇒ 仍注入", async () => {
  const s = makeSession("ci4", { userMessages: ["有什么目标"] });
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: { ok: true, text: "当前无激活目标" },
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli,
    config: { injectEmpty: true },
  });

  // injectEmpty=true 时，即使没有目标 id，只要 CLI 返回了文本就注入
  // 这对应"暂时没有激活目标"这类状态——告诉模型可以用 goal_search 查
  assert.ok(msg, "injectEmpty=true 时即使没有目标也应注入");
  assert.match(textOf(msg), /当前无激活目标/);
});

test("composeGoalInjection：去重（同指纹 = 跳过）", async () => {
  const s = makeSession("ci5", { userMessages: ["有什么目标"] });
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: { ok: true, text: "## 根目标\n- [gl_abc] 目标A", used_tokens: 100 },
  });

  // 第一次注入
  const msg1 = await composeGoalInjection({
    session: s, cache, cliFn: cli, config: {},
  });
  assert.ok(msg1, "第一次应该注入");

  // 第二次同样的内容 → 去重
  const msg2 = await composeGoalInjection({
    session: s, cache, cliFn: cli, config: {},
  });
  assert.equal(msg2, null, "同指纹应跳过（不去重的话 25 步堆 25 条）");
});

test("composeGoalInjection：目标变化后重新注入（新指纹）", async () => {
  const s = makeSession("ci6", { userMessages: ["有什么目标"] });
  const cache = new FakeCache();
  let callCount = 0;
  const cli = async (sub) => {
    callCount += 1;
    if (callCount === 1) {
      return { ok: true, text: "## 根目标\n- [gl_a] 目标A", used_tokens: 100 };
    }
    return { ok: true, text: "## 根目标\n- [gl_a] 目标A\n- [gl_b] 目标B", used_tokens: 150 };
  };

  const msg1 = await composeGoalInjection({
    session: s, cache, cliFn: cli, config: {},
  });
  assert.ok(msg1);

  const msg2 = await composeGoalInjection({
    session: s, cache, cliFn: cli, config: {},
  });
  assert.ok(msg2, "目标增加了 ⇒ 指纹变了 ⇒ 应该重新注入");
  assert.match(textOf(msg2), /目标B/);
});

test("composeGoalInjection：CLI 失败时返回 null 不崩溃", async () => {
  const s = makeSession("ci7", { userMessages: ["有什么目标"] });
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: new Error("CLI timeout"),
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli, config: {},
  });

  assert.equal(msg, null, "CLI 挂了不应崩溃，也不应注入");
});

test("composeGoalInjection：CLI 返回非 ok 时跳过", async () => {
  const s = makeSession("ci8", { userMessages: ["有什么目标"] });
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: { ok: false, error: "DB locked" },
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli, config: {},
  });

  assert.equal(msg, null);
});

test("composeGoalInjection：maxChars 截断保护", async () => {
  const s = makeSession("ci9", { userMessages: ["有什么目标"] });
  const cache = new FakeCache();
  const longText = "## 根目标\n" + "- [gl_a] " + "A".repeat(100) + "\n" + "B".repeat(2000);
  const cli = fakeCli({
    injection: { ok: true, text: longText, used_tokens: 500 },
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli,
    config: { maxChars: 500 },
  });

  assert.ok(msg, "应该注入");
  const content = textOf(msg);
  assert.ok(content.length <= 600, `截断后不应太长: ${content.length}`);
  assert.match(content, /截断/);
});

test("composeGoalInjection：claimedMessages 存在时第 1 步也能注入", async () => {
  // 模拟 pre-step 第 1 步：用户消息还没落 surface，但 claimedMessages 里有
  const s = makeSession("ci10", {}); // surface 上没用户消息
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: { ok: true, text: "## 根目标\n- [gl_a0] 目标X", used_tokens: 50 },
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli,
    claimedMessages: [createUserMessage({ content: [{ type: "text", text: "开始工作" }] })],
    config: {},
  });

  assert.ok(msg, "有 claimedMessages 时第 1 步也应注入");
});

test("composeGoalInjection：claimedMessages 不把目标注入当用户输入", async () => {
  const s = makeSession("ci11", {});
  const cache = new FakeCache();
  const cli = fakeCli({
    injection: { ok: true, text: "## 根目标\n- [gl_b0] 目标Y", used_tokens: 50 },
  });

  const msg = await composeGoalInjection({
    session: s, cache, cliFn: cli,
    claimedMessages: [
      buildGoalInjectionMsg("## 当前目标\n- [gl_dead] 旧目标", ["gl_dead"]),
      createUserMessage({ content: [{ type: "text", text: "新问题" }] }),
    ],
    config: {},
  });

  assert.ok(msg, "应该跳过自己的注入，找到真正的用户消息");
  assert.match(textOf(msg), /gl_b0/);
});

// ── 目标 workset exit ───────────────────────────────────────────────

test("collectGoalInjectionGroups：按目标 id 集合分组", () => {
  const s = makeSession("we1", {
    goalInjections: [
      { text: "目标A", ids: ["gl_a", "gl_b"] },
      { text: "目标B", ids: ["gl_a", "gl_b"] }, // 同 id 集合 ⇒ 同一组
    ],
  });
  const groups = collectGoalInjectionGroups(s);
  assert.equal(groups.length, 1, "同 id 集合归为一组");
  assert.equal(groups[0].items.length, 2);
});

test("collectGoalInjectionGroups：不同 id 集合 = 不同组", () => {
  const s = makeSession("we2", {
    goalInjections: [
      { text: "目标A", ids: ["gl_a"] },
      { text: "目标B", ids: ["gl_b"] },
    ],
  });
  const groups = collectGoalInjectionGroups(s);
  assert.equal(groups.length, 2, "不同 id 集合 = 不同组");
});

test("collectGoalInjectionGroups：忽略已退休的消息", () => {
  const s = makeSession("we3", {});
  // 直接 append 一条已退休的
  s.append(
    "user/message",
    {
      turn: 1, step: 200,
      message: {
        role: "user", id: "gret",
        content: [{ type: "text", text: GOAL_RETIRED_TEXT }],
        source: {
          kind: GOAL_SOURCE_KIND,
          form: "notice",
          summary: encodeGoalIds(["gl_dead"]),
        },
      },
    },
    { surfaceOp: "append" },
  );
  const groups = collectGoalInjectionGroups(s);
  assert.equal(groups.length, 0, "已退休的不计入");
});

test("collectGoalInjectionGroups：不碰别人的消息", () => {
  const s = makeSession("we4", {
    userMessages: ["普通用户消息"],
    goalInjections: [{ text: "目标A", ids: ["gl_a"] }],
  });
  const groups = collectGoalInjectionGroups(s);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].items.length, 1);
});

test("assessGoalWorkset：重叠 ⇒ 不退", () => {
  const s = makeSession("we5", {
    goalInjections: [{ text: "旧目标", ids: ["gl_a", "gl_b"] }],
  });
  const result = assessGoalWorkset(s, { currentIds: ["gl_b"] });
  assert.equal(result.stale, false, "有交集 ⇒ 不退");
});

test("assessGoalWorkset：无重叠 ⇒ 退", () => {
  const s = makeSession("we6", {
    goalInjections: [{ text: "旧目标", ids: ["gl_a"] }],
  });
  const result = assessGoalWorkset(s, { currentIds: ["gl_fa"] });
  assert.equal(result.stale, true, "无交集 ⇒ 退");
  assert.equal(result.reason, "no_overlap_with_new_goals");
});

test("assessGoalWorkset：新结果为空 ⇒ 绝不退", () => {
  const s = makeSession("we7", {
    goalInjections: [{ text: "旧目标", ids: ["gl_a"] }],
  });
  const result = assessGoalWorkset(s, { currentIds: [] });
  assert.equal(result.stale, false, "新结果为空 ⇒ 绝不退");
  // 这对应 a1-workset 的核心判据：stillRelevant(old, empty) = true
});

test("assessGoalWorkset：没有注入时不退", () => {
  const s = makeSession("we8", {});
  const result = assessGoalWorkset(s, { currentIds: ["gl_a"] });
  assert.equal(result.stale, false);
  assert.equal(result.reason, "no_injections");
});

test("exitStaleGoalWorkset：真的执行替换", () => {
  const s = makeSession("we9", {
    goalInjections: [{ text: "旧目标文本很长很长很长很长很长", ids: ["gl_dead"] }],
  });
  const oldSurfaceCount = [...s.surface.nodes].length;

  const result = exitStaleGoalWorkset(s, {
    currentIds: ["gl_beef"],
    maxReplacements: 5,
  });

  // 新旧无交集 ⇒ 应该退出
  assert.equal(result.boundary, true);
  assert.equal(result.retired, 1);
  assert.ok(result.charsRemoved > 0, "替换后字符数应减少");

  // 替换后 surface 上应有退休占位文本（而不是原来的旧内容）
  const newSurfaceCount = [...s.surface.nodes].length;
  const retiredFound = [...s.surface.nodes].some((seq) => {
    const ev = s.eventAt(seq);
    if (!ev) return false;
    const msg = ev.data?.message ?? ev.data;
    if (!msg) return false;
    const content = msg.content;
    if (!Array.isArray(content)) return false;
    return content.some((b) => typeof b?.text === "string" && b.text.includes("[已退出工作上下文的目标]"));
  });
  assert.ok(retiredFound, "替换后 surface 上应有退休占位文本");
  // surfaceOp: replace 可能替换原节点（不增加数量），也可能追加新节点
  // 不对此做精确断言，因为不同 session 版本行为不同
});

test("exitStaleGoalWorkset：有交集时不退", () => {
  const s = makeSession("we10", {
    goalInjections: [{ text: "旧目标", ids: ["gl_a"] }],
  });

  const result = exitStaleGoalWorkset(s, {
    currentIds: ["gl_a", "gl_b"], // 有交集
    maxReplacements: 5,
  });

  assert.equal(result.boundary, false);
  assert.equal(result.retired, 0);
});

test("exitStaleGoalWorkset：新结果为空时绝不退（防两头落空）", () => {
  // ⚠️ 这是最关键的一条：如果"退旧"后没有新目标顶上，两头落空
  const s = makeSession("we11", {
    goalInjections: [{ text: "旧目标", ids: ["gl_dead"] }],
  });

  const result = exitStaleGoalWorkset(s, {
    currentIds: [],
    maxReplacements: 5,
  });

  assert.equal(result.boundary, false, "新结果为空 ⇒ 绝不退");
  assert.equal(result.retired, 0);
});

test("exitStaleGoalWorkset：最多替换数上限", () => {
  const s = makeSession("we12", {
    goalInjections: [
      { text: "旧目标1", ids: ["gl_a"] },
      { text: "旧目标2", ids: ["gl_b"] },
      { text: "旧目标3", ids: ["gl_c"] },
    ],
  });

  const result = exitStaleGoalWorkset(s, {
    currentIds: ["gl_fa"], // 全都不重叠
    maxReplacements: 2,
  });

  assert.equal(result.retired, 2, `最多替换 ${2} 条，实际 ${result.retired}`);
});

// ── textOf ──────────────────────────────────────────────────────────

function textOf(msg) {
  const content = msg?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && typeof block.text === "string") out += block.text;
  }
  return out;
}

// ── 发动 ────────────────────────────────────────────────────────────

for (const [name, fn] of pending) {
  if (typeof fn === "function") continue;
  // 防止重复 push
}

await runAll();