# Mount system B (goal layer) onto the MINGT headless profile.
#
# headless is a one-shot task surface (dsh --profile headless "task"),
# so it is the cleanest place to prove an agent can actually CALL the
# goal tools in a real turn.
#
# ASCII-only on purpose: SCP of UTF-8 CJK into the Windows console mangles bytes.
$ErrorActionPreference = 'Stop'

$profile = 'D:\dsh\home\profiles\headless\cordis.patch.yml'
$text = Get-Content $profile -Raw

if ($text -match 'id: goal-inject') {
    Write-Output 'SKIP: goal-inject already mounted'
    exit 0
}

$block = @'

# ---- system B: goal layer (2026-12-11) -------------------------------
# Same shape as system A: capability lives in cognitive-investor (Python),
# DSH side is a thin adapter (execFile -> goal_cli.py -> JSON).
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
Write-Output 'OK: mounted goal-inject + goal-tools on headless'
