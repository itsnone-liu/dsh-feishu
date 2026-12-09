/**
 * 工作集退出的**真实 session** 验证（不是 mock）。
 *
 * ## 为什么需要这个
 *
 * 单测用的是 `Session.create()` 造出来的会话，它没有
 * `deriveMessages()` 的完整投影，也没有真实的 request header。
 * 而 surface replace 的守卫（`assertSourceEventReferences`、
 * `assertSystemHeadRewrite`、`assertToolResultRewrite`）只在
 * **真实 session 状态机**里才会真正执行。
 *
 * ⇒ 单测绿 ≠ 机制可用。这个文件验证它在真实 session 上真的能退。
 *
 * ## 验的是什么
 *
 * 1. 替换**真的发生**：surface 上的注入节点消失，模型看到的消息里也没有了
 * 2. **日志完整**：原始注入还在 append-only 日志里（审计/离线学习能看到）
 * 3. **幂等**：第二次不重复替换
 * 4. 替换后的消息**能被 DSH 接受**（不产生新的错误）
 */
import assert from "node:assert/strict";
import { Session } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-session/lib/index.js";
import { createUserMessage } from "/opt/dsh-021/node_modules/@deepseek-ai/dsh-llm/lib/index.js";
import {
  A1_SOURCE_KIND,
  RETIRED_TEXT,
  collectInjectionGroups,
  exitStaleWorkset,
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

/** 从 message 取纯文本。 */
function textOf(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && typeof block.text === "string") out += block.text;
  }
  return out;
}

/**
 * 造一个"像真实会话"的 session。
 *
 * ## 事件形状（**逐类实测确认**，不是猜的）
 *
 * `dsh-session` 的 `deriveEventMessage` 按**类型**读不同形状：
 *
 * | 事件类型 | Message 在哪 |
 * |---|---|
 * | `user/message` | `event.data` **就是** Message 本体 |
 * | `system/message` | `event.data.message` |
 * | `assistant/message` | `event.data.message` |
 * | `tool/result` | `event.data.message` |
 *
 * ⚠️ 第一版测试把 `system/assistant` 也写成 `data` 直接是 Message
 * ⇒ `event.data.message` 是 undefined ⇒ `deriveMessages()` 直接抛
 * `Cannot read properties of undefined (reading 'content')`。
 *
 * 而当时的断言只看 surface、不看模型实际看到什么，所以测试"绿"了 ——
 * **这正是"用 mock 验证自己"的典型陷阱**。
 *
 * 真实会话里 surface 上有：system(0) → user → assistant → user → tool/result …
 * 这里按同样的形状造，**包含 assistant 与 tool/result** ——
 * 助手回复夹在两次注入之间，正是"按连续分组"错判的根源。
 */
function makeRealishSession(id, { injections = [], toolResults = [] } = {}) {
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
  for (const g of injections) {
    for (const text of g.texts) {
      s.append(
        "user/message",
        createUserMessage({
          content: [{ type: "text", text }],
          source: {
            kind: A1_SOURCE_KIND,
            form: "notice",
            summary: `a1:${(g.ids ?? []).join(",")}`,
          },
        }),
        { surfaceOp: "append" },
      );
    }
    // 组之间夹别的消息（真实会话里是助手回复）—— 这一条正是
    // "按连续分组"错判的根源，必须出现在测试里。
    s.append(
      "assistant/message",
      {
        message: {
          role: "assistant", id: `a${idCounter++}`,
          content: [{ type: "text", text: "助手回复" }],
          source: { kind: "model", form: "generated" },
        },
      },
      { surfaceOp: "append" },
    );
  }
  for (const t of toolResults) {
    s.append(
      "tool/result",
      {
        message: {
          role: "tool", id: `t${idCounter++}`,
          content: [{ type: "text", text: t }],
          source: { kind: "tool", form: "result" },
        },
      },
      { surfaceOp: "append" },
    );
  }
  return s;
}

// ── 真实 session 上的替换 ─────────────────────────────────────────

test("真实 session：替换真的让注入退出 surface", () => {
  const s = makeRealishSession("real1", {
    injections: [
      { ids: ["cog_old"], texts: ["旧记忆：项目路径在 /old/path"] },
      { ids: ["cog_new"], texts: ["新记忆：构建脚本是 build.sh"] },
    ],
    toolResults: ["工具输出占位"],
  });

  const before = collectInjectionGroups(s);
  assert.equal(before.length, 2, "替换前有两组注入（助手回复不能把组拆开）");
  const beforeSurfaceLen = s.surface.nodes.length;

  const res = exitStaleWorkset(s, { currentIds: ["cog_new"] });
  assert.equal(res.boundary, true, "无交集 ⇒ 应判定为可退");
  assert.ok(res.retired >= 1, "应该真的替换了");

  // surface 上：只剩当前那组
  const after = collectInjectionGroups(s);
  assert.equal(after.length, 1, "旧组应退出 surface");
  assert.deepEqual([...after[0].ids], ["cog_new"]);
  // ⚠️ surface **节点数不变** —— replace 是**原地替换**
  // （`nodes.splice(startIdx, endIdx+1, newSeq)`）：被替换的位置换成新事件。
  // 这不是删除，是"用新版本覆盖旧版本的位置"。真正省下的是**正文**。
  assert.equal(s.surface.nodes.length, beforeSurfaceLen,
    "原地替换：节点数不变（省的是正文，不是位置）");
});

