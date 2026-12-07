/**
 * Bridge configuration.
 *
 * Layering (low → high):
 *   built-in defaults  <  $DSH_HOME/feishu/config.json  <  environment
 *
 * The plugin row config only points at the file (`configFile`), so the row
 * itself never changes while iterating on the bridge. Secrets (app_id /
 * app_secret) live in the environment, never in the file.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { log } from './log.js';

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

const DEFAULTS = {
  /** Feishu open-platform base URL (Lark uses https://open.larksuite.com). */
  apiBase: 'https://open.feishu.cn',
  /** WS long-connection endpoint discovery path. */
  endpointPath: '/open-apis/endpoint/v1',
  /** Transport: 'auto' | 'sdk' | 'vendored' | 'mock'. */
  transport: 'auto',
  /** Directory for bindings.json and runtime state. Default $DSH_HOME/feishu. */
  dataDir: '',
  /** HARD security gate: only these open_ids may talk to the bridge. */
  allowedOpenIds: [],
  /** Group chats: 'off' (p2p only, fail-closed) | 'mention' (@bot only,
   *  text messages) | 'all' (any message, sender still whitelisted). */
  groups: 'off',
  /** Default workspace cwd for new chats; must be inside allowedWorkspaces. */
  defaultCwd: '',
  /** cwd whitelist — chat bindings and /cwd may only use these. */
  allowedWorkspaces: [],
  /** Voice ingress (see src/voice_in.js). Off by default; local unix socket
   *  only, and only the whitelisted chatId can be driven through it.
   *  enabled: start the socket · chatId: which binding the voice lands in
   *  (the same session the user types into) · socketPath: override path. */
  voice: {
    enabled: false,
    chatId: '',
    socketPath: '',
    openId: 'voice',
    // Prepended to every spoken turn. The reply will be read aloud, so the model
    // is asked to answer in one short spoken sentence before it starts working;
    // without this the first audible sentence was "让我先查一下" twelve seconds
    // in. Set to '' to disable.
    promptPrefix: '【语音通道·硬约束】这条提问来自语音，用户正等着听声音：\n1. 你的第一个步骤只输出文本、不得调用任何工具，用一句口语回应（不超过 30 字，不要 markdown/代码/路径/链接）；\n2. 然后再调用工具；\n3. 最终结论单独用一句话说，不要重复过程。',
  },
  /** Agent preset for new sessions ('minimal' | 'standard' | ...). */
  agentPreset: 'minimal',
  /** Model override; empty = use the harness default selection. */
  provider: '',
  model: '',
  /** Approval handling — 2026-09-30 业主指令：一律自动放行（allowed-once）。
   *  旧值 'cards'（按钮卡）/ 'never'（自动拒）语义已废弃，字段保留仅兼容。 */
  approval: 'always',
  /** Card patch throttle window (ms) — also our Feishu rate-limit protection. */
  throttleMs: 900,
  /** Burst window (ms) to coalesce consecutive image messages into ONE turn.
   *  0 disables batching. Text during the window flushes as the caption. */
  imageBatchMs: 1500,
  /** Max images per coalesced batch; reaching it flushes immediately. */
  imageBatchMax: 9,
  /** Max bytes for one received (non-image) file message. */
  fileMaxBytes: 10485760,
  /** Hard cap on visible markdown per card before truncation. */
  cardTextLimit: 6000,
  /** Base delay (ms) for card-patch failure backoff; retries double up to 15×. */
  cardRetryBaseMs: 1000,
  /** ask_user_question timeout (ms); 0 = wait forever. */
  askTimeoutMs: 0,
  /** TEST ONLY: drive a scripted fake agent instead of a real model loop. */
  mockAgent: false,
  /** TEST ONLY: force the image-capability gate in mock mode.
   *  '' (real fail-open) | 'text-only' (reject) | 'vision' (accept). */
  mockImageGate: '',
  /** TEST ONLY: pad mock agent answers to ~N chars (long-output path). */
  mockLongOutput: 0,
  /** Durable log file for the bridge itself (crash/audit trail). Empty =
   *  $DSH_HOME/feishu/bridge.log. Set to 'none' to disable file logging. */
  logFile: '',
  /** Restart launcher for /restart: a .ps1/.bat/.cmd absolute path. Empty =
   *  auto-detect the canonical launcher next to the installed dsh package. */
  restartLauncher: '',
  /** inspect_image vision tool (see src/vision-tool.js). `false` disables. */
  vision: null,
  /** 额度耗尽自动继续（see src/autocontinue.js）。`false` 关闭。 */
  autoContinue: true,
  /** 自动继续时补发的消息文本。 */
  autoContinueMessage: '继续',
  /** 额度错误未给出重置时间时的首次探测延迟（ms）。 */
  autoContinueFirstMs: 60_000,
  /** 之后的轮询间隔（ms）。 */
  autoContinuePollMs: 10 * 60_000,
  /** 自动等待总上限（ms）；0 = 无限等待，纯无人值守不因额度时间停止。 */
  autoContinueMaxMs: 0,
  /** 瞬时限流（429/上游负载）的最大短退避重试次数。 */
  autoContinueShortMax: 6,
  /** 追加的额度错误匹配正则（字符串数组，不区分大小写）。 */
  autoContinuePatterns: [],
  /** 限额自动切换：主模型限额窗口打满时，把会话切到备用模型继续干活，
   *  同时探测主模型恢复，探通后切回。'' 或 null = 关闭（纯等待老行为）。 */
  fallbackPrimary: 'glm-coding/glm-5.3',
  /** 备用模型（须已在 dsh settings.yaml providers 里配好）。 */
  fallbackBackup: 'codex-gpt/gpt-6-luna',
  /** 探测主模型恢复用的最小请求（同 key 同窗口，1 token 消耗可忽略）。
   *
   *  2026-12-07 修：model 原为 'glm-5-turbo'，探的是**另一个模型**的额度窗口，
   *  主模型 glm-5.3 恢复了也探不出来 → 'fallback exited' 自 2026-10-28 起再未
   *  出现过，会话永远停在备用模型上。探针必须探**主模型自己**。
   *  （cordis.patch.yml 里 glm-5-turbo 已标注为"历史遗留模型 id，
   *  contextWindow 200000 未经验证"。） */
  fallbackProbe: {
    url: 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions',
    apiKeyEnv: 'GLM_API_KEY',
    model: 'glm-5.3',
  },
  /** 额外手动快切目标：/命令名 → 'provider/model'（须已在 dsh settings.yaml
   *  providers 里配好）。与 /gpt 同语义：手动模式，/glm 或 /auto 恢复。 */
  manualModels: {
    ds: 'dashscope-tokenplan/deepseek-v4.1-flash',
    mimo: 'mimo/mimo-v2.6-pro',
  },
  /** A5：/audit 审核器选择。''（默认，无自动审核，A4 行为）| 'web'（真实网页额度池）。
   * web 子块只含传输参数，不含任何 orchestration 语义（A4 冻结边界）。 */
  audit: {
    reviewer: '',
    /** R1 F4：reviewer.review 硬超时（默认 20min）。挂起的 review 会把该 run
     * 的全部控制操作排死在串行队列上，必须能按 infra 失败收敛。 */
    reviewTimeoutMs: 20 * 60_000,
    /** R1 F4：audit 链路 git 子进程硬超时（默认 120s），并禁止凭据交互提示。 */
    gitTimeoutMs: 120_000,
    // 审计默认纯无人值守：声明的人闸自动通过；需要分步时再显式改为 MANUAL。
    approvalPolicy: 'AUTO',
    // P-E 简化版（2026-09-29 用户定稿）：程序只做「确定性重试 → 失败停机 →
    // 汇报」。额度/瞬态 git/审核超时等已知类自动等待重试；其余异常 → 停止
    // 该 run 的自动动作，落盘事故报告 + 飞书汇报，等人工修复后 /audit resume。
    // 程序内不派修复 agent、不自动重启——多修几次，常见问题慢慢消失。
    /** 审核基础设施失败（非超时/额度）的确定性重试退避（ms，末位封顶）。 */
    reviewRetryDelaysMs: [30_000, 60_000, 120_000, 240_000],
    /** 审核基础设施失败重试多少次后停机汇报（事故）。 */
    reviewInfraIncidentAfter: 3,
    /** 事故报告里指向的桥日志路径（空 = 用 cfg.logFile）。 */
    incidentLogHint: '',
    web: {
      baseUrl: 'http://127.0.0.1:8787',
      model: 'gpt-6.1-sol',
      timeoutMs: 300000,
      transientRetries: 2,
      retryDelayMs: 5000,
    },
  },
  /** 会话登记表路径（markdown 表格）。/name 与 /new 时追加一行。'' = 关闭。
   *  2026-11-21：会话按名字管理后，这张表就是人工可读的索引。 */
  sessionsRegistry: '',
  /** 桥启动后自动归档老旧会话：>N 天未动 且 未显式命名 且 非任何聊天绑定
   *  → 移入 sessions-archive/<日期>/<工作区>/。同盘 rename 可逆。
   *  绑定 / 命名 / 近 60 分钟改动的一律不动。false = 关闭。 */
  sessionSweep: true,
  /** 自动归档保留天数。 */
  sessionSweepDays: 30,
};

