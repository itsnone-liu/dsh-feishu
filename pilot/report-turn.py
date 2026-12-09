#!/usr/bin/env python3
"""读 MINGT 上最新的 pilot 会话，按轮统计成本。

用途：量化"有记忆 vs 没记忆"的差别。每轮报：
  steps / tool calls / 工具结果字符数（≈上下文成本）/ 结局 / 最终回答首行

为什么用 Python 而不是 PowerShell：会话是 zstd 多帧 + UTF-8，
PowerShell 的 ConvertFrom-Json 读中文会炸（实测过）。

用法：
  python3 pilot/report-turn.py            # 最新会话
  python3 pilot/report-turn.py <sessionId>
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path

SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
       "-i", str(Path.home() / ".ssh/mingt_ed25519"), "dorgu@100.119.11.123"]
SESS_ROOT = "D:/dsh/home/sessions"


def run(cmd: list[str]) -> str:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=180).stdout


def newest_session() -> str | None:
    ps = (
        "powershell -NoProfile -Command \""
        "Get-ChildItem -Recurse D:\\dsh\\home\\sessions -Filter 'session.v4*' "
        "-ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | "
        "Select-Object -First 1 | ForEach-Object { $_.Directory.Name }\""
    )
    out = run(SSH + [ps]).strip()
    return out or None


def fetch(session_id: str) -> Path:
    remote = f"{SESS_ROOT}/--D-dsh-ws--/{session_id}/session.v4.jsonl.zstd"
    local = Path(tempfile.gettempdir()) / f"{session_id[:24]}.zstd"
    subprocess.run(
        ["scp", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
         "-i", str(Path.home() / ".ssh/mingt_ed25519"),
         f"dorgu@100.119.11.123:{remote}", str(local)],
        capture_output=True, text=True, timeout=180, check=True,
    )
    return local


def decode(path: Path) -> list[dict]:
    import zstandard as zstd  # 多帧：stream_reader 会走完所有 frame
    with path.open("rb") as f:
        text = zstd.ZstdDecompressor().stream_reader(f).read().decode("utf-8", "replace")
    out = []
    for line in text.split("\n"):
        line = line.strip()
        if line.startswith("{"):
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return out


def text_of(msg: dict) -> str:
    parts = []
    for b in (msg.get("content") or []):
        if isinstance(b, dict) and b.get("type") == "text":
            parts.append(b.get("text") or "")
    return "\n".join(parts).strip()


def main() -> None:
    sid = sys.argv[1] if len(sys.argv) > 1 else newest_session()
    if not sid:
        print("找不到会话")
        return
    print(f"session: {sid}")
    events = decode(fetch(sid))

    # 按轮聚合
    turns: dict[int, dict] = {}

    def bucket(n: int) -> dict:
        return turns.setdefault(n, {
            "steps": 0, "tools": Counter(), "toolChars": 0,
            "inject": 0, "end": None, "answer": "", "msgs": 0,
        })

    for e in events:
        t = e.get("type")
        d = e.get("data") or {}
        n = d.get("turn")
        if not isinstance(n, int):
            continue
        b = bucket(n)
        if t == "step/start":
            b["steps"] += 1
        elif t == "tool/call":
            b["tools"][d.get("name")] += 1
        elif t == "tool/result":
            b["toolChars"] += len(json.dumps(d, ensure_ascii=False))
        elif t == "turn/end":
            b["end"] = (d.get("reason") or {}).get("kind")
        elif t == "assistant/message":
            txt = text_of(d.get("message") or {})
            if txt:
                b["answer"] = txt
        elif t == "user/message":
            txt = text_of(d)
            if "相关记忆" in txt:
                b["inject"] += 1
    # 注意：注入列恒为 0 是**正确的**——A1 的注入走 agent/pre-step 的
    # `decision.messages`，只活在当次请求里，**不写进会话日志**。
    # 这正是它比 session.append 好的地方（不会在长会话里越堆越多）。

    print()
    print(f"{'轮':>3} {'步':>4} {'工具':>5} {'工具结果字符':>13}  结局      注入  提问/回答")
    print("-" * 100)
    for n in sorted(turns):
        b = turns[n]
        tools = sum(b["tools"].values())
        toolstr = ",".join(f"{k}×{v}" for k, v in b["tools"].most_common(4))
        ans = (b["answer"] or "").replace("\n", " ")[:56]
        print(f"{n:>3} {b['steps']:>4} {tools:>5} {b['toolChars']:>13,}  "
              f"{str(b['end']):<9} {b['inject']:>4}  {ans}")
        if tools:
            print(f"      工具明细: {toolstr}")
    print()
    print("合计:", sum(b["steps"] for b in turns.values()), "步 /",
          sum(sum(b["tools"].values()) for b in turns.values()), "次工具调用 /",
          f"{sum(b['toolChars'] for b in turns.values()):,} 字符")


if __name__ == "__main__":
    main()