test("真实 session：正文确实省下来了（这是 replace 的真正收益）", () => {
  const long = "旧记忆：".padEnd(600, "内");
  const s = makeRealishSession("realchars", {
    injections: [
      { ids: ["cog_old"], texts: [long] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
  });
  const beforeChars = s.deriveMessages()
    .map((m) => (m.content ?? []).map((c) => c.text ?? "").join(""))
    .join("").length;

  const res = exitStaleWorkset(s, { currentIds: ["cog_new"] });
  assert.ok(res.charsRemoved > 400, `应该省下大量字符（实际 ${res.charsRemoved}）`);

  const afterChars = s.deriveMessages()
    .map((m) => (m.content ?? []).map((c) => c.text ?? "").join(""))
    .join("").length;
  assert.ok(afterChars < beforeChars - 400, "模型看到的上下文应显著变小");
});

test("真实 session：模型看到的消息里旧注入消失了", () => {
  const s = makeRealishSession("real2", {
    injections: [
      { ids: ["cog_old"], texts: ["旧记忆：项目路径在 /old/path"] },
      { ids: ["cog_new"], texts: ["新记忆：构建脚本是 build.sh"] },
    ],
  });
  exitStaleWorkset(s, { currentIds: ["cog_new"] });

  // deriveMessages() 只从 surface 重建 ⇒ 模型看到的就是这个
  const messages = s.deriveMessages();
  const texts = messages.map((m) => textOf(m));
  const joined = texts.join("\n");
  assert.ok(!joined.includes("/old/path"), "模型不应再看到旧注入的正文");
  assert.ok(joined.includes("build.sh"), "当前注入必须还在");
});

test("真实 session：日志完整（原始注入还在 append-only 日志里）", () => {
  const s = makeRealishSession("real3", {
    injections: [
      { ids: ["cog_old"], texts: ["旧记忆：项目路径在 /old/path"] },
      { ids: ["cog_new"], texts: ["新记忆：构建脚本是 build.sh"] },
    ],
  });
  exitStaleWorkset(s, { currentIds: ["cog_new"] });

  const log = s.log ?? [];
  const allText = JSON.stringify(log);
  assert.ok(allText.includes("/old/path"),
    "日志里必须还能看到原始注入（审计/离线学习依赖它）");
  // 而且有一条 replace 事件
  const replaceEvent = log.find((e) => e.surfaceOp && e.surfaceOp.op === "replace");
  assert.ok(replaceEvent, "必须有 replace 事件");
  assert.ok(replaceEvent.sourceEventSeqs?.length >= 1, "replace 必须引用被影子化的节点");
});

test("真实 session：幂等（第二次退不再动）", () => {
  const s = makeRealishSession("real4", {
    injections: [
      { ids: ["cog_old"], texts: ["旧记忆一"] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
  });
  const first = exitStaleWorkset(s, { currentIds: ["cog_new"] });
  assert.ok(first.retired >= 1);
  const nodesAfterFirst = s.surface.nodes.length;
  const logAfterFirst = s.log.length;

  const second = exitStaleWorkset(s, { currentIds: ["cog_new"] });
  assert.equal(second.retired, 0, "第二次不该再替换");
  assert.equal(s.surface.nodes.length, nodesAfterFirst, "surface 不变");
  assert.equal(s.log.length, logAfterFirst, "日志不该增长");
});

test("真实 session：有 tool/result 在场也不影响替换", () => {
  // assertToolResultRewrite 只约束 tool/result 类型的替换；
  // 我们的目标是 user/message。但必须实测确认不被它拦住。
  const s = makeRealishSession("real5", {
    injections: [
      { ids: ["cog_old"], texts: ["旧记忆一"] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
    toolResults: ["工具输出占位 A", "工具输出占位 B"],
  });
  const res = exitStaleWorkset(s, { currentIds: ["cog_new"] });
  assert.ok(res.retired >= 1, "有 tool/result 也该能替换 user/message");
});

test("真实 session：替换后 session 仍能继续 append（没被搞坏）", () => {
  const s = makeRealishSession("real6", {
    injections: [
      { ids: ["cog_old"], texts: ["旧记忆一"] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
  });
  exitStaleWorkset(s, { currentIds: ["cog_new"] });
  // 继续追加一条真实消息 —— 如果替换把 session 搞坏了，这里会抛
  s.append(
    "user/message",
    createUserMessage({
      content: [{ type: "text", text: "用户追问" }],
      source: { kind: "user", form: "chat" },
    }),
    { surfaceOp: "append" },
  );
  const messages = s.deriveMessages();
  assert.ok(messages.some((m) => textOf(m).includes("用户追问")));
});

test("真实 session：占位文本不出现在模型看到的消息里（只说'已退出'）", () => {
  const s = makeRealishSession("real7", {
    injections: [
      { ids: ["cog_old"], texts: ["旧记忆一：很长的一段内容" ] },
      { ids: ["cog_new"], texts: ["新记忆"] },
    ],
  });
  exitStaleWorkset(s, { currentIds: ["cog_new"] });
  const joined = s.deriveMessages().map((m) => textOf(m)).join("\n");
  assert.ok(!joined.includes("很长的一段内容"), "旧正文不该再出现");
  assert.ok(joined.includes(RETIRED_TEXT), "占位标记应保留（说明这里曾有记忆）");
});

runAll();
