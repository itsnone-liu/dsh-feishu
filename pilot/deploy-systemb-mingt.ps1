# 系统 B 部署到小白马（MINGT）的备份脚本。
# 用法: powershell -NoProfile -File deploy-systemb-mingt.ps1 <TS>
$ErrorActionPreference = 'Stop'
$ts = $args[0]
if (-not $ts) { $ts = (Get-Date -Format 'yyyyMMddTHHmmss') }
$dest = "D:\dsh\backup\pre-systemb-$ts"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item 'D:\dsh\ci\cognitive-investor\ci' -Destination $dest -Recurse -Force
Copy-Item 'D:\dsh\home\profiles\ci\cordis.patch.yml' -Destination $dest -Force
Copy-Item 'D:\dsh\dsh-feishu\plugins' -Destination $dest -Recurse -Force
Write-Output "backup -> $dest"
Get-ChildItem $dest | Select-Object -ExpandProperty Name
