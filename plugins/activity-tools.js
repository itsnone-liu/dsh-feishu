/**
 * Alpha 的活动工具（R2）——让它能表达自己的活动意图。
 *
 * 工具：
 * - activity_sleep：安排下一次醒来
 * - activity_wake_now：立刻继续（取消休眠）
 * - activity_handoff：保存交接
 * - activity_status：看当前 Run 与唤醒意图
 *
 * 边界：只写 Alpha 自己工作空间里的状态文件。
 * Runtime 读它们来执行，但不审批这些选择。
 */

import { execFile } from "node:child_process";

const DEFAULTS = Object.freeze({
  enabled: true,
  repoRoot: "",
  activityDir: "",
});

export default class ActivityTools {
  constructor() {
    this.cfg = { ...DEFAULTS };
  }

  /** 调 activity CLI（Python 侧实现文件读写与原子性）。 */
  async runCli(args, exec) {
    const { spawn } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(spawn);
    const out = await run("python", ["-m", "ci.v3.activity_cli", ...args], {
      cwd: this.cfg.repoRoot,
      env: { ...process.env, CI_ACTIVITY_DIR: this.cfg.activityDir },
    });
    return String(out.stdout || "").trim();
  }

  /** 工具定义。 */
  tools() {
    return [
      this.sleepTool(),
      this.wakeNowTool(),
      this.statusTool(),
      this.handoffTool(),
    ];
  }

  sleepTool() {
    const desc =
      "安排下一次醒来的时间（你自己决定何时需要再思考）。";
    const props = {
      at: { type: "string", description: "绝对时间 ISO。" },
      delay_seconds: { type: "number", description: "相对延迟（秒）。" },
      reason: { type: "string", description: "为什么这个时间。" },
      continuation: { type: "string", description: "醒来后怎么接。" },
    };
    return {
      name: "activity_sleep",
      description: desc,
      parameters: { type: "object", properties: props, additionalProperties: false },
      output: "string",
      async execute(args, exec) {
        const cliArgs = ["sleep"];
        if (args.at) cliArgs.push("--at", String(args.at));
        if (args.delay_seconds) {
          cliArgs.push("--delay-seconds", String(args.delay_seconds));
        }
        if (args.reason) cliArgs.push("--reason", String(args.reason));
        if (args.continuation) {
          cliArgs.push("--continuation", String(args.continuation));
        }
        const out = await this.runCli(cliArgs, exec);
        return JSON.stringify(out);
      },
    };
  }

  wakeNowTool() {
    const desc = "取消休眠，立刻继续（不需要再等）。";
    return {
      name: "activity_wake_now",
      description: desc,
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute(args, exec) {
        const out = await this.runCli(["wake-now"], exec);
        return JSON.stringify(out);
      },
    };
  }

  statusTool() {
    const desc = "看当前 Run 与唤醒意图（自己的活动状态）。";
    return {
      name: "activity_status",
      description: desc,
      parameters: { type: "object", properties: {} },
      async execute(args, exec) {
        const out = await this.runCli(["status"], exec);
        return JSON.stringify(out);
      },
    };
  }
  handoffTool() {
    const desc = "保存交接：未完成工作、未解决问题、已排除路径。";
    return {
      name: "activity_handoff",
      description: desc,
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "交接内容" },
        },
        required: ["text"],
      },
      async execute(args, exec) {
        const out = await this.runCli(["handoff", "--text", String(args.text || "")], exec);
        return JSON.stringify(out);
      },
    };
  }
  /** 安装到 DSH 的 tools 服务。 */
  install(toolsCtx, cfg) {
    const merged = { ...this.cfg, ...cfg };
    this.cfg = merged;
    for (const tool of this.tools()) {
      toolsCtx.registerTool(tool);
    }
  }
}

export { DEFAULTS as ACTIVITY_TOOL_DEFAULTS };
