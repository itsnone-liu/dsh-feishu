/**
 * Dump every zstd frame of a DSH session log.
 *
 * DSH writes session.v4.jsonl.zstd as **multiple concatenated zstd frames**
 * (one per flush), not one frame. Node's zstdDecompressSync only decodes the
 * first frame — which is why the naive reader only ever saw the "session"
 * header event.
 *
 * Usage: node dump-session-frames.mjs <path>
 */
import { readFileSync } from "node:fs";
import zlib from "node:zlib";

const path = process.argv[2];
const buf = readFileSync(path);

// zstd frames carry a magic number; scan for it to find frame boundaries.
const MAGIC = 0xFD2FB528;
let offset = 0;
let frame = 0;
let total = 0;

while (offset < buf.length) {
  // Find the next frame magic from the current offset.
  let start = -1;
  for (let i = offset; i + 4 <= buf.length; i += 1) {
    if (buf.readUInt32LE(i) === MAGIC) { start = i; break; }
  }
  if (start === -1) break;
  try {
    const chunk = zlib.zstdDecompressSync(buf.subarray(start));
    const text = chunk.toString("utf8");
    total += text.length;
    process.stdout.write(`--- frame ${frame} bytes=${chunk.length} ---\n`);
    process.stdout.write(text);
    process.stdout.write("\n");
    frame += 1;
    offset = start + 1;
  } catch (err) {
    console.error(`frame ${frame} failed at ${start}: ${err.message}`);
    offset = start + 1;
  }
}
console.error(`\n[frames=${frame} totalChars=${total}]`);
