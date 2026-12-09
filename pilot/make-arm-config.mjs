#!/usr/bin/env node
/**
 * 生成三臂的桥配置（feishu/config.json）。
 *
 * 从生产配置复制，但**改掉几处**：
 *   - defaultCwd / allowedWorkspaces：试点在 dsh-learning 的工作区做，
 *     不指向生产的 /root/dsh-ws（避免试点 agent 碰到生产代码）。
 *   - audit.web.authJsonPath：审计用的 ChatGPT web 凭证是生产的，
 *     试点**不挂审计**（审计是 CI 那条线的事，不是记忆试点的事）。
 *   - allowedOpenIds：沿用生产的（同一个用户）。
 *
 * 记忆相关的配置（evolve / a1-recall）**不在这里**——它们在 profile patch 里。
 *
 * 用法：node make-arm-config.mjs <arm>
 */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ARM = process.argv[2] ?? "a1";
if (!["none", "evolve", "a1"].includes(ARM)) {
  console.error("usage: node make-arm-config.mjs {none|evolve|a1}");
  process.exit(64);
}

const PROD_CONFIG = "/root/.dsh/feishu/config.json";
const prod = JSON.parse(readFileSync(PROD_CONFIG, "utf8"));

const cfg = structuredClone(prod);

// 试点的工作区：dsh-learning 仓库 + 一个 scratch 目录。
// 不指向生产的 /root/dsh-ws —— 试点 agent 不该碰生产代码。
cfg.defaultCwd = "/root/dsh-ws/dsh-learning";
cfg.allowedWorkspaces = [
  "/root/dsh-ws/dsh-learning",
  "/root/dsh-ws/dsh-feishu/pilot",
];

// ⚠️ 小白马是**另一个 bot**，它的用户和群跟生产的处暑不同。
// 用生产的 open_id 会被 fail-closed 丢掉（"Bot/User can NOT be out of the chat"）。
// 这两个值来自小白马自己的 drill 环境（/root/.dsh-drill/home/feishu/config.json）。
cfg.allowedOpenIds = [
  "ou_5c4c7da67224805332035e4cce35c3e9",
  "ou_mock_me",
];

// 试点不挂审计（审计是 CI 那条线的事）。
// 而且 web 凭证是生产的，试点没必要动它。
delete cfg.audit;

// ⚠️ voice 也必须清掉：生产的 voice 配置里带着**生产的 chatId / openId /
// socketPath**（/root/.dsh/feishu/voice.sock）。带着它跑试点 ⇒
// 试点桥会去监听**生产**的 voice socket，而且它绑的是生产的会话。
// 实测：不清掉时日志打的是
//   voice: listening on /root/.dsh/feishu/voice.sock (chat=oc_aa83..., 生产 openId)
// 试点不需要语音（而且它会抢生产的 socket）。
cfg.voice = { enabled: false };

const target = join(HERE, "homes", ARM, "feishu");
mkdirSync(target, { recursive: true });
writeFileSync(join(target, "config.json"), JSON.stringify(cfg, null, 2));

// 审计的 web-auth.json 之类不复制——试点不挂审计。

// chat-meta：让桥知道 chat ↔ session 的绑定。生产的那份是生产的，
// 试点从空开始（否则会把生产会话当成自己的）。
writeFileSync(join(target, "chat-meta.json"), JSON.stringify({}, null, 2));

console.log(`wrote ${join(target, "config.json")}`);
