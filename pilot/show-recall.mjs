#!/usr/bin/env node
/**
 * 在 MINGT 上看一次召回的完整结果（不经过 PowerShell 的 JSON 解析，
 * 避免中文编码坑）。
 *
 * 用法：node show-recall.mjs "问题"
 */
import { execFileSync } from "node:child_process";

const query = process.argv[2] || "dsh-learning 这个项目在哪个路径？仓库地址是什么？";
const cli = "D:\\dsh\\dsh-learning\\cli\\recall.mjs";

const out = execFileSync(process.execPath, [
  cli, "--json", "--chars", "1200", "--limit", "5", query,
], {
  encoding: "utf8",
  env: {
    ...process.env,
    DSH_LEARNING_HOME: "D:\\dsh\\learning",
    DSH_LEARNING_DB: "D:\\dsh\\learning\\learning.db",
  },
  maxBuffer: 1 << 20,
});

const o = JSON.parse(out);
console.log(`query : ${query}`);
console.log(`plan  : ${o.plan?.tier} / ${o.plan?.chars} / ${o.plan?.source}  (${o.plan?.why ?? ""})`);
console.log(`rows  : ${o.picked.length}   chars: ${o.chars}`);
for (const p of o.picked) {
  const head = String(p.content).replace(/\s+/g, " ").slice(0, 90);
  console.log(`  [${p.tier}/${p.kind}] ${head}`);
}