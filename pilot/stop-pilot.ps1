$ErrorActionPreference = 'Continue'
$root = 'D:\dsh'
$log = "$root\logs\pilot-stop.log"
function W($m) { "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $m" | Add-Content $log; Write-Output $m }

# 1) Drop the scheduled task so it cannot re-host the arm.
W "end scheduled task DSH-PILOT-A1"
& schtasks /end /tn DSH-PILOT-A1 2>&1 | Out-Null
& schtasks /delete /tn DSH-PILOT-A1 /f 2>&1 | Out-Null

# 2) Terminate the pilot launcher (never this script itself).
$self = $PID
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object {
    $_.ProcessId -ne $self -and $_.CommandLine -and
    $_.CommandLine -match 'start-pilot-arm' -and $_.CommandLine -notmatch 'restart-pilot-arm'
} | ForEach-Object {
    W "launcher off pid=$($_.ProcessId)"
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}

# 3) Terminate only pilot-* arms; the production feishu profile is untouched.
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine -match 'profile\s+pilot-'
} | ForEach-Object {
    W "arm off pid=$($_.ProcessId)"
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}

Start-Sleep -Seconds 3
$left = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'profile\s+pilot-' })
W ("remaining pilot arms: " + $left.Count)

# 4) Persist how to bring the pilot back (its DB and profile are left untouched).
$info = [ordered]@{
    stopped_at  = (Get-Date -Format o)
    profile     = 'D:\dsh\home\profiles\pilot-a1\cordis.patch.yml'
    learning_db = 'D:\dsh\learning\learning.db'
    launcher    = 'D:\dsh\start-pilot-arm.ps1'
    restart     = 'schtasks /create /tn DSH-PILOT-A1 /tr "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File D:\dsh\start-pilot-arm.ps1 a1" /sc once /st 23:59 /f'
    note        = 'profile + learning.db left in place; only the process and task were removed'
}
$info | ConvertTo-Json | Set-Content "$root\logs\pilot-rollback.json" -Encoding UTF8
W "rollback info at $root\logs\pilot-rollback.json"