/**
 * Alpha 桥（app B）—— Alpha 的聊天入口。
 *
 * ## 它是什么
 *
 * 一对**管道**：你的飞书消息 ⇄ Alpha 自己的活动状态文件。
 * 它**不建 agent、不碰 DSH 会话、不注入目标**。
 *
 * ## 为什么不是通用桥
 *
 * 通用桥（app A）的语义是"会话管理 + 命令传递"：
 *   收到消息 → 建/恢复一个 live agent → submit → 渲染回答。
 * 那对**请求-响应**的 agent 是对的，对 Alpha 是错的：
 *
 *   | 通用 agent | Alpha |
 *   |---|---|
 *   | 用户发消息 ⇒ 立刻起回合 | **自己决定**何时思考 |
 *   | 答完就结束 | 可以持续很久、可以中途休眠 |
 *   | 每次 /new 都是新 agent | 一个 Agent，run_id 跨 Session 不变 |
 *
 * 若 Alpha 的桥也建 agent，那个 agent **没有 Alpha 的 Run**
 * （run_id 空 ⇒ 激活作用域空）、会**绕过 Alpha 的自主节奏**，
 * 而且是**另一个意识**——正是我们要消除的。
 *
 * ## 两个方向
 *
 *   收：你 → Alpha
 *     消息 → external_events.jsonl（**只有"外面有东西变了"**，
 *            没有任何"该做什么"）⇒ Alpha 醒来后自己决定怎么用。
 *
 *   发：Alpha → 你
 *     Alpha 自己 outbox.enqueue(...) → 本桥的投递循环读出来 → 发给你。
 *     ⚠️ 投递是**本桥的独立循环**，不是 Alpha 的工具调用
 *        ⇒ Alpha 暂停时不会有消息偷偷外发。
 *
 * ## 复用
 *
 * transport/lark.js（WebSocket 收发）与 renderer.js（卡片渲染）
 * **都不依赖 DSH 的 ctx** ⇒ 直接 import 复用。
 * 只有 SessionDriver / commands 是通用 agent 专属 ⇒ 本桥不需要。
 *
 * ⇒ 本桥可以做成**独立 node 进程**（不挂在任何 DSH 实例里）：
 *   通道挂了**不影响** Alpha 的自主活动。
 */
import { createTransport } from '../src/transport/index.js';
import { log, setLogFile } from '../src/log.js';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'node:fs';
import path from 'node:path';

// ── 配置 ────────────────────────────────────────────────────────────────
const CFG = {
  // Alpha 的活动工作空间（run.json / next_wake.json / checkpoint.md / external_events.jsonl）
  workDir: process.env.ALPHA_WORK_DIR || 'D:\\dsh\\alpha\\work',
  // Alpha 自己的消息队列（outbox）
  mailboxDb: process.env.ALPHA_MAILBOX_DB || 'D:\\dsh\\alpha\\data\\mailbox.db',
  // CI 仓库（活动 CLI 在那儿）
  repoRoot: process.env.CI_REPO_ROOT || 'D:\\dsh\\ci\\cognitive-investor',
  python: process.env.PYTHON_BIN
    || 'C:\\Users\\dorgu\\AppData\\Local\\Python\\pythoncore-3.14-64\\python.exe',
  /**
   * 允许对话的 chat（**显式白名单**）。
   * ⚠️ **空 = 拒绝所有**（2026-12-13 审阅指出：之前的"空 = 允许所有"
   *    只适合调试，不适合长期自主 Agent 的正式入口）。
   */
  allowedChats: (process.env.ALPHA_ALLOWED_CHATS || '').split(',').filter(Boolean),
  /**
   * 允许的发送者 open_id（**显式白名单**）。
   * ⚠️ 空 = 拒绝所有。
   */
  allowedOpenIds: (process.env.ALPHA_ALLOWED_OPEN_IDS || '').split(',').filter(Boolean),
  // 投递轮询间隔（毫秒）
  pollMs: Number(process.env.ALPHA_POLL_MS || 15000),
  logFile: process.env.ALPHA_BRIDGE_LOG || 'D:\\dsh\\alpha\\logs\\alpha-bridge.log',
};

