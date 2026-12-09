#!/usr/bin/env node
/**
 * 生成 MINGT 上的三臂 profile patch。
 *
 * 与服务器上的版本同构，但**路径是 Windows 的**（D:\dsh\...）。
 *
 * 三臂的唯一差别：
 *   臂 none   —— 不挂 evolve、不挂 a1-recall
 *   臂 evolve —— 只挂 evolve（当前生产基线）
 *   臂 a1     —— **不挂 evolve**、只挂 a1-recall
 *
 * ⚠️ 臂 a1 必须关掉 evolve：两边都注入 = 双份上下文。
 *
 * 用法：
 *   node make-mingt-arms.mjs > arms.yml
 *   # arms.yml 里用 ---ARM--- 分隔三臂
 */
import { readFileSync } from "node:fs";

const MINGT_PROFILE = "/tmp/mingt-base-patch.yml";
const base = readFileSync(MINGT_PROFILE, "utf8");

/**
 * 关掉 evolve。
 *
 * ⚠️ 第一版写错过：把 `disabled: true` 插在 `name:` 后面，但缩进给了 4 空格
 * （应该是 2，和 `name:` 同级）⇒ YAML 直接报
 * "bad indentation of a mapping entry"。
 *
 * 现在用**已验证过的做法**（与服务器侧 pilot 同构）：
 * 把 evolve 那一整段**删掉**，再在末尾追加一个独立的
 * `- id: evolve` + `disabled: true` 行。
 * 这样不依赖原段的内部结构（config 里可能有任意嵌套）。
 */
function disableEvolve(text) {
  const stripped = text.replace(
    /^# [^\n]*\n(?:#[^\n]*\n)*- id: evolve\n(?:[ \t]+[^\n]*\n)*/m,
    "",
  );
  return `${stripped}\n# 臂：显式关闭 evolve（bundle 挂载的必须显式 disable）。\n- id: evolve\n  name: 'dsh-evolve'\n  disabled: true\n`;
}

/** 挂上 a1-recall 插件（在 feishu-bridge 那一段后面）。 */
function addA1(text) {
  const row = [
    "",
    "    # ── A1 记忆试点第三臂：分层召回注入器（2026-12-09）──",
    "    # 与 evolve **互斥**：两边都注入 = 双份上下文。",
    "    - id: a1-recall",
    "      name: D:\\dsh\\dsh-feishu\\plugins\\a1-recall.js",
    "      config:",
    "        enabled: true",
    "        cliPath: D:\\dsh\\dsh-learning\\cli\\recall.mjs",
    "        dbPath: D:\\dsh\\learning\\learning.db",
    "        learningRoot: D:\\dsh\\dsh-learning",
    "        memoryCliPath: D:\\dsh\\dsh-learning\\cli\\memory.mjs",
    "        memoryTools: true",
    "        maxChars: 1200",
    "        usePlan: true",
    "",
  ].join("\n");
  // 插在 feishu-bridge 的 config 之后。
  return text.replace(
    /(    - id: feishu-bridge\n      name: D:\\dsh\\dsh-feishu\\src\\index\.js\n      config:\n        configFile: ''\n)/,
    "$1" + row,
  );
}

const arms = {
  none: disableEvolve(base),
  evolve: base,
  a1: disableEvolve(addA1(base)),
};

for (const [name, text] of Object.entries(arms)) {
  console.log(`---ARM:${name}---`);
  console.log(text);
}
