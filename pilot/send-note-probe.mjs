#!/usr/bin/env node
/**
 * 给 MINGT 上的 CI 桥发一条消息（真发，走飞书 API）。
 *
 * 直接走飞书 API，不经过桥 —— 因为桥是**被测对象**。
 *
 * 用法：
 *   node send-note-probe.mjs "消息内容" [chatId]
 */
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const [, , text, chatIdArg] = process.argv;
if (!text) {
  console.error('用法: node send-note-probe.mjs "消息内容" [chatId]');
  process.exit(64);
}

function envFile(path) {
  const out = {};
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^(?:export )?([A-Z0-9_]+)=(\S*)$/);
      if (m) out[m[1]] = m[2];
    }
  } catch { /* 没有就用进程环境 */ }
  return out;
}

// ⚠️ MINGT 上的桥凭据在 D:\dsh\env\bridge.env。这里通过 ssh 读。
//
// ⚠️ 别用 `ForEach-Object { if ($_ -match ...) }`——ssh 的双引号层会把
// `$_` 吃掉（实测取回来的是 "F"）。用 Select-String 取整行再解析。
async function remoteEnv() {
  const ps = "$s = Select-String -Path 'D:\\dsh\\env\\bridge.env' "
    + "-Pattern '^(FEISHU_APP_ID|FEISHU_APP_SECRET)='; "
    + "[Console]::Out.Write($s.Line -join [Environment]::NewLine)";
  const { stdout } = await execFileAsync(
    "ssh", ["-o", "BatchMode=yes", "mingt", `powershell -NoProfile -Command "${ps}"`],
    { maxBuffer: 1 << 20, timeout: 60000 },
  );
  const out = {};
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

// ⚠️ 远端的值**优先**于进程环境。
// 本机 shell 里常驻着生产桥的 FEISHU_APP_SECRET（source /etc/dsh.env 带进来的），
// 它对 MINGT 的小白马 bot 无效 ⇒ "app secret invalid"。
// ⚠️ 凭据来源可切换：
//   - 默认：MINGT 上 CI 桥的 bot（但**飞书 bot 收不到自己发的消息** ⇒ 没法驱动）
//   - --prod：用**生产桥**的 bot 发送 —— 白马群里生产桥也是成员，
//     所以它发出去的消息 CI 桥**能收到**。
//     ⚠️ 这只发 API 请求，**不碰生产桥进程**。
const useProd = process.argv.includes('--prod');

/**
 * 生产桥（Linux，本机）的 bot 凭据。
 *
 * 从 `/root/.dsh/feishu/restart-now.sh` 里读 —— 那是生产桥启动时用的那份环境。
 * ⚠️ 只**读凭据发 API 请求**，不碰生产桥进程本身。
 */
function prodEnv() {
  const out = {};
  try {
    const text = readFileSync("/root/.dsh/feishu/restart-now.sh", "utf8");
    for (const m of text.matchAll(/FEISHU_APP_(ID|SECRET)=([^\s"]+)/g)) {
      out[`FEISHU_APP_${m[1]}`] = m[2];
    }
  } catch { /* 没有就用进程环境 */ }
  return out;
}

const env = useProd
  ? { ...process.env, ...prodEnv() }
  : { ...process.env, ...(await remoteEnv()) };
const APP_ID = env.FEISHU_APP_ID;
const APP_SECRET = env.FEISHU_APP_SECRET;
if (!APP_ID || !APP_SECRET) {
  console.error('拿不到飞书凭据');
  process.exit(1);
}
const CHAT_ID = chatIdArg || env.CI_CHAT_ID || 'oc_01363fcea6518faeba11587e1706c5b2';

const tokenRes = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
});
const tokenJson = await tokenRes.json();
if (tokenJson.code !== 0) {
  console.error('取 token 失败:', JSON.stringify(tokenJson));
  process.exit(1);
}
const token = tokenJson.tenant_access_token;

// 机器人的 open_id（群聊 @ 门控要它）。
const botRes = await fetch('https://open.feishu.cn/open-apis/bot/v3/info', {
  headers: { Authorization: `Bearer ${token}` },
});
const botJson = await botRes.json();
const BOT_OPEN_ID = botJson?.bot?.open_id ?? '';
if (!BOT_OPEN_ID) {
  console.error('拿不到 bot open_id（@ 门控用）:', JSON.stringify(botJson));
  process.exit(1);
}

const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({
    receive_id: CHAT_ID,
    msg_type: 'text',
    // ⚠️ 群聊是 groups=mention 模式：**必须 @机器人**，否则消息被门控丢弃
    // （实测：不 @ 的消息桥根本收不到，日志里连 "msg in chat" 都没有）。
    content: JSON.stringify({
      text: `<at user_id="${BOT_OPEN_ID}"></at> ${text}`,
    }),
  }),
});
const json = await res.json();
console.log(JSON.stringify(json, null, 2));
process.exit(json.code === 0 ? 0 : 1);