function coerce(raw) {
  const cfg = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) {
    if (raw?.[k] !== undefined && raw?.[k] !== null && raw?.[k] !== '') cfg[k] = raw[k];
  }
  // env overrides
  if (process.env.FEISHU_API_BASE) cfg.apiBase = process.env.FEISHU_API_BASE;
  if (process.env.FEISHU_TRANSPORT) cfg.transport = process.env.FEISHU_TRANSPORT;
  if (process.env.DSH_FEISHU_TRANSPORT) cfg.transport = process.env.DSH_FEISHU_TRANSPORT;
  if (process.env.DSH_FEISHU_DATA_DIR) cfg.dataDir = process.env.DSH_FEISHU_DATA_DIR;
  if (process.env.DSH_FEISHU_MOCK_AGENT === '1') cfg.mockAgent = true;
  // legacy boolean → groups enum
  if (raw?.allowGroupChats === true) cfg.groups = 'mention';
  // 限额自动切换：嵌套探针配置按字段合并；false 显式关闭
  cfg.fallbackProbe = { ...DEFAULTS.fallbackProbe, ...(raw?.fallbackProbe ?? {}) };
  cfg.manualModels = { ...DEFAULTS.manualModels, ...(raw?.manualModels ?? {}) };
  cfg.audit = {
    ...DEFAULTS.audit,
    ...(raw?.audit ?? {}),
    web: { ...DEFAULTS.audit.web, ...(raw?.audit?.web ?? {}) },
  };
  if (process.env.DSH_AUDIT_REVIEWER) cfg.audit.reviewer = process.env.DSH_AUDIT_REVIEWER;
  if (raw?.fallbackPrimary === false) cfg.fallbackPrimary = '';
  if (raw?.fallbackBackup === false) cfg.fallbackBackup = '';
  if (!['off', 'mention', 'all'].includes(cfg.groups)) cfg.groups = 'off';
  if (!cfg.dataDir) cfg.dataDir = path.join(dshHome(), 'feishu');
  if (!cfg.logFile) cfg.logFile = path.join(cfg.dataDir, 'bridge.log');
  cfg.appId = process.env.FEISHU_APP_ID || process.env.DSH_FEISHU_APP_ID || '';
  cfg.appSecret = process.env.FEISHU_APP_SECRET || process.env.DSH_FEISHU_APP_SECRET || '';
  return cfg;
}

