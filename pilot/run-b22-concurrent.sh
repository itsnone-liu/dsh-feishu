#!/usr/bin/env bash
# B2-2 场景：并发子 Agent 在 `llm/stream` 上是否交织。
#
# B2-1b 验的是 `agent/request` 的并发交织。B2-2 要验的是**拦截点本身**
# 在并发下是否可靠：
#   1. 物理请求数与 `llm/stream` 事件数是否仍然 1:1（并发下也成立）；
#   2. 多个 Agent 的 llm/stream 事件是否**时间上交织**
#      ⇒ 预算网关的预留必须是原子的，不能"读-判断-写回"。
#
# 用法：run-b22-concurrent.sh
set -u

BASE=/tmp/b2-2
DSH=/opt/dsh-021/node_modules/.bin/dsh
PATCH=/root/dsh-ws/dsh-feishu/pilot/probe-llm-stream-patch.yml
HERE=/root/dsh-ws/dsh-feishu/pilot

mkdir -p "$BASE"
# 让 mock 像模型一样请求调用 subagent 工具——否则模型只会回一句 mock-ok，
# 并发场景根本触发不了。
# ⚠️ toolCallOnce:1 —— 只让**第一次**请求返回 tool call。
#   否则 mock 每次都要求拉子 Agent ⇒ 父 Agent 每轮再拉一批 ⇒ 无限循环
#   （2026-12-12 实测：13,298 次物理请求，会话撑到 1,491 条 message）。
cat > "$BASE/ctl-a.json" <<'JSON'
{"behaviors":[],
 "toolCallOnce":1,
 "toolCall":{"name":"subagent",
             "arguments":{"description":"probe child","prompt":"reply with the single word PONG and do not use any tools"}}}
JSON
echo '{"deny":false}' > "$BASE/deny.json"
: > "$BASE/req-a.log"
: > "$BASE/llm-stream.jsonl"

export MOCK_PROVIDER_KEY=mock-key-not-secret
export DSH_PROBE_OUT="$BASE/llm-stream.jsonl"
export DSH_PROBE_CONTROL="$BASE/deny.json"

MOCK_PROVIDER_LOG="$BASE/req-a.log" MOCK_PROVIDER_CONTROL="$BASE/ctl-a.json" \
  node "$HERE/mock-provider.mjs" --port 18791 --log "$BASE/req-a.log" \
       --control "$BASE/ctl-a.json" > "$BASE/mock-stdout.log" 2>&1 &
MOCK_PID=$!
trap 'kill $MOCK_PID 2>/dev/null' EXIT
for _ in $(seq 1 50); do
  if curl -s -o /dev/null "http://127.0.0.1:18791/v1/models" 2>/dev/null; then break; fi
  sleep 0.2
done

echo "=== 场景: 并发子 Agent @ llm/stream ==="
cd "$HERE" || exit 1
timeout 300 "$DSH" --profile headless --patch "$PATCH" \
  'Use the subagent tool to launch THREE children at the same time, each with the task "reply with the single word PONG and do not use any tools". Launch all three before waiting. Then report the three words.' 2>&1 | tail -6

echo ""
echo "--- 对账 ---"
POST=0; [ -f "$BASE/req-a.log" ] && POST=$(grep -c 'chat/completions' "$BASE/req-a.log" || true)
STREAM=0; [ -f "$BASE/llm-stream.jsonl" ] && STREAM=$(grep -c '"kind":"llm/stream"' "$BASE/llm-stream.jsonl" || true)
echo "物理 chat 请求 : $POST"
echo "llm/stream 事件: $STREAM"
if [ "$POST" -eq "$STREAM" ]; then echo "覆盖: ✅ 1:1（并发下也成立）"; else echo "覆盖: ❌ 不一致"; fi

echo ""
echo "--- 时间线（看是否交织 = 并发）---"
python3 - <<'PY'
import json
rows=[json.loads(l) for l in open('/tmp/b2-2/llm-stream.jsonl') if l.strip()]
ev=[r for r in rows if r.get('kind')=='llm/stream']
prev=None
for r in ev:
    gap = r['at']-prev if prev else 0
    sid=(r.get('sessionId') or '')[-8:]
    print(f"  {r['at']} session={sid} purpose={r.get('purpose')} msgs={r.get('messageCount')} gap={gap}ms")
    prev=r['at']
sids={r.get('sessionId') for r in ev}
print()
print(f"涉及 session 数: {len(sids)}")
PY
