#!/usr/bin/env bash
# B2-1b 场景：自动 fallback 换 provider。
#
# 审阅点名的情形之一：
#   "自动 fallback：更换 provider 后是否存在未计量请求"
#
# 做法：mock-a 一直返回 500，mock-b 正常。
# DSH 的 provider 级 fallback（如果配了）会切到 mock-b。
# 对账：mock-b 收到的请求**没有**经过 agent/request（因为切 provider 发生在
# adapter 内部），所以 mock-b 的请求数会 > agent/request 事件数。
#
# 用法：run-b21b-fallback.sh
set -u

BASE=/tmp/b2-1b
DSH=/opt/dsh-021/node_modules/.bin/dsh
PATCH=/root/dsh-ws/dsh-feishu/pilot/probe-headless-patch.yml

mkdir -p "$BASE"

# mock-a 一直 500；mock-b 正常。
echo '{"behaviors":["500","500","500","500","500","500","500","500"]}' > "$BASE/ctl-a.json"
echo '{"behaviors":[]}' > "$BASE/ctl-b.json"
echo '{"deny":false}' > "$BASE/deny.json"

: > "$BASE/req-a.log"
: > "$BASE/req-b.log"
: > "$BASE/agent-request.jsonl"

export MOCK_PROVIDER_KEY=mock-key-not-secret
export DSH_PROBE_OUT="$BASE/agent-request.jsonl"
export DSH_PROBE_CONTROL="$BASE/deny.json"

echo "=== 场景: fallback (mock-a 500 → 期望切到 mock-b) ==="
cd /root/dsh-ws/dsh-feishu/pilot || exit 1
timeout 300 "$DSH" --profile headless --patch "$PATCH" \
  'Reply with exactly: PONG. Do not use tools.' 2>&1 | tail -5

echo ""
echo "--- 对账 ---"
A=0; [ -f "$BASE/req-a.log" ] && A=$(wc -l < "$BASE/req-a.log")
B=0; [ -f "$BASE/req-b.log" ] && B=$(wc -l < "$BASE/req-b.log")
L=0; [ -f "$BASE/agent-request.jsonl" ] && L=$(wc -l < "$BASE/agent-request.jsonl")
echo "物理请求 mock-a: $A"
echo "物理请求 mock-b: $B   ← 换 provider 后的请求"
echo "物理请求合计    : $((A + B))"
echo "agent/request   : $L"
echo ""
echo "--- mock-b 的请求（证明 fallback 换 provider 确实发生了）---"
cat "$BASE/req-b.log" 2>/dev/null | head -6
