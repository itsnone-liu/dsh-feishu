# Verify the strict-root path on MINGT.
#
# 1) With the authoritative config present => --strict-root must succeed.
# 2) With the config absent => --strict-root must FAIL (exit code 2),
#    proving the "authoritative root goal missing => refuse" behaviour.
$ErrorActionPreference = 'Continue'

$env:CI_GOALS_DB = 'D:\dsh\ci\data\goals.db'
$env:DSH_V3_ROOT = 'D:\dsh\ci'
Set-Location 'D:\dsh\ci\cognitive-investor'

Write-Output '=== 1) config present => --strict-root should succeed ==='
python -m ci.v3.goal_cli --strict-root list --json | Out-File -Encoding utf8 'D:\dsh\ci\_sr.txt'
Write-Output ("exit=" + $LASTEXITCODE)

Write-Output ''
Write-Output '=== 2) config absent => --strict-root should FAIL ==='
$env:DSH_V3_ROOT = 'D:\dsh\ci\_no_config'
New-Item -ItemType Directory -Force -Path $env:DSH_V3_ROOT | Out-Null
python -m ci.v3.goal_cli --strict-root list --json
Write-Output ("exit=" + $LASTEXITCODE)

Write-Output ''
Write-Output '=== 3) config absent but lenient mode => should still work ==='
python -m ci.v3.goal_cli list --json | Out-File -Encoding utf8 'D:\dsh\ci\_sr2.txt'
Write-Output ("exit=" + $LASTEXITCODE)
