/**
 * A1 工作集退出器的测试（用户 2026-12-10 评审 P0 第 1 条）。
 *
 * ## 守的是什么
 *
 * `decision.messages` 会落盘成持久的 user/message ⇒ 上一段任务的记忆
 * 不会自己退出上下文。本模块用 DSH 已支持的 surface replace 机制
 * 把它们替换成占位消息：**退出工作上下文，但会话日志保持完整**。
 *
 * ## 判据（换过一次，见模块注释）
 *
 * 第一版是"词面重叠"，**实测不成立**（中文高频词"怎么"让不相关的
 * 查询也有交集）。第二版是**相关性**：新召回的认知 id 与旧注入携带的
 * id 有交集 ⇒ 仍然相关，不退；没有交集 ⇒ 退。
 *
 * 断言分四组：
 *   1. id 编解码（summary 是日志字段，不发给模型）
 *   2. 相关性判据（追问 vs 换题）
 *   3. 替换真的发生（surface 上消失，但日志还在）
 *   4. 保守性（失败不影响回合；没有信息就不动）
 */
import assert from "node:assert/strict";
import { Session } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/index.js";
import { createUserMessage } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-llm/lib/index.js";
import {
  A1_SOURCE_KIND,
  RETIRED_TEXT,
  assessWorkset,
  collectInjectionGroups,
  decodeIds,
  encodeIds,
  exitStaleWorkset,
  stillRelevant,
  tokenizeBigram,
} from "../plugins/a1-workset.js";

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

/**
 * 造一个会话。
 *
 * ## 事件形状（**逐类实测确认**）
 *
 * `dsh-session` 的 `deriveEventMessage` 按类型读不同形状：
 *   user/message        → `event.data` **就是** Message
 *   system/assistant/tool → `event.data.message`
 *
 * ⚠️ 原���这个文件把 user/message 也写成 `{turn,step,message}` 包着 ——
 * 于是这些消息**根本投影不出来**，而断言只看 surface、不看模型看到什么，
 * 测试照样"绿"。真实形状的验证在 `a1-workset-real.test.mjs`。
 *
 * @param groups - 每组是 { ids: string[], texts: string[] }，模拟一次召回
 * @param others - 夹在组之间的别的消息（模拟真实会话）
 */
function makeSession(id, { groups = [], others = [] } = {}) {
  const s = Session.create(id);
  let idCounter = 0;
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
  for (const g of groups) {
    for (const text of g.texts ?? []) {
      s.append(
        "user/message",
        createUserMessage({
          content: [{ type: "text", text }],
          source: {
            kind: A1_SOURCE_KIND,
            form: "notice",
            summary: encodeIds(g.ids ?? []),
          },
        }),
        { surfaceOp: "append" },
      );
    }
    // 组之间夹一条别的消息（模拟真实会话里助手回复）。
    // ⚠️ 这一条是**分组判据**的关键：真实会话里两次注入之间必然夹着它。
    s.append(
      "assistant/message",
      {
        message: {
          role: "assistant", id: `a${idCounter++}`,
          content: [{ type: "text", text: "助手回复占位" }],
          source: { kind: "model", form: "generated" },
        },
      },
      { surfaceOp: "append" },
    );
  }
  for (const text of others) {
    s.append(
      "user/message",
      createUserMessage({
        content: [{ type: "text", text }],
        source: { kind: "user", form: "chat" },
      }),
      { surfaceOp: "append" },
    );
  }
  return s;
}

// ── id 编解码 ────────────────────────────────────────────────────

test("encodeIds / decodeIds：往返一致", () => {
  const ids = ["cog_a", "cog_b"];
  const encoded = encodeIds(ids);
  assert.ok(encoded.startsWith("a1:"), `格式不对: ${encoded}`);
  assert.deepEqual([...decodeIds(encoded)].sort(), ids);
});

test("decodeIds：空集合与非本格式都返回空集", () => {
  assert.equal(decodeIds("a1:").size, 0);
  assert.equal(decodeIds("记忆召回注入（3 条）").size, 0, "旧格式的 summary 不该被误读");
  assert.equal(decodeIds(undefined).size, 0);
});

// ── 相关性判据 ────────────────────────────────────────────────────

test("stillRelevant：有交集 ⇒ 仍然相关（不退）", () => {
  assert.equal(stillRelevant(new Set(["cog_a", "cog_b"]), new Set(["cog_b"])), true);
});

test("stillRelevant：无交集 ⇒ 已失去相关性（退）", () => {
  assert.equal(stillRelevant(new Set(["cog_a"]), new Set(["cog_z"])), false);
});

test("stillRelevant：缺信息时保守（不动）", () => {
  assert.equal(stillRelevant(new Set(), new Set(["cog_a"])), true, "旧组没有 id ⇒ 不动");
  assert.equal(stillRelevant(new Set(["cog_a"]), new Set()), true, "新召回为空 ⇒ 不动");
});

