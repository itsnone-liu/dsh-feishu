# Mount system B (goal layer) onto the MINGT ci profile.
#
# Same shape as system A: capability lives in cognitive-investor (Python),
# DSH side is a thin adapter (execFile -> goal_cli.py -> JSON).
#
# Idempotent: skip if already mounted (avoid duplicate same-id entries).
#
# NOTE: this file is intentionally ASCII-only. SCP transfer of a UTF-8 file
# with CJK content into the Windows console mangles the bytes (observed
# 2026-12-11: PowerShell parser errors on the mangled quotes).
$ErrorActionPreference = 'Stop'

$profile = 'D:\dsh\home\profiles\ci\cordis.patch.yml'
$text = Get-Content $profile -Raw

if ($text -match 'id: goal-inject') {
    Write-Output 'SKIP: goal-inject already mounted'
    exit 0
}

$block = @'

# ---- system B: goal layer (2026-12-11) -------------------------------
# Same shape as system A: capability lives in cognitive-investor (Python),
# DSH side is a thin adapter (execFile -> goal_cli.py -> JSON).
#
# goal-inject: pre-step layered injection (root goal always visible,
#               plus the currently active goal branch)
# goal-tools:  Agent can query / propose / revise its own goals
- insert:
    - id: goal-inject
      name: D:\dsh\dsh-feishu\plugins\goal-inject.js
      config:
        enabled: true
        repoRoot: D:\dsh\ci\cognitive-investor
        pythonBin: python
        dshV3Root: D:\dsh\ci
        goalsDb: D:\dsh\ci\data\goals.db
        budgetTokens: 1500
        maxGoals: 6
        maxChars: 2000
        timeoutMs: 30000

    - id: goal-tools
      name: D:\dsh\dsh-feishu\plugins\goal-tools.js
      config:
        enabled: true
        repoRoot: D:\dsh\ci\cognitive-investor
        pythonBin: python
        dshV3Root: D:\dsh\ci
        goalsDb: D:\dsh\ci\data\goals.db
        timeoutMs: 30000
        maxChars: 4000
'@

Add-Content -Path $profile -Value $block -Encoding ASCII
Write-Output 'OK: mounted goal-inject + goal-tools'
Get-Content $profile -Tail 34
