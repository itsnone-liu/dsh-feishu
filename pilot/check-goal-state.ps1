# Read the MINGT goal store state (UTF-8 safe), self-contained.
$ErrorActionPreference = 'Continue'

$env:CI_GOALS_DB = 'D:\dsh\ci\data\goals.db'
$env:DSH_V3_ROOT = 'D:\dsh\ci'
Set-Location 'D:\dsh\ci\cognitive-investor'
$json = python -m ci.v3.goal_cli list --json
$data = $json | ConvertFrom-Json
foreach ($g in $data.goals) {
    Write-Output ("{0}  {1}  {2}" -f $g.id, $g.status, $g.title.Substring(0, [Math]::Min(28, $g.title.Length)))
}
$active = @($data.goals | Where-Object { $_.status -eq 'active' }).Count
Write-Output ("active count: " + $active)
