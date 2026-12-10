#!/usr/bin/env node
/**
 * 生成"体系 A 接入"的 profile patch（**同时适用于处暑与芒果**）。
 *
 * ## 为什么需要一个生成器
 *
 * 用户 2026-12-10 决策："高频工作 agent 的接入用芒果机器的 dsh，配置和处暑
 * 基本一样，如果有不同按需要调整……可以替换 evolve。"
 *
 * 两台机器的**差异只有三处**：路径分隔符（/ vs \）、代码根、机器标识。
 * 逻辑完全一样 ⇒ 逻辑写一份，差异用参数表达（`--machine windows|linux`）。
 *
 * ## 接入做什么
 *
 * 1. **挂体系 A 的全套插件**（分层召回 + 主动召回 + 认知线索 + 反思机会）
 * 2. **关掉 evolve**（不与 evolve 并存注入 —— 两边都注入 = 双份上下文）
 * 3. **保留 evolve 的数据与回滚路径**（不删存储，只是不再自动注入）
 *
 * ## 只挂缺的
 *
 * 基准 patch 里已经挂了的插件**不重复挂** —— 重复挂载会让 DSH 加载两次
 * （实测：CI profile 里已有 cognition-note 与 reflection-opportunity）。
 *
 * 用法：
 *   node pilot/make-system-a-patch.mjs --machine windows --base <基准.yml> --out <输出.yml>
 *   node pilot/make-system-a-patch.mjs --machine linux  --base /root/.dsh/profiles/feishu/cordis.patch.yml
 */
import { readFileSync, writeFileSync } from 'node:fs';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const has = (name) => process.argv.includes(`--${name}`);

const machine = String(arg('machine', 'linux'));
if (!['linux', 'windows'].includes(machine)) {
  console.error('用法: make-system-a-patch.mjs --machine {linux|windows} [--base FILE] [--out FILE]');
  process.exit(64);
}

const spec = machine === 'windows'
  ? {
    codeRoot: 'D:\\dsh\\dsh-learning',
    pluginRoot: 'D:\\dsh\\dsh-feishu',
    learningDb: 'D:\\dsh\\learning\\learning.db',
    sep: '\\',
    basePath: 'D:\\dsh\\home\\profiles\\ci\\cordis.patch.yml',
    label: '芒果（Windows / MINGT）',
  }
  : {
    codeRoot: '/root/dsh-ws/dsh-learning',
    pluginRoot: '/root/dsh-ws/dsh-feishu',
    learningDb: '/root/.dsh-learning/learning.db',
    sep: '/',
    basePath: '/root/.dsh/profiles/feishu/cordis.patch.yml',
    label: '处暑（Linux / 本机）',
  };

const P = spec.sep;
const L = spec.codeRoot;
const F = spec.pluginRoot;

const baseArg = arg('base', null);
const basePath = typeof baseArg === 'string' ? baseArg : spec.basePath;
const out = arg('out', null);

let baseText = '';
try {
  baseText = readFileSync(basePath, 'utf8');
} catch (error) {
  console.error(`读不到基准 patch（${basePath}）：${error?.message ?? error}`);
  console.error('用 --base 指定另一个基准。');
  process.exit(2);
}

// 基准里已经挂了的插件 —— 不重复挂。
const alreadyMounted = new Set(
  [...baseText.matchAll(/^\s*- id: ([\w-]+)\s*$/gm)].map((m) => m[1]),
);

// ── evolve：关掉，但保留它的配置行（回滚只要删掉 disable 那一行）──
const EVOLVE_DISABLE = [
  '# ── 体系 A 接入：关闭 evolve（2026-12-10）──',
  '#',
  '# ⚠️ **与体系 A 互斥**：evolve 的注入是"一次性快照、从不回收"，',
  '#   和体系 A 的分层召回同时注入 = 模型看到两份记忆（双份上下文）。',
  '#',
  '# **evolve 的数据保留**（/root/.dsh/storages/evolve_memory.json 不动）',
  '# ⇒ 回滚只需删掉下面这两行 disabled: true，或改回 false。',
  ...(alreadyMounted.has('evolve')
    ? ['# evolve 的挂载行已在本 patch 里 —— 下面直接把它改成 disabled。']
    : ['- id: evolve', "  name: 'dsh-evolve'", '  disabled: true']),
  '',
];

const additions = [];

