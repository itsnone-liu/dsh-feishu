/**
 * cognition_note / cognition_note_list 的测试。
 *
 * 这些断言守的是方案 §5-2 的边界，以及 memory-tools 那套已经踩过的坑：
 *   - 工具参数里**没有** machine/project —— 作用域只从 Runtime 配置来
 *   - 每个工具都声明 output（DSH register 的硬要求，缺了会 TypeError）
 *   - CLI 路径错了要抛**可读**错误（回合不崩，模型可降级）
 *   - tools 服务不可用时不抛异常，只警告
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installNoteTools,
  NOTE_TOOL_DEFAULTS,
} from "../plugins/cognition-note.js";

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

/** 假的 tools 服务：记录注册了什么。 */
function fakeCtx() {
  const registered = new Map();
  const warnings = [];
  return {
    ctx: {
      get: (name) => (name === "tools" ? { register: (def) => {
        registered.set(def.name, def);
        return () => registered.delete(def.name);
      } } : undefined),
      logger: { warn: (m) => warnings.push(m), info: () => {} },
    },
    registered,
    warnings,
  };
}

const REAL_CLI = "/root/dsh-ws/dsh-learning/cli/note.mjs";
const REAL_DB = "/root/.dsh-learning/learning.db";
const MACHINE = "RainYun-c438TDGn@a12679365b7f";
const PROJECT = "stock-selector-v2";

/** 临时库路径：写入路径绝不打生产 learning.db。 */
function tmpDb() {
  return join(mkdtempSync(join(tmpdir(), "dl-note-")), "l.db");
}

// ── 注册契约 ──────────────────────────────────────────────────────

test("注册两个工具，名字符合 OpenAI 兼容端点的函数名规范", () => {
  const { ctx, registered } = fakeCtx();
  installNoteTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  assert.deepEqual([...registered.keys()].sort(), ["cognition_note", "cognition_note_list"]);
  for (const name of registered.keys()) {
    assert.match(name, /^[a-z][a-z0-9_]*$/, `${name} 不符合函数名规范`);
  }
});

test("每个工具都声明 output（DSH register 的硬要求，缺了会 TypeError）", () => {
  const { ctx, registered } = fakeCtx();
  installNoteTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  for (const [name, def] of registered) {
    assert.ok(def.output, `${name} 缺 output`);
    assert.equal(typeof def.output.render, "function");
    assert.ok(def.output.schema);
    assert.equal(typeof def.execute, "function");
    assert.ok(def.description.length > 20, `${name} 说明太短，模型不知道何时该用`);
  }
});

test("enabled:false 时完全不注册", () => {
  const { ctx, registered } = fakeCtx();
  assert.equal(installNoteTools(ctx, { enabled: false }), null);
  assert.equal(registered.size, 0);
});

test("tools 服务不可用时不抛异常，只警告", () => {
  const warnings = [];
  const ctx = { get: () => undefined, logger: { warn: (m) => warnings.push(m) } };
  assert.equal(installNoteTools(ctx, {}), null);
  assert.ok(warnings.length > 0);
});

// ── 参数约束 ──────────────────────────────────────────────────────

test("工具参数里没有 machine/project —— 模型不能自行扩大作用域", () => {
  const { ctx, registered } = fakeCtx();
  installNoteTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  for (const [name, def] of registered) {
    const props = Object.keys(def.parameters.properties ?? {});
    assert.ok(!props.includes("machine"), `${name} 不应暴露 machine 参数`);
    assert.ok(!props.includes("project"), `${name} 不应暴露 project 参数`);
    assert.ok(!props.includes("scope"), `${name} 不应暴露 scope 参数`);
  }
});

test("question / content 必填，且不接受额外字段", () => {
  const { ctx, registered } = fakeCtx();
  installNoteTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  assert.deepEqual(registered.get("cognition_note").parameters.required, ["question", "content"]);
  for (const def of registered.values()) {
    assert.equal(def.parameters.additionalProperties, false);
  }
});

test("空 question / 空 content 被拒", async () => {
  const { ctx, registered } = fakeCtx();
  installNoteTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  await assert.rejects(() => registered.get("cognition_note").execute({ question: "  ", content: "x" }), /question 不能为空/);
  await assert.rejects(() => registered.get("cognition_note").execute({ question: "x", content: "" }), /content 不能为空/);
});

test("超长 content 被拒（线索不是长文档）", async () => {
  const { ctx, registered } = fakeCtx();
  installNoteTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB, maxChars: 50 });
  await assert.rejects(
    () => registered.get("cognition_note").execute({ question: "q", content: "x".repeat(200) }),
    /超过/,
  );
});

