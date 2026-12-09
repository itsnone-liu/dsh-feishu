#!/bin/bash
# 启动某个臂的桥（后台），日志写到 pilot/logs/<arm>.log
set -u
ARM="${1:-a1}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ⚠️ **不要把 secret 写进这个文件**——GitHub 的 push protection 会直接拒绝
# 整个 push（实测：GH013 "Push cannot contain secrets"，Lark Application
# Secret）。从 drill 的 env 文件里取。
set -a; source /root/.dsh-drill/env.sh 2>/dev/null || true; set +a
export FEISHU_APP_ID="${FEISHU_APP_ID:-cli_aaa9c8edbaf9dbeb}"

# ⚠️ DSH_HOME **必须在 source 之后设**。
# drill 的 env.sh 里有 `export DSH_HOME=/root/.dsh-drill/home`，
# 先设 DSH_HOME 再 source 会被它覆盖 ⇒ 试点桥实际跑的是 drill 的旧配置
# （repo-rc7 源码 + rc.7 预设），日志也是 drill 的。
# 这个 bug 让试点"看起来起来了"但跑的根本不是试点配置。
export DSH_HOME="$HERE/homes/$ARM"
export DSH_FEISHU_DATA_DIR="$DSH_HOME/feishu"
export DSH_FEISHU_LOG=debug
set -a; source /etc/dsh.env; source /etc/codex-proxy.env; set +a
export MIMO_API_KEY="$(sed -n 's/^MIMO_API_KEY=//p' /root/.api-monitor.env | head -1)"
export GLM_BASE_URL=https://open.bigmodel.cn/api/coding/paas/v4
export PATH="/root/.nvm/versions/node/v22.22.1/bin:$PATH"
mkdir -p "$HERE/logs"
exec /opt/dsh-021/node_modules/.bin/dsh --profile feishu --verbose
