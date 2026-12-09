#!/bin/bash
# 小白马记忆试点 —— 隔离环境启动脚本。
#
# ## 为什么不是直接用生产 bridge
#
# 小白马（飞书 bot cli_aaa9c8edbaf9dbeb）是**测试用 bot**，跟生产
# （处暑 cli_aa0f9fa058395cc7）分开。试点要三臂对照，必须有**三个独立环境**，
# 每个有自己的 DSH_HOME（会话、记忆、存储全隔离），互不污染。
#
# ## 修好的既往问题
#
# 2026-12-09 实测，原 drill/lab 环境落后生产：
#   ① DSH 版本落后：drill 跑 rc.7（npx 缓存），生产跑 0.2.1-rc.3（/opt/dsh-021）
#      → 对齐到 /opt/dsh-021
#   ② dsh-feishu 源码落后：repo-rc7 缺 voice_in / shelve / 全部 audit 修复
#      → 指向生产的 /root/dsh-ws/dsh-feishu/src
#   ③ dsh-evolve 版本落后：0.5.0（生产 0.8.0）
#      0.5.0 有**已知的 v4 source 格式 bug**：写 {kind:'plugin'}，
#      而 DSH v4 拒绝这种 source ⇒ 整会话读不回来（2026-10-25 实锤）
#      → 装 0.8.0
#   ④ profile 配置落后：drill 的 patch 用 dsh-agent-presets（旧名）、
#      缺 injection-dedupe、evolve 预算 250K vs 生产 160K
#      → 用生产 patch 做模板
#
# 用法：
#   ./run-pilot.sh <arm>          arm ∈ none | evolve | a1
#   ARMS 环境变量可以一次跑多个（但它们抢同一个 bot 身份，只能串行）
#
set -u

ARM="${1:-a1}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT=/root/dsh-ws/dsh-feishu/pilot
PILOT_HOME="$ROOT/homes/$ARM"

case "$ARM" in
  none|evolve|a1) ;;
  *) echo "usage: $0 {none|evolve|a1}" >&2; exit 64 ;;
esac

# ── 小白马 bot 身份（测试 bot，不是生产的处暑）────────────────────
# ⚠️ **不要把 secret 写进这个文件**——GitHub 的 push protection 会直接拒绝
# 整个 push（实测：GH013 "Push cannot contain secrets"，Lark Application
# Secret）。从 drill 的 env 文件里取。
set -a
source /root/.dsh-drill/env.sh 2>/dev/null || true
set +a
export FEISHU_APP_ID="${FEISHU_APP_ID:-cli_aaa9c8edbaf9dbeb}"

set -a
source /etc/dsh.env
source /etc/codex-proxy.env
set +a

# ⚠️ DSH_HOME 必须在所有 source **之后**设——drill 的 env.sh 里有
# `export DSH_HOME=/root/.dsh-drill/home`，先设再 source 会被覆盖，
# 试点桥就跑成 drill 的旧配置了。
export DSH_HOME="$PILOT_HOME"
export DSH_FEISHU_DATA_DIR="$PILOT_HOME/feishu"
export DSH_FEISHU_LOG=debug
export MIMO_API_KEY="$(sed -n 's/^MIMO_API_KEY=//p' /root/.api-monitor.env | head -1)"
export GLM_BASE_URL=https://open.bigmodel.cn/api/coding/paas/v4

export PATH="/root/.nvm/versions/node/v22.22.1/bin:$PATH"

# ── 三臂的差别全在 profile patch 里 ──────────────────────────────
#   none   : 不挂 evolve、不挂 a1-recall
#   evolve : 挂 evolve、不挂 a1-recall
#   a1     : 不挂 evolve（否则双份注入）、挂 a1-recall
exec /opt/dsh-021/node_modules/.bin/dsh --profile feishu --verbose
