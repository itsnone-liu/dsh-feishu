#!/usr/bin/env python3
"""Enable strictRoot on the MINGT ci profile (goal-inject section).

Why: the authoritative root-goal config now exists
(D:\\dsh\\ci\\config\\v3.yaml), so the goal plugins can refuse to run when
it is unreadable instead of silently falling back to a built-in default.

Written in Python because the PowerShell equivalent fought me on CRLF
line endings (the file is CRLF, and the regex kept failing to match).

Usage:
    python enable-strict-root-mingt.py [profile-path]
"""
import re
import sys
from pathlib import Path

PATH = Path(sys.argv[1] if len(sys.argv) > 1
           else r"D:\dsh\home\profiles\ci\cordis.patch.yml")

text = PATH.read_text(encoding="utf-8", errors="replace")

if "strictRoot" in text:
    print("SKIP: strictRoot already configured")
    sys.exit(0)

# 在 goal-inject 段的 timeoutMs 行后面插入 strictRoot: true。
# 段的范围：从 "- id: goal-inject" 到下一个 "- id: " 之前。
lines = text.split("\n")
out = []
in_section = False
inserted = False
for line in lines:
    out.append(line)
    if re.match(r"^\s*- id: goal-inject\s*$", line):
        in_section = True
        continue
    if in_section and re.match(r"^\s*- id: ", line):
        in_section = False
    if in_section and not inserted:
        m = re.match(r"^(\s*)timeoutMs:\s*\d+\s*$", line)
        if m:
            out.append(f"{m.group(1)}strictRoot: true")
            inserted = True

if not inserted:
    print("FAILED: could not find the timeoutMs line under goal-inject")
    sys.exit(1)

PATH.write_text("\n".join(out), encoding="utf-8")
print("OK: strictRoot enabled")
for i, line in enumerate(PATH.read_text(encoding="utf-8").split("\n"), 1):
    if "strictRoot" in line:
        print(f"  line {i}: {line}")
