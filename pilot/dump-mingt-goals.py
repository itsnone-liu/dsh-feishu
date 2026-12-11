#!/usr/bin/env python3
"""Dump the MINGT goals.db rows so they can be compared with the local copy.

Read-only: the point is to diff, not to write.
"""
import sqlite3
import sys

DB = sys.argv[1] if len(sys.argv) > 1 else r"D:\dsh\ci\data\goals.db"
c = sqlite3.connect(DB)
c.row_factory = sqlite3.Row

print("=== goals ===")
for r in c.execute("SELECT id,title,status,revision,updated_at FROM goals ORDER BY created_at"):
    print(f"  {r['id']} {r['status']:10} rev{r['revision']} {r['updated_at']} {str(r['title'])[:26]}")

print("=== events ===")
for r in c.execute("SELECT id,goal_id,action,reason,at FROM goal_events ORDER BY at"):
    print(f"  {r['id']} {r['goal_id']} {r['action']:10} {str(r['reason'])[:40]} {r['at']}")

print("events total:", c.execute("SELECT COUNT(*) FROM goal_events").fetchone()[0])
print("tasks total:", c.execute("SELECT COUNT(*) FROM tasks").fetchone()[0])
