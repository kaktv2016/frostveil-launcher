# Frostveil RP — M0 Final Qualification Evidence & Owner Manual Acceptance Pack

- **Milestone:** `metadata-lifecycle-m0` (Revision 2 — Final Qualification & Operational Readiness)
- **Date:** 2026-12-08 (Asia/Bangkok)
- **Frozen Launcher `v0.2.0` Baseline Preserved:** `66c17321f1623ac8734b50fb3eb046ce77744644` (`git diff --stat 66c17321 -- src/main/` = **EMPTY**, 0 lines changed)
- **Phase B Boundary:** Architecture Design & offline contract only (`scripts/lib/freshness-envelope.mjs`); **ZERO** Launcher maintenance release initiated.
- **Production Key / Workflow Custody:** `.github/workflows/metadata-renewal.yml` = **ABSENT** (template only); zero production keys read, printed, moved, or uploaded; zero unauthorized live R2/GitHub publishes.

---

## 1. Milestone Governance Status Matrix (Strictly Separated)

| Status Dimension | Current Value | Evidence / Next Trigger |
|---|---|---|
| **Renewal Tooling** | **`IMPLEMENTED`** | Committed in `skyrim-rp-launcher` (`dev/steam-runtime-normalization`, base `cdb8bac6` + final qualification commit) |
| **Automated Qualification** | **`AUTO_VERIFIED`** | Gate B `15/15` PASS · Live 5-Class `check:metadata` `exit 0` · Gate C `664/664` PASS · Gate D **`PASS`** |
| **Automation Configured** | **`PENDING`** | Requires Scoped Owner Approval -> Step 1 (`main` promotion + Protected Environment `metadata-renewal` secrets) + Step 2 (`workflow_dispatch` dry-run) |
| **Automation Operational** | **`PENDING`** | Requires Steps 3–6 (Authorized Live Renewal -> Readback -> Real `v0.2.0` Smoke -> First Scheduled `17 */6 * * *` Run on `main`) |
| **M0 `OWNER_ACCEPTED`** | **`PENDING`** | Owner signs off checklist in Section 5 below -> closes `M0` and routes immediately to `M1-A` (`3a634c0c`, already implemented & locally deployed/verified) |

---

## 2. Final Qualification Verification Map (Items 1–10)

