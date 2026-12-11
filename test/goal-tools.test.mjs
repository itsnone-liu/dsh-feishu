/**
 * goal_search / goal_get / goal_propose / goal_revise / goal_set_status 的测试。
 *
 * 这些断言守的是：
 *   - 五个工具都被注册（名字正确）
 *   - 重复安装不抛 "already registered"（幂等）
 *   - 参数校验：空 query 抛错、非法 status 抛错
 *   - CLI 失败时错误信息可读
 *   - mock 掉 execFile 验证传给 CLI 的参数正确
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installGoalTools,
  GOAL_TOOL_DEFAULTS,
  GoalTools,
  truncateResult,
} from "../plugins/goal-tools.js";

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

/** 假的 execFile：记录调用，返回可控 JSON。 */
/**
 * 一个**临时**目标库路径。
 *
 * 2026-12-11 起写操作必须显式指定 CI_GOALS_DB（否则拒绝执行），
 * 而插件只有在配了 goalsDb 时才会设这个环境变量。
 * ⇒ 凡是会走到 CLI 写路径的测试，都必须给一个临时库，
 *   否则要么被写守卫拦下，要么污染真实目标库。
 */
function tmpGoalsDb() {
  return join(mkdtempSync(join(tmpdir(), "goal-tools-test-")), "goals.db");
}

function mockExecFileBehavior(fn) {
  // 我们在模块导入**之前**没法 mock execFile（它是静态 import）。
  // 所以 mock 测试通过直接调 execute 并手动构造 runCli 的结果来验证。
  // 参数拼装正确性的验证走 execute 的返回。
  return fn;
}

const REAL_REPO = "/root/project/workspace/cognitive-investor";

// ── 注册契约 ──────────────────────────────────────────────────────

test("注册七个工具，名字符合 OpenAI 兼容端点的函数名规范", () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  assert.deepEqual(
    [...registered.keys()].sort(),
    ["goal_get", "goal_merge", "goal_propose", "goal_reparent", "goal_revise",
      "goal_search", "goal_set_status"],
  );
  for (const name of registered.keys()) {
    assert.match(name, /^[a-z][a-z0-9_]*$/, `${name} 不符合函数名规范`);
  }
});

test("每个工具都声明 output（DSH register 的硬要求，缺了会 TypeError）", () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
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
  assert.equal(installGoalTools(ctx, { enabled: false }), null);
  assert.equal(registered.size, 0);
});

test("tools 服务不可用时不抛异常，只警告", () => {
  const warnings = [];
  const ctx = { get: () => undefined, logger: { warn: (m) => warnings.push(m) } };
  assert.equal(installGoalTools(ctx, {}), null);
  assert.ok(warnings.length > 0);
});

// ── 幂等 ──────────────────────────────────────────────────────────

test("重复安装不抛 already registered（同一 ctx 装两次）", () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  assert.equal(registered.size, 7);
  // 第二次安装：应直接返回空 disposer，不抛异常
  const r = installGoalTools(ctx, { repoRoot: REAL_REPO });
  assert.ok(typeof r === "function" || r === null);
  assert.equal(registered.size, 7, "不应新增注册");
});

// ── 参数校验 ──────────────────────────────────────────────────────

test("goal_search: 空 query 抛错", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  await assert.rejects(
    () => registered.get("goal_search").execute({ query: "  " }),
    /query 不能为空/,
  );
});

test("goal_get: 空 goal_id 或格式不对抛错", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  await assert.rejects(() => registered.get("goal_get").execute({ goal_id: "" }), /goal_id 不能为空/);
  await assert.rejects(() => registered.get("goal_get").execute({ goal_id: "bad_id" }), /格式不对/);
});

test("goal_propose: 缺少必填字段抛错", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  const exec = registered.get("goal_propose").execute;
  await assert.rejects(() => exec({ title: "x" }), /title 不能为空|desired_state 不能为空|why_contributes 不能为空|cognition_refs 不能为空|falsifier_or_retire 不能为空/);
  await assert.rejects(() => exec({ title: "x", desired_state: "x" }), /why_contributes 不能为空|cognition_refs 不能为空|falsifier_or_retire 不能为空/);
  await assert.rejects(() => exec({
    title: "x", desired_state: "x", why_contributes: "x",
    cognition_refs: "", falsifier_or_retire: "x",
  }), /需要给出依据/);
});

test("goal_revise: 至少给一个要改的字段", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  await assert.rejects(
    () => registered.get("goal_revise").execute({ goal_id: "gl_test" }),
    /至少要给一个要修订的字段/,
  );
});

test("goal_set_status: 非法 status 抛错", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  await assert.rejects(
    () => registered.get("goal_set_status").execute({ goal_id: "gl_test", status: "deleted" }),
    /非法的 status/,
  );
});

test("goal_set_status: retired 必须有 reason", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  await assert.rejects(
    () => registered.get("goal_set_status").execute({ goal_id: "gl_test", status: "retired" }),
    /retired 必须给 reason/,
  );
});

// ── CLI 参数正确性（mock runCli 通过验证 execute 的逻辑，即参数拼装） ──

// 由于 execute 内部调用 runCli，而 runCli 调真实的 execFileAsync，
// 我们这里通过给一个"不存在的 repoRoot + 不存在的 pythonBin"来触发 CLI 失败，
// 验证的是：参数校验通过后确实会拼出正确的 CLI 参数然后调用 python。
// 更深层的 mock 需要 mock execFile，但 import 是静态的无法在运行时替换。
// 这里的思路跟 memory-tools.test.mjs 一致：验证失败路径的错误信息可读。

test("CLI 不可达时抛出可读错误（回合不崩，模型可降级）", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: "/nonexistent", pythonBin: "/nonexistent/python3" });
  await assert.rejects(
    () => registered.get("goal_search").execute({ query: "test" }),
    /目标 CLI 调用失败/,
  );
});

/**
 * ⚠️ 回归锁（2026-12-11 真实链路验证发现的缺陷）。
 *
 * goal_cli.py 的契约是：失败时 **stdout** 是 `{"ok":false,"error":"中文原因"}`，
 * 退出码 2。而 execFile 在退出码非 0 时抛错，stdout 仍然可用——
 * 但只取 error.stderr/error.message 会丢掉那条中文原因，
 * 只剩 "Command failed: python3 -m ci.v3.goal_cli propose ..." 的命令行回显。
 *
 * 实测症状：反幻觉闸门明明触发了"引用了不存在的认知"，
 * 插件抛出的却是命令行回显，模型看不懂发生了什么。
 *
 * ⇒ 必须从 stdout 里把 ok:false 的 error 字段取出来当真正的原因。
 */
test("CLI 以非零码失败时，错误原因取自 stdout 的 ok:false.error（不是命令行回显）", async () => {
  const { ctx, registered } = fakeCtx();
  // 用真实的 CLI 与一个必然被拒的认知引用 ⇒ CLI 会以退出码 2 失败，
  // 且 stdout 里带着中文原因。
  installGoalTools(ctx, {
    repoRoot: REAL_REPO,
    dshV3Root: process.env.DSH_V3_ROOT ?? "/root/.dsh-v3",
    // ⚠️ 必须给临时库：写操作没有显式 CI_GOALS_DB 会被拒
    //    （防止手工验证污染真实目标库），走不到"引用不存在"那条路径。
    goalsDb: tmpGoalsDb(),
  });
  await assert.rejects(
    () => registered.get("goal_propose").execute({
      title: "回归测试用目标",
      desired_state: "ds",
      why_contributes: "wc",
      cognition_refs: "nd_definitely_not_a_real_node_xxx",
      falsifier_or_retire: "fr",
    }),
    /引用了不存在的认知/,
    "错误信息必须是 CLI 给的中文原因，不能是命令行回显",
  );
});

test("CLI 失败时错误信息不含命令行回显（避免噪声淹没原因）", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO, goalsDb: tmpGoalsDb() });
  await assert.rejects(
    () => registered.get("goal_propose").execute({
      title: "回归测试用目标",
      desired_state: "ds",
      why_contributes: "wc",
      cognition_refs: "nd_definitely_not_a_real_node_xxx",
      falsifier_or_retire: "fr",
    }),
    (error) => !/Command failed/.test(String(error.message)),
    "不应该把 'Command failed: python3 -m ci.v3.goal_cli ...' 当成错误原因",
  );
});

// ── 参数拼装：mock execFile 验证传给 CLI 的参数 ─────────────────────

// 我们用动态 import + 模块缓存来 mock execFile。
// 思路：构造一个假的 runCli 行为——但 execute 内部紧耦合 runCli。
// 实际验证策略：通过给合法参数但 repoRoot="/nonexistent"，
// 触发 execFile ENOENT 错误，然后检查错误信息包含 CLI 调用失败字样，
// 这确认了参数校验通过后走到了 execFileAsync 调用。

// ── 独立挂载（Service 类） ─────────────────────────────────────────

/**
 * 假的 cordis Context（和 cognition-note.test.mjs 同款）。
 */
function fakeServiceCtx(registered, onInject) {
  return {
    reflect: { provide: () => {} },
    inject: (deps, cb) => {
      onInject?.(deps);
      const toolsService = {
        register: (def) => { registered.set(def.name, def); return () => registered.delete(def.name); },
      };
      cb({ tools: toolsService, register: toolsService.register });
    },
    logger: { warn: () => {}, info: () => {} },
  };
}

test("可以独立挂载：GoalTools 用 ctx.inject 注册七个工具", () => {
  const registered = new Map();
  let injected = null;
  const ctx = fakeServiceCtx(registered, (deps) => { injected = deps; });
  const plugin = new GoalTools(ctx, { repoRoot: REAL_REPO });
  assert.ok(plugin, "插件实例");
  assert.deepEqual(injected, ["tools"], "必须用 ctx.inject（不能直接取 ctx.tools）");
  assert.deepEqual(
    [...registered.keys()].sort(),
    ["goal_get", "goal_merge", "goal_propose", "goal_reparent", "goal_revise",
      "goal_search", "goal_set_status"],
  );
});

test("独立挂载时 enabled:false 不注册任何东西", () => {
  const registered = new Map();
  let called = false;
  const ctx = fakeServiceCtx(registered, () => { called = true; });
  new GoalTools(ctx, { enabled: false });
  assert.equal(called, false);
  assert.equal(registered.size, 0);
});

// ── 目标结构重组（reparent / merge）────────────────────────────

test("goal_reparent: 改父目标，参数校验通过", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  const def = registered.get("goal_reparent");
  assert.ok(def, "goal_reparent 必须被注册");
  // 参数缺失要抛错（不是静默通过）
  await assert.rejects(
    () => def.execute({ goal_id: "gl_abc" }),
    /parent_ids 不能省略/,
    "省略 parent_ids 必须报错（空字符串才是清空）",
  );
  await assert.rejects(
    () => def.execute({ goal_id: "not_a_goal_id", parent_ids: "gl_x" }),
    /格式不对/,
  );
});

test("goal_merge: 合并需要 ids 与 into", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  const def = registered.get("goal_merge");
  assert.ok(def, "goal_merge 必须被注册");
  await assert.rejects(() => def.execute({ into: "gl_abc" }), /ids 不能为空/);
  await assert.rejects(() => def.execute({ ids: "gl_a" }), /into 不能为空/);
  await assert.rejects(
    () => def.execute({ ids: "gl_a", into: "bad_id" }),
    /格式不对/,
  );
});

// ── 依据的两种形态（2026-12-11 审阅修正）────────────────────────

test("goal_propose: 有 evidence_note 时不需要 cognition_refs", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  const def = registered.get("goal_propose");
  // 参数校验阶段就该通过（不再强制 cognition_refs）
  let threw = null;
  try {
    await def.execute({
      title: "探索性方向",
      desired_state: "x",
      why_contributes: "y",
      evidence_basis: "hypothesis",
      evidence_note: "假设资金行为在特定条件下反转",
      falsifier_or_retire: "z",
    }, {});
  } catch (error) {
    threw = error;
  }
  // 可能因为 CLI 失败抛错，但**不能**是"必须有认知引用"那一类
  if (threw) {
    assert.ok(
      !/cognition_refs 不能为空/.test(String(threw.message)),
      "不应该再强制要求 cognition_refs",
    );
    assert.ok(
      !/需要给出依据/.test(String(threw.message)),
      "给了 evidence_note 就不该再报'需要给出依据'",
    );
  }
});

test("goal_propose: 两种依据都没给 ⇒ 报'需要给出依据'", async () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  const def = registered.get("goal_propose");
  await assert.rejects(
    () => def.execute({
      title: "无依据",
      desired_state: "x",
      why_contributes: "y",
      falsifier_or_retire: "z",
    }, {}),
    /需要给出依据/,
  );
});

test("goal_revise 的说明里必须写明 cognition_refs 是替换不是追加", () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  const def = registered.get("goal_revise");
  const desc = `${def.description} ${def.parameters.properties.cognition_refs.description}`;
  assert.match(desc, /替换/, "必须说明是替换");
  assert.ok(!/会合并进已有引用/.test(desc), "不能再说会合并");
});

// ── 只读模式（2026-12-11 账本归属决定）────────────────────────
//
// 小白马是唯一权威账本，处暑的 feishu profile 改成只读。
// 只读不能只靠"约定"——如果这边还挂着写工具，Agent 就能写本机那份副本，
// 于是又出现"两个各自写的账本"（这正是 12-11 分叉的原因）。
//
// ⇒ 只读模式下**根本不注册**写工具：模型看不见就不会试。

test("readOnly=true 时只注册查询工具，不注册任何写工具", () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO, readOnly: true });
  const names = [...registered.keys()].sort();
  assert.deepEqual(names, ["goal_get", "goal_search"], "只读模式下只有两个查询工具");
  for (const writeTool of ["goal_propose", "goal_revise", "goal_set_status",
                            "goal_reparent", "goal_merge"]) {
    assert.equal(registered.has(writeTool), false, `${writeTool} 不该被注册`);
  }
});

test("readOnly=false（默认）时注册全部七个工具", () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });
  assert.equal(registered.size, 7);
  for (const t of ["goal_search", "goal_get", "goal_propose", "goal_revise",
                   "goal_set_status", "goal_reparent", "goal_merge"]) {
    assert.ok(registered.has(t), `${t} 必须被注册`);
  }
});

// ── 默认值 ─────────────────────────────────────────────────────────

test("默认值合理", () => {
  assert.equal(GOAL_TOOL_DEFAULTS.enabled, true);
  assert.equal(GOAL_TOOL_DEFAULTS.repoRoot, REAL_REPO);
  assert.equal(GOAL_TOOL_DEFAULTS.pythonBin, "python3");
  assert.ok(GOAL_TOOL_DEFAULTS.maxChars >= 500);
  assert.ok(GOAL_TOOL_DEFAULTS.timeoutMs >= 10_000);
});

// ── 工具描述包含关键语义 ───────────────────────────────────────────

test("工具描述传达关键语义", () => {
  const { ctx, registered } = fakeCtx();
  installGoalTools(ctx, { repoRoot: REAL_REPO });

  // goal_propose 要提到认知引用的硬要求
  assert.match(registered.get("goal_propose").description, /cognition_refs|cognition refs|认知引用/);
  // goal_propose 要提到目标 vs 任务的区别
  assert.match(registered.get("goal_propose").description, /不是用户布置|长期方向/);
  // goal_set_status 要提到退役是合法决定
  assert.match(registered.get("goal_set_status").description, /合法|硬撑/);
  // goal_set_status 要提到 suspended 不是没价值
  assert.match(registered.get("goal_set_status").description, /休眠|suspended.*不代表|没价值/);
});

runAll();
// ── 裁剪：按结构而不是按字符（2026-12-11 小白马实测发现的缺陷）──────
//
// 原来用 `JSON.stringify(out).slice(0, maxChars)` 裁剪，会从 JSON **中间**截断，
// 产出**非法 JSON**：
//   "SyntaxError: Bad control character in string literal in JSON at position 4000"
// 模型拿到坏 JSON 只能当噪声丢掉 ⇒ 工具白调一次。
// ⇒ 裁剪必须按**结构**（砍列表项）做，产出的始终是合法 JSON。

test("结果超长时按结构裁剪，产出仍是合法 JSON（不能按字符切）", () => {
  const big = {
    ok: true,
    goals: Array.from({ length: 30 }, (_, i) => ({
      id: `gl_${i}`,
      title: "很长的标题".repeat(30),
      desired_state: "很长的期望状态".repeat(30),
    })),
  };
  const text = truncateResult(big, 2000);
  assert.doesNotThrow(() => JSON.parse(text), "裁剪后必须仍是合法 JSON");
  const parsed = JSON.parse(text);
  assert.ok(parsed.ok);
  assert.ok(parsed.truncated, "必须说明已截断");
  assert.ok(parsed.truncated.total > parsed.truncated.shown, "必须说明一共多少条");
  assert.ok(text.length <= 2000, `裁剪后长度应不超过上限，实际 ${text.length}`);
});

test("未超长时原样返回（不添加截断标记）", () => {
  const small = { ok: true, goals: [{ id: "gl_1", title: "短" }] };
  const text = truncateResult(small, 4000);
  const parsed = JSON.parse(text);
  assert.equal(parsed.truncated, undefined);
  assert.equal(parsed.goals.length, 1);
});

test("单条就超限时退到摘要（仍是合法 JSON，且说清怎么缩小范围）", () => {
  const huge = { ok: true, goals: [{ id: "gl_x", title: "超长".repeat(2000) }] };
  const text = truncateResult(huge, 500);
  const parsed = JSON.parse(text);
  assert.ok(parsed.ok);
  assert.ok(parsed.truncated);
  assert.ok(parsed.truncated.note.includes("goal_search") || parsed.truncated.note.includes("查询条件"));
  assert.ok(text.length <= 500);
});
