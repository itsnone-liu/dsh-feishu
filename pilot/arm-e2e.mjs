#!/usr/bin/env node
/**
 * 三臂对照的端到端验证 —— **真桥 + 真 agent + 真记忆库**。
 *
 * ## 为什么用 mock transport 而不是飞书
 *
 * 桥的飞书通道需要"用户发消息"，而 bot **收不到自己发的消息**（飞书不回显
 * bot 自己的消息），所以没法用 API 自己驱动自己。
 * 而 mock transport 是**同一个桥代码路径**，只是把入站换成脚本——
 * 出站卡片、session 事件流、插件钩子全都一样。
 *
 * 这跟 2026-10-25 的隔离复现用的是同一套手法（mock transport + 真 agent +
 * 受控模型），那次实测证明这条路径能复现真实故障。
 *
 * ## 三臂各跑一遍，比对注入差异
 *
 *   臂 none   —— 不挂 evolve、不挂 a1 ⇒ 基础模型自身能力
 *   臂 evolve —— 挂 evolve ⇒ 当前生产基线
 *   臂 a1     —— 不挂 evolve、挂 a1-recall ⇒ 新记忆系统
 *
 * 关注点（审阅）：**不是召回了多少记忆，而是任务完成率、重复错误次数、
 * 工具调用次数、总 token 消耗**。
 *
 * 用法：
 *   node arm-e2e.mjs                 # 跑三臂
 *   node arm-e2e.mjs a1              # 只跑一臂
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, "..");
const DSH_BIN = "/opt/dsh-021/node_modules/.bin/dsh";

const ARMS = process.argv[2] ? [process.argv[2]] : ["none", "evolve", "a1"];

/** 从 env 风格的文件里读一个变量（不 source，避免副作用）。 */
function readEnvValue(path, key) {
  try {
    for (const line of fs.readFileSync(path, "utf8").split("\n")) {
      const m = line.match(new RegExp(`^(?:export )?${key}=(\\S*)`));
      if (m) return m[1];
    }
  } catch { /* 没有就算了 */ }
  return "";
}

/** 试点的任务脚本：三个真实工作场景（从 dsh-learning 真实内容里取的）。 */
const TASKS = [
  { text: "dsh-learning 这个项目在哪个路径？仓库地址是什么？" },
  { wait: 3000 },
  { text: "压缩失败时应该先检查什么？" },
  { wait: 3000 },
  { text: "如果我要设计一个记忆分层方案，最容易忽略的原则是什么？" },
  { wait: 4000 },
];

