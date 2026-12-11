# Create the authoritative root-goal config on MINGT (D:\dsh\ci\config\v3.yaml).
#
# WHY: 2026-12-11 found that MINGT has **no** v3.yaml at all, so
# goal_cli.py was silently falling back to its built-in default root goal.
# The root goal is the user-set authoritative state — it must come from a
# real config file, not a fallback.
#
# The values are copied verbatim from the machine that owns the CI config
# (d:\dsh-v3\config\v3.yaml on the CI host) so both machines agree.
#
# Usage: powershell -NoProfile -File make-mingt-v3-config.ps1
$ErrorActionPreference = 'Stop'

$dir = 'D:\dsh\ci\config'
New-Item -ItemType Directory -Force -Path $dir | Out-Null

$yaml = @'
root_goal:
  id: improve_long_term_net_return
  metric: net_NAV_CAGR
  aspiration: null
  account: alpha
  constraints_ref: 02-runtime-contract@v0.1
'@

$path = Join-Path $dir 'v3.yaml'
Set-Content -Path $path -Value $yaml -Encoding UTF8
Write-Output "wrote $path"
Get-Content $path