const env = readEnv(process.env.ALPHA_FEISHU_ENV || 'D:\\dsh\\env\\alpha_feishu.env');
const APP_ID = process.env.FEISHU_APP_ID || env.FEISHU_APP_ID || '';
const APP_SECRET = process.env.FEISHU_APP_SECRET || env.FEISHU_APP_SECRET || '';
// 出站目标 chat。
// ⚠️ 可以**留空**——桥会从第一条入站消息里学到 chatId
//    （你给 bot 发第一条消息即可）。
/**
 * 出站目标 chat。
 * ⚠️ **只从配置读，不再从第一条消息"学习"**
 *    （2026-12-13 审阅指出：学习是调试期的做法；
 *      正式入口必须显式绑定 ⇒ 否则谁先发消息谁就成了对话对象）。
 */
let CHAT_ID = process.env.ALPHA_CHAT_ID || '';

function readEnv(file) {
  const out = {};
  try {
    if (!existsSync(file)) return out;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i > 0) out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    }
  } catch (e) {
    log.error(`readEnv failed: ${e.message}`);
  }
  return out;
}

function logToFile() {
  try { mkdirSync(path.dirname(CFG.logFile), { recursive: true }); } catch { }
}
logToFile();

// ── 收：你 → Alpha ──────────────────────────────────────────────────────

/**
 * 写一条外部激活事件。
 *
 * ⚠️ **必须带飞书原始 message_id**（2026-12-13 审阅指出）：
 *    事件 id 用它（而不是秒级时间戳）⇒
 *    ① 同一秒内的多条消息能区分；
 *    ② 飞书重投的同一条消息天然可去重。
 */
function writeEvent(text, source, messageId) {
  const args = ['-m', 'ci.v3.activity_cli', 'event',
    '--kind', 'user_message',
    '--text', text,
    '--source', source || 'feishu-alpha'];
  if (messageId) args.push('--message-id', String(messageId));
  return runCli(args);
}

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(CFG.python, args, {
      cwd: CFG.repoRoot,
      env: { ...process.env, CI_ACTIVITY_DIR: CFG.workDir },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => resolve({ code, out, err }));
    child.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
  });
}

// ── 发：Alpha → 你 ──────────────────────────────────────────────────────

/** 读 outbox 里待发的消息（由 Alpha 自己 enqueue 的）。 */
async function pendingOutbox() {
  const r = await runCli(['-m', 'ci.v3.outbox_cli', 'pending']);
  try {
    const obj = JSON.parse((r.out || '').trim() || '{}');
    return Array.isArray(obj.rows) ? obj.rows : [];
  } catch {
    return [];
  }
}

async function markSent(id, messageId) {
  await runCli(['-m', 'ci.v3.outbox_cli', 'mark-sent', '--id', id,
    '--message-id', messageId || '']);
}

function compose(row) {
  const title = {
    research: '研究结果', finding: '发现', anomaly: '异常',
    resource_request: '资源申请', report: '进度',
  }[row.kind] || row.kind;
  const lines = [`【${title}】`, String(row.body || '').trim()];
  if (row.why_now) lines.push(`为什么现在：${row.why_now}`);
  const refs = [];
  if (row.goal_id) refs.push(`目标 ${row.goal_id}`);
  if (refs.length) lines.push(`（${refs.join('，')}）`);
  return lines.join('\n');
}

// ── 主循环 ──────────────────────────────────────────────────────────────

const sent = new Set();

async function pump() {
  if (!CHAT_ID) return;   // 还没学到 chat（你还没发过消息）
  const rows = await pendingOutbox();
  for (const row of rows) {
    if (sent.has(row.id)) continue;
    try {
      // ⚠️ sendText 返回的是**对象** `{ messageId }`（不是字符串）——
      //    直接传会给 CLI 写成 "[object Object]"（Alpha 发现的附带 bug）。
      const res = await transport.sendText(CHAT_ID, compose(row));
      const mid = (res && typeof res === 'object')
        ? (res.messageId || res.message_id || '')
        : (res || '');
      await markSent(row.id, String(mid));
      sent.add(row.id);
      log.info(`outbox delivered ${row.id} -> ${CHAT_ID}`);
    } catch (e) {
      log.error(`outbox send failed ${row.id}: ${e.message}`);
    }
  }
}

