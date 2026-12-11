/**
 * Live verification of the goal tools on MINGT (Windows).
 *
 * Same shape as test/goal-tools-live.mjs, but pointing at the MINGT paths:
 *   repoRoot  = D:\dsh\ci\cognitive-investor
 *   goalsDb   = D:\dsh\ci\data\goals.db
 *   dshV3Root = D:\dsh\ci
 *
 * Run: node D:\dsh\ci\goal-tools-live-mingt.mjs
 */
import { installGoalTools } from "file:///D:/dsh/dsh-feishu/plugins/goal-tools.js";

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
  repoRoot: "D:\\dsh\\ci\\cognitive-investor",
  pythonBin: "python",
  dshV3Root: "D:\\dsh\\ci",
  goalsDb: "D:\\dsh\\ci\\data\\goals.db",
});

console.log("registered:", [...registered.keys()].join(", "));

const search = JSON.parse(
  await registered.get("goal_search").execute({ query: "regime", limit: 10 }, {}),
);
console.log("goal_search ->", search.goals.length, "goals");
for (const g of search.goals) {
  console.log(`  ${g.id} [${g.status}]`);
}

const active = search.goals.find((g) => g.status === "active");
if (active) {
  const detail = JSON.parse(
    await registered.get("goal_get").execute({ goal_id: active.id }, {}),
  );
  console.log(`goal_get ${active.id} -> status=${detail.goal.status} events=${detail.events.length}`);
} else {
  console.log("no active goal found");
}

// Anti-hallucination gate must reject a fabricated cognition id.
try {
  await registered.get("goal_propose").execute(
    {
      title: "probe",
      desired_state: "ds",
      why_contributes: "wc",
      cognition_refs: "nd_definitely_not_real",
      falsifier_or_retire: "fr",
    },
    {},
  );
  console.log("FAIL: gate did not reject the fake cognition ref");
  process.exit(1);
} catch (error) {
  console.log("OK gate rejected:", String(error.message).slice(0, 80));
}
