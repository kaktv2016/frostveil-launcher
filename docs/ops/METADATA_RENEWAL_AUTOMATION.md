# Frostveil Metadata Renewal Operations & Automation Guide (`M0`)

- **Document Version:** 2.0 (`metadata-lifecycle-m0`, Revision 2)
- **Primary Long-Term Automation Direction (Owner Approved):** **Protected GitHub Actions** (`0 */6 * * *`, every 6 hours, renewing Runtime/Pack at `<= 96h` and CAS at `<= 336h`).
- **Urgent Next Live Deadline (Audited 2026-12-08):** **`2026-12-14T12:44:55Z` (14 ธ.ค. 2026 เวลา 19:44 น. เวลาไทย)** for `runtime-1170.json` and `pack-v1.0.11`.

---

## 1. Explicit 4-Stage M0 Readiness Status (Strictly Separated)

| Status Dimension | Current State | Meaning & Evidence |
|---|---|---|
| **1. Renewal Tooling Implemented** | **`YES`** | `scripts/lib/metadata-lifecycle.mjs`, `scripts/renew-metadata.mjs` (5-class check, cross-runner R2 lease, idempotent recovery, revocation bypass defense, PUT accounting), `docs/ops/metadata-revocations.json`, `docs/ops/SIGNING_KEY_ROTATION_PLAN.md`, and `docs/ops/metadata-renewal.workflow.yml` are complete. |
| **2. `AUTO_VERIFIED`** | **`YES`** | Verified offline with disposable Ed25519 keys across `tests/metadata-lifecycle.test.mjs`, `tests/metadata-failure-injection.test.mjs`, `tests/metadata-legacy-v020-compat.test.mjs`, full Launcher Gate C, live read-only 5-class `npm run check:metadata`, and Gate D Independent Security Review. |
| **3. Automation Configured** | **`NO (PENDING_OWNER_SETUP)`** | Workflow remains a template at `docs/ops/metadata-renewal.workflow.yml` (NOT copied into `.github/workflows/metadata-renewal.yml`); GitHub Environment `metadata-renewal` secrets have NOT been uploaded (requires explicit Scoped Owner Approval). |
| **4. Automation Operational** | **`NO (PENDING_OWNER_ACTIVATION)`** | Becomes `YES` ONLY after Owner configures protected secrets, activates `.github/workflows/metadata-renewal.yml`, passes a live `workflow_dispatch` dry-run, and observes the first clean scheduled 6-hour run. |

---

## 2. Read-Only 5-Class Health Check (Safe to Run Anytime)

```powershell
cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
npm run check:metadata
```

Evaluates **all 5 Metadata Classes** (`runtimePolicy`, `serverPack`, `casManifest`, `predownloadManifest`, `launcherUpdateMetadata`):
- `OK` — Cryptographically verified, non-revoked, synchronized, and above warning threshold (`> 96h` Runtime/Pack, `> 336h` CAS).
- `NOT_ACTIVE` — Optional class is intentionally inactive (e.g., `cas/latest-predownload.json` HTTP `404`, or `kaktv2016/frostveil-launcher` pre-public-release with no published `frostveil-launcher-update.json`). **Does NOT trigger `FAILED` or non-zero exit code.**
- `EXPIRING_SOON` / `EXPIRED` — Renewal required (`exit 2`).
- `REVOKED` / `FAILED` — Hard signature, pointer, revocation, or HTTP 5xx error (`exit 1`).

---

## 3. Authorized Manual Renewal Commands (Owner-Only, Cross-Runner Safe)

### A. Dry-Run Verification First (Zero Disk, R2, or GitHub Mutations)
```powershell
cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
node scripts/renew-metadata.mjs --renew --dry-run --days 7
node scripts/renew-metadata.mjs --renew-pack --dry-run --days 7
node scripts/renew-metadata.mjs --renew-cas --dry-run --days 90
```

### B. Authorized Live Renewal (Run Before `2026-12-14 19:44` Asia/Bangkok)
Each live command automatically acquires BOTH the local lock AND the shared R2 cross-runner lease (`ops/metadata-renewal.lock.json`), re-checks live remote state before publishing, skips idempotently if `ALREADY_FRESH` (pass `--force` only if intentionally renewing ahead of the `96h`/`336h` window), and verifies HTTPS readback:
```powershell
cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
# 1. Renew Runtime Policy (strict 7d v0.2.0 cap) + R2 readback + local atomic update
node scripts/renew-metadata.mjs --renew --days 7 --force

# 2. Renew Server Pack (strict 7d v0.2.0 cap, patch semver bump, draft -> verify -> publish)
node scripts/renew-metadata.mjs --renew-pack --days 7 --force

# 3. Renew CAS Manifest expiry only (90d TTL, sequence+1, ZERO blob re-uploads, exactly 2 R2 PUTs)
#    Optional now; automatic trigger begins at <= 336h remaining (~2026-12-23)
node scripts/renew-metadata.mjs --renew-cas --days 90

# 4. Final 5-class health verification
npm run check:metadata
```

---

## 4. Protected GitHub Actions Activation Runbook (ONLY After Scoped Owner Approval)

> **Guardrail:** Do NOT perform these steps without explicit Scoped Owner Approval for production secret provisioning.

1. In GitHub repository settings (`Settings -> Environments`), create a **Protected Environment** named `metadata-renewal`:
   - Restrict deployment branches to the authorized branch only (e.g., `main` / `dev/steam-runtime-normalization`).
   - Add **Environment Secrets** (never repository-wide secrets, never printed in logs):
     - `FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM` (Modpack/Runtime/CAS Ed25519 private key ONLY — **never** the Launcher Update key!)
     - `FROSTVEIL_R2_ACCOUNT_ID`, `FROSTVEIL_R2_BUCKET`, `FROSTVEIL_R2_ACCESS_KEY_ID`, `FROSTVEIL_R2_SECRET_ACCESS_KEY` (R2 API token scoped ONLY to `frostveil-mods`)
     - `FROSTVEIL_DIST_GH_TOKEN` (Fine-grained PAT scoped ONLY to `Contents: Read & Write` on `kaktv2016/frostveil-distribution`)
2. Copy [metadata-renewal.workflow.yml](metadata-renewal.workflow.yml) to `.github/workflows/metadata-renewal.yml` and commit via Owner-approved PR/push.
3. Run manual `workflow_dispatch` with `dry_run: true` first and verify green exit + zero remote mutations (`Automation Configured = YES`).
4. Run `workflow_dispatch` with `dry_run: false` (or wait for the next 6-hour scheduled tick) and verify `Final 5-class remote readback verification` succeeds (`Automation Operational = YES`).

---

## 5. Emergency Revocation & Key Rotation Reference

- To block any compromised key, release, pack version, sequence, or content inventory immediately (preventing renewal AND revocation bypass via renaming): update [metadata-revocations.json](metadata-revocations.json).
- For planned or emergency Ed25519 key rotation procedures, follow [SIGNING_KEY_ROTATION_PLAN.md](SIGNING_KEY_ROTATION_PLAN.md).
