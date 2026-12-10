/**
 * reflection_opportunity 工具的测试（方案 §6.2 / §6.3）。
 *
 * ## 守的是什么
 *
 * 1. **程序不做判定**（§6.2）：类型、摘要、证据都由 Agent 给，
 *    程序只校验合法性、存下来、合并重复。
 * 2. **作用域只从 Runtime 配置来** —— 工具参数里**没有** project/machine，
 *    模型不能自行指定写到哪个项目/机器。
 * 3. **误报的引导**：工具描述里必须说清什么**不算**机会
 *    （结束普通会话 ≠ 项目完成；工具失败多 ≠ 认知瓶颈）。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ReflectionOpportunity,
  installOpportunityTools,
  OPPORTUNITY_TOOL_DEFAULTS,
  TYPES,
} from "../plugins/reflection-opportunity.js";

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

const REAL_CLI = "/root/dsh-ws/dsh-learning/cli/reflect.mjs";
/** 生产学习库（只读路径用它；写路径用临时库）。 */
const REAL_DB = "/root/.dsh-learning/learning.db";
const MACHINE = "RainYun-c438TDGn@a12679365b7f";
const PROJECT = "stock-selector-v2";

function tmpDb() {
  return join(mkdtempSync(join(tmpdir(), "dl-opp-")), "l.db");
}

// ── 注册契约 ──────────────────────────────────────────────────────

test("注册两个工具，名字符合函数名规范", () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, { cliPath: REAL_CLI, dbPath: tmpDb() });
  assert.deepEqual([...registered.keys()].sort(), ["reflection_opportunity", "reflection_opportunity_list"]);
  for (const name of registered.keys()) {
    assert.match(name, /^[a-z][a-z0-9_]*$/);
  }
});

test("每个工具都声明 output（DSH register 的硬要求）", () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, { cliPath: REAL_CLI, dbPath: tmpDb() });
  for (const [name, def] of registered) {
    assert.ok(def.output, `${name} 缺 output`);
    assert.equal(typeof def.output.render, "function");
    assert.equal(typeof def.execute, "function");
    assert.ok(def.description.length > 40, `${name} 说明太短`);
  }
});

test("enabled:false 时完全不注册", () => {
  const { ctx, registered } = fakeCtx();
  assert.equal(installOpportunityTools(ctx, { enabled: false }), null);
  assert.equal(registered.size, 0);
});

test("tools 服务不可用时不抛异常，只警告", () => {
  const warnings = [];
  const ctx = { get: () => undefined, logger: { warn: (m) => warnings.push(m) } };
  assert.equal(installOpportunityTools(ctx, {}), null);
  assert.ok(warnings.length > 0);
});

// ── 参数约束 ──────────────────────────────────────────────────────

test("工具参数里没有 machine/project —— 模型不能自行扩大作用域", () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, { cliPath: REAL_CLI, dbPath: tmpDb() });
  for (const [name, def] of registered) {
    const props = Object.keys(def.parameters.properties ?? {});
    assert.ok(!props.includes("machine"), `${name} 不应暴露 machine`);
    assert.ok(!props.includes("project"), `${name} 不应暴露 project`);
    assert.ok(!props.includes("scope"), `${name} 不应暴露 scope`);
  }
});

test("type 是枚举，非法类型被 schema 挡住", () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, { cliPath: REAL_CLI, dbPath: tmpDb() });
  const props = registered.get("reflection_opportunity").parameters.properties;
  assert.deepEqual(props.type.enum, TYPES);
  assert.ok(!props.type.enum.includes('periodic_review'),
    "periodic_review 是**系统**的周期回顾，不是 Agent 报告的");
});

test("type / summary 必填，且不接受额外字段", () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, { cliPath: REAL_CLI, dbPath: tmpDb() });
  assert.deepEqual(
    registered.get("reflection_opportunity").parameters.required,
    ["type", "summary"],
  );
  for (const def of registered.values()) {
    assert.equal(def.parameters.additionalProperties, false);
  }
});

test("空 summary / 非法 type / 超长 summary 被拒", async () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, { cliPath: REAL_CLI, dbPath: tmpDb() });
  const exec = registered.get("reflection_opportunity").execute;
  await assert.rejects(() => exec({ type: "project_completed", summary: "  " }), /summary 不能为空/);
  await assert.rejects(() => exec({ type: "bogus", summary: "x" }), /type 必须是/);
  await assert.rejects(
    () => exec({ type: "project_completed", summary: "x".repeat(900) }),
    /超过 800 字符/,
  );
});

// ── 误报引导 ──────────────────────────────────────────────────────

