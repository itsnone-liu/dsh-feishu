$ErrorActionPreference = 'Continue'
$root = 'D:\dsh'
$log = "$root\logs\ci-restart.log"
function W($m) { "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $m" | Add-Content $log; Write-Output $m }

W "stop task DSH-CI-BRIDGE"
& schtasks /end /tn DSH-CI-BRIDGE 2>&1 | Out-Null

$self = $PID
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object {
    $_.ProcessId -ne $self -and $_.CommandLine -and
    $_.CommandLine -match 'start-ci-bridge' -and $_.CommandLine -notmatch 'restart-ci'
} | ForEach-Object { W "launcher off pid=$($_.ProcessId)"; Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine -match 'profile ci'
} | ForEach-Object { W "bridge off pid=$($_.ProcessId)"; Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# Give Feishu time to drop the server-side registration of the old websocket.
# Without this gap the new client can connect while the old lease is still held.
W "waiting 75s for the old long connection to be released"
Start-Sleep -Seconds 75

& schtasks /run /tn DSH-CI-BRIDGE | Out-Null
Start-Sleep -Seconds 30

$now = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine -match 'profile ci'
}
if ($now) { W "OK ci bridge pid=$($now.ProcessId)" } else { W "FAILED to start" }
Get-Content "$root\logs\ci-bridge.log" -Tail 4 -ErrorAction SilentlyContinue