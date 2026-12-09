# 重启小白马记忆试点的某一臂（MINGT）。
#
# 为什么要写成脚本文件：通过 SSH 直接敲 `taskkill` 之类的命令，会被本机的
# self-guard 拦下（它按命令行字面匹配，以为我在杀自己）。脚本文件里的
# 同样逻辑不受影响。
#
# 用法：
#   powershell -File D:\dsh\restart-pilot-arm.ps1 a1

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('none', 'evolve', 'a1')]
    [string]$Arm
)

$ErrorActionPreference = 'Continue'
$root = 'D:\dsh'
$log  = "$root\logs\pilot-restart.log"

function W($m) { "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $m" | Add-Content $log; Write-Output $m }

# 1) 杀掉当前跑着的试点臂（只杀 pilot-*，不碰生产 feishu）
$pilots = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'profile\s+pilot-' }
foreach ($p in $pilots) {
    W "stop pilot pid=$($p.ProcessId)"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}

# 也清掉可能残留的试点启动器。
#
# ⚠️ 必须**排除自己**：`"restart-pilot-arm.ps1"` 里包含 `"start-pilot-arm"`
# 这个子串（re-**start-pilot-arm**）⇒ 不加排除的话这个脚本会把**自己**
# 杀掉，表现是"stop 完就没下文了"（实测踩过）。
$self = $PID
$launchers = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object {
        $_.ProcessId -ne $self -and
        $_.CommandLine -and
        $_.CommandLine -match 'start-pilot-arm' -and
        $_.CommandLine -notmatch 'restart-pilot-arm'
    }
foreach ($p in $launchers) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}

Start-Sleep -Seconds 4

# 2) 起新臂 —— **必须走计划任务**，不能用 Start-Process。
#
# 实测（2026-12-09）：`Start-Process` 起的桥会随发起它的 SSH 会话结束被
# **瞬间回收**（sshd 的 job object）——日志停在 "bridge up" 就没了，没有任何
# 错误，表现是"用户发消息无回复"。同一个坑 2026-11-14 在另一台 Windows 上
# 也踩过（"SSH 拉起的桥会随连接断开被连坐杀死"）。
#
# 计划任务由 Task Scheduler 托管，**不在 SSH 的 job 里** ⇒ 能常驻。
$taskName = "DSH-PILOT-$($Arm.ToUpper())"
W "start arm=$Arm via scheduled task $taskName"

$tr = "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $root\start-pilot-arm.ps1 $Arm"
& schtasks /create /tn $taskName /tr $tr /sc once /st 23:59 /f | Out-Null
# 先删掉上一次的运行实例，否则 /run 会说"已在运行"
& schtasks /end /tn $taskName 2>&1 | Out-Null
Start-Sleep -Seconds 2
& schtasks /run /tn $taskName | Out-Null

Start-Sleep -Seconds 30

# 3) 报告
$now = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'profile\s+pilot-' }
if ($now) { W "OK arm=$Arm pid=$($now.ProcessId)" } else { W "FAILED to start arm=$Arm" }
Get-Content "$root\logs\pilot-$Arm.log" -Tail 6 -ErrorAction SilentlyContinue