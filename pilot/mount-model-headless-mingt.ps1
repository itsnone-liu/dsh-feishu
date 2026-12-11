# Give the MINGT headless profile a working model route.
#
# Why: without it, headless defaults to provider "deepseek-official",
# which has no API key on this host:
#   dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route
#   "deepseek-official"; ... export DEEPSEEK_API_KEY
#
# The ci profile already has a working subscription route
# (dashscope-tokenplan / deepseek-v4.1-flash-1017 on the Token Plan endpoint).
# Reuse it — subscription only, never the pay-per-use endpoint.
#
# ASCII-only on purpose (SCP of UTF-8 CJK into the Windows console mangles bytes).
$ErrorActionPreference = 'Stop'

$profile = 'D:\dsh\home\profiles\headless\cordis.patch.yml'
$text = Get-Content $profile -Raw

if ($text -match 'id: llm-pi-ai') {
    Write-Output 'SKIP: llm-pi-ai already present'
    exit 0
}

$block = @'

# ---- model route for headless (2026-12-11) ---------------------------
# Subscription only: the Bailian Token Plan endpoint (same route the ci
# profile uses). NOT the pay-per-use dashscope endpoint.
- id: llm-pi-ai
  config:
    providers:
      dashscope-tokenplan:
        apiKeyEnv: TOKENPLAN_API_KEY
        api: openai-completions
        baseURL: https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1
        defaultContextWindow: 1000000
        compat:
          thinkingFormat: qwen
        models:
          - id: deepseek-v4.1-flash-1017
            name: DeepSeek-V4.1-Flash-1017 (subscription)
            contextWindow: 1000000

- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: dashscope-tokenplan
    model: deepseek-v4.1-flash-1017
'@

Add-Content -Path $profile -Value $block -Encoding ASCII
Write-Output 'OK: mounted token-plan model route on headless'
