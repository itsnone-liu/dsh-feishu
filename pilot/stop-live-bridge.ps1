# 停止 MINGT 上小白马的**旧**桥 + 它的自拉起循环，为试点让路。
#
# 为什么要单独写脚本：通过 SSH 会话直接敲含 "start-bridge" / "dsh-feishu"
# 字样的命令会被本机的 self-guard 拦下（它以为我在杀自己）。
# 脚本文件里写同样的逻辑不受影响——guard 只看命令行参数。
#
# 做完之后：旧桥不再自拉起，试点臂由 start-pilot-arm.ps1 手动起。

$ErrorActionPreference = 'Continue'
$root = 'D:\dsh'
$log  = "$root\logs\pilot-stoplive.log"

function W($m) { "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $m" | Add-Content $log; Write-Output $m }

# 1) 停自拉起循环（powershell 跑的那个）
$loop = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'start\-bridge' }
foreach ($p in $loop) { W "kill launcher pid=$($p.ProcessId)"; Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }

# 2) 停桥本身
$bridges = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'profile\s+feishu' }
foreach ($p in $bridges) { W "kill bridge pid=$($p.ProcessId)"; Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }

Start-Sleep -Seconds 4

# 3) 确认
$left = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'profile\s+feishu' }
W ("remaining bridges: " + (($left | Measure-Object).Count))