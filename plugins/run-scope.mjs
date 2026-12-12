// Alpha 当前 Run 的作用域（R2-1）。
//
// ⚠️ **为什么 scope 是 Run 而不是 Session**
//
// 用户 2026-12-12 的表：
// | 情况 | 激活状态处理 |
// |---|---|
// | 继续当前 Session | 保留 |
// | 同一个 Run 切换 Session | 按 Alpha 的交接决定延续 |
// | Run 暂时休眠 | 保存，恢复时按需重新激活 |
// | Run 完成 | 释放 |
// | 开启独立的新 Run | 默认空工作集 |
//
// ⇒ 权威是 `run.json` 里的 `run_id`：
//    同一个 Run 换 Session ⇒ run_id 不变 ⇒ 激活延续；
//    新 Run ⇒ run_id 变 ⇒ 默认空工作集。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function readRunScope(activityDir) {
  if (!activityDir) return "";
  try {
    const p = join(activityDir, "run.json");
    if (!existsSync(p)) return "";
    const data = JSON.parse(readFileSync(p, "utf8"));
    return String(data?.run_id ?? "");
  } catch {
    return "";
  }
}
