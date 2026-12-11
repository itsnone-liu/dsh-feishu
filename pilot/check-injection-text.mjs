/**
 * Check what the model actually saw in the injection message on MINGT.
 * Reads the dumped session text (UTF-8) and prints the injection block.
 */
import { readFileSync } from "node:fs";

const path = process.argv[2] || "D:/dsh/ci/_sess2.txt";
const text = readFileSync(path, "utf8");

const lines = text.split(/\r?\n/);
const hits = lines.filter((l) => l.includes("improve_long_term_net_return"));
console.log("lines mentioning root goal id:", hits.length);

for (const l of hits.slice(0, 2)) {
  // 把注入消息里 JSON 转义的部分还原出来看
  const start = l.indexOf("improve_long_term_net_return");
  console.log("---");
  console.log(l.slice(Math.max(0, start - 260), start + 420));
}

// 单独找工具调用与结果
console.log("\n=== goal tool calls ===");
for (const l of lines) {
  const m = l.match(/"name":"(goal_[a-z_]+)","arguments":"([^"]*)"/);
  if (m) console.log("  call", m[1], m[2]);
}
