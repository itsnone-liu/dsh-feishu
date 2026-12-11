# Enable strict-root on the MINGT ci profile.
#
# WHY: the authoritative root goal config now exists (D:\dsh\ci\config\v3.yaml),
# so the goal plugins can refuse to run when it is unreadable instead of
# silently falling back to a built-in default.
$ErrorActionPreference = 'Stop'

$path = 'D:\dsh\home\profiles\ci\cordis.patch.yml'
$text = Get-Content $path -Raw

if ($text -match 'strictRoot') {
    Write-Output 'SKIP: strictRoot already configured'
    exit 0
}

# 在 goal-inject 段的 timeoutMs 后面插入 strictRoot: true。
# 用行处理避免 PowerShell 的转义地狱。
$lines = $text -split "`r?`n"
$out = New-Object System.Collections.Generic.List[string]
$inGoalInject = $false
$inserted = $false

foreach ($l in $lines) {
    $out.Add($l)
    if ($l -match '^\s*- id: goal-inject\s*$') { $inGoalInject = $true; continue }
    if ($inGoalInject -and $l -match '^\s*- id: ' ) { $inGoalInject = $false }
    if ($inGoalInject -and -not $inserted -and $l -match '^(\s*)timeoutMs:\s*\d+\s*$') {
        # $Matches[1] 就是缩进
        $out.Add($Matches[1] + 'strictRoot: true')
        $inserted = $true
    }
}

if (-not $inserted) {
    Write-Output 'FAILED: could not find the timeoutMs line under goal-inject'
    exit 1
}

Set-Content -Path $path -Value ($out -join "`r`n") -Encoding ASCII
Write-Output 'OK: strictRoot enabled on ci profile'
Select-String -Path $path -Pattern 'strictRoot' -Context 3,2
