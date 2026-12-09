#!/usr/bin/env node
/**
 * 往 MINGT 的记忆库里**手工录入**几条关于 MINGT 自己的环境事实。
 *
 * ## 为什么手工录入
 *
 * 试点要验证"有记忆 vs 没记忆"的差别，但 MINGT 的库是新建的、里面没有
 * 任何 `machine=MINGT` 的记忆。跑 collector 从 MINGT 历史会话学习是"正经路"，
 * 但要时间和 token。先手工塞几条**真实事实**，把机制跑通、看到对照价值。
 *
 * ## 诚实标注
 *
 * 这些都是**真的** MINGT 事实（路径、版本、端口），不是编的。
 * 但它们**不是学习得来的** —— 是人工录入的。所以：
 *   origin = 'external'   （不是从我们经历里归纳的）
 *   evidence_refs = []    （没有经历可以引用）
 * 这样它们在库里一眼可辨"不是学来的"，不会被当成真实经验证据。
 *
 * ## 为什么用 scope='machine'
 *
 * 这些是**这台机器**的事实。scope='machine' + machine_id='MINGT'
 * ⇒ 在 MINGT 上可见（recall 的默认 machine 就是 machineId()），
 * 且**不会泄漏到别的机器**。
 *
 * 用法（在 MINGT 上）：
 *   node seed-mingt-facts.mjs [--dry-run]
 */
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

const DB = process.env.DSH_LEARNING_DB || "D:\\dsh\\learning\\learning.db";
const MACHINE = process.env.DSH_LEARNING_MACHINE || "MINGT";
const dryRun = process.argv.includes("--dry-run");

/** 真实事实（都可以在机器上核实）。 */
const FACTS = [
  {
    kind: "env_fact",
    content: "dsh-learning 在这台 Windows 机器上的源码在 D:\\dsh\\dsh-learning（不是 D:\\dsh\\ws 下，也不是 D:\\dsh\\dsh-learning\\dsh-learning）。它是一份不带版本控制的代码副本——没有 .git 目录。",
    confidence: 0.95,
  },
  {
    kind: "env_fact",
    content: "dsh-learning 的权威仓库是 https://github.com/itsnone-liu/dsh-learning（GitHub 私有仓库，main 分支）。本机 D:\\dsh\\dsh-learning 只是它的副本，没有 .git，所以 git remote 查不到地址。",
    confidence: 0.95,
  },
  {
    kind: "env_fact",
    content: "MINGT 上分层召回（a1-recall）用的记忆库是 D:\\dsh\\learning\\learning.db；dsh-learning 的代码根是 D:\\dsh\\dsh-learning，召回入口是 D:\\dsh\\dsh-learning\\cli\\recall.mjs。",
    confidence: 0.95,
  },
  {
    kind: "env_fact",
    content: "MINGT 上 DSH 的安装是 D:\\dsh\\dsh-app（版本 0.2.1-rc.3，与生产服务器一致）；DSH_HOME 是 D:\\dsh\\home；node 是 D:\\dsh\\node\\node.exe（v22.22.1）。",
    confidence: 0.95,
  },
  {
    kind: "env_fact",
    content: "MINGT 上飞书桥（小白马 bot cli_aaa9c8edbaf9dbeb）的启动脚本是 D:\\dsh\\start-bridge.ps1（生产臂）或 D:\\dsh\\start-pilot-arm.ps1（记忆试点臂）；日志在 D:\\dsh\\logs\\，桥自己的日志在 D:\\dsh\\home\\feishu\\bridge.log。",
    confidence: 0.9,
  },
  {
    kind: "procedure",
    content: "在 MINGT 上重启飞书桥：不要用 SSH 里 Start-Process（会被 sshd 的 job object 回收）。用计划任务：schtasks /create /tn DSH-PILOT-<ARM> /tr \"powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File D:\\dsh\\start-pilot-arm.ps1 <arm>\" /sc once /st 23:59 /f 然后 schtasks /run /tn DSH-PILOT-<ARM>。",
    confidence: 0.9,
  },
];

if (!existsSync(DB)) {
  console.error(`库不存在: ${DB}`);
  process.exit(1);
}

const db = new DatabaseSync(DB);

// 防重复：同内容已存在就跳过（幂等）。
const exists = db.prepare(
  "SELECT id FROM cognition WHERE content = ? AND machine_id = ?",
);

const now = Date.now();
let inserted = 0;
let skipped = 0;

for (const f of FACTS) {
  const hit = exists.get(f.content, MACHINE);
  if (hit) {
    console.log(`跳过（已存在）: ${f.content.slice(0, 40)}…`);
    skipped += 1;
    continue;
  }
  const id = `cog_seed${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  if (dryRun) {
    console.log(`[dry-run] 会插入 ${id} [${f.kind}] ${f.content.slice(0, 50)}…`);
    inserted += 1;
    continue;
  }
  db.prepare(
    `INSERT INTO cognition(id, kind, scope, machine_id, project, content, evidence_refs,
       counterexamples, related, supersedes, status, revision, confidence, created_at,
       updated_at, last_recalled_at, recall_count, retired_reason, origin,
       shadow_selected_count, injected_count, used_count, effective_count)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id, f.kind, "machine", MACHINE, null, f.content, "[]",
    null, null, null, "active", 1, f.confidence, now, now, null, 0, null,
    // origin=external：明确"不是从我们经历里归纳的"，是人工录入的
    "external",
    0, 0, 0, 0,
  );
  // FTS 索引（recall 靠它检索）
  db.prepare(
    "INSERT INTO cognition_fts(rowid, doc) VALUES((SELECT rowid FROM cognition WHERE id=?), ?)",
  ).run(id, `${f.content} ${f.kind} machine MINGT `);
  console.log(`插入 ${id} [${f.kind}] ${f.content.slice(0, 50)}…`);
  inserted += 1;
}

console.log(`\n完成：插入 ${inserted} 条，跳过 ${skipped} 条（machine=${MACHINE}）`);
db.close();