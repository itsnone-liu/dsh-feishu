# Run one real headless DSH turn on MINGT that exercises the system B goal tools,
# then inspect the session log for evidence.
#
# This is the end-to-end proof for B1: a real agent turn, real tool calls,
# real writes to the goals database.
$ErrorActionPreference = 'Continue'

$task = 'Use the goal_search tool to list your goals, then use goal_get on the first active one. Then report the goal id and its status only.'
$dsh = 'D:\dsh\dsh-app\node_modules\@deepseek-ai\dsh\lib\bin.js'
$node = 'D:\dsh\node\node.exe'

Write-Output '=== running headless turn ==='
$env:DSH_HOME = 'D:\dsh\home'
$env:DSH_PROFILE = 'headless'

# ⚠️ The model route resolves TOKENPLAN_API_KEY from the **process environment**.
#    A plain script invocation does not inherit bridge.env, so load it here
#    (same pattern as start-ci-bridge.ps1). Without it:
#      dsh: MISSING_CREDENTIAL: llm-pi-ai: no credential for provider route
#      "dashscope-tokenplan"; its profile resolves TOKENPLAN_API_KEY, which is not set
Get-Content 'D:\dsh\env\bridge.env' | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { Set-Item -Path ("Env:" + $_.Substring(0, $i)) -Value $_.Substring($i + 1) }
}

Push-Location 'D:\dsh\dsh-app'
& $node $dsh --profile headless $task 2>&1 | Select-Object -Last 40
Pop-Location
