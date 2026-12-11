# Verify the authority model on MINGT (Windows).
#
# Scenario (review point 3): after Alpha retires goal A, the model context
# must not still say "A is active". Plus review point 2: with no active
# goals at all, the ROOT GOAL must still be injected.
#
# Uses a scratch copy of the goals DB so production data is untouched.
$ErrorActionPreference = 'Continue'

$scratch = 'D:\dsh\ci\_verify_goals_v2.db'
Copy-Item 'D:\dsh\ci\data\goals.db' $scratch -Force

$dsh = 'D:\dsh\dsh-app\node_modules\@deepseek-ai\dsh\lib\bin.js'
$node = 'D:\dsh\node\node.exe'

$env:DSH_HOME = 'D:\dsh\home'
$env:DSH_PROFILE = 'headless'
# The plugin only sets CI_GOALS_DB when it is not already set,
# so exporting it here makes the plugin use the scratch copy.
$env:CI_GOALS_DB = $scratch
$env:DSH_V3_ROOT = 'D:\dsh\ci'

Get-Content 'D:\dsh\env\bridge.env' | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { Set-Item -Path ("Env:" + $_.Substring(0, $i)) -Value $_.Substring($i + 1) }
}

Write-Output '=== A. retire all active goals => root goal must STILL be injected ==='
$taskA = @'
Call goal_set_status on every active goal to retire it, with reason "authority verification".
Then report how many goals are still active.
'@
Push-Location 'D:\dsh\dsh-app'
& $node $dsh --profile headless $taskA 2>&1 | Select-String -Pattern 'goal-tools|goal-inject|active|Final|report' | Select-Object -Last 8
Pop-Location

Write-Output ''
Write-Output '=== B. the injection after retirement (root goal must be there) ==='
Push-Location 'D:\dsh\ci\cognitive-investor'
python -m ci.v3.goal_cli injection --budget-tokens 800 --json
Pop-Location
