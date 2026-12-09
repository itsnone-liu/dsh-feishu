# 模拟 a1-recall 插件在桥上会做的调用（MINGT）。
#
# 插件在 agent/pre-step 里跑：
#   node <cliPath> --json --chars 1200 --limit 5 <query>
# 并带 env DSH_LEARNING_DB。
#
# 这个脚本用**同样的参数和环境**跑一遍，验证：
#   ① dsh-learning CLI 能出结果
#   ② 模型层规划能出（source=model）
#   ③ 返回的行数与字符数在预算内
#
# 用法：powershell -File D:\dsh\probe-a1-plugin.ps1 "你的问题"

param([string]$Query = 'dsh-learning repo path')

$ErrorActionPreference = 'Continue'

# 与桥完全一致的环境
Get-Content 'D:\dsh\env\bridge.env' | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { Set-Item -Path ("Env:" + $_.Substring(0, $i)) -Value $_.Substring($i + 1) }
}
$env:DSH_LEARNING_HOME = 'D:\dsh\learning'
$env:DSH_LEARNING_DB = 'D:\dsh\learning\learning.db'
$env:PATH = 'D:\dsh\node;' + $env:PATH

$node = 'D:\dsh\node\node.exe'
$cli = 'D:\dsh\dsh-learning\cli\recall.mjs'

Write-Output "query: $Query"
Write-Output '--- 插件会跑的命令 ---'
$args0 = @($cli, '--json', '--chars', '1200', '--limit', '5', $Query)
Write-Output ("$node " + ($args0 -join ' '))

$raw = & $node @args0 2>&1
$json = $raw | Where-Object { $_ -notmatch 'ExperimentalWarning|trace-warnings' } | Out-String
try {
    $o = $json | ConvertFrom-Json
    Write-Output ''
    Write-Output ("plan      : tier=" + $o.plan.tier + " chars=" + $o.plan.chars + " source=" + $o.plan.source)
    Write-Output ("tierMix   : " + ($o.tiers | ConvertTo-Json -Compress))
    Write-Output ("rows/chars: " + $o.picked.Count + " / " + $o.chars)
    Write-Output '--- 召回内容 ---'
    foreach ($p in $o.picked) {
        Write-Output ("  [" + $p.tier + "/" + $p.kind + "] " + $p.content.Substring(0, [Math]::Min(90, $p.content.Length)))
    }
} catch {
    Write-Output 'PARSE FAILED:'
    Write-Output $json.Substring(0, [Math]::Min(800, $json.Length))
}