// ── 真实调用（打**临时库**，不碰生产库）─────────────────────────────
//
// 写入路径不能在生产 learning.db 上测：测试会留下一条永远不消失的线索，
// 而生产库的线索是要给研究循环当材料的。
// 读取路径（list）也不打生产库——测的是契约，不是生产数据。

test("cognition_note 写入临时库，返回 id", async () => {
  const { ctx, registered } = fakeCtx();
  const dbPath = tmpDb();
  installNoteTools(ctx, { cliPath: REAL_CLI, dbPath, machine: MACHINE, project: PROJECT });
  const raw = await registered.get("cognition_note").execute({
    question: "测试线索：为什么第 1 步没有记忆",
    content: "query 读 surface，而用户消息还没落盘",
  });
  const out = JSON.parse(raw);
  assert.equal(out.ok, true);
  assert.match(out.id, /^note_/);
});

test("cognition_note_list 返回线索列表", async () => {
  const { ctx, registered } = fakeCtx();
  const dbPath = tmpDb();
  installNoteTools(ctx, { cliPath: REAL_CLI, dbPath, machine: MACHINE, project: PROJECT });
  await registered.get("cognition_note").execute({
    question: "测试线索：list 能看到自己写的",
    content: "写完要能读回来",
  });
  const out = JSON.parse(await registered.get("cognition_note_list").execute({ limit: 5 }));
  assert.equal(out.ok, true);
  assert.ok(Array.isArray(out.items));
  assert.equal(out.total, 1);
  assert.match(out.items[0].id, /^note_/);
});

test("CLI 路径错误时抛出可读错误（回合不崩，模型可降级）", async () => {
  const { ctx, registered } = fakeCtx();
  installNoteTools(ctx, { cliPath: "/nonexistent/note.mjs", dbPath: REAL_DB });
  await assert.rejects(
    () => registered.get("cognition_note").execute({ question: "q", content: "c" }),
    /线索接口失败/,
  );
});

test("默认值合理", () => {
  assert.equal(NOTE_TOOL_DEFAULTS.enabled, true);
  assert.ok(NOTE_TOOL_DEFAULTS.cliPath.endsWith("cli/note.mjs"));
  assert.ok(NOTE_TOOL_DEFAULTS.maxChars >= 100);
});

// ── 独立挂载（CI profile 的用法）────────────────────────────────────
//
// CI profile 既不挂 evolve 也不挂 a1-recall，但线索机制对它同样适用。
// 所以这个插件必须能**单独**挂上去。

/**
 * 假的 cordis Context。
 *
 * `reflect.provide` 是 cordis 的 Service 基类构造函数会调的
 * （`this.ctx.reflect.provide(name, self, check)`）—— 少了它就会抛
 * "Cannot read properties of undefined (reading 'provide')"。
 */
function fakeServiceCtx(registered, onInject) {
  return {
    reflect: { provide: () => {} },
    inject: (deps, cb) => {
      onInject?.(deps);
      // 真实的 cordis：inject(["tools"]) 回调里的 ctx 上，`ctx.tools` 就是那个服务。
      const toolsService = {
        register: (def) => { registered.set(def.name, def); return () => registered.delete(def.name); },
      };
      cb({ tools: toolsService, register: toolsService.register });
    },
    logger: { warn: () => {}, info: () => {} },
  };
}

test("可以独立挂载：CognitionNote 用 ctx.inject 注册工具", async () => {
  const { CognitionNote } = await import("../plugins/cognition-note.js");
  const registered = new Map();
  let injected = null;
  const ctx = fakeServiceCtx(registered, (deps) => { injected = deps; });
  const plugin = new CognitionNote(ctx, {
    cliPath: REAL_CLI, dbPath: tmpDb(), machine: MACHINE, project: PROJECT,
  });
  assert.ok(plugin, "插件实例");
  assert.deepEqual(injected, ["tools"], "必须用 ctx.inject（不能直接取 ctx.tools）");
  assert.deepEqual([...registered.keys()].sort(), ["cognition_note", "cognition_note_list"]);
});

test("独立挂载时 enabled:false 不注册任何东西", async () => {
  const { CognitionNote } = await import("../plugins/cognition-note.js");
  const registered = new Map();
  let called = false;
  const ctx = fakeServiceCtx(registered, () => { called = true; });
  new CognitionNote(ctx, { enabled: false, cliPath: REAL_CLI, dbPath: tmpDb() });
  assert.equal(called, false);
  assert.equal(registered.size, 0);
});

runAll();