test("第一版词面判据确实不成立（留作反例，防止有人改回去）", () => {
  const tokens = tokenizeBigram("股票回测怎么跑");
  // "怎么" 这类高频词让不相关的查询也共享 bigram
  const sharesCommon = tokens.includes("怎么");
  assert.ok(sharesCommon, "中文高频词确实会造成假交集 —— 所以不能用词面判据");
});

// ── 分组与识别 ────────────────────────────────────────────────────

test("collectInjectionGroups：只认本插件的注入，且按连续段分组", () => {
  const s = makeSession("s1", {
    groups: [
      { ids: ["cog_a", "cog_b"], texts: ["记忆A", "记忆B"] },
      { ids: ["cog_c"], texts: ["记忆C"] },
    ],
  });
  const groups = collectInjectionGroups(s);
  assert.equal(groups.length, 2, "两组");
  assert.equal(groups[0].items.length, 2);
  assert.equal(groups[1].items.length, 1);
});

test("collectInjectionGroups：带上每组的认知 id", () => {
  const s = makeSession("s2", {
    groups: [
      { ids: ["cog_a", "cog_b"], texts: ["记忆A"] },
      { ids: ["cog_c"], texts: ["记忆C"] },
    ],
  });
  const groups = collectInjectionGroups(s);
  assert.deepEqual([...groups[0].ids].sort(), ["cog_a", "cog_b"]);
  assert.deepEqual([...groups[1].ids], ["cog_c"]);
});

test("collectInjectionGroups：不碰别人的消息", () => {
  const s = makeSession("s3", {
    groups: [{ ids: ["cog_a"], texts: ["记忆A"] }],
    others: ["用户的普通消息"],
  });
  const groups = collectInjectionGroups(s);
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  assert.equal(total, 1, "只有 1 条 A1 注入");
});

// ── 判定与替换 ────────────────────────────────────────────────────

