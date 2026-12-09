# 启动小白马记忆试点的某一臂（MINGT）。
#
# 与 start-bridge.ps1 的区别：那个写死了 `--profile feishu`；
# 这个按参数选 `pilot-none` / `pilot-evolve` / `pilot-a1`。
#
# ⚠️ 飞书长连接是独占的：**同一时刻只能有一个臂在跑**。
# 切臂 = 先停旧的，再起新的。
#
# 用法：
#   powershell -File D:\dsh\start-pilot-arm.ps1 a1
#
# 停止：taskkill 掉那个 node 进程（本脚本不写自拉起循环，
#       因为试点要能停下来换臂）。

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('none', 'evolve', 'a1')]
    [string]$Arm,
    [int]$MaxRestarts = 50
)

$ErrorActionPreference = 'Continue'
$root = 'D:\dsh'
$profile = "pilot-$Arm"

# ⚠️ dsh.CMD 是个批处理包装，它自己调 `node` —— 必须把 D:\dsh\node 放进 PATH。
# 漏了这行会得到：'"node"' 不是内部或外部命令（实测踩过）。
$env:PATH = "$root\node;$env:PATH"

# 桥的 env（凭据 + DSH_HOME + FEISHU_APP_ID 都在里面）
Get-Content "$root\env\bridge.env" | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { Set-Item -Path ("Env:" + $_.Substring(0, $i)) -Value $_.Substring($i + 1) }
}

# 试点自己的数据目录（不碰生产的 feishu 数据）
$env:DSH_FEISHU_DATA_DIR = "$root\home\feishu"
$env:DSH_LEARNING_HOME = "$root\learning"
$env:DSH_LEARNING_DB = "$root\learning\learning.db"

Set-Location "$root\dsh-feishu"

$log = "$root\logs\pilot-$Arm.log"
"[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] pilot start arm=$Arm profile=$profile" |
    Add-Content "$root\logs\pilot-launcher.log"

# ⚠️ **必须带自拉起循环**。
#
# 第一版故意去掉了循环（想能自由换臂），结果桥静默死掉、用户发消息无回复。
# MINGT 原来的 start-bridge.ps1 就写着为什么要循环：
#   "node stdout inherits the launcher's stdout; when launched over SSH that was a
#    pipe; the pipe dies with the session and node's console.info throws EPIPE"
# 循环要留，但**记录每次退出的 rc**——这样死因可见，而不是静默消失。
$launcherLog = "$root\logs\pilot-launcher.log"
$n = 0
while ($n -lt $MaxRestarts) {
    $n += 1
    & "$root\dsh-app\node_modules\.bin\dsh.CMD" --profile $profile --verbose *>> $log
    $rc = $LASTEXITCODE
    "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] dsh exited rc=$rc (run #$n) retry_in_5s" |
        Add-Content $launcherLog
    Start-Sleep 5
}
"[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] max restarts ($MaxRestarts) reached" |
    Add-Content $launcherLog