#!/usr/bin/env bash
# B2-2 场景运行器：测 `llm/stream` 拦截点。
#
# 与 run-b21b-scenario.sh 的区别：
#   B2-1b 测的是 `agent/request`（覆盖 + 否决权）
#   B2-2 测的是 `llm/stream`（能不能估输入、能不能结算、能不能否决）
#
# 每个场景：
#   1. 起 mock provider（物理 HTTP 层记录，与 DSH 事件系统完全独立）
#   2. 跑一次真实 DSH 回合（headless profile + llm/stream 探针）
#   3. 对账：mock 收到的物理请求 vs 探针记录的 llm/stream 事件
#
# 用法：run-b22-scenario.sh <场景名>
set -u

SCENARIO="${1:-baseline}"
BASE=/tmp/b2-2
DSH=/opt/dsh-021/node_modules/.bin/dsh
PATCH=/root/dsh-ws/dsh-feishu/pilot/probe-llm-stream-patch.yml
HERE=/root/dsh-ws/dsh-feishu/pilot

mkdir -p "$BASE"

case "$SCENARIO" in
  baseline)   echo '{"behaviors":[]}' > "$BASE/ctl-a.json" ;;
  retry-429)  echo '{"behaviors":["429","ok"]}' > "$BASE/ctl-a.json" ;;
  retry-500)  echo '{"behaviors":["500","ok"]}' > "$BASE/ctl-a.json" ;;
  exhausted)  echo '{"behaviors":["402"]}' > "$BASE/ctl-a.json" ;;
  abort)      echo '{"behaviors":["abort"]}' > "$BASE/ctl-a.json" ;;
  deny)       echo '{"behaviors":[]}' > "$BASE/ctl-a.json" ;;
  *) echo "未知场景: $SCENARIO" >&2; exit 64 ;;
esac

# ⚠️ deny.json 每个场景都要重置——否则上一场景的 deny 会污染下一场景。
: > "$BASE/req-a.log"
: > "$BASE/llm-stream.jsonl"
if [ "$SCENARIO" = "deny" ]; then
  echo '{"deny":true,"reason":"probe: budget exhausted"}' > "$BASE/deny.json"
else
  echo '{"deny":false}' > "$BASE/deny.json"
fi

export MOCK_PROVIDER_KEY=mock-key-not-secret
export DSH_PROBE_OUT="$BASE/llm-stream.jsonl"
export DSH_PROBE_CONTROL="$BASE/deny.json"

# ── 起 mock provider ──────────────────────────────────────────────
MOCK_PROVIDER_LOG="$BASE/req-a.log" MOCK_PROVIDER_CONTROL="$BASE/ctl-a.json" \
  node "$HERE/mock-provider.mjs" --port 18791 --log "$BASE/req-a.log" \
       --control "$BASE/ctl-a.json" > "$BASE/mock-stdout.log" 2>&1 &
MOCK_PID=$!
trap 'kill $MOCK_PID 2>/dev/null' EXIT

for _ in $(seq 1 50); do
  if curl -s -o /dev/null "http://127.0.0.1:18791/v1/models" 2>/dev/null; then break; fi
  sleep 0.2
done

echo "=== 场景: $SCENARIO ==="
echo "--- mock 行为 ---"; cat "$BASE/ctl-a.json"

TASK='Reply with exactly: PONG. Do not use tools.'
cd "$HERE" || exit 1
timeout 300 "$DSH" --profile headless --patch "$PATCH" "$TASK" 2>&1 | tail -6

echo ""
echo "--- 对账 ---"
# ⚠️ 只数**补全请求**（POST /v1/chat/completions）。
#   GET /v1/models 是 provider 的模型发现（握手），不是模型调用，
#   不经过 llm/stream —— 把它算进"物理请求"会凭空多 1 条。
PHYS=0; [ -f "$BASE/req-a.log" ] && PHYS=$(grep -c 'chat/completions' "$BASE/req-a.log" || true)
STREAM=0; [ -f "$BASE/llm-stream.jsonl" ] && STREAM=$(grep -c '"kind":"llm/stream"' "$BASE/llm-stream.jsonl" || true)
DONE=0;   [ -f "$BASE/llm-stream.jsonl" ] && DONE=$(grep -c '"kind":"llm/stream:done"' "$BASE/llm-stream.jsonl" || true)
echo "物理补全请求 (mock): $PHYS"
echo "llm/stream 事件    : $STREAM"
echo "llm/stream:done    : $DONE"
if [ "$PHYS" -eq "$STREAM" ]; then echo "覆盖: ✅ 1:1"; else echo "覆盖: ❌ 不一致"; fi

echo ""
echo "--- llm/stream 明细 ---"
cat "$BASE/llm-stream.jsonl" 2>/dev/null | head -20
echo ""
echo "--- 物理请求明细 ---"
cat "$BASE/req-a.log" 2>/dev/null | head -10
