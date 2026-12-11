#!/usr/bin/env bash
# B2-2 预算网关的端到端验证。
#
# 跑一次真实 DSH 回合（headless + mock provider + budget-gate 插件），
# 然后核对账本：
#   - 预留数 == llm/stream 事件数（每个请求都预留了）
#   - 结算数 == 预留数（没有漏结算）
#   - 已结算 token 与 mock provider 报告的 usage 一致
#   - session/title 的调用也在账上
#
# 用法：run-b22-budget.sh <场景>
#   场景：normal | exhausted | over-limit
set -u

SCENARIO="${1:-normal}"
BASE=/tmp/b2-2-budget
# ⚠️ 账本日必须与插件算的一致（本地日历日，+8 区）——
#    否则查的是另一天的账。
DAY="$(python3 - <<'PY'
import datetime
print((datetime.datetime.utcnow() + datetime.timedelta(hours=8)).strftime("%Y-%m-%d"))
PY
)"
DSH=/opt/dsh-021/node_modules/.bin/dsh
PATCH=/root/dsh-ws/dsh-feishu/pilot/budget-headless-patch.yml
HERE=/root/dsh-ws/dsh-feishu/pilot
REPO=/root/project/workspace/cognitive-investor

rm -rf "$BASE"; mkdir -p "$BASE"
export CI_BUDGET_DB="$BASE/budget.db"

case "$SCENARIO" in
  normal)      LIMIT=1000000; BEHAVIORS='[]' ;;
  exhausted)   LIMIT=1000000; BEHAVIORS='["402"]' ;;
  retry-429)   LIMIT=1000000; BEHAVIORS='["429","429","ok"]' ;;
  over-limit)  LIMIT=2000;   BEHAVIORS='[]' ;;
  *) echo "未知场景: $SCENARIO" >&2; exit 64 ;;
esac

# ⚠️ 行为数组要嵌进 mock 的控制对象里（{"behaviors":[...]}），
#    直接写裸数组 ⇒ mock 读不到 behaviors 字段 ⇒ 全部走"ok"。
echo "{\"behaviors\":$BEHAVIORS}" > "$BASE/ctl-a.json"
: > "$BASE/req-a.log"

# 先设额度（账本要显式写库路径）
(cd "$REPO" && CI_BUDGET_DB="$BASE/budget.db" python3 -m ci.v3.budget_cli set-limit \
   --day "$DAY" --limit-tokens "$LIMIT") || exit 1

export MOCK_PROVIDER_KEY=mock-key-not-secret
export MOCK_PROVIDER_LOG="$BASE/req-a.log"
export MOCK_PROVIDER_CONTROL="$BASE/ctl-a.json"

node "$HERE/mock-provider.mjs" --port 18791 --log "$BASE/req-a.log" \
     --control "$BASE/ctl-a.json" > "$BASE/mock-stdout.log" 2>&1 &
MOCK_PID=$!
trap 'kill $MOCK_PID 2>/dev/null' EXIT
for _ in $(seq 1 50); do
  if curl -s -o /dev/null "http://127.0.0.1:18791/v1/models" 2>/dev/null; then break; fi
  sleep 0.2
done

echo "=== 场景: $SCENARIO（每日上限 $LIMIT token）==="
cd "$HERE" || exit 1
timeout 300 "$DSH" --profile headless --patch "$PATCH" \
  'Reply with exactly: PONG. Do not use tools.' 2>&1 | tail -6

echo ""
echo "--- 账本 ---"
(cd "$REPO" && CI_BUDGET_DB="$BASE/budget.db" python3 -m ci.v3.budget_cli report --day "$DAY") | python3 -m json.tool

echo ""
echo "--- 对账 ---"
python3 - "$BASE" <<'PY'
import json, sqlite3, sys, os
base = sys.argv[1]
db = os.path.join(base, 'budget.db')
conn = sqlite3.connect(db)
conn.row_factory = sqlite3.Row
res = conn.execute("SELECT status, count(*) n, sum(reserved) r, sum(spent) s FROM reservations GROUP BY status").fetchall()
calls = conn.execute("SELECT count(*) n, sum(coalesce(input_tokens,0)+coalesce(output_tokens,0)) tok FROM calls").fetchone()
print("预留状态分布:")
for r in res:
    print(f"  {r['status']:9s} n={r['n']} reserved={r['r']} spent={r['s']}")
print(f"calls: n={calls['n']} tokens={calls['tok']}")
print()
phys = 0
p = os.path.join(base, 'req-a.log')
if os.path.exists(p):
    for line in open(p):
        # ⚠️ heredoc 里写 '"chat/completions"' 不会匹配 JSON 输出（多了转义），
        #    会数成 0。直接匹配不带引号的路径片段。
        if 'chat/completions' in line:
            phys += 1
print(f"物理补全请求: {phys}")
print()
print("按模型:")
for r in conn.execute("SELECT model, provider, count(*) n, sum(coalesce(input_tokens,0)) it, sum(coalesce(output_tokens,0)) ot, cost_basis FROM calls GROUP BY model, provider, cost_basis"):
    print(f"  {r['provider']}/{r['model']} basis={r['cost_basis']} n={r['n']} in={r['it']} out={r['ot']}")
PY
