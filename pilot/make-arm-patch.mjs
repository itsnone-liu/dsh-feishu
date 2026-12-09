#!/usr/bin/env node
/**
 * 生成三臂的 profile patch。
 *
 * 三臂的**唯一**差别是挂不挂两个记忆插件：
 *
 *   臂 none   —— 都不挂。测"基础模型自身的解决能力"（审阅要求的对照组）。
 *   臂 evolve —— 只挂 evolve。当前生产基线。
 *   臂 a1     —— **不挂 evolve**、只挂 a1-recall。
 *
 * ⚠️ 臂 a1 **必须关掉 evolve**：两边都注入 = 双份上下文，既不干净也不公平。
 * 这是本脚本存在的全部理由。
 *
 * 用法：
 *   node make-arm-patch.mjs <arm>      arm ∈ none | evolve | a1
 *   写到 pilot/homes/<arm>/profiles/feishu/cordis.patch.yml
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ARM = process.argv[2] ?? "a1";
if (!["none", "evolve", "a1"].includes(ARM)) {
  console.error("usage: node make-arm-patch.mjs {none|evolve|a1}");
  process.exit(64);
}

const PROD_PATCH = "/root/.dsh/profiles/feishu/cordis.patch.yml";
const prod = readFileSync(PROD_PATCH, "utf8");

/**
 * 从生产 patch 里去掉 evolve 那一行（连同它上面的注释块）。
 *
 * 生产 patch 里 evolve 的形式是：
 *   - id: evolve
 *     name: 'dsh-evolve'
 *     config:
 *       ...
 *
 * 去掉它之后 evolve 就**不被 patch 覆盖**——但它仍然是 bundle 挂载的！
 * 所以还要显式 disable。DSH 的 cordis patch 语法里，`- id: evolve` + `disabled: true`
 * 才是真正关掉它的办法。
 */
function stripEvolve(text) {
  // 去掉 `- id: evolve` 这一整段（到下一个顶层 `- id:` / `- insert:` 为止）
  return text.replace(
    /^# [^\n]*\n(?:#[^\n]*\n)*- id: evolve\n(?:[ \t]+[^\n]*\n)*/m,
    "",
  );
}

const header = [
  "# ─────────────────────────────────────────────────────────────────────",
  `# 小白马记忆试点 · 臂 ${ARM}`,
  "#",
  "# 由 pilot/make-arm-patch.mjs 从生产 patch 生成（2026-12-09）。",
  "# 改动只有一处：挂不挂两个记忆插件。",
  "#",
  ARM === "none"
    ? "#   臂 none：不挂 evolve、不挂 a1-recall ⇒ 基础模型自身能力。"
    : ARM === "evolve"
      ? "#   臂 evolve：挂 evolve（生产基线）、不挂 a1-recall。"
      : "#   臂 a1：**不挂 evolve**（否则双份注入）、挂 a1-recall。",
  "# ─────────────────────────────────────────────────────────────────────",
  "",
].join("\n");

let body = prod;
if (ARM !== "evolve") {
  body = stripEvolve(body);
}

/** 追加本臂特有的行。 */
const extra = [];
if (ARM === "none" || ARM === "a1") {
  // 显式关掉 evolve（bundle 挂载的，不 override 就还在）。
  extra.push(
    "",
    "# 臂 " + ARM + "：显式关闭 evolve。",
    "# bundle 挂载的插件必须显式 disable 才真正不挂——只去掉 override 不够。",
    "- id: evolve",
    "  name: 'dsh-evolve'",
    "  disabled: true",
    "",
  );
}
if (ARM === "a1") {
  extra.push(
    "# 臂 a1：分层召回注入器。每回合重新决定注入什么、替换掉已失效的。",
    "- insert:",
    "    - id: a1-recall",
    "      name: /root/dsh-ws/dsh-feishu/plugins/a1-recall.js",
    "      config:",
    `        enabled: true`,
    `        dbPath: /root/.dsh-learning/learning.db`,
    `        maxChars: 1200`,
    `        maxRows: 5`,
    `        usePlan: true`,
    "",
  );
}

const out = header + body + extra.join("\n");
const target = join(HERE, "homes", ARM, "profiles", "feishu");
mkdirSync(target, { recursive: true });
writeFileSync(join(target, "cordis.patch.yml"), out);
console.log(`wrote ${join(target, "cordis.patch.yml")} (${out.length} chars)`);
