/**
 * Find sessions that contain subagent calls, and report whether the
 * SUBAGENT's own session log carries usage records.
 *
 * This is the second half of the B2-1 question: the `agent/request`
 * waterfall fires for subagents (verified), but does the session log's
 * `assistant/message.data.usage` also carry the subagent's consumption?
 * A budget that can reserve but not settle is not a budget.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";

const root = process.argv[2] || "D:/dsh/home/sessions";

function findFiles(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) findFiles(p, out);
    else if (e.name.endsWith(".jsonl.zstd")) {
      try { out.push(p); } catch { /* ignore */ }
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

const files = findFiles(root);
const byId = new Map();
for (const f of files) {
  let events;
  try { events = readAllFrames(f); } catch { continue; }
  const session = events.find((e) => e.type === "session");
  if (!session) continue;
  const usages = events.filter((e) => e.type === "assistant/message" && e.data?.usage);
  byId.set(session.id, {
    id: session.id,
    parent: session.parentSession ?? null,
    origin: session.origin ?? null,
    depth: session.delegationDepth ?? null,
    usages: usages.map((e) => e.data.usage.totalTokens ?? 0),
    subCalls: events.filter((e) => e.type === "tool/call" && /subagent/.test(e.data?.name ?? "")).length,
  });
}

const children = [...byId.values()].filter((s) => s.parent);
console.log(`sessions total: ${byId.size}`);
console.log(`child sessions (has parentSession): ${children.length}`);
for (const c of children.slice(0, 8)) {
  console.log(`\n- ${c.id}`);
  console.log(`    parent: ${c.parent}`);
  console.log(`    origin: ${c.origin}  depth: ${c.depth}`);
  console.log(`    usage records: ${c.usages.length}  tokens: ${c.usages.reduce((a, b) => a + b, 0)}`);
  console.log(`    subagent tool calls in this session: ${c.subCalls}`);
}
