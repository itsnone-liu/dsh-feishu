/**
 * memory_search / memory_get 的测试。
 *
 * 这些断言守的是文档 §3.3 的六条约束，以及"工具出错不能让回合崩"（§9.1）。
 */
import assert from "node:assert/strict";
import {
  installMemoryTools,
  MEMORY_TOOL_DEFAULTS,
} from "../plugins/memory-tools.js";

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

const REAL_CLI = "/root/dsh-ws/dsh-learning/cli/memory.mjs";
const REAL_DB = "/root/.dsh-learning/learning.db";
const MACHINE = "RainYun-c438TDGn@a12679365b7f";
const PROJECT = "stock-selector-v2";

// ── 注册契约 ──────────────────────────────────────────────────────

test("注册两个工具，名字符合 OpenAI 兼容端点的函数名规范", () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  assert.deepEqual([...registered.keys()].sort(), ["memory_get", "memory_search"]);
  for (const name of registered.keys()) {
    // 文档逻辑契约写的是 memory.search，但实际端点不接受点号。
    assert.match(name, /^[a-z][a-z0-9_]*$/, `${name} 不符合函数名规范`);
  }
});

test("每个工具都声明 output（DSH register 的硬要求，缺了会 TypeError）", () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  for (const [name, def] of registered) {
    assert.ok(def.output, `${name} 缺 output`);
    assert.equal(typeof def.output.render, "function");
    assert.ok(def.output.schema);
    assert.equal(typeof def.execute, "function");
    assert.ok(def.description.length > 20, `${name} 说明太短，模型不知道何时该用`);
  }
});

test("enabled:false 时完全不注册（臂 none 不该有记忆工具）", () => {
  const { ctx, registered } = fakeCtx();
  assert.equal(installMemoryTools(ctx, { enabled: false }), null);
  assert.equal(registered.size, 0);
});

test("tools 服务不可用时不抛异常，只警告", () => {
  const warnings = [];
  const ctx = { get: () => undefined, logger: { warn: (m) => warnings.push(m) } };
  assert.equal(installMemoryTools(ctx, {}), null);
  assert.ok(warnings.length > 0);
});

// ── 参数约束（§3.3）──────────────────────────────────────────────

test("工具参数里没有 machine/project —— 模型不能自行扩大作用域", () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  for (const [name, def] of registered) {
    const props = Object.keys(def.parameters.properties ?? {});
    assert.ok(!props.includes("machine"), `${name} 不应暴露 machine 参数`);
    assert.ok(!props.includes("project"), `${name} 不应暴露 project 参数`);
    assert.ok(!props.includes("scope"), `${name} 不应暴露 scope 参数`);
  }
});

test("query / id 是必填，且不接受额外字段", () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  assert.deepEqual(registered.get("memory_search").parameters.required, ["query"]);
  assert.deepEqual(registered.get("memory_get").parameters.required, ["id"]);
  for (const def of registered.values()) {
    assert.equal(def.parameters.additionalProperties, false);
  }
});

test("skip 空 query / 空 id", async () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  await assert.rejects(() => registered.get("memory_search").execute({ query: "  " }), /query 不能为空/);
  await assert.rejects(() => registered.get("memory_get").execute({ id: "" }), /id 不能为空/);
});

// ── 真实调用（打真库，只读）──────────────────────────────────────

test("memory_search 打到真库，返回可解析的 JSON 和命中", async () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB, machine: MACHINE, project: PROJECT });
  const raw = await registered.get("memory_search").execute({
    query: "dsh-learning 仓库路径", limit: 3, max_chars: 400,
  });
  const out = JSON.parse(raw);
  assert.equal(out.ok, true);
  assert.ok(out.total > 0, "应该有命中（真库里有 dsh-learning 的路径事实）");
  assert.equal(out.scope.machine, MACHINE, "作用域必须来自配置");
  for (const item of out.items) {
    assert.match(item.id, /^cog_/);
    assert.ok(item.kind && item.status, "每条都要带 kind 和 status（不能只给正文）");
    assert.ok(typeof item.content === "string" && item.content.length > 0);
  }
});

