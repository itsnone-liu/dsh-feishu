#!/usr/bin/env python3
"""Inspect the MINGT budget ledger (D:\\dsh\\ci\\data\\budget.db).

Answers: does 小白马 have its own budget ledger, and has it been used?
"""
import os
import sqlite3

DB = r"D:\dsh\ci\data\budget.db"
print("exists:", os.path.exists(DB))
if not os.path.exists(DB):
    raise SystemExit(0)

c = sqlite3.connect(DB)
c.row_factory = sqlite3.Row
tabs = [r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")]
print("tables:", tabs)
for t in tabs:
    try:
        n = c.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]
        print(f"  {t}: {n}")
    except sqlite3.Error as e:
        print(f"  {t}: {e}")

try:
    for r in c.execute("SELECT day, pool, limit_tokens FROM pools ORDER BY day DESC, pool LIMIT 6"):
        print("  pool:", dict(r))
except sqlite3.Error as e:
    print("pools:", e)

try:
    for r in c.execute("SELECT * FROM calls ORDER BY rowid DESC LIMIT 3"):
        d = dict(r)
        print("  call:", {k: d[k] for k in ("day", "model", "input_tokens", "output_tokens", "created_at") if k in d})
except sqlite3.Error as e:
    print("calls:", e)
