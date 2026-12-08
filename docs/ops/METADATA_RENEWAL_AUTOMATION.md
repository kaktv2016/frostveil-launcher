# Frostveil Metadata Renewal Operations & Automation Guide (`M0`)

- **Document Version:** 2.1 (`metadata-lifecycle-m0`, Final Qualification & Operational Readiness)
- **Primary Long-Term Automation Direction (Owner Approved):** **Protected GitHub Actions** (`17 */6 * * *`, every 6 hours at minute `:17` on default branch `main`, renewing Runtime/Pack at `<= 96h` and CAS at `<= 336h`).
- **Repository Audit Fact (Verified Live 2026-12-08):** `kaktv2016/frostveil-launcher` -> `default_branch: "main"`, `visibility: "public"`.
- **Urgent Next Live Deadline (Audited 2026-12-08):** **`2026-12-14T12:44:55Z` (14 ธ.ค. 2026 เวลา 19:44 น. เวลาไทย)** for `runtime-1170.json` and `pack-v1.0.11`.

---

## 1. Explicit 4-Stage M0 Readiness Status (Strictly Separated)

| Status Dimension | Current State | Meaning & Evidence |
|---|---|---|
| **1. Renewal Tooling** | **`IMPLEMENTED`** | `scripts/lib/metadata-lifecycle.mjs`, `scripts/renew-metadata.mjs`, `docs/ops/metadata-revocations.json`, `docs/ops/SIGNING_KEY_ROTATION_PLAN.md`, `docs/ops/metadata-renewal.workflow.yml`, and `docs/ops/M0_FINAL_QUALIFICATION_EVIDENCE.md`. |
| **2. Automated Qualification** | **`AUTO_VERIFIED`** | Gate B (`14+` tests across lifecycle, failure injection, 3 real production ledgers, legacy `v0.2.0` zero-redownload), Live 5-Class `npm run check:metadata` (`exit 0`), Full Launcher Gate C (`0` fail/skip), and Gate D Independent Security Review **`PASS`**. |
| **3. Automation Configured** | **`PENDING`** | Workflow remains template-only at `docs/ops/metadata-renewal.workflow.yml` (NOT copied into `.github/workflows/metadata-renewal.yml` on `main`); GitHub Environment `metadata-renewal` secrets have NOT been uploaded (requires explicit Scoped Owner Approval). |
| **4. Automation Operational** | **`PENDING`** | Becomes **`OPERATIONAL`** ONLY after Owner completes all 6 Production Activation steps below including the first successful scheduled `17 */6 * * *` run on `main`. |
| **5. M0 `OWNER_ACCEPTED`** | **`PENDING`** | Awaits Owner final review & manual smoke verification of real packaged Launcher `v0.2.0`. |

---

## 2. Read-Only 5-Class Health Check (Safe to Run Anytime)

```powershell
cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
npm run check:metadata
```

Evaluates **all 5 Metadata Classes** (`runtimePolicy`, `serverPack`, `casManifest`, `predownloadManifest`, `launcherUpdateMetadata`):
- `OK` — Cryptographically verified, non-revoked, synchronized, and above warning threshold (`> 96h` Runtime/Pack, `> 336h` CAS).
- `NOT_ACTIVE` — Optional class is intentionally inactive (e.g., `cas/latest-predownload.json` HTTP `404`). **Does NOT trigger `FAILED` or non-zero exit code.**
- `EXPIRING_SOON` / `EXPIRED` — Renewal required (`exit 2`).
- `REVOKED` / `FAILED` — Hard signature, pointer, revocation, or HTTP 5xx error (`exit 1`).

---

## 3. Failure Alerting & Missed Scheduled Run Detection

1. **Immediate Workflow Failure Alerts:**
   - Any non-zero exit triggers GitHub Actions' native workflow failure notification email to the repo Owner AND executes the `Failure Alert & Step Summary (Zero Secrets)` step in `metadata-renewal.workflow.yml`, writing a structured diagnostic summary to `$GITHUB_STEP_SUMMARY` and optionally posting a secret-free alert to `FROSTVEIL_ALERT_WEBHOOK_URL` (e.g., private Owner Discord ops webhook).