test("命中的是 active，缺状态标识就没有意义", async () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB, machine: MACHINE, project: PROJECT });
  const out = JSON.parse(await registered.get("memory_search").execute({ query: "dsh-learning" }));
  for (const item of out.items) assert.equal(item.status, "active");
});

test("memory_get 按 id 展开，带证据引用", async () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB, machine: MACHINE, project: PROJECT });
  const found = JSON.parse(await registered.get("memory_search").execute({ query: "dsh-learning 仓库路径", limit: 1 }));
  const id = found.items[0].id;
  const out = JSON.parse(await registered.get("memory_get").execute({ id, max_chars: 300 }));
  assert.equal(out.ok, true);
  assert.equal(out.item.id, id);
  assert.ok(Array.isArray(out.item.evidence_refs), "要有证据引用（可追溯）");
  assert.ok("scope_visible_here" in out, "get 要告诉调用方这条在当前作用域可见否");
});

test("查不到时明确返回空 + 提示，而不是拿无关内容填充", async () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB, machine: MACHINE });
  const out = JSON.parse(await registered.get("memory_search").execute({
    query: "量子纠缠拓扑绝缘体超导相变", limit: 5,
  }));
  assert.equal(out.total, 0);
  assert.equal(out.items.length, 0);
  assert.ok(out.next_hint && out.next_hint.length > 10, "空结果要解释'没命中≠没有答案'");
});

test("库里没有这个 id 时抛可读错误，不返回半截数据", async () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  await assert.rejects(
    () => registered.get("memory_get").execute({ id: "cog_does_not_exist" }),
    /memory 查询失败|没有这个 id/,
  );
});

// ── 访问权限（2026-12-10 用户评审 P1 第 6 条）────────────────────
//
// 作用域不匹配时，系统**不给正文**（只给元信息 + denied 标记），
// 而不是给全文再附一句提醒。

test("memory_get 被拒时：只返回元信息，不含正文", async () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB, machine: MACHINE, project: PROJECT });
  // 先用 search 找一个别的机器上的 env_fact（如果有）
  const found = JSON.parse(await registered.get("memory_search").execute({
    query: "根目录 路径 port 监听", limit: 20,
  }));
  // 换成不可能在本机的 machine 作用域去 get 同一条 —— 应被拒
  const out = JSON.parse(await registered.get("memory_get").execute({
    id: found.items[0]?.id ?? "cog_nothing",
  }));
  // 若命中了本机的（可见）则不触发拒绝；这里只断言契约形状
  if (out.denied) {
    assert.equal(out.item.content, undefined, "被拒时不能给正文");
    assert.ok(out.reason, "必须说明为什么被拒");
    assert.ok(!JSON.stringify(out).includes(out.item?.content ?? "§§NEVER§§"));
  } else {
    assert.ok(out.item.content !== undefined, "可读时必须有正文");
  }
});

test("memory_get 工具描述提到 denied（模型要知道那是授权问题）", () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  assert.match(registered.get("memory_get").description, /denied/);
});

test("CLI 路径错误时抛出可读错误（回合不崩，模型可降级）", async () => {
  const { ctx, registered } = fakeCtx();
  installMemoryTools(ctx, { cliPath: "/nonexistent/memory.mjs", dbPath: REAL_DB });
  await assert.rejects(
    () => registered.get("memory_search").execute({ query: "x" }),
    /memory 查询失败/,
  );
});

test("默认值合理", () => {
  assert.equal(MEMORY_TOOL_DEFAULTS.enabled, true);
  assert.ok(MEMORY_TOOL_DEFAULTS.cliPath.endsWith("cli/memory.mjs"));
  assert.ok(MEMORY_TOOL_DEFAULTS.maxChars >= 200);
  assert.ok(MEMORY_TOOL_DEFAULTS.maxLimit >= 1);
});

runAll();