let transport;

async function main() {
  if (!APP_ID || !APP_SECRET) {
    log.error('FEISHU_APP_ID / FEISHU_APP_SECRET not set');
    process.exit(2);
  }
  if (!CHAT_ID) {
    log.error('ALPHA_CHAT_ID not set (outbound target must be configured explicitly)');
    process.exit(2);
  }
  if (!CFG.allowedChats.length) {
    log.error('ALPHA_ALLOWED_CHATS is empty (would reject every message)');
    process.exit(2);
  }
  if (!CFG.allowedOpenIds.length) {
    log.error('ALPHA_ALLOWED_OPEN_IDS is empty (would reject every message)');
    process.exit(2);
  }
  log.setLevel(process.env.DSH_FEISHU_LOG || 'info');
  if (CFG.logFile && CFG.logFile !== 'none') setLogFile(CFG.logFile);

  transport = await createTransport({
    appId: APP_ID,
    appSecret: APP_SECRET,
    apiBase: process.env.FEISHU_API_BASE || 'https://open.feishu.cn',
    endpointPath: '/open-apis/endpoint/v1',
    // ⚠️ 必须用 **sdk**（官方 @larksuiteoapi/node-sdk）：
    //    vendored 客户端的 /open-apis/endpoint/v1 对本 app 返回 404
    //    （通用桥的日志是 'sdk ws client started' ⇒ 它走的就是 sdk）。
    transport: 'sdk',
    groups: 'off',              // Alpha 只用私聊
    allowedOpenIds: CFG.allowedOpenIds,
    voice: { enabled: false },
  });

  await transport.start({
    onMessage: async (msg) => {
      const chatId = msg.chatId || '';
      const openId = msg.openId || '';
      if (!CFG.allowedChats.includes(chatId)) {
        log.warn(`chat ${chatId} not in allowlist, ignored`);
        return;
      }
      if (!CFG.allowedOpenIds.includes(openId)) {
        // ⚠️ **记录被拒的消息**（2026-12-13 实测踩到）：
        //    静默丢弃 ⇒ 用户以为"Alpha 不理我"，
        //    实际是 **open_id 按 app 维度生成** ⇒ 拿另一个 app 的 open_id
        //    来配白名单 ⇒ 必然不匹配。
        //    ⇒ 把实际的 openId 记下来，一眼能看出该配哪个。
        log.warn(`openId ${openId} not in allowlist, ignored`);
        log.warn(`  allowed: ${CFG.allowedOpenIds.join(', ')}`);
        log.warn(`  hint: open_id is per-app. Use the one THIS app sees.`);
        try {
          const rej = path.join(CFG.logFile.replace(/\.log$/, ''), 'rejected.jsonl');
          appendFileSync(rej, JSON.stringify({
            at: new Date().toISOString(), chatId, openId,
            text: String(msg.text || '').slice(0, 200),
          }) + '\n', 'utf8');
        } catch { /* 记录失败不影响主流程 */ }
        return;
      }
      const text = String(msg.text || '').trim();
      if (!text) return;
      log.info(`chat ${chatId}: ${text.slice(0, 60)}`);
      log.info(`chat ${chatId} from ${openId}: accepted`);
      // ⚠️ 写**激活事件**，不是命令。Alpha 自己决定怎么用。
      const r = await writeEvent(text, 'feishu-alpha', msg.messageId || '');
      if (r.code !== 0) log.error(`writeEvent failed: ${r.err || r.out}`);
      else log.info('event written');
    },
    onCardAction: async () => { },
  });

  log.info(`alpha bridge up (chat=${CHAT_ID}, work=${CFG.workDir})`);
  setInterval(() => { pump().catch((e) => log.error(`pump: ${e.message}`)); }, CFG.pollMs);
  pump().catch(() => { });
}

main().catch((e) => {
  log.error(`alpha bridge failed: ${e?.stack ?? e}`);
  process.exit(1);
});
