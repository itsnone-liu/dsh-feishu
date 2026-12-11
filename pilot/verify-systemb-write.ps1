# Prove the WRITE path on MINGT: a real agent turn that creates a goal,
# revises it, and retires it. Then show the resulting event trail.
#
# Uses a scratch copy of the goals DB so the production goal library is
# not polluted by the verification run.
$ErrorActionPreference = 'Continue'

$scratch = 'D:\dsh\ci\_verify_goals.db'
Copy-Item 'D:\dsh\ci\data\goals.db' $scratch -Force
Write-Output "scratch db: $scratch"

$task = @'
Call goal_propose to create a goal titled "system B write-path verification".
Its desired_state is "verified", why_contributes is "verifying that the agent can create goals",
falsifier_or_retire is "retire right after verification", and cognition_refs must be
nd_3dc053ccb979 (a real cognition id). Set activate to true.
Then call goal_revise on the returned goal id to change desired_state to "verified-revised".
Then call goal_set_status on it with status retired and reason "verification complete".
Report only the goal id and the final status.
'@

$dsh = 'D:\dsh\dsh-app\node_modules\@deepseek-ai\dsh\lib\bin.js'
$node = 'D:\dsh\node\node.exe'

$env:DSH_HOME = 'D:\dsh\home'
$env:DSH_PROFILE = 'headless'
Get-Content 'D:\dsh\env\bridge.env' | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { Set-Item -Path ("Env:" + $_.Substring(0, $i)) -Value $_.Substring($i + 1) }
}

# Point the goal plugins at the scratch DB via the profile env override.
$env:CI_GOALS_DB = $scratch

Push-Location 'D:\dsh\dsh-app'
& $node $dsh --profile headless $task 2>&1 | Select-Object -Last 30
Pop-Location

Write-Output ''
Write-Output '=== event trail in scratch db ==='
$env:CI_GOALS_DB = $scratch
Push-Location 'D:\dsh\ci\cognitive-investor'
python -m ci.v3.goal_cli events --limit 6
Pop-Location
