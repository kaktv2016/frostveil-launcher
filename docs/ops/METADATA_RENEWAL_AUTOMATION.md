# Frostveil Metadata Renewal Operations & Automation Guide (`M0`)

- **Purpose:** Safe, least-privilege operational guide for recurring signed metadata renewal (`runtime-1170.json`, `pack-v1.0.x`, and `cas/latest.json`) before expiry.
- **Urgent Next Deadline (Audited 2026-12-08):** **`2026-12-14T12:44:55Z` (14 ธ.ค. 2026 เวลา 19:44 น. เวลาไทย)** for `runtime-1170.json` and `pack-v1.0.11`.

---

## 1. Read-Only Health Check (Safe to Run Anytime)

```powershell
cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
npm run check:metadata
```

Exit codes:
- `0` — All 4 surfaces (`localRuntime`, `r2Runtime`, `distributionPack`, `r2CasManifest`) are valid, synchronized, non-revoked, and above the `--warn-hours` threshold (default `48h`).
- `2` — One or more artifacts are expiring soon, expired, or out of sync (`localRuntime !== r2Runtime`).
- `1` — Hard validation, signature, revocation, or network failure.

---

## 2. Authorized Manual Renewal Commands (Owner-Only)

### A. Dry-Run Verification First (Writes Nothing to Disk, R2, or GitHub)
```powershell
cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
node scripts/renew-metadata.mjs --renew --dry-run --days 7
node scripts/renew-metadata.mjs --renew-pack --dry-run --days 7
node scripts/renew-metadata.mjs --renew-cas --dry-run --days 90
```

### B. Authorized Live Renewal (Run Before `2026-12-14 19:44` Asia/Bangkok)
```powershell
cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
# 1. Renew local assets/runtime-1170.json + sync to R2 runtime/steam-1170.json + readback verify
node scripts/renew-metadata.mjs --renew --days 7

# 2. Renew GitHub distribution pack (auto-bumps patch version, preserves all payload hashes, verifies readback)
node scripts/renew-metadata.mjs --renew-pack --days 7

# 3. Renew CAS manifest expiry only (default 90 days, increments sequence, ZERO blob re-uploads) — optional until ~Dec 25
node scripts/renew-metadata.mjs --renew-cas --days 90

# 4. Final end-to-end health verification across all 4 surfaces
npm run check:metadata
```

> **If a release or key is compromised:** Add its `releaseId` or `keyId` to `docs/ops/metadata-revocations.json` (or pass `--revoked-releases <id>` / `--revoked-keys <id>`). The renewal engine refuses to sign or publish revoked items immediately.

---

## 3. Automated Scheduling Options (Least-Privilege)

### Option 1 — Protected GitHub Actions Scheduled Job (Recommended for Closed Alpha+)
Copy [metadata-renewal.workflow.yml](metadata-renewal.workflow.yml) into `.github/workflows/metadata-renewal.yml` **only after** configuring a dedicated protected GitHub Environment (`metadata-renewal`) with:
- `FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM` (Ed25519 private key secret — masked, never logged)
- `FROSTVEIL_R2_ACCOUNT_ID`, `FROSTVEIL_R2_BUCKET`, `FROSTVEIL_R2_ACCESS_KEY_ID`, `FROSTVEIL_R2_SECRET_ACCESS_KEY` (scoped R2 token with write access ONLY to `frostveil-mods`)
- `FROSTVEIL_DIST_GH_TOKEN` (fine-grained PAT scoped ONLY to `Contents: Read & Write` on `kaktv2016/frostveil-distribution`)
- Schedule: Every 3 days (`0 10 */3 * *`), checking expiry first and renewing ONLY when `hoursRemaining < 96` (runtime/pack) or `< 336` (CAS 14d window), plus automatic failure alert on non-zero exit.

### Option 2 — Local Owner Windows Task Scheduler (Zero Cloud Secret Storage)
Schedule a non-interactive check every morning (`npm run check:metadata -- --warn-hours 72`) that logs to `%LOCALAPPDATA%\FrostveilWorkflow\logs\metadata-check.log` and alerts the Owner when `exitCode !== 0`, keeping the Ed25519 private key strictly on the Owner's protected local machine.

---

## 4. Credential Resolution Order (Zero Hardcoded Secrets Needed)
`scripts/renew-metadata.mjs` resolves credentials in least-privilege order:
1. **Ed25519 Private Key:** `--key <path>` -> `FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM` env var -> default protected local path (`~/.codex/frostveil-signing/production-candidates-20261016/modpack-publisher-private.pem`).
2. **R2 Credentials:** `FROSTVEIL_R2_ACCOUNT_ID` + `FROSTVEIL_R2_BUCKET` + `FROSTVEIL_R2_ACCESS_KEY_ID` + `FROSTVEIL_R2_SECRET_ACCESS_KEY` env vars -> fallback to local ignored workspace `scripts/upload-to-r2.mjs` when running on the Owner's local machine.
3. **GitHub Token (Pack Renewal):** `FROSTVEIL_DIST_GH_TOKEN` / `GH_TOKEN` env var -> fallback to `gh auth token` locally.
4. **Never log or print any key, secret, or token.**