// 1. a1-recall：分层召回 + 主动召回 + 工作集退出
if (!alreadyMounted.has('a1-recall')) {
  additions.push(
    '    # ── 体系 A：分层召回 + 主动召回 + 工作集退出 ──',
    '    #',
    '    # ⚠️ 与 evolve **互斥**：两边都注入 = 双份上下文。',
    '    # 存量 evolve 数据**保留**（不删），但不再自动注入 ⇒ 可随时回滚。',
    '    - id: a1-recall',
    `      name: ${F}${P}plugins${P}a1-recall.js`,
    '      config:',
    '        enabled: true',
    `        cliPath: ${L}${P}cli${P}recall.mjs`,
    `        dbPath: ${spec.learningDb}`,
    `        learningRoot: ${L}`,
    `        memoryCliPath: ${L}${P}cli${P}memory.mjs`,
    `        noteCliPath: ${L}${P}cli${P}note.mjs`,
    `        opportunityCliPath: ${L}${P}cli${P}reflect.mjs`,
    '        # 2026-12-10：初始召回**默认不做模型层规划**（方案 §3.4）。',
    '        usePlan: false',
    '        # 认知工具与反思机会工具。',
    '        memoryTools: true',
    '        noteTools: true',
    '        opportunityTools: true',
    '        # 工作集退出：旧记忆随任务变化退出上下文（真实 session 验证过）。',
    '        worksetExit: true',
    '        worksetMaxReplacements: 20',
    '',
  );
}

// 2. cognition-note：认知线索（独立挂载，CI/芒果 profile 不挂 a1-recall 时也要）
if (!alreadyMounted.has('cognition-note')) {
  additions.push(
    '    # ── 认知线索（方案 §5-2）──',
    '    - id: cognition-note',
    `      name: ${F}${P}plugins${P}cognition-note.js`,
    '      config:',
    '        enabled: true',
    `        cliPath: ${L}${P}cli${P}note.mjs`,
    `        dbPath: ${spec.learningDb}`,
    '',
  );
}

// 3. reflection-opportunity：Agent 自主报告反思机会（方案 §6.2）
if (!alreadyMounted.has('reflection-opportunity')) {
  additions.push(
    '    # ── 反思机会（方案 §6.2 / §6.3）──',
    '    # Agent 在**正常工作过程中**自主报告"项目完成了/遇到瓶颈了"。',
    '    # 事件由 dsh-learning 的库保存，nightly 优先消费。',
    '    - id: reflection-opportunity',
    `      name: ${F}${P}plugins${P}reflection-opportunity.js`,
    '      config:',
    '        enabled: true',
    `        cliPath: ${L}${P}cli${P}reflect.mjs`,
    `        dbPath: ${spec.learningDb}`,
    '',
  );
}

// 4. injection-dedupe：淘汰 surface 上重复的记忆注入
//    （evolve 时代的老插件，体系 A 也用得上 —— a1-recall 的注入同样是持久消息）
if (!alreadyMounted.has('injection-dedupe')) {
  additions.push(
    '    # ── 注入去重器 ──',
    '    # 同一份记忆被注入多次时只留最近一条。',
    '    - id: injection-dedupe',
    `      name: ${F}${P}plugins${P}injection-dedupe.js`,
    '      config:',
    '        enabled: true',
    '        maxReplacementsPerStep: 40',
    '        minDuplicateGroups: 1',
    '',
  );
}

const header = [
  '# ─────────────────────────────────────────────────────────────────────',
  `# 体系 A 接入 · ${spec.label}`,
  '#',
  '# 由 pilot/make-system-a-patch.mjs 生成（2026-12-10）。',
  '#',
  '# 挂载体系 A 的全部插件，**替换 evolve**（不与 evolve 并存注入）。',
  '# 回滚：删掉这段，并恢复 evolve 那一行（见 docs/20-system-a-access.md）。',
  '# ─────────────────────────────────────────────────────────────────────',
  '',
].join('\n');

// ⚠️ **追加块必须接在基准最后一个 `- insert:` 列表下面**。
//
// 基准（CI profile）结尾是 `- insert:` + 缩进列表。如果我在文件末尾另起一个
// 顶层 `- id:`，YAML 会报 "bad indentation of a mapping entry"（实测）。
// ⇒ 把基准最后那个 `- insert:` 之前的部分切开，追加块接在它的列表里。
const lastInsert = baseText.lastIndexOf('- insert:');
const headPart = baseText.slice(0, lastInsert);
const listPart = baseText.slice(lastInsert);   // "- insert:\n    - id: ..."

// ⚠️ EVOLVE_DISABLE 也是**列表项**（`- id: evolve`），必须与 additions 同层。
// 放在列表外 ⇒ YAML 把顶层 `- id:` 当成 `- insert:` 的兄弟 ⇒ 解析失败。
const outText = header + headPart
  + listPart.replace(/\n$/, '') + '\n'
  + [...additions, ...EVOLVE_DISABLE]
    .map((l) => (l.startsWith('    ') ? l : `    ${l}`)).join('\n') + '\n';

if (typeof out === 'string') {
  writeFileSync(out, outText);
  console.log(`wrote ${out} (${outText.length} chars, machine=${machine}, base=${basePath})`);
  console.log(`新挂载: ${[...alreadyMounted].length ? '（全部已存在，无新增）' : additions.length} 处`);
} else {
  console.log(outText);
}