| # | Final Qualification Item | Verified Result | Source / Test / Live Evidence |
|---|---|---|---|
| **1** | **GitHub Scheduled Workflow Default Branch** | **VERIFIED (Action Required on Activation)** | Live GitHub API (`https://api.github.com/repos/kaktv2016/frostveil-launcher`) confirmed `default_branch: "main"`, `visibility: "public"`. Current M0 work is on `dev/steam-runtime-normalization`. During Owner-approved activation, workflow & M0 scripts MUST be promoted to **`main`** because GitHub `on: schedule` executes ONLY on `default_branch`. |
| **2** | **Cron Schedule `17 */6 * * *`** | **VERIFIED** | `docs/ops/metadata-renewal.workflow.yml` uses `cron: '17 */6 * * *'` (`00:17`, `06:17`, `12:17`, `18:17` UTC) to avoid top-of-hour `:00` GitHub Actions queue congestion. |
| **3** | **Autonomous Protected Environment (No Manual Approval Blocking)** | **VERIFIED** | Documented & enforced in `docs/ops/METADATA_RENEWAL_AUTOMATION.md` & `metadata-renewal.workflow.yml`: `Required reviewers = OFF`, `Selected branches = main ONLY`, branch protection on `main`, and zero `pull_request` / `pull_request_target` triggers on public repo. |
| **4** | **Distributed Lease Expiry, Stale Runner, Concurrent Publish & Conditional Release** | **VERIFIED (`PASS`)** | `scripts/lib/metadata-lifecycle.mjs` (`acquireRemoteRenewalLease` `IfNoneMatch: '*'` / stale `IfMatch` CAS / active-expiry + owner-token + `ifMatch` release) + `tests/metadata-failure-injection.test.mjs` (`5/5` tests proving simultaneous 2-contender stale takeover race, expired-lease release guard, conditional release ETag protection, and concurrent CAS pointer `IfMatch` conflict refusal). |
| **5** | **Failure Alert & Missed Scheduled Run Detection** | **VERIFIED** | `metadata-renewal.workflow.yml` includes `if: failure()` Step Summary + optional secret-free `FROSTVEIL_ALERT_WEBHOOK_URL` alert + GitHub native failure emails. Missed-run detection uses `<= 72h` watchdog (`npm run check:metadata -- --warn-hours 72`), alerting after `>= 4` consecutive missed 6h runs (with 3 full days of recovery buffer) + explicit 60-day GitHub inactivity disable notice. |
| **6** | **Signing Key & Least-Privilege Credentials** | **VERIFIED** | Secret pattern scan across all M0 scripts/docs/workflows = **0 matches**. `permissions: { contents: read }`. Role separation: `frostveil-modpack-publisher-20261016` only in `metadata-renewal`; `frostveil-launcher-update-20261016` NEVER in CI; R2 token scoped to `frostveil-mods` only; GitHub PAT scoped to `Contents: Read & Write` on `kaktv2016/frostveil-distribution` only. Rotation plan at [SIGNING_KEY_ROTATION_PLAN.md](SIGNING_KEY_ROTATION_PLAN.md). |
| **7** | **Emergency Revocation Limitations for Legacy `v0.2.0`** | **VERIFIED (Honest Boundary Documented)** | Documented in [METADATA_LIFECYCLE_POLICY.md](METADATA_LIFECYCLE_POLICY.md#4-emergency-revocation-limitations-for-legacy-launcher-v020-honest-boundary) & [SIGNING_KEY_ROTATION_PLAN.md](SIGNING_KEY_ROTATION_PLAN.md): `metadata-revocations.json` immediately blocks renewal & rename/sequence-bump bypass; Runtime/Pack exposure capped at `<= 7d`; online CAS superseded via `sequence + 1`; static compiled key/release pins in `v0.2.0` `app.asar` require an emergency `v0.2.x` patch if the private key itself is compromised. |
| **8** | **Closed Alpha Readiness Matrix Reconciliation (`96h` vs `> 5 days`)** | **RECONCILED** | Updated `FROSTVEIL_CLOSED_ALPHA_READINESS_MATRIX.md` (`CA-INF-02` & Section 3): steady-state healthy Phase A window is **`> 96h` (4–7d)** for Runtime/Pack (under 7d cap, auto-renewed at `<= 96h`, missed-run alarm at `<= 72h`) and **`> 336h` (14–90d)** for CAS, eliminating the mathematical conflict with `> 5 days`. |
| **9** | **Consolidated Source, Test, Failure Injection, Gate C & Gate D Evidence** | **VERIFIED** | Summarized in Sections 2–3 of this document with exact commit SHAs, Gate B (`15/15`), Live 5-Class check (`exit 0`), Gate C (`664/664` incl. real NSIS), `release-preflight.mjs` (`publicReleaseReady: false`), and Gate D **`PASS`**. |
| **10** | **Owner Manual Acceptance Checklist for Real Packaged Launcher `v0.2.0`** | **READY** | Provided in Section 5 below for `SkyrimRPLauncher-0.2.0-x64-local.exe` (`66c17321`, SHA-256 `6022ADF7...BEC10BF`). |

---

## 3. Source Code, Test & Gate Receipts

### Source Files Delivered (All Outside `src/main/`)
- [scripts/lib/metadata-lifecycle.mjs](../../scripts/lib/metadata-lifecycle.mjs) — Policy bounds, canonical hashing, revocation-bypass defense (`revokedContentFingerprints`, `revokedManifestHashes`, `revokedSequences`), local & cross-runner R2 distributed lease, Runtime/Pack/CAS idempotent recovery workflows, hard `cas/blobs/` PUT guard, 5-class health classifier.
- [scripts/lib/freshness-envelope.mjs](../../scripts/lib/freshness-envelope.mjs) — Phase B Architecture Design offline contract (`WeakSet` brand, `<= 14d` TTL, `activeReleases` pinning, revocation kill-switch).
- [scripts/renew-metadata.mjs](../../scripts/renew-metadata.mjs) — 5-class `--check`, `--renew`, `--renew-pack`, `--renew-cas`, authoritative strong S3 `ETag` live reads, dual-key overlap support, `--dry-run`, `--force`.
- [docs/ops/metadata-revocations.json](metadata-revocations.json) — Authoritative revocation denylist.
- [docs/ops/METADATA_LIFECYCLE_POLICY.md](METADATA_LIFECYCLE_POLICY.md), [docs/ops/METADATA_RENEWAL_AUTOMATION.md](METADATA_RENEWAL_AUTOMATION.md), [docs/ops/SIGNING_KEY_ROTATION_PLAN.md](SIGNING_KEY_ROTATION_PLAN.md), [docs/ops/metadata-renewal.workflow.yml](metadata-renewal.workflow.yml).

### Automated & Review Evidence Summary
- **Gate B Focused Suites (`15/15` PASS, `0` fail, `0` skip):**
  - `tests/metadata-lifecycle.test.mjs` (`9/9` PASS — 3 compiled production ledgers `VersionLedger`, `CasManifestLedger`, `LauncherUpdateLedger`; 7d boundary; revocation-bypass attacks; Phase B contract; 5-class `NOT_ACTIVE` vs `EXPIRING_SOON` vs `FAILED`).
  - `tests/metadata-failure-injection.test.mjs` (`5/5` PASS — cross-runner lease contention, simultaneous 2-contender stale takeover race, expired/conditional lease release protection, CAS partial publish failure + retry + 2-PUT / 0-blob proof, concurrent CAS pointer `IfMatch` conflict, Runtime network failure/drift/local convergence, Pack orphaned draft cleanup, Dry-Run zero-mutation proof, `<= 72h` missed-run detection).
  - `tests/metadata-legacy-v020-compat.test.mjs` (`1/1` PASS — real frozen `v0.2.0` `CasClient` syncing `seq=1 -> seq=2 (90d)` over loopback HTTP with **`blobsDownloaded=0`, `bytesDownloaded=0`, `httpRequests=0`, `blobRequestCount=0`, `filesUnchanged=3`**).
- **Live Read-Only 5-Class Health Check (`npm run check:metadata` -> `exit 0`):**
  - `runtimePolicy: OK` (`2026-12-14T12:44:55Z`, `managedFiles: 7394`, local === R2)
  - `serverPack: OK` (`pack-v1.0.11`, `2026-12-14T12:47:02Z`)
  - `casManifest: OK` (`frostveil-modpack-1.0.22`, `seq: 1`, `7,391` files, `2027-01-06T09:00:57Z`)
  - `predownloadManifest: NOT_ACTIVE` (HTTP `404`, cleanly separated from `FAILED`)
  - `launcherUpdateMetadata: OK` (`v0.1.35`, `frostveil-launcher-update-20261016`, `2027-10-16T00:00:00Z`)
- **Gate C Full Launcher Regression (`npm run typecheck && npm run build && npm test`):**
  - **`664/664` PASS** (`1/1` real Windows NSIS upgrade + `663/663` unit/integration, `0` fail, `0` skip)
  - `node scripts/release-preflight.mjs` -> PASS (`publicReleaseReady: false`, `prodCasEnabled: true`)
  - `git diff --stat 66c17321 -- src/main/` -> EMPTY
- **Gate D Independent Security & Reliability Review:**
  - `3f04784e` (Rev 2) = **`PASS`** (`0` HIGH, `0` MEDIUM, `0` LOW across all 12 Owner requirements), re-confirmed on final qualification additions.

---

## 4. Production Activation Sequence (Requires Explicit Scoped Owner Approval)

Execute strictly in this order ONLY after Owner approves production secret provisioning:
1. **Configure Protected Environment:** Promote M0 renewal scripts + `.github/workflows/metadata-renewal.yml` (`17 */6 * * *`) onto default branch `main`; protect `main`; create environment `metadata-renewal` with **Required reviewers = OFF**, **Selected branches = `main` ONLY**, and least-privilege secrets (`FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM`, `FROSTVEIL_R2_*` for `frostveil-mods`, `FROSTVEIL_DIST_GH_TOKEN` for `frostveil-distribution`, optional `FROSTVEIL_ALERT_WEBHOOK_URL`).
2. **Workflow Dry Run:** Run `workflow_dispatch` on `main` (`dry_run: true`, `force_renew: true`); verify green exit and zero R2/GitHub writes (`Automation Configured = CONFIGURED`).
3. **Authorized Live Renewal:** Run `workflow_dispatch` (`dry_run: false`, `force_renew: true`) OR local Owner CLI (`--renew --days 7 --force` & `--renew-pack --days 7 --force`) before **`2026-12-14T12:44:55Z` (`19:44` Asia/Bangkok)**.
4. **Remote Readback Verification:** Run `npm run check:metadata -- --remote-only` and confirm `exit 0` (`runtimePolicy=OK`, `serverPack=OK`, `casManifest=OK`, `predownloadManifest=NOT_ACTIVE`, `launcherUpdateMetadata=OK`).
5. **Legacy Launcher `v0.2.0` Manual Smoke Test:** Execute Section 5 below on the real installed `v0.2.0` Launcher.
6. **First Successful Scheduled Run:** Confirm the next autonomous `17 */6 * * *` scheduled trigger on `main` succeeds green with zero manual approval prompt (`Automation Operational = OPERATIONAL`).

---

## 5. Owner Manual Acceptance Checklist — Real Packaged Launcher `v0.2.0`

Use the existing accepted packaged Launcher **`SkyrimRPLauncher-0.2.0-x64-local.exe`** (`66c17321`, SHA-256 `6022ADF749DCAFD1290C8238EDE344FD1A665A035C65BB0E1E094F219BEC10BF`, installed at `D:\Skyrim RP Launcher`, data at `D:\Skyrim RP Launcher Data`):

| # | Owner Check | Steps | Expected Pass Criterion | Result |
|---|---|---|---|---|
| **M0-OC-01** | **5-Class Health Check** | Run `npm run check:metadata` in `skyrim-rp-launcher\` | Exit `0`; all active classes `OK` (`runtimePolicy` & `serverPack` > 96h after renewal, `casManifest` > 336h, `predownloadManifest` `NOT_ACTIVE`, `launcherUpdateMetadata` `OK`). | `[ ]` |
| **M0-OC-02** | **Packaged `v0.2.0` Startup & Banner Cleanliness** | Open installed `D:\Skyrim RP Launcher` after live Runtime + Pack (+ optional CAS) renewal | Dashboard reaches Ready cleanly; zero metadata expiry/signature error banners; UI & settings unchanged. | `[ ]` |
| **M0-OC-03** | **Zero Full Modpack Re-Download Proof** | Click **Play / เล่นเกม** on installed `v0.2.0` and inspect `D:\Skyrim RP Launcher Data\diagnostics.json` | Log records `CAS play v1.0.xx: 0 applied, 7391 reused, 0 B (0 req)` (zero modpack download). | `[ ]` |
| **M0-OC-04** | **Anti-Rollback Ledger Progression** | Inspect `D:\Skyrim RP Launcher Data\cas\cas-manifest-ledger.json` & `trusted-versions.json` | Pack version advanced cleanly (`1.0.11 -> 1.0.12`) with zero same-version mutation error; if CAS was renewed, `sequence` incremented (`1 -> 2`) cleanly. | `[ ]` |
| **M0-OC-05** | **Clean Game Launch & Exit** | Confirm SKSE / Skyrim SE starts cleanly and exits cleanly without Launcher errors | `SKSE process started` recorded in `diagnostics.json`; Launcher returns to `IDLE` cleanly. | `[ ]` |
| **M0-OC-06** | **Autonomous Scheduled Run Proof (Post-Activation)** | After Scoped Owner Approval & Steps 1–4, inspect GitHub Actions `Frostveil Metadata Renewal` on `main` | First `schedule` (`17 */6 * * *`) run completes green autonomously without manual approval prompt; `Automation Operational = OPERATIONAL`. | `[ ]` |
