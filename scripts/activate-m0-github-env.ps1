# Frostveil M0 One-Command Protected GitHub Environment Setup Helper (Owner-Run)
#
# Strictly respects Scoped Owner Approval:
# - Configures Protected Environment `metadata-renewal` on `kaktv2016/frostveil-launcher`
#   with Required Reviewers = OFF and Selected Branch = `main` ONLY.
# - Uploads ONLY Modpack Publisher Signing Key (`modpack-publisher-private.pem`) + R2 `frostveil-mods` creds
#   + masked `FROSTVEIL_DIST_GH_TOKEN` (fine-grained PAT for `kaktv2016/frostveil-distribution`).
# - NEVER reads, touches, or uploads the Launcher Update Signing Key (`frostveil-launcher-update-20261016`).
# - NEVER prints any private key, token, or credential to stdout, stderr, or logs.

param(
  [string]$Repo = 'kaktv2016/frostveil-launcher',
  [string]$EnvironmentName = 'metadata-renewal',
  [string]$Branch = 'main',
  [string]$SigningKeyPath = (Join-Path $env:USERPROFILE '.codex\frostveil-signing\production-candidates-20261016\modpack-publisher-private.pem'),
  [string]$R2ConfigPath = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'scripts\upload-to-r2.mjs')
)

$ErrorActionPreference = 'Stop'

# Guardrail: refuse any path referencing the Launcher Update key
if ($SigningKeyPath -match 'launcher-update') {
  throw 'POLICY VIOLATION: Launcher Update Signing Key MUST NEVER be uploaded to metadata-renewal.'
}

Write-Output '1/5 Checking GitHub CLI authentication...'
gh auth status | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw 'GitHub CLI is not authenticated. Run `gh auth login` or `gh auth refresh -h github.com` first.'
}

Write-Output "2/5 Configuring Protected Environment '$EnvironmentName' (Required reviewers: OFF, branch: '$Branch' ONLY)..."
$envPayload = @{
  wait_timer = 0
  reviewers = @()
  deployment_branch_policy = @{
    protected_branches = $false
    custom_branch_policies = $true
  }
} | ConvertTo-Json -Depth 5
$envPayload | gh api --method PUT "repos/$Repo/environments/$EnvironmentName" --input - | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Failed to create/update Protected Environment.' }

# Ensure custom branch policy allows ONLY $Branch
$existingPolicies = gh api "repos/$Repo/environments/$EnvironmentName/deployment-branch-policies" | ConvertFrom-Json
$hasBranch = $false
foreach ($p in ($existingPolicies.branch_policies | Where-Object { $_ })) {
  if ($p.name -eq $Branch) {
    $hasBranch = $true
  } else {
    gh api --method DELETE "repos/$Repo/environments/$EnvironmentName/deployment-branch-policies/$($p.id)" | Out-Null
  }
}
if (-not $hasBranch) {
  (@{ name = $Branch } | ConvertTo-Json) | gh api --method POST "repos/$Repo/environments/$EnvironmentName/deployment-branch-policies" --input - | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to restrict environment to branch '$Branch'." }
}

Write-Output '3/5 Uploading Modpack Publisher Signing Key & scoped R2 secrets (zero echo)...'
if (-not (Test-Path -LiteralPath $SigningKeyPath)) {
  throw "Modpack Publisher signing key not found at: $SigningKeyPath"
}
Get-Content -LiteralPath $SigningKeyPath -Raw | gh secret set FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM --repo $Repo --env $EnvironmentName
if ($LASTEXITCODE -ne 0) { throw 'Failed to set FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM.' }

if (-not (Test-Path -LiteralPath $R2ConfigPath)) {
  throw "Local R2 config not found at: $R2ConfigPath"
}
$r2Src = Get-Content -LiteralPath $R2ConfigPath -Raw
function Extract-R2Setting([string]$name) {
  $m = [regex]::Match($r2Src, "const $name = ['""]([^'""]+)['""]")
  if (-not $m.Success) { throw "Missing R2 setting '$name' in local config." }
  return $m.Groups[1].Value
}
(Extract-R2Setting 'accountId') | gh secret set FROSTVEIL_R2_ACCOUNT_ID --repo $Repo --env $EnvironmentName
(Extract-R2Setting 'bucketName') | gh secret set FROSTVEIL_R2_BUCKET --repo $Repo --env $EnvironmentName
(Extract-R2Setting 'accessKeyId') | gh secret set FROSTVEIL_R2_ACCESS_KEY_ID --repo $Repo --env $EnvironmentName
(Extract-R2Setting 'secretAccessKey') | gh secret set FROSTVEIL_R2_SECRET_ACCESS_KEY --repo $Repo --env $EnvironmentName
if ($LASTEXITCODE -ne 0) { throw 'Failed to set R2 environment secrets.' }

Write-Output '4/5 Setting FROSTVEIL_DIST_GH_TOKEN (masked prompt — fine-grained PAT for kaktv2016/frostveil-distribution Contents: Read & Write)...'
$secPat = Read-Host 'Paste FROSTVEIL_DIST_GH_TOKEN (input hidden)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPat)
try {
  $plainPat = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  if ([string]::IsNullOrWhiteSpace($plainPat)) { throw 'Empty FROSTVEIL_DIST_GH_TOKEN.' }
  $plainPat | gh secret set FROSTVEIL_DIST_GH_TOKEN --repo $Repo --env $EnvironmentName
  if ($LASTEXITCODE -ne 0) { throw 'Failed to set FROSTVEIL_DIST_GH_TOKEN.' }
} finally {
  if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  $plainPat = $null
}

Write-Output '5/5 Verifying secret names in environment (values remain hidden)...'
gh secret list --repo $Repo --env $EnvironmentName
Write-Output 'DONE: Protected Environment configured cleanly (Required reviewers: OFF, branch: main ONLY, zero Launcher Update key).'