/** 跑一臂，返回观测数据。 */
function runArm(arm) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `pilot-${arm}-`));
  const home = path.join(sandbox, "home");
  const workspace = path.join(sandbox, "ws");
  fs.mkdirSync(workspace, { recursive: true });

  // 桥的 profile（用 pilot 生成的 arm patch）
  const armProfile = path.join(HERE, "homes", arm, "profiles", "feishu");
  fs.mkdirSync(path.join(home, "profiles", "feishu"), { recursive: true });
  for (const f of fs.readdirSync(armProfile)) {
    if (f === "node_modules") continue;
    fs.cpSync(path.join(armProfile, f), path.join(home, "profiles", "feishu", f), {
      recursive: true,
    });
  }
  // node_modules：**必须真的存在**（不能是符号链接）。
  //
  // 实测踩过：软链到生产的 node_modules 时，profile 的 bundle 解析**找不到**
  // dsh-evolve（它只挂 injection-dedupe，不挂 evolve）⇒ 臂 evolve 退化成
  // 臂 none，对照失效还不报错。
  //
  // DSH 的 bundle 解析是"双锚点"：先按 profile 目录解析，再按安装目录。
  // 软链目录在解析时表现不同 ⇒ 用**真实副本**。
  const nm = path.join(home, "profiles", "feishu", "node_modules");
  if (!fs.existsSync(nm)) {
    fs.cpSync("/root/.dsh/profiles/feishu/node_modules", nm, {
      recursive: true,
      dereference: true,
    });
  }
  // ⚠️ 还要复制**上一层**的 profiles/node_modules。
  //
  // 实测踩过：dsh-storage / dsh-storage-json / dsh-storage-domain
  // （evolve 存放记忆所必需的那三件套）装在 `profiles/node_modules`，
  // 不在 `profiles/feishu/node_modules`。只复制后者 ⇒ 沙箱里 storage 三个插件
  // 全部缺失 ⇒ evolve 挂不上（且**不报错**）⇒ 臂 evolve 退化成臂 none，
  // 对照静默失效。
  const nmTop = path.join(home, "profiles", "node_modules");
  if (!fs.existsSync(nmTop)) {
    fs.cpSync("/root/.dsh/profiles/node_modules", nmTop, {
      recursive: true,
      dereference: true,
    });
  }

  // 桥配置：mock transport + 真 agent
  fs.mkdirSync(path.join(home, "feishu"), { recursive: true });

  // evolve 的**记忆库**和**记忆镜像**必须复制进来。
  //
  // 实测踩过：沙箱里没有它们时，臂 evolve 挂上了但**一条记忆都注不进去**
  // （生产有 473 条记录）⇒ 臂 evolve 退化成臂 none，**对照静默失效**。
  // 桥日志里看不出来——只有"没有注入"这一件事。
  fs.mkdirSync(path.join(home, "storages"), { recursive: true });
  const evolveStore = "/root/.dsh/storages/evolve_memory.json";
  if (fs.existsSync(evolveStore)) {
    fs.copyFileSync(evolveStore, path.join(home, "storages", "evolve_memory.json"));
  }
  const evolveWorkspace = "/root/.dsh/evolve-workspace";
  if (fs.existsSync(evolveWorkspace)) {
    fs.cpSync(evolveWorkspace, path.join(home, "evolve-workspace"), {
      recursive: true,
    });
  }

  // ⚠️ DSH_HOME 顶层还差三样，缺了 evolve 挂不上（实测逐个排除法）：
  //   .credentials.yaml    —— provider 凭据（llm 服务拿不到就 provide 不了）
  //   .agent-presets       —— agent 预设
  //   settings.yaml.imported —— provider 配置
  // 少了它们时：profile 树**照样合成正确**（--dump-config 能看到 evolve），
  // 但 evolve 运行时挂不上，**且不报错** ⇒ 臂 evolve 退化成臂 none。
  for (const f of [".credentials.yaml", ".agent-presets", "settings.yaml.imported"]) {
    const src = path.join("/root/.dsh", f);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(home, f), { recursive: true });
    }
  }

  const bridgeCfg = {
    transport: "mock",
    mockAgent: false,          // ← 真 agent（不是脚本化的假 agent）
    allowedOpenIds: ["ou_mock_me"],
    defaultCwd: "/root/dsh-ws/dsh-learning",
    allowedWorkspaces: ["/root/dsh-ws/dsh-learning"],
    agentPreset: "minimal",
    approval: "cards",
    throttleMs: 40,
    askTimeoutMs: 0,
    autoContinueFirstMs: 500,
    autoContinuePollMs: 800,
    autoContinueMaxMs: 60_000,
    mockImageGate: "text-only",
    voice: { enabled: false },
  };
  fs.writeFileSync(
    path.join(home, "feishu", "config.json"),
    JSON.stringify(bridgeCfg, null, 1),
  );

  const scriptFile = path.join(sandbox, "script.json");
  fs.writeFileSync(scriptFile, JSON.stringify(TASKS));
  const outFile = path.join(sandbox, "out.json");

  const runStartedAt = Date.now();
  const run = spawnSync("node", [DSH_BIN, "--profile", "feishu"], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 300_000,
    env: {
      ...process.env,
      // ⚠️ 模型凭据必须带进来：桥的子进程**不继承**启动脚本 source 的东西，
      // 而 llm-pi-ai 的 provider 走 apiKeyEnv ⇒ 缺 GLM_API_KEY 就是
      // MISSING_CREDENTIAL（实测踩过：每一回合都出错）。
      GLM_API_KEY: process.env.GLM_API_KEY || readEnvValue("/etc/dsh.env", "GLM_API_KEY"),
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY
        || readEnvValue("/etc/dsh.env", "DEEPSEEK_API_KEY"),
      DSH_HOME: home,
      DSH_FEISHU_SCRIPT: scriptFile,
      DSH_FEISHU_OUT: outFile,
      DSH_FEISHU_TAIL_WAIT: "2000",
      DSH_FEISHU_MOCK_DELTA_MS: "8",
      DSH_FEISHU_LOG: "debug",
      // a1 臂要读真实的 dsh-learning 库
      DSH_LEARNING_DB: "/root/.dsh-learning/learning.db",
    },
  });

  const bootLog = (run.stdout || "") + (run.stderr || "");
  fs.writeFileSync(path.join(sandbox, "boot.log"), bootLog);

  const sent = fs.existsSync(outFile)
    ? JSON.parse(fs.readFileSync(outFile, "utf8"))
    : [];

  // 观测：桥的出站 + 各臂的注入痕迹
  //
  // ⚠️ evolve **不打 stdout 日志**（实测：桥日志里 0 行 "evolve"）。
  // 它的证据在**自己的审计日志**里：<DSH_HOME>/evolve-workspace/.evolve-audit.jsonl
  // 记录 recall 事件，`source: 'injection'` 就是"注入进了上下文"。
  //
  // 之前我用 grep 日志判断 evolve 有没有工作 ⇒ 永远得到 0 ⇒
  // **误以为 evolve 没挂上**。而实际上 evolve 一直在正常跑
  // （审计日志有 172KB 的 recall 记录）。
  const a1Injections = [...bootLog.matchAll(/\[a1-recall\] injected rows=(\d+) chars=(\d+)/g)]
    .map((m) => ({ rows: Number(m[1]), chars: Number(m[2]) }));
  const a1Replaced = [...bootLog.matchAll(/\[a1-recall\] replaced=(\d+)/g)]
    .map((m) => Number(m[1]));

  // evolve 的注入证据：审计日志里的 source='injection' recall 事件。
  //
  // ⚠️ **必须只算本次运行的记录**。
  // 审计日志是从生产复制来的（含几百条历史 recall），全量计数会得出
  // "三臂都有 662 次注入"的荒谬结论——而实际上臂 none/a1 里 evolve
  // 是被 disabled 的，一次都没注入。
  let evolveInjections = 0;
  let evolveRecalls = 0;
  const auditPath = path.join(home, "evolve-workspace", ".evolve-audit.jsonl");
  if (fs.existsSync(auditPath)) {
    const since = new Date(runStartedAt).toISOString();
    for (const line of fs.readFileSync(auditPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e.event !== "recall") continue;
        if (typeof e.at === "string" && e.at < since) continue;   // 历史记录
        evolveRecalls += 1;
        if (e.source === "injection") evolveInjections += 1;
      } catch { /* 坏行跳过 */ }
    }
  }

  const assistantTexts = sent
    .filter((s) => s.kind === "text" || s.text)
    .map((s) => s.text ?? "")
    .filter((t) => typeof t === "string" && t.trim());

  return {
    arm,
    ok: fs.existsSync(outFile),
    sentCount: sent.length,
    assistantTexts,
    a1Injections,
    a1Replaced: a1Replaced.reduce((a, b) => a + b, 0),
    evolveInjections,
    evolveRecalls,
    bootLog,
    sandbox,
  };
}