test("工具描述说清了什么不算机会", () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, { cliPath: REAL_CLI, dbPath: tmpDb() });
  const d = registered.get("reflection_opportunity").description;
  assert.match(d, /普通会话/, "要说清结束普通会话不算");
  assert.match(d, /文件/, "要说清改完一个文件不算");
  assert.match(d, /权限|限流|缺数据/, "要说清工具失败多不等于认知瓶颈");
  assert.match(d, /拿不准就别报/, "要说清拿不准就别报");
});

// ── 真实调用 ──────────────────────────────────────────────────────

test("报告一次机会：写入成功并返回 id", async () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, {
    cliPath: REAL_CLI, dbPath: tmpDb(), machine: MACHINE, project: PROJECT,
  });
  const raw = await registered.get("reflection_opportunity").execute({
    type: "project_completed",
    summary: `测试：机会工具写入 ${Date.now()}`,
    stage: "s1",
  });
  const out = JSON.parse(raw);
  assert.equal(out.ok, true);
  assert.equal(out.action, "inserted");
  assert.match(out.id, /^opp_/);
});

test("同一件事重复报告：合并，不新建", async () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, {
    cliPath: REAL_CLI, dbPath: tmpDb(), machine: MACHINE, project: PROJECT,
  });
  const args = {
    type: "project_bottleneck",
    summary: "测试：重复报告应合并",
    stage: "s1",
  };
  const first = JSON.parse(await registered.get("reflection_opportunity").execute(args));
  const second = JSON.parse(await registered.get("reflection_opportunity").execute(args));
  assert.equal(first.action, "inserted");
  assert.equal(second.action, "reinforced");
  assert.equal(second.id, first.id, "同一件事是同一个 id");
  assert.ok(second.note, "要告诉模型这是合并");
});

test("reflection_opportunity_list 返回机会列表", async () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, {
    cliPath: REAL_CLI, dbPath: tmpDb(), machine: MACHINE, project: PROJECT,
  });
  await registered.get("reflection_opportunity").execute({
    type: "cognitive_lead",
    summary: "测试：列表应能看到自己报的",
  });
  const out = JSON.parse(await registered.get("reflection_opportunity_list").execute({ limit: 5 }));
  assert.equal(out.ok, true);
  assert.ok(out.total >= 1);
});

test("CLI 路径错误时抛出可读错误（回合不崩）", async () => {
  const { ctx, registered } = fakeCtx();
  installOpportunityTools(ctx, { cliPath: "/nonexistent/reflect.mjs", dbPath: tmpDb() });
  await assert.rejects(
    () => registered.get("reflection_opportunity").execute({
      type: "project_completed", summary: "x",
    }),
    /反思机会接口失败/,
  );
});


/**
 * 假的 cordis Context（独立挂载用）。
 *
 * `reflect` 是 cordis 的 Service 基类构造函数会调的
 * （`this.ctx.reflect.provide(name, self, check)`）—— 少了它就抛
 * "Cannot read properties of undefined (reading 'provide')"。
 */
function fakeServiceCtx(registered) {
  return {
    reflect: { provide: () => {} },
    inject: (deps, cb) => {
      const toolsService = {
        register: (def) => { registered.set(def.name, def); return () => registered.delete(def.name); },
      };
      cb({ tools: toolsService, register: toolsService.register });
    },
    logger: { warn: () => {}, info: () => {} },
  };
}

test("默认值合理", () => {
  assert.equal(OPPORTUNITY_TOOL_DEFAULTS.enabled, true);
  assert.ok(OPPORTUNITY_TOOL_DEFAULTS.cliPath.endsWith("cli/reflect.mjs"));
});

// ── 独立挂载（CI profile 的用法）────────────────────────────────────
//
// ⚠️ CI profile（MINGT）**不挂 a1-recall** —— 如果这个工具只能通过
// a1-recall 挂载，它在 CI 上就不可用，而 CI 恰恰最需要它。

test("可以独立挂载：ReflectionOpportunity 用 ctx.inject 注册工具", async () => {
  const { ReflectionOpportunity } = await import("../plugins/reflection-opportunity.js");
  const registered = new Map();
  const ctx = {
    reflect: { provide: () => {} },
    inject: (deps, cb) => {
      const toolsService = {
        register: (def) => { registered.set(def.name, def); return () => registered.delete(def.name); },
      };
      cb({ tools: toolsService, register: toolsService.register });
    },
    logger: { warn: () => {}, info: () => {} },
  };
  new ReflectionOpportunity(ctx, { cliPath: REAL_CLI, dbPath: REAL_DB });
  assert.deepEqual([...registered.keys()].sort(),
    ["reflection_opportunity", "reflection_opportunity_list"]);
});

runAll();
