#!/usr/bin/env bash
# B2-1b 场景：多个子 Agent 并发 —— 原子性检查。
#
# 审阅点名的情形之一：
#   "子 Agent 并发：多个 Agent 是否能够原子地共享同一剩余额度"
#
# 这里验的是**接口层**能不能支撑原子预留：
# agent/request 是 waterfall —— 同一个 ctx 上多个 Agent 的请求会**并发**
# 进入这个 waterfall。如果预留逻辑是"读剩余额度 → 判断 → 写回"，
# 两个并发请求可能都读到同一个剩余额度 ⇒ 超发。
#
# 所以本场景看的是：**多个并发 Agent 的 agent/request 事件是否交织**，
# 以及物理请求数与逻辑事件数是否仍然一一对应。
#
# 用法：run-b21b-concurrent.sh
set -u

BASE=/tmp/b2-1b
DSH=/opt/dsh-021/node_modules/.bin/dsh
PATCH=/root/dsh-ws/dsh-feishu/pilot/probe-headless-patch.yml

mkdir -p "$BASE"
# 让 mock 像模型一样请求调用 subagent 工具——否则模型只会回一句 mock-ok，
# 并发场景根本触发不了。
cat > "$BASE/ctl-a.json" <<'JSON'
{"behaviors":[],
 "toolCall":{"name":"subagent",
             "arguments":{"description":"probe child","prompt":"reply with the single word PONG and do not use any tools"}}}
JSON
echo '{"behaviors":[]}' > "$BASE/ctl-b.json"
echo '{"deny":false}' > "$BASE/deny.json"
: > "$BASE/req-a.log"
: > "$BASE/req-b.log"
: > "$BASE/agent-request.jsonl"

export MOCK_PROVIDER_KEY=mock-key-not-secret
export DSH_PROBE_OUT="$BASE/agent-request.jsonl"
export DSH_PROBE_CONTROL="$BASE/deny.json"

echo "=== 场景: 并发子 Agent ==="
cd /root/dsh-ws/dsh-feishu/pilot || exit 1
# 让主 Agent 同时委派 3 个子 Agent。
timeout 300 "$DSH" --profile headless --patch "$PATCH" \
  'Use the subagent tool to launch THREE children at the same time, each with the task "reply with the single word PONG and do not use any tools". Launch all three before waiting. Then report the three words.' 2>&1 | tail -6

echo ""
echo "--- 对账 ---"
A=0; [ -f "$BASE/req-a.log" ] && A=$(wc -l < "$BASE/req-a.log")
L=0; [ -f "$BASE/agent-request.jsonl" ] && L=$(wc -l < "$BASE/agent-request.jsonl")
echo "物理请求: $A"
echo "agent/request: $L"
echo ""
echo "--- 按 agent 分组（看并发是否交织）---"
python3 - <<'PY'
import json, collections
rows=[json.loads(l) for l in open('/tmp/b2-1b/agent-request.jsonl') if l.strip()]
by=collections.OrderedDict()
for r in rows:
    by.setdefault(r['agentId'], []).append(r['at'])
for aid, ts in by.items():
    print(f"  {aid}: {len(ts)} 次请求")
print()
print("时间线（看是否交织 = 并发）:")
prev=None
for r in rows:
    gap = r['at']-prev if prev else 0
    print(f"  {r['at']} agent={r['agentId'][-8:]} gap={gap}ms")
    prev=r['at']
PY