// ── 跑 ──────────────────────────────────────────────────────────────────
const results = [];
for (const arm of ARMS) {
  process.stderr.write(`\n=== 臂 ${arm} ===\n`);
  const r = runArm(arm);
  results.push(r);
  process.stderr.write(
    `  出站 ${r.sentCount} 条；a1 注入 ${r.a1Injections.length} 次` +
    `（共 ${r.a1Injections.reduce((a, b) => a + b.rows, 0)} 行）；` +
    `替换 ${r.a1Replaced} 次；` +
    `evolve 注入 ${r.evolveInjections} 次 / 召回 ${r.evolveRecalls} 次\n`,
  );
  if (!r.ok) {
    process.stderr.write("  ✗ 没有产出 out.json —— 桥没起来\n");
    process.stderr.write(r.bootLog.split("\n").slice(-25).join("\n") + "\n");
  }
}

// ── 报告 ────────────────────────────────────────────────────────────────
console.log("\n=== 三臂对照 ===");
const rows = results.map((r) => ({
  arm: r.arm,
  出站条数: r.sentCount,
  "a1 注入次数": r.a1Injections.length,
  "a1 注入行数": r.a1Injections.reduce((a, b) => a + b.rows, 0),
  "a1 注入字符": r.a1Injections.reduce((a, b) => a + b.chars, 0),
  "a1 替换次数": r.a1Replaced,
  "evolve 注入": r.evolveInjections,
  "evolve 召回": r.evolveRecalls,
}));
console.table(rows);

for (const r of results) {
  if (!r.ok) {
    console.log(`\n臂 ${r.arm} 未产出结果，日志在 ${r.sandbox}/boot.log`);
  }
}
console.log(`\n注意：这是**注入侧**的对照。任务完成率/重复错误/总 token 的评测`);
console.log("需要人按盲标打分（或另建评测集），本次只验证三臂的注入行为不同。\n");
