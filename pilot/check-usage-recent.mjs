/**
 * Report usage records for the most recent DSH sessions.
 *
 * Used by B2-1b to answer: when the provider returns an error (429/5xx)
 * and never sends usage, does the session log contain a usage record?
 *
 * Usage:
 *   node check-usage-recent.mjs <sessions-root> [count]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";

const root = process.argv[2] || "/root/.dsh/sessions";
const limit = Number(process.argv[3] || 3);

function findFiles(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) findFiles(p, out);
    else if (e.name.endsWith(".jsonl.zstd")) {
      try { out.push({ path: p, mtime: statSync(p).mtimeMs }); } catch { /* ignore */ }
    }
  }
  return out;
}

function readAllFrames(path) {
  const buf = readFileSync(path);
  const MAGIC = 0xFD2FB528;
  let offset = 0;
  const events = [];
  while (offset < buf.length) {
    let start = -1;
    for (let i = offset; i + 4 <= buf.length; i += 1) {
      if (buf.readUInt32LE(i) === MAGIC) { start = i; break; }
    }
    if (start === -1) break;
    try {
      const chunk = zlib.zstdDecompressSync(buf.subarray(start));
      for (const l of chunk.toString("utf8").split("\n")) {
        const t = l.trim();
        if (!t) continue;
        try { const v = JSON.parse(t); if (v && typeof v === "object") events.push(v); } catch { /* skip */ }
      }
      offset = start + 1;
    } catch { offset = start + 1; }
  }
  return events;
}

const files = findFiles(root).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
for (const f of files) {
  const events = readAllFrames(f.path);
  const session = events.find((e) => e.type === "session");
  const usages = events.filter((e) => e.type === "assistant/message" && e.data?.usage);
  const errors = events.filter((e) => e.type === "assistant/error" || /error/i.test(e.type ?? ""));
  console.log(`\n### ${session?.id ?? "?"}  (${events.length} events)`);
  console.log(`  usage records : ${usages.length}`);
  console.log(`  error events  : ${errors.length}`);
  const types = {};
  for (const e of events) types[e.type] = (types[e.type] ?? 0) + 1;
  console.log(`  types: ${JSON.stringify(types)}`);
  for (const u of usages.slice(0, 4)) {
    const usage = u.data.usage;
    console.log(`     ${u.data?.message?.source?.provider}/${u.data?.message?.source?.model} in=${usage.inputTokens} out=${usage.outputTokens} total=${usage.totalTokens}`);
  }
  for (const e of errors.slice(0, 3)) {
    console.log(`     ERROR ${JSON.stringify(e.data ?? {}).slice(0, 200)}`);
  }
}
