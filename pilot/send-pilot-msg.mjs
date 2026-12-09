#!/usr/bin/env node
/**
 * 给小白马发一条消息（试点用）。
 *
 * 直接走飞书 API，不经过桥——因为桥是**被测对象**，不能让它自己驱动自己。
 *
 * 用法：
 *   node send-pilot-msg.mjs "消息内容" [chatId]
 *
 * 环境：
 *   FEISHU_APP_ID / FEISHU_APP_SECRET —— 小白马 bot 的凭据
 */
import { readFileSync } from "node:fs";

const [, , text, chatIdArg] = process.argv;
if (!text) {
  console.error('用法: node send-pilot-msg.mjs "消息内容" [chatId]');
  process.exit(64);
}

function envFile(path) {
  const out = {};
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(\S*)$/);
      if (m) out[m[1]] = m[2];
      const m2 = line.match(/^export ([A-Z0-9_]+)=(\S*)$/);
      if (m2) out[m2[1]] = m2[2];
    }
  } catch { /* 没有就用进程环境 */ }
  return out;
}

/**
 * 凭据来源的顺序很重要（实测踩过）：
 *   进程环境 > /root/.dsh-drill/env.sh > /root/.hermes/.env
 *
 * `/root/.hermes/.env` 里的 FEISHU_APP_SECRET 是**另一个 bot**的
 * （"助理"），用它取 token 会得到 `app secret invalid`。
 * 小白马用的是 drill/lab 那份——它和生产桥的是同一份。
 */
const env = { ...envFile("/root/.hermes/.env"), ...envFile("/root/.dsh-drill/env.sh") };
// drill 的 env.sh 在**后面**覆盖 .env —— 因为 .env 里是另一个 bot 的 secret。
//
// ⚠️ 而且**进程环境不能优先**：shell 里常驻着生产的 FEISHU_APP_SECRET
// （source /etc/dsh.env 带进来的），它对**小白马**无效 ⇒
// `app secret invalid`。所以这里反过来：文件里的值优先。
const APP_ID = env.FEISHU_APP_ID || process.env.FEISHU_APP_ID;
const APP_SECRET = env.FEISHU_APP_SECRET || process.env.FEISHU_APP_SECRET;
if (!APP_ID || !APP_SECRET) {
  console.error("缺 FEISHU_APP_ID/FEISHU_APP_SECRET");
  process.exit(1);
}

// chat id：默认取生产的私聊（同一个用户跟 bot 的对话）。
// oc_aa83... = 私聊（group:false）
// oc_5eee... = 群聊（group:true）
const chatId = chatIdArg || process.env.PILOT_CHAT_ID || "oc_f86dfae0d617c9ca3d7188cf42d8ca49";

const tokRes = await fetch(
  "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
  {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
  },
);
const tokJson = await tokRes.json();
if (tokJson.code !== 0) {
  console.error("取 token 失败:", JSON.stringify(tokJson));
  process.exit(1);
}
const token = tokJson.tenant_access_token;

const sendRes = await fetch(
  "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id",
  {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text }),
    }),
  },
);
const sendJson = await sendRes.json();
console.log(JSON.stringify(sendJson));
process.exit(sendJson.code === 0 ? 0 : 1);
