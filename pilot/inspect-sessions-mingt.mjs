/**
 * Inspect DSH session logs on MINGT for system B evidence.
 *
 * Why this script exists: MINGT has neither the `zstd` CLI nor the
 * `zstandard` Python module, so the session logs (session.v4.jsonl.zstd)
 * could not be read for verification. Node's zlib has zstd support
 * since v22, and MINGT runs Node 22.
 *
 * Usage:
 *   node inspect-sessions-mingt.mjs <sessions-root> [maxSessions]
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";

function findSessionFiles(root, limit) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl.zstd")) {
        try { out.push({ path: p, mtime: statSync(p).mtimeMs }); } catch { /* ignore */ }
      }
    }
  };
  walk(root);
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, limit);
}

function readEvents(path) {
  const raw = zlib.zstdDecompressSync(readFileSync(path));
  const events = [];
  for (const line of raw.toString("utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === "object") events.push(v);
    } catch { /* skip */ }
  }
  return events;
}

function collectNames(node, acc) {
  if (Array.isArray(node)) { node.forEach((n) => collectNames(n, acc)); return; }
  if (!node || typeof node !== "object") return;
  for (const [k, v] of Object.entries(node)) {
    if ((k === "name" || k === "tool") && typeof v === "string") acc.add(v);
    else collectNames(v, acc);
  }
}

const root = process.argv[2] || "D:/dsh/home/sessions";
const limit = Number(process.argv[3] || 5);

for (const file of findSessionFiles(root, limit)) {
  let events;
  try { events = readEvents(file.path); } catch (e) {
    console.log(`\n### ${file.path}\n  (unreadable: ${e.message})`);
    continue;
  }
  const types = {};
  for (const e of events) types[e.type] = (types[e.type] || 0) + 1;

  const names = new Set();
  const calls = [];
  let injection = null;
  for (const e of events) {
    const blob = JSON.stringify(e.data ?? e);
    if (e.type === "request/header") collectNames(e.data ?? e, names);
    if (e.type === "tool/call") calls.push(blob);
    if (!injection && blob.includes("根目标") && blob.includes("当前目标分支")) injection = blob;
  }
  const goalNames = [...names].filter((n) => n.startsWith("goal_")).sort();
  const goalCalls = calls.filter((c) => c.includes("goal_"));

  console.log(`\n### ${file.path}`);
  console.log(`  events=${events.length} types=${JSON.stringify(types)}`);
  console.log(`  goal tools offered: ${goalNames.join(", ") || "(none)"}`);
  console.log(`  goal tool calls   : ${goalCalls.length}`);
  for (const c of goalCalls.slice(0, 4)) console.log(`     ${c.slice(0, 220)}`);
  console.log(`  goal injection    : ${injection ? "YES" : "no"}`);
}