2. **Missed Scheduled Run Detection (`<= 72h` Watchdog):**
   - Because Runtime Policy and Server Pack renew automatically at **`<= 96h`** (`4 days`) every 6 hours, remaining validity should NEVER drop below **`72h`** (`3 days`) in healthy operation.
   - If remaining validity ever reaches **`<= 72h`**, at least **4 consecutive 6-hour scheduled runs (`24h`) were missed or failed** (e.g., GitHub Actions outage, misconfigured branch, or **GitHub's 60-day repository inactivity scheduled-workflow auto-disable**!).
   - **Recommended Zero-Secret Watchdog (Owner Machine):** Schedule a lightweight daily read-only check on the Owner's PC (`npm run check:metadata -- --warn-hours 72`) with **zero private keys** — it stays silent (`exit 0`) when GitHub Actions is healthy (`> 96h`), and immediately raises an alert (`exit 2` / `exit 1`) with **3 full days of recovery buffer** if GitHub Actions ever misses 4 consecutive runs.
3. **Closed Alpha Readiness Alignment:**
   - Under Phase A (`<= 7d` legacy cap, `<= 96h` auto-renewal every 6h), healthy steady-state remaining validity is **`96h–168h` (`4–7 days`)** for Runtime/Pack and **`336h–2160h` (`14–90 days`)** for CAS. This is reconciled with `FROSTVEIL_CLOSED_ALPHA_READINESS_MATRIX.md` (eliminating the older conflicting `> 5 days` requirement).

---

## 4. Production Activation Runbook (ONLY After Explicit Scoped Owner Approval)

> **STRICT GUARDRAIL:** Do NOT upload secrets, copy the workflow into `.github/workflows/`, or run live metadata publication without explicit Scoped Owner Approval.

Execute in this **exact 6-step order**:

### Step 1 — Configure Protected Environment (`metadata-renewal`) & Default Branch (`main`)
1. **Default Branch Alignment (`CRITICAL`):** Confirm `kaktv2016/frostveil-launcher` `default_branch` is **`main`**. Because GitHub `on: schedule` ONLY runs workflows on the default branch, promote the verified `M0` renewal scripts + copy [metadata-renewal.workflow.yml](metadata-renewal.workflow.yml) to `.github/workflows/metadata-renewal.yml` on **`main`** via an Owner-reviewed merge/commit.
2. **Protect `main` Branch:** Enable branch protection on `main` (disallow force-push, require Owner review before merging changes to `scripts/` or `.github/workflows/`).
3. **Create Protected Environment `metadata-renewal` (`Settings -> Environments -> New environment`):**
   - **Required reviewers:** **`OFF` (UNCHECKED)** — mandatory so scheduled `17 */6 * * *` runs execute autonomously without pausing indefinitely for manual approval!
   - **Deployment branches and tags:** **`Selected branches -> main` ONLY** — prevents any PR, fork, or dev branch on this public repo from ever accessing signing secrets.
   - **Environment Secrets (Least-Privilege Only):**
     - `FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM` — Ed25519 private key for `frostveil-modpack-publisher-20261016` ONLY (**NEVER** upload `frostveil-launcher-update-20261016`!)
     - `FROSTVEIL_R2_ACCOUNT_ID`, `FROSTVEIL_R2_BUCKET` (`frostveil-mods`), `FROSTVEIL_R2_ACCESS_KEY_ID`, `FROSTVEIL_R2_SECRET_ACCESS_KEY` — R2 API token scoped to **Object Read & Write on `frostveil-mods` ONLY**
     - `FROSTVEIL_DIST_GH_TOKEN` — Fine-grained PAT scoped strictly to **`Contents: Read & Write` on `kaktv2016/frostveil-distribution` ONLY**
     - *(Optional)* `FROSTVEIL_ALERT_WEBHOOK_URL` — Private ops alert webhook URL (receives run URL + branch only; zero secrets)

### Step 2 — Workflow Dry Run (`Automation Configured -> YES`)
- In GitHub Actions -> `Frostveil Metadata Renewal` -> `Run workflow` on `main` with `dry_run: true`, `force_renew: true`.
- Verify green run, zero R2 PUTs, zero GitHub release mutations, and clean 5-class check JSON in logs.

### Step 3 — Authorized Live Renewal (Before `2026-12-14T12:44:55Z` / `19:44` Asia/Bangkok)
- Either trigger `workflow_dispatch` on `main` with `dry_run: false`, `force_renew: true`, **OR** run from Owner's local terminal:
  ```powershell
  cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
  node scripts/renew-metadata.mjs --renew --days 7 --force
  node scripts/renew-metadata.mjs --renew-pack --days 7 --force
  # Optional now (auto-triggers at <= 336h remaining ~2026-12-23):
  # node scripts/renew-metadata.mjs --renew-cas --days 90
  ```

### Step 4 — Remote Readback Verification
```powershell
cd c:\Users\basba\OneDrive\Desktop\skyrim-rp\skyrim-rp-launcher
npm run check:metadata -- --remote-only
```
- Confirm `exit 0`, `runtimePolicy: "OK"` (`~168h`), `serverPack: "OK"` (`pack-v1.0.12`, `~168h`), `casManifest: "OK"`, `predownloadManifest: "NOT_ACTIVE"`, `launcherUpdateMetadata: "OK"`.

### Step 5 — Legacy Packaged Launcher `v0.2.0` Manual Smoke Test
- Complete the Owner Manual Acceptance Checklist in [M0_FINAL_QUALIFICATION_EVIDENCE.md](M0_FINAL_QUALIFICATION_EVIDENCE.md) using the real installed `SkyrimRPLauncher-0.2.0-x64-local.exe` (`66c17321`, SHA-256 `6022ADF7...BEC10BF`), confirming `0 B` modpack re-download and clean launch.

### Step 6 — First Successful Scheduled Run (`Automation Operational -> YES`)
- Wait for the next `17 */6 * * *` scheduled trigger on `main` (at most 6 hours).
- Confirm the scheduled run executes autonomously (zero manual approval prompt), reads all 5 classes cleanly, skips idempotently (`ALREADY_FRESH` / `needsRenewal=false`), and exits green (`0`).

---

## 5. Emergency Revocation & Key Rotation Reference

- **Emergency Revocation:** Add compromised `keyId`, `releaseId`, `packVersion`, `sequence`, `contentFingerprint`, or `manifestHash` to [metadata-revocations.json](metadata-revocations.json). Review Legacy `v0.2.0` revocation boundaries in [METADATA_LIFECYCLE_POLICY.md](METADATA_LIFECYCLE_POLICY.md#4-emergency-revocation-limitations-for-legacy-launcher-v020-honest-boundary).
- **Signing Key Rotation:** Follow [SIGNING_KEY_ROTATION_PLAN.md](SIGNING_KEY_ROTATION_PLAN.md).
