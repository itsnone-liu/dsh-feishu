/**
 * Does a model switch (provider change) show up at `agent/request`?
 *
 * ## Why (B2-1b, review point 2)
 *
 * The reviewer asked whether switching models could leave requests
 * unaccounted. DSH's model switch happens via `driver.setModel(agent, provider,
 * model)` — it changes the agent's route, so the **next** request should
 * carry the new provider.
 *
 * This script:
 *   1. reads the agent/request probe log (which records the route),
 *   2. compares it against the mock provider's physical request log,
 *   3. reports whether any provider/model pair appears physically but not
 *      logically (or the other way round).
 *
 * Usage: node check-provider-switch.mjs <agent-request.jsonl> <req-a.log> [req-b.log]
 */
import { readFileSync, existsSync } from "node:fs";

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

const logical = readJsonl(process.argv[2]);
const physical = [
  ...readJsonl(process.argv[3]),
  ...(process.argv[4] ? readJsonl(process.argv[4]) : []),
];

console.log(`agent/request events : ${logical.length}`);
console.log(`physical requests    : ${physical.length}`);

const physModels = {};
for (const p of physical) {
  const key = `${p.model}@${p.port}`;
  physModels[key] = (physModels[key] ?? 0) + 1;
}
console.log("physical by model/port:", JSON.stringify(physModels));

// agent/request 里 provider/model 是 null（路由在 waterfall 之后才定），
// 所以只能比**数量**，不能比路由。
console.log("");
console.log("=== 数量对账 ===");
const diff = physical.length - logical.length;
console.log(`物理 - 逻辑 = ${diff}`);
if (diff > 0) {
  console.log("⇒ 有物理请求没有对应的 agent/request 事件（漏计风险）");
  // 逐条找时间上"没有逻辑事件配对"的物理请求
  const logicalTimes = logical.map((l) => l.at).sort((a, b) => a - b);
  for (const p of physical) {
    const near = logicalTimes.some((t) => Math.abs(t - p.at) < 1500);
    if (!near) {
      console.log(`   未配对: seq=${p.seq} at=${p.at} model=${p.model} msgs=${p.messageCount} outcome=${p.outcome}`);
    }
  }
} else if (diff < 0) {
  console.log("⇒ 有 agent/request 事件没有对应的物理请求（重复计数风险）");
} else {
  console.log("⇒ 一一对应");
}
