#!/usr/bin/env bash
# 安装账本同步的 cron（处暑）。
#
# 目标：处暑的 feishu profile 里的目标库是**只读副本**，
# 定期从小白马（权威）拉取，覆盖本地。
#
# 频率：每小时一次。理由：
#   - 只读副本的用途是"注入上下文时看到最新目标"，一两小时的延迟无害；
#   - 太频繁会无谓地拉文件（而且小白马可能正在写）。
#
# 不在 cron 里做的事：**不**在处暑做任何写操作（写只在小白马）。
set -u

CRON_LINE="17 * * * * /root/project/workspace/cognitive-investor/scripts/v3_ledger_sync.py >> /root/.dsh-v3/logs/ledger-sync.log 2>&1"

# 幂等：已有就替换，没有就追加。
if crontab -l 2>/dev/null | grep -q "v3_ledger_sync.py"; then
    echo "SKIP: 账本同步的 cron 已存在"
    crontab -l 2>/dev/null | grep "v3_ledger_sync.py"
    exit 0
fi

mkdir -p /root/.dsh-v3/logs
( crontab -l 2>/dev/null; echo "$CRON_LINE" ) | crontab -
echo "已安装 cron:"
crontab -l 2>/dev/null | grep "v3_ledger_sync.py"