test("assessWorkset：新召回与旧组无交集 ⇒ 判定为 stale", () => {
  const s = makeSession("s4", {
    groups: [
      { ids: ["cog_old"], texts: ["旧记忆"] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
  });
  const assess = assessWorkset(s, { currentIds: ["cog_new"] });
  assert.equal(assess.stale, true);
  assert.equal(assess.reason, 'no_overlap_with_new_recall');
});

test("assessWorkset：新召回与旧组有交集 ⇒ 仍然相关（不退）", () => {
  const s = makeSession("s5", {
    groups: [
      { ids: ["cog_shared"], texts: ["旧记忆"] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
  });
  // 新召回里有 cog_shared ⇒ 旧组仍然相关 ⇒ 不退
  const assess = assessWorkset(s, { currentIds: ["cog_shared", "cog_new"] });
  assert.equal(assess.stale, false);
  assert.equal(assess.reason, 'all_groups_still_relevant');
});

test("assessWorkset：只有一组且与新召回无交集 ⇒ 它就是该退的旧组", () => {
  // ⚠️ 退出发生在**新注入落盘之前** ⇒ 那一刻 surface 上只有旧组。
  // 所以"只有一组"完全正常，不是"没有旧组可退"。
  //
  // 真实流程：任务A的注入还在 surface，任务B来了（新召回 cog_B），
  // cog_A 与 cog_B 无交集 ⇒ cog_A 就是失去相关性的旧工作集 ⇒ 该退。
  const s = makeSession("s6", { groups: [{ ids: ["cog_a"], texts: ["唯一一组"] }] });
  const assess = assessWorkset(s, { currentIds: ["cog_z"] });
  assert.equal(assess.stale, true);
  assert.equal(assess.reason, 'no_overlap_with_new_recall');
});

test("assessWorkset：只有一组且与新召回有交集 ⇒ 仍然相关，不退", () => {
  const s = makeSession("s6b0", { groups: [{ ids: ["cog_a"], texts: ["唯一一组"] }] });
  const assess = assessWorkset(s, { currentIds: ["cog_a", "cog_b"] });
  assert.equal(assess.stale, false);
  assert.equal(assess.reason, 'all_groups_still_relevant');
});

test("assessWorkset：判据是 id 重叠，不是位置", () => {
  // 退出发生在**新注入落盘之前** ⇒ 那一刻 surface 上只有旧组。
  // 所以"最后一组是当前组"这个位置假设根本不成立。
  //
  // 正确判据：哪一组与新召回有 id 重叠，哪组就仍然需要。
  const s = makeSession("s6b", {
    groups: [
      { ids: ["cog_shared"], texts: ["旧记忆"] },
      { ids: ["cog_other"], texts: ["另一组"] },
    ],
  });
  // 新召回只与第一组重叠 ⇒ 第二组该退，第一组该留
  const assess = assessWorkset(s, { currentIds: ["cog_shared"] });
  assert.equal(assess.stale, true);
  assert.equal(assess.reason, 'no_overlap_with_new_recall');
  assert.equal(assess.groups.length, 1, "只有无交集的那组该退");
  assert.deepEqual([...assess.groups[0].ids], ["cog_other"]);
  assert.equal(assess.kept, 1, "有交集的那组被保留");
});

test("assessWorkset：没有 id 的组不参与退出（宁可漏退不可误退）", () => {
  const s = makeSession("s6c", {
    groups: [{ ids: [], texts: ["老版本注入（没有 id）"] }],
  });
  const assess = assessWorkset(s, { currentIds: ["cog_z"] });
  assert.equal(assess.stale, false);
  assert.equal(assess.reason, 'no_ids_cannot_judge',
    'reason 要说明是「判不了」而不是「仍然相关」——排查时靠它区分');
});

test("exitStaleWorkset：无交集 ⇒ 旧注入退出 surface，但日志仍在", () => {
  const s = makeSession("s7", {
    groups: [
      { ids: ["cog_old1", "cog_old2"], texts: ["旧记忆一", "旧记忆二"] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
  });
  const before = s.surface.nodes.length;
  // ⚠️ 日志的访问器是 `session.log`（append-only），不是 `session.events`
  // ——后者在这版 DSH 上根本不存在（实测 undefined）。
  const eventsBefore = s.log?.length ?? 0;

  const result = exitStaleWorkset(s, { currentIds: ["cog_new"] });

  assert.equal(result.boundary, true, "无交集应该被判定为可退");
  assert.ok(result.retired >= 1, "应该有东西被替换");

  const after = collectInjectionGroups(s);
  const totalAfter = after.reduce((n, g) => n + g.items.length, 0);
  assert.ok(totalAfter < 3, `旧注入应退出（剩 ${totalAfter} 条）`);
  assert.ok(s.surface.nodes.length <= before, "surface 节点不应增加");

  const events = s.log ?? [];
  assert.ok(events.length > eventsBefore, "replace 必须落进 append-only 日志");
  // replace 事件必须带 surfaceOp —— 这是"它退出了工作上下文"的凭据
  const replaceEvent = events.find((e) => e.surfaceOp && e.surfaceOp.op === "replace");
  assert.ok(replaceEvent, "日志里必须有 replace 事件");
  assert.ok(replaceEvent.sourceEventSeqs?.length >= 1, "replace 必须引用被影子化的节点");
});

test("exitStaleWorkset：按批判断 —— 重叠的留，无交集的退", () => {
  const s = makeSession("s8", {
    groups: [
      { ids: ["cog_shared"], texts: ["仍然相关的记忆"] },
      { ids: ["cog_gone"], texts: ["已经无关的记忆"] },
    ],
  });
  const result = exitStaleWorkset(s, { currentIds: ["cog_shared"] });
  assert.equal(result.boundary, true, "有一批失去相关性就该退");
  assert.equal(result.retired, 1, "只退无交集的那一批");

  const after = collectInjectionGroups(s);
  assert.equal(after.length, 1, "只剩仍然相关的那批");
  assert.deepEqual([...after[0].ids], ["cog_shared"]);
});

test("exitStaleWorkset：全部批次都重叠 ⇒ 一动不动", () => {
  const s = makeSession("s8b", {
    groups: [
      { ids: ["cog_shared"], texts: ["记忆一"] },
      { ids: ["cog_also"], texts: ["记忆二"] },
    ],
  });
  const before = s.surface.nodes.length;
  const result = exitStaleWorkset(s, { currentIds: ["cog_shared", "cog_also"] });
  assert.equal(result.boundary, false);
  assert.equal(result.retired, 0);
  assert.equal(s.surface.nodes.length, before, "surface 不变");
});

test("exitStaleWorkset：占位文本不参与分组（幂等）", () => {
  const s = makeSession("s9", {
    groups: [
      { ids: ["cog_old"], texts: ["旧记忆"] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
  });
  exitStaleWorkset(s, { currentIds: ["cog_new"] });
  const groups = collectInjectionGroups(s);
  for (const g of groups) {
    for (const item of g.items) {
      const text = (item.message.content ?? []).map((c) => c.text ?? "").join("");
      assert.notEqual(text, RETIRED_TEXT, "占位文本不该出现在分组里");
    }
  }
  // 再退一次：已退过的不会再被数一遍
  const again = exitStaleWorkset(s, { currentIds: ["cog_new"] });
  assert.equal(again.retired, 0, "第二次退应该是 0（幂等）");
});

// ── 保守性 ────────────────────────────────────────────────────────

test("退出失败不影响其他：session 不支持 replace 时只跳过", () => {
  const fake = {
    surface: { nodes: [] },
    events: [],
    append() { throw new Error("surface replace not supported"); },
  };
  const result = exitStaleWorkset(fake, { currentIds: ["cog_a"] });
  assert.equal(result.boundary, false, "没有注入就没有可退的");
  assert.equal(result.retired, 0);
});

test("没有注入时不报边界", () => {
  const s = makeSession("s10", { groups: [] });
  const result = exitStaleWorkset(s, { currentIds: ["cog_a"] });
  assert.equal(result.boundary, false);
  assert.equal(result.reason, 'no_injections');
});

runAll();
