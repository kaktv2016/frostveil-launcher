# Frostveil Local Independent Read-Only Metadata Watchdog (Zero Secrets / Zero Private Keys)
# Usage:
#   powershell -NoProfile -File scripts\metadata-watchdog.ps1
#   powershell -NoProfile -File scripts\metadata-watchdog.ps1 -WarnHours 72 -CasWarnHours 300
# Exit codes: 0 = healthy, 2 = missed-run / expiring soon (<= 72h Runtime/Pack or <= 300h CAS), 1 = hard failure.

param(
  [int]$WarnHours = 72,
  [int]$CasWarnHours = 300,
  [string]$LogPath = (Join-Path $env:LOCALAPPDATA 'FrostveilWorkflow\logs\metadata-watchdog.log')
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$logDir = Split-Path -Parent $LogPath
if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
Push-Location -LiteralPath $repoRoot
try {
  $output = & node scripts/renew-metadata.mjs --check --remote-only --warn-hours $WarnHours --cas-warn-hours $CasWarnHours 2>&1
  $code = $LASTEXITCODE
} finally {
  Pop-Location
}

$header = "=== [$stamp] WATCHDOG exit=$code warn=${WarnHours}h casWarn=${CasWarnHours}h ==="
@($header) + ($output | ForEach-Object { "$_" }) | Out-File -FilePath $LogPath -Encoding utf8 -Append

if ($code -ne 0) {
  Write-Warning "FROSTVEIL METADATA WATCHDOG ALERT (exit=$code) — see $LogPath"
  if ($env:FROSTVEIL_ALERT_WEBHOOK_URL) {
    $payload = @{ content = "[Frostveil Local Watchdog] Metadata check returned exit=$code at $stamp (<= ${WarnHours}h missed-run threshold or failure)." } | ConvertTo-Json -Compress
    try {
      Invoke-RestMethod -Method Post -Uri $env:FROSTVEIL_ALERT_WEBHOOK_URL -ContentType 'application/json' -Body $payload -TimeoutSec 10 | Out-Null
    } catch {
      Write-Warning "Optional alert webhook delivery failed."
    }
  }
} else {
  Write-Output "[WATCHDOG OK] $stamp (warn=${WarnHours}h, casWarn=${CasWarnHours}h)"
}
exit $code
