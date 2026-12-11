#!/usr/bin/env python3
"""Remove a test-artifact goal (and its events) from the MINGT goal ledger.

Used after verifying the write guard on 小白马 — the verification itself
creates a placeholder goal that must not stay in the authoritative ledger.

Usage:
    python clean-mingt-artifact.py <goal_id>
"""
import sqlite3
import sys

DB = r"D:\dsh\ci\data\goals.db"
goal_id = sys.argv[1] if len(sys.argv) > 1 else ""

if not goal_id:
    print("usage: clean-mingt-artifact.py <goal_id>")
    raise SystemExit(64)

conn = sqlite3.connect(DB)
conn.row_factory = sqlite3.Row
row = conn.execute("SELECT * FROM goals WHERE id=?", (goal_id,)).fetchone()
if row is None:
    print(f"not found: {goal_id}")
    raise SystemExit(0)

print("deleting:", dict(row))
with conn:
    conn.execute("DELETE FROM goal_events WHERE goal_id=?", (goal_id,))
    conn.execute("DELETE FROM tasks WHERE goal_id=?", (goal_id,))
    conn.execute("DELETE FROM goals WHERE id=?", (goal_id,))

print("remaining goals:", conn.execute("SELECT COUNT(*) FROM goals").fetchone()[0])
print("remaining events:", conn.execute("SELECT COUNT(*) FROM goal_events").fetchone()[0])
