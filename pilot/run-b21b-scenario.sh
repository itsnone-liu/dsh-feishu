#!/usr/bin/env bash
# B2-1b 场景运行器（本地处暑）。
#
# 每个场景：
#   1. 重置 mock provider 的行为控制与请求日志
#   2. 跑一次真实 DSH 回合（headless profile + 探针 patch）
#   3. 对账：DSH 的 agent/request 事件数 vs mock provider 收到的物理请求数
#
# 用法：run-b21b-scenario.sh <场景名>
set -u

SCENARIO="${1:-baseline}"
BASE=/tmp/b2-1b
DSH=/opt/dsh-021/node_modules/.bin/dsh
PATCH=/root/dsh-ws/dsh-feishu/pilot/probe-headless-patch.yml
PROBE=/root/dsh-ws/dsh-feishu/pilot/probe-agent-request.js

mkdir -p "$BASE"

# ── 行为控制：按场景设置 mock 的行为序列 ──────────────────────────
case "$SCENARIO" in
  baseline)      echo '{"behaviors":[]}' > "$BASE/ctl-a.json" ;;
  retry-429)    echo '{"behaviors":["429","429","ok"]}' > "$BASE/ctl-a.json" ;;
  retry-500)    echo '{"behaviors":["500","ok"]}' > "$BASE/ctl-a.json" ;;
  fallback-b)   echo '{"behaviors":[]}' > "$BASE/ctl-a.json"
                echo '{"behaviors":[]}' > "$BASE/ctl-b.json" ;;
  exhausted)    echo '{"behaviors":["402"]}' > "$BASE/ctl-a.json" ;;
  deny)         echo '{"behaviors":[]}' > "$BASE/ctl-a.json" ;;
  abort-stream) echo '{"behaviors":["abort"]}' > "$BASE/ctl-a.json" ;;
  *) echo "未知场景: $SCENARIO" >&2; exit 64 ;;
esac

# ── 重置日志与拒绝开关 ────────────────────────────────────────────
# ⚠️ deny.json 每个场景都要重置——否则上一场景的 deny 会污染下一场景
#    （实测踩到：retry-500 场景因为上一场景开着 deny，物理请求数为 0）。
: > "$BASE/req-a.log"
: > "$BASE/req-b.log"
: > "$BASE/agent-request.jsonl"
if [ "$SCENARIO" = "deny" ]; then
  echo '{"deny":true,"reason":"probe: budget exhausted"}' > "$BASE/deny.json"
else
  echo '{"deny":false}' > "$BASE/deny.json"
fi

export MOCK_PROVIDER_KEY=mock-key-not-secret
export DSH_PROBE_OUT="$BASE/agent-request.jsonl"
export DSH_PROBE_CONTROL="$BASE/deny.json"

echo "=== 场景: $SCENARIO ==="
echo "--- mock 行为 ---"
cat "$BASE/ctl-a.json"

TASK='Reply with exactly: PONG. Do not use tools.'
cd /root/dsh-ws/dsh-feishu/pilot || exit 1
timeout 300 "$DSH" --profile headless --patch "$PATCH" "$TASK" 2>&1 | tail -5

echo ""
echo "--- 对账 ---"
PHYS_A=0; [ -f "$BASE/req-a.log" ] && PHYS_A=$(wc -l < "$BASE/req-a.log")
PHYS_B=0; [ -f "$BASE/req-b.log" ] && PHYS_B=$(wc -l < "$BASE/req-b.log")
LOGICAL=0; [ -f "$BASE/agent-request.jsonl" ] && LOGICAL=$(wc -l < "$BASE/agent-request.jsonl")
echo "物理请求 (mock-a): $PHYS_A"
echo "物理请求 (mock-b): $PHYS_B"
echo "物理请求合计      : $((PHYS_A + PHYS_B))"
echo "agent/request 事件: $LOGICAL"

echo ""
echo "--- 物理请求明细 ---"
cat "$BASE/req-a.log" 2>/dev/null | head -20
[ -s "$BASE/req-b.log" ] && { echo "--- provider b ---"; cat "$BASE/req-b.log" | head -10; }

echo ""
echo "--- agent/request 明细 ---"
cat "$BASE/agent-request.jsonl" 2>/dev/null | head -20
