/**
 * Alpha 的活动工具（R2）——让它能表达自己的活动意图。
 *
 * 工具：
 * - activity_sleep：安排下一次醒来
 * - activity_wake_now：取消休眠，立刻继续
 * - activity_status：看当前 Run 与唤醒意图
 * - activity_handoff：保存交接
 *
 * 只写 Alpha 自己工作空间里的状态文件。
 * Runtime 读它们来执行，但不审批这些选择。
 */

import { execFile } from "node:child_process";
import { Service } from "@deepseek-ai/cordis";

const DEFAULTS = Object.freeze({
  enabled: true,
  repoRoot: "",
  activityDir: "",
});

function resolveTools(ctx) {
  let tools = null;
  try { tools = ctx.tools; } catch { /* 未提供 */ }
  if (!tools) { try { tools = ctx.get?.("tools"); } catch { /* 同上 */ } }
  return tools;
}

function runActivityCli(cfg, args) {
  return new Promise((resolve) => {
    execFile(
      process.env.PYTHON_BIN || "python",
      ["-m", "ci.v3.activity_cli", ...args],
      {
        cwd: cfg.repoRoot,
        env: { ...process.env, CI_ACTIVITY_DIR: cfg.activityDir },
      },
      (err, stdout, stderr) => {
        resolve({ rc: err ? 1 : 0, out: String(stdout || "").trim(),
                  err: String(stderr || "").trim() });
      },
    );
  });
}

function toolSleep(cfg) {
  const desc = "安排下一次醒来的时间（你自己决定何时需要再思考）。";
  return {
    name: "activity_sleep",
    description: desc,
    output: stringOutput,
    parameters: {
      type: "object",
      properties: {
        at: { type: "string", description: "绝对时间 ISO" },
        delay_seconds: { type: "number", description: "相对延迟（秒）" },
        reason: { type: "string", description: "为什么下次要醒来" },
        continuation: {
          type: "string",
          enum: ["continue", "new_session", "end"],
          description: "下次醒来怎么接续：continue=继续当前会话；new_session=交接并开新会话；end=结束本次活动（下次是新的 Run）",
        },
      },
    },
    async execute(args) {
      const cliArgs = ["sleep"];
      if (args.at) cliArgs.push("--at", String(args.at));
      if (args.delay_seconds) cliArgs.push("--delay-seconds", String(args.delay_seconds));
      if (args.reason) cliArgs.push("--reason", String(args.reason));
      if (args.continuation) cliArgs.push("--continuation", String(args.continuation));
      const r = await runActivityCli(cfg, cliArgs);
      return JSON.stringify(r);
    },
  };
}

function toolSimple(cfg, name, desc) {
  return {
    name,
    description: desc,
    output: stringOutput,
    parameters: { type: "object", properties: {} },
    async execute() {
      const r = await runActivityCli(cfg, [name.replace("activity_", "").replace("_", "-")]);
      return JSON.stringify(r);
    },
  };
}

function toolHandoff(cfg) {
  const desc = "保存交接：未完成工作、未解决问题、已排除路径。";
  return {
    name: "activity_handoff",
    description: desc,
    output: stringOutput,
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "交接内容" },
      },
      required: ["text"],
    },
    async execute(args) {
      const r = await runActivityCli(cfg, ["handoff", "--text", String(args.text || "")]);
      return JSON.stringify(r);
    },
  };
}

export function installActivityTools(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  if (cfg.enabled === false) return null;
  const tools = resolveTools(ctx);
  if (!tools || typeof tools.register !== "function") {
    console.log("[activity-tools] not registered (tools service unavailable)");
    return null;
  }
  for (const t of allTools(cfg)) tools.register(t);
  console.log(`[activity-tools] registered ${allTools(cfg).length} tools`);
  return tools;
}

function toolEnd(cfg) {
  const desc = "结束本次活动（这次到此为止；下次醒来是新的 Run，工作集为空）。";
  return {
    name: "activity_end",
    description: desc,
    output: stringOutput,
    parameters: { type: "object", properties: {} },
    async execute() {
      const r = await runActivityCli(cfg, ["end"]);
      return JSON.stringify(r);
    },
  };
}

function toolEvents(cfg) {
  const desc = "看有没有来自外部的激活事件（用户消息等）。"
    + "它们是**激活**，不是任务指令——你自己决定要不要采纳、怎么用。";
  return {
    name: "activity_events",
    description: desc,
    output: stringOutput,
    parameters: { type: "object", properties: {} },
    async execute() {
      const r = await runActivityCli(cfg, ["events"]);
      return JSON.stringify(r);
    },
  };
}

function toolSay(cfg) {
  const desc = "把你想告诉用户的话写进消息队列（由独立投递器发出去，不是模型直接调飞书）。"
    + "你自己决定要不要说、说什么——这是**主动汇报/请求资源/说明进展**的出口。";
  return {
    name: "activity_say",
    description: desc,
    output: stringOutput,
    parameters: {
      type: "object",
      properties: {
        body: { type: "string", description: "要说的话（正文）" },
        kind: {
          type: "string",
          enum: ["research", "finding", "anomaly", "resource_request", "report"],
          description: "research=研究结果 finding=发现 anomaly=异常 "
            + "resource_request=需要用户给资源/权限/信息 report=进展",
        },
        why_now: { type: "string", description: "为什么现在说（用户会看到）" },
        dedup_key: { type: "string", description: "去重键：同一件事 7 天内只发一次" },
        goal_id: { type: "string", description: "相关目标 id（可选）" },
      },
      required: ["body", "kind", "dedup_key"],
    },
    async execute(args) {
      const cliArgs = ["say",
        "--kind", String(args.kind || "report"),
        "--body", String(args.body || ""),
        "--dedup-key", String(args.dedup_key || "")];
      if (args.why_now) cliArgs.push("--why-now", String(args.why_now));
      if (args.goal_id) cliArgs.push("--goal-id", String(args.goal_id));
      const r = await runActivityCli(cfg, cliArgs);
      return JSON.stringify(r);
    },
  };
}

function allTools(cfg) {
  return [
    toolSleep(cfg),
    toolSimple(cfg, "activity_wake_now", "取消休眠，立刻继续。"),
    toolSimple(cfg, "activity_status", "看当前 Run 与唤醒意图。"),
    toolHandoff(cfg),
    toolEnd(cfg),
    toolEvents(cfg),
    toolSay(cfg),
  ];
}

export class ActivityTools extends Service {
  constructor(ctx, config = {}) {
    // Service 基类第二参数是**服务名**（不是 config）——漏掉会让插件静默不挂上。
    super(ctx, "activityTools");
    const cfg = {
      ...DEFAULTS,
      ...Object.fromEntries(
        Object.entries(config ?? {}).filter(([, v]) => v !== undefined && v !== null),
      ),
    };
    this.config = cfg;
    console.log(`[activity-tools] plugin loaded (activityDir=${cfg.activityDir})`);
    if (cfg.enabled === false) return;

    ctx.inject(["tools"], (toolsCtx) => {
      try {
        installActivityTools(toolsCtx, cfg);
      } catch (error) {
        console.log(`[activity-tools] install failed: ${error?.message ?? error}`);
      }
    });
  }
}

export default ActivityTools;

/** 工具返回值是纯文本（模型直接读）。 */
const stringOutput = {
  schema: { type: "string" },
  render: (_args, value) => [{ type: "text", text: value }],
};

