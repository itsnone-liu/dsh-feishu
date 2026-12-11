# B2-1 verification on MINGT: does `agent/request` cover SUBAGENT calls?
#
# Why: the unified token budget must account for main agent + subagents +
# model switching + failed retries. If the waterfall only fires for the
# top-level agent, subagent tokens go unaccounted and the budget is fiction.
#
# Method: mount a probe plugin that hooks agent/request on the same cordis
# context, run one headless turn that delegates to a subagent, then count
# how many requests the probe saw vs how many the session log recorded.
$ErrorActionPreference = 'Continue'

$dsh = 'D:\dsh\dsh-app\node_modules\@deepseek-ai\dsh\lib\bin.js'
$node = 'D:\dsh\node\node.exe'

$env:DSH_HOME = 'D:\dsh\home'
$env:DSH_PROFILE = 'headless'
Get-Content 'D:\dsh\env\bridge.env' | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { Set-Item -Path ("Env:" + $_.Substring(0, $i)) -Value $_.Substring($i + 1) }
}

# The probe writes one JSON line per agent/request into a file.
$probe = 'D:\dsh\ci\probe-agent-request.mjs'
Write-Output '=== running headless turn with a subagent ==='
$task = @'
Use the subagent tool to delegate a trivial task to a child agent:
"reply with the single word PONG and do not use any tools".
Wait for its result, then report only the word it returned.
'@

Push-Location 'D:\dsh\dsh-app'
& $node $dsh --profile headless --patch $probe $task 2>&1 | Select-Object -Last 20
Pop-Location

Write-Output ''
Write-Output '=== agent/request records ==='
if (Test-Path 'D:\dsh\ci\_requests.jsonl') {
    Get-Content 'D:\dsh\ci\_requests.jsonl'
    $lines = Get-Content 'D:\dsh\ci\_requests.jsonl'
    Write-Output ("TOTAL agent/request events: " + $lines.Count)
} else {
    Write-Output 'NO probe output file'
}
