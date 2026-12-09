# 小白马（MINGT）上的 A1 召回冒烟测试。
#
# 用途：验证**部署到 MINGT 之后**这条链路是通的——
#   dsh-learning 库 → 分层召回 → 模型层规划 → 返回。
#
# 为什么单独写脚本：SSH 进 Windows 的嵌套引号太脆（实测解析错误反复出现）。
$ErrorActionPreference = 'Continue'

$env:DSH_LEARNING_HOME = 'D:\dsh\learning'
$env:DSH_LEARNING_DB = 'D:\dsh\learning\learning.db'

# 桥的 env 里有 TOKENPLAN_API_KEY；层规划要用它（没有就降级到确定性默认）。
Get-Content 'D:\dsh\env\bridge.env' | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { Set-Item -Path ("Env:" + $_.Substring(0, $i)) -Value $_.Substring($i + 1) }
}

$node = 'D:\dsh\node\node.exe'
$cli = 'D:\dsh\dsh-learning\cli\recall.mjs'

Write-Output '=== 1) 分层召回（带模型规划）==='
& $node $cli 'dsh-learning repo path' --machine 'RainYun-c438TDGn@a12679365b7f' --project 'stock-selector-v2' --json 2>&1 |
    Select-String -Pattern '"tier"|"source"|"kind"|"chars"' |
    Select-Object -First 12

Write-Output ''
Write-Output '=== 2) A1 验收脚本（生产库副本）==='
& $node 'D:\dsh\dsh-learning\scripts\verify-a1.mjs' 2>&1 |
    Select-String -Pattern 'PASS|FAIL' |
    Select-Object -First 20

Write-Output ''
Write-Output '=== 3) 三臂 profile ===='
foreach ($arm in @('none', 'evolve', 'a1')) {
    $patch = "D:\dsh\home\profiles\pilot-$arm\cordis.patch.yml"
    if (Test-Path $patch) {
        $hasA1 = (Select-String -Path $patch -Pattern 'a1-recall' -Quiet)
        $evDisabled = (Select-String -Path $patch -Pattern 'id: evolve' -Context 0,2 |
            Select-String -Pattern 'disabled: true' -Quiet)
        Write-Output ("  {0}: a1={1} evolveDisabled={2}" -f $arm, $hasA1, $evDisabled)
    } else {
        Write-Output ("  {0}: 缺失" -f $arm)
    }
}
