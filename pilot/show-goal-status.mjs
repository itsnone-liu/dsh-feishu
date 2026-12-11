/** Print goal statuses from a goal_cli list JSON file (UTF-8 safe). */
import { readFileSync } from "node:fs";

const path = process.argv[2] || "D:/dsh/ci/_prod.txt";
const raw = readFileSync(path, "utf8").trim();
const data = JSON.parse(raw);
for (const g of data.goals ?? []) {
  console.log(`${g.id}  ${String(g.status).padEnd(10)} ${String(g.title).slice(0, 30)}`);
}
console.log("active count:", (data.goals ?? []).filter((g) => g.status === "active").length);
