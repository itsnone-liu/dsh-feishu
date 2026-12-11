/**
 * Check whether the session log's `assistant/message.data.usage` covers
 * SUBAGENT model calls too — the second half of the B2-1 question.
 *
 * The `agent/request` probe already showed the waterfall fires for
 * subagents (a distinct agent id appeared). This checks whether the
 * **usage records** the budget would settle against also cover them,
 * because a budget that can reserve but not settle is not a budget.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";

const root = process.argv[2] || "D:/dsh/home/sessions";
const limit = Number(process.argv[3] || 8);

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
  const lines = [];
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
        try { const v = JSON.parse(t); if (v && typeof v === "object") lines.push(v); } catch { /* skip */ }
      }
      offset = start + 1;
    } catch { offset = start + 1; }
  }
  return lines;
}

const files = findFiles(root).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
for (const f of files) {
  const events = readAllFrames(f.path);
  const session = events.find((e) => e.type === "session");
  const sid = session?.id ?? "?";
  const parent = session?.parentSession ?? null;
  const usages = events
    .filter((e) => e.type === "assistant/message" && e.data?.usage)
    .map((e) => ({
      provider: e.data?.message?.source?.provider,
      model: e.data?.message?.source?.model,
      total: e.data.usage.totalTokens,
    }));
  const subCalls = events.filter((e) => e.type === "tool/call" && /subagent/.test(e.data?.name ?? "")).length;
  if (!usages.length && !subCalls) continue;
  console.log(`\n### ${sid}`);
  console.log(`  parent      : ${parent ?? "(top-level)"}`);
  console.log(`  subagent calls: ${subCalls}`);
  console.log(`  usage records : ${usages.length}`);
  for (const u of usages.slice(0, 6)) {
    console.log(`     ${u.provider}/${u.model} total=${u.total}`);
  }
}
