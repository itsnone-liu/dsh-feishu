# Send a message to the MINGT CI (Alpha) bot via the Feishu API.
# Deliberately bypasses the bridge: the bridge is the thing under test.
#
# Usage: powershell -NoProfile -File send-ci-msg-mingt.ps1 "<text>" [chatId]
$ErrorActionPreference = 'Stop'

$text = $args[0]
if (-not $text) { Write-Output 'usage: send-ci-msg-mingt.ps1 "<text>" [chatId]'; exit 64 }
$chatId = $args[1]
if (-not $chatId) { $chatId = 'oc_6afff0126c8dba905f8014eef6bf2fe9' }

$envMap = @{}
Get-Content 'D:\dsh\env\bridge.env' | ForEach-Object {
    if ($_ -match '^\s*#') { return }
    $i = $_.IndexOf('=')
    if ($i -gt 0) { $envMap[$_.Substring(0, $i).Trim()] = $_.Substring($i + 1).Trim() }
}
$appId = $envMap['FEISHU_APP_ID']
$appSecret = $envMap['FEISHU_APP_SECRET']
if (-not $appId -or -not $appSecret) { Write-Output 'missing credentials'; exit 1 }

$tokBody = @{ app_id = $appId; app_secret = $appSecret } | ConvertTo-Json -Compress
$tok = Invoke-RestMethod -Method Post -Uri 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal' -ContentType 'application/json' -Body $tokBody
if ($tok.code -ne 0) { Write-Output ("token failed: " + ($tok | ConvertTo-Json -Compress)); exit 1 }

$content = (@{ text = $text } | ConvertTo-Json -Compress)
$body = @{ receive_id = $chatId; msg_type = 'text'; content = $content } | ConvertTo-Json -Compress
$res = Invoke-RestMethod -Method Post -Uri 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id' -Headers @{ authorization = "Bearer $($tok.tenant_access_token)" } -ContentType 'application/json' -Body $body
Write-Output ("sent: code=" + $res.code + " chat=" + $chatId)