/** Load and validate. Returns { config, problems[] } — problems are fatal-ish. */
export function loadConfig(configFile) {
  const file = configFile || path.join(dshHome(), 'feishu', 'config.json');
  let raw = {};
  if (fs.existsSync(file)) {
    try {
      // tolerate a UTF-8 BOM (Windows editors / PowerShell often add one)
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      throw new Error(`config file unparsable: ${file}: ${e.message}`);
    }
  } else if (configFile) {
    throw new Error(`config file not found: ${configFile}`);
  }
  const config = coerce(raw);
  const problems = [];
  if (config.transport !== 'mock') {
    if (!config.appId || !config.appSecret) {
      problems.push('FEISHU_APP_ID / FEISHU_APP_SECRET are not set (required unless transport=mock)');
    }
  }
  if (!config.defaultCwd) problems.push('defaultCwd is not set — new chats have no workspace');
  if (config.allowedOpenIds.length === 0) {
    problems.push('allowedOpenIds is empty — the bridge will drop every message (fail closed)');
  }
  if (config.allowedWorkspaces.length === 0) {
    // Default the whitelist to the defaultCwd itself — one-workspace setups need no list.
    config.allowedWorkspaces = [config.defaultCwd].filter(Boolean);
  }
  if (problems.length) for (const p of problems) log.warn(`config: ${p}`);
  config.configFile = file;
  return { config, problems };
}

/** Is `cwd` allowed as a workspace? (exact match or nested under an entry) */
export function isWorkspaceAllowed(config, cwd) {
  if (!cwd || !path.isAbsolute(cwd)) return false;
  const norm = path.normalize(cwd);
  return config.allowedWorkspaces.some((w) => {
    const b = path.normalize(w);
    return norm === b || norm.startsWith(b + path.sep);
  });
}
