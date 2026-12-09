$ErrorActionPreference = 'Continue'
$root = 'D:\dsh'
$profile = 'ci'

# dsh.CMD is a batch shim that calls `node`; it must be on PATH.
$env:PATH = "$root\node;$env:PATH"

# Bridge credentials + DSH_HOME come from the shared env file.
Get-Content "$root\env\bridge.env" | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { Set-Item -Path ("Env:" + $_.Substring(0, $i)) -Value $_.Substring($i + 1) }
}

# CI keeps its OWN bridge data dir: separate bindings, sessions and chat meta.
# It never touches the pilot's or production's feishu data.
$env:DSH_FEISHU_DATA_DIR = "$root\ci\feishu"
$env:DSH_LEARNING_HOME = "$root\learning"
$env:DSH_LEARNING_DB = "$root\learning\learning.db"

Set-Location "$root\dsh-feishu"

$launcherLog = "$root\logs\ci-launcher.log"
$stdoutLog = "$root\logs\ci-bridge.log"
"[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] ci bridge start profile=$profile cwd=$root\ci\cognitive-investor" |
    Add-Content $launcherLog

# Auto-restart: without the loop a transient crash leaves the bot silent, and a
# silent bot looks identical to "no work to do".
$n = 0
while ($n -lt 50) {
    $n += 1
    & "$root\dsh-app\node_modules\.bin\dsh.CMD" --profile $profile --verbose *>> $stdoutLog
    $rc = $LASTEXITCODE
    "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] dsh exited rc=$rc (run #$n) retry_in_5s" |
        Add-Content $launcherLog
    Start-Sleep 5
}
"[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] max restarts reached" | Add-Content $launcherLog