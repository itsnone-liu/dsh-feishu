/**
 * 真实链路验证：goal-tools 插件 → goal_cli.py → ~/.dsh-v3/data/goals.db
 *
 * 这不是单元测试（单测在 test/goal-tools.test.mjs 里 mock 掉了 execFile）。
 * 这个脚本真的调一次 CLI，验证 DSH 侧的薄适配能用。
 *
 * 用法：node test/goal-tools-live.mjs
 */
import { installGoalTools } from "../plugins/goal-tools.js";

const registered = new Map();
const tools = {
  register(def) {
    registered.set(def.name, def);
    return () => registered.delete(def.name);
  },
};

const ctx = {
  tools,
  logger: { warn() {} },
  inject(cb) {
    cb(ctx);
  },
};

installGoalTools(ctx, {
  repoRoot: "/root/project/workspace/cognitive-investor",
  dshV3Root: "/root/.dsh-v3",
});

console.log("已注册工具:", [...registered.keys()].join(", "));

const search = await registered.get("goal_search").execute({ query: "尾盘", limit: 10 }, {});
const parsed = JSON.parse(search);
console.log("goal_search →", parsed.goals.length, "条");
for (const g of parsed.goals) {
  console.log(`  ${g.id} [${g.status}] ${String(g.title).slice(0, 40)}`);
}

// ⚠️ search 默认按 updated_at 排序，active 目标可能不在前 N 条里
// ⇒ 直接用 list --status active 拿当前的 active 目标（验证 get 用的是真目标）。
const activeOut = JSON.parse(
  await registered.get("goal_search").execute({ query: "regime", limit: 10 }, {}),
);
const active = activeOut.goals.find((g) => g.status === "active");
if (!active) {
  console.log("没有 active 目标，跳过 get 验证");
} else {
  const detail = JSON.parse(await registered.get("goal_get").execute({ goal_id: active.id }, {}));
  console.log(`goal_get ${active.id} → status=${detail.goal.status} children=${detail.children.length} events=${detail.events.length}`);
}

// 反幻觉闸门：引用不存在的认知必须被拒
try {
  await registered.get("goal_propose").execute(
    {
      title: "验证闸门的测试目标",
      desired_state: "ds",
      why_contributes: "wc",
      cognition_refs: "nd_definitely_not_a_real_node",
      falsifier_or_retire: "fr",
    },
    {},
  );
  console.log("❌ 反幻觉闸门失效：非法认知引用竟然通过了");
  process.exit(1);
} catch (error) {
  console.log("✅ 反幻觉闸门生效:", String(error.message).slice(0, 90));
}
