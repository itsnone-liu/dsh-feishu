#!/usr/bin/env python3
"""Inspect a MINGT DSH session log for system B evidence.

Prints the raw event types first (so we can see the real schema on this
host, which may differ from the local one), then reports:
  - whether goal_* tools were offered in the request header
  - whether the goal injection text was injected
  - whether goal_* tool calls happened
"""
import json
import subprocess
import sys
from collections import Counter


def load(path):
    try:
        out = subprocess.run(["zstd", "-dc", path], capture_output=True, check=False)
        raw = out.stdout
    except FileNotFoundError:
        raw = open(path, "rb").read()
    events = []
    for line in raw.decode("utf-8", "replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            events.append(parsed)
    return events


def walk_tool_names(node, acc):
    """Find tool-ish names anywhere in a request header."""
    if isinstance(node, dict):
        for key, value in node.items():
            if key in ("name", "tool", "toolName") and isinstance(value, str):
                acc.add(value)
            else:
                walk_tool_names(value, acc)
    elif isinstance(node, list):
        for item in node:
            walk_tool_names(item, acc)


def main():
    path = sys.argv[1]
    events = load(path)
    print("event types:", dict(Counter(e.get("type") for e in events)))

    names = set()
    calls = []
    injected = []
    for ev in events:
        etype = ev.get("type") or ""
        data = ev.get("data")
        if data is None:
            data = ev
        blob = json.dumps(data, ensure_ascii=False)
        if "goal_search" in blob and "request" in etype:
            walk_tool_names(data, names)
        if etype == "tool/call" or '"tool/call"' in etype:
            calls.append(blob[:200])
        if "根目标" in blob and "当前目标分支" in blob:
            injected.append(blob[:800])

    print("goal_* in header:", sorted(n for n in names if n.startswith("goal_")))
    print("tool/call events :", len(calls))
    for c in calls[:6]:
        print("   ", c[:160])
    print("injection blocks :", len(injected))
    for i in injected[:1]:
        print("--- injection ---")
        print(i[:700])


if __name__ == "__main__":
    main()
