# Frostveil Launcher — Metadata Lifecycle & Backward-Compatible Renewal Policy (`M0`)

- **Document Version:** 2.0 (`metadata-lifecycle-m0`, Revision 2 — Owner Conditional Review Remediation)
- **Audit Date:** 2026-12-08 (Asia/Bangkok)
- **Audited Launcher Baseline:** `v0.2.0` (`66c17321` live CAS baseline + `6e52485` metadata renewal; `src/main/` completely untouched)
- **Scope:** Covers all 5 signed metadata classes, exact validator constraints in source, Ed25519 signing key roles, replay/anti-rollback ledgers (`VersionLedger`, `CasManifestLedger`, `LauncherUpdateLedger`), revocation-bypass defense, cross-runner locking, idempotent recovery, Signing Key Rotation Plan, and Phase A / Phase B architecture.

---

## 1. Audited Metadata Validator & TTL Matrix (All 5 Classes — Source-Verified)

| # | Metadata Class | Artifact & Endpoint | Validator Source | Hard TTL Limit in Installed `v0.2.0` | Anti-Rollback / Mutation Ledger | Signing Key Role & Key Expiry | Target Lifetime (`D6`) | `v0.2.0` Compatible Today? |
|---|---|---|---|---|---|---|---|---|
| 1 | **Runtime Policy** | `assets/runtime-1170.json` & R2 `runtime/steam-1170.json` | `src/main/runtime/policy.ts:29` (`authenticateRuntimeCohort`) | **`<= 7 days` HARD CAP** (`expiresAt - createdAt > 7 * 86400000` throws `Invalid/expired runtime policy`) | `createdAt` skew guard (`+5 min`), `expiresAt > now`, SHA-256 sync check | `frostveil-modpack-publisher-20261016` (`2027-10-16T00:00:00Z`) | **365 days** (Phase B design only) | **NO (>7d REJECTED by `v0.2.0`)** — MUST stay `<= 7d` (`renew <= 96h`) on `steam-1170.json`! |
| 2 | **Server Pack / ServerProfile** | GitHub `kaktv2016/frostveil-distribution` `pack-v1.0.x` (`frostveil-manifest.json`) | `src/main/modpack/schema.ts:56` (`validateServerProfile`) + `src/main/distribution/policy.ts:21-29` (`authenticateRelease`) | **`<= 7 days` HARD CAP** (`server.expiresAt - server.generatedAt > 7 * 86400000` throws `Invalid snapshot lifetime`) | `VersionLedger` (`trusted-versions.json`): rejects semver downgrade AND same-version hash mutation (`policy.ts:38`) | `frostveil-modpack-publisher-20261016` (`2027-10-16T00:00:00Z`) | **90 days** (Phase B design only) | **NO (>7d REJECTED by `v0.2.0`)** — MUST stay `<= 7d` (`renew <= 96h`) + patch semver bump (`1.0.x -> 1.0.(x+1)`)! |
| 3 | **Live Per-File CAS Manifest** | R2 `cas/latest.json` -> `cas/manifests/<releaseId>.manifest.json` | `src/main/cas/manifest.ts:198,445` (`validateCasManifestPayload`, `verifyCasManifest`) | **No hard upper TTL cap** (`expiresAt > createdAt`, `expiresAt > now`, bounded by key expiry `2027-10-16`) | `CasManifestLedger`: rejects `sequence` downgrade or same-sequence hash mutation; `revokedReleaseIds` denylist | `frostveil-modpack-publisher-20261016` (`2027-10-16T00:00:00Z`) | **90 days** (`renew <= 336h`) | **YES (100% compatible with `v0.2.0` today!)** — `sequence + 1`, `0` blob re-uploads, `0 B` modpack re-download on `v0.2.0`. |
| 4 | **Pre-Download CAS Manifest** | R2 `cas/latest-predownload.json` | `src/main/cas/manifest.ts:198,445` (`channel: 'predownload'`) | **No hard upper TTL cap** (policy capped at `30d`) | `CasManifestLedger` (`channel: 'predownload'`) | `frostveil-modpack-publisher-20261016` (`2027-10-16T00:00:00Z`) | **30 days** | **YES** — HTTP `404` when unstaged is classified **`NOT_ACTIVE`** (distinct from `FAILED`). |
| 5 | **Launcher Update Metadata** | GitHub `kaktv2016/frostveil-launcher` `frostveil-launcher-update.json` | `src/main/update-integrity.ts:131,176` (`validateLauncherUpdateManifest`, `authenticateLauncherUpdate`) | **No hard upper TTL cap** (`expiresAt > publishedAt`, bounded by key expiry `2027-10-16`) | `LauncherUpdateLedger` (`launcher-update-history.json`, rejects `ERR_UPDATER_DOWNGRADE` & `ERR_UPDATER_SAME_VERSION_MUTATION`) | `frostveil-launcher-update-20261016` (`2027-10-16T00:00:00Z`) | **90 days** | **YES** — Pre-public-release absence is classified **`NOT_ACTIVE`** (distinct from `FAILED`). |

---

## 2. Two-Phase Backward-Compatible Rollout Architecture

### Phase A — Active Legacy `v0.2.0` Compatibility Policy (Implemented in Tooling, Zero `src/main/` Edits)
1. **Strict Hard 7-Day Cap Preserved:** `runtime/steam-1170.json` and `pack-v1.0.x` strictly enforce `1..7` integer days (`METADATA_POLICY_BOUNDS.runtimeV1MaxDays = 7`, `packV1MaxDays = 7`). Any request `> 7d` fails closed immediately.
2. **Every-6-Hour Health Check & Renewal Windows (Protected GitHub Actions Primary Model):**
   - Check cadence: **every 6 hours at minute `:17`** (`17 */6 * * *`) on GitHub's default branch (`main`) to avoid top-of-hour GitHub Actions queue congestion.
   - **Runtime Policy & Server Pack:** renew automatically when remaining validity **`<= 96 hours`** (4 days left -> 16 scheduled 6-hour attempts before expiry; missed-run danger alert at `<= 72h`).
   - **CAS Manifest (`cas/latest.json`):** renew automatically when remaining validity **`<= 336 hours`** (14 days left) with **90-day TTL**, monotonic `sequence + 1`, byte-identical inventory hash, and **strictly `0` CAS blob re-uploads** (exactly 2 R2 PUTs: manifest + pointer).
   - **Pre-Download CAS (`cas/latest-predownload.json`) & Launcher Update (`frostveil-launcher-update.json`):** checked every 6 hours; reported as **`NOT_ACTIVE`** (exit `0`) when intentionally inactive, and **`FAILED`** (exit `1`) on HTTP 5xx, signature failure, or revocation.

### Phase B — Long-Lived Content + Short-Lived Freshness/Revocation Separation (**ARCHITECTURE DESIGN ONLY**)
> **Constraint:** Phase B remains strictly an **Architecture Design & Offline Contract** (`scripts/lib/freshness-envelope.mjs`). **NO Launcher maintenance release (`v0.2.x`) may be initiated without separate Owner authorization.**

- **Long-Lived Content Manifests:** Runtime Policy (`<= 365d` on versioned `runtime/steam-1170-v2.json`), Server Pack (`<= 90d`), CAS Manifest (`<= 90d`), Launcher Update (`<= 90d`).
- **Short-Lived Signed Freshness & Revocation Envelope (`meta/freshness-v1.json`, `<= 14d`):** Branded `WeakSet` verification, monotonic `sequence`, `activeReleases` pin enforcement, `revokedReleaseIds`, `revokedKeyIds`, `revokedRuntimeSha256`, and `minimumSupportedLauncherVersion`.
- **Dual-Endpoint Transition:** Legacy 7-day endpoints stay live until all supported clients enforce Phase B.

---

## 3. Mandatory Automated Renewal Safety Invariants (10 Enforced Guarantees)

1. **Revocation Bypass Prevention:** `docs/ops/metadata-revocations.json` blocks renewal AND marks health checks `REVOKED` by `revokedKeyIds`, `revokedReleaseIds`, `revokedPackVersions`, `revokedSequences`, **`revokedContentFingerprints`** (canonical inventory SHA-256), and **`revokedManifestHashes`**. Changing `releaseId`, bumping `sequence`, or bumping `version` CANNOT bypass a revoked payload fingerprint.
2. **Cross-Runner Concurrency Protection:** Live renewals acquire BOTH a local exclusive lockfile (`wx` + PID + stale atomic rename) AND a **shared R2 distributed lease** (`ops/metadata-renewal.lock.json` via `IfNoneMatch: '*'` and stale takeover via `IfMatch: existingETag`), preventing Local CLI and GitHub Actions from publishing simultaneously.
3. **Pre-Publish Remote State Verification:** Inside the distributed lease, each renewal re-reads live remote state before publishing:
   - If another runner already renewed above the threshold (`> 96h` Runtime/Pack, `> 336h` CAS) and `--force` is not set -> **idempotent no-op (`ALREADY_FRESH`, 0 PUTs)**.
   - If live remote state drifted between planning and publish -> **fail-closed abort (`REMOTE_STATE_DRIFT`)**.
4. **Idempotent Recovery:**
   - Runtime: R2 PUT + HTTPS readback verify BEFORE atomic local write (zero divergence on R2 failure; automatic local convergence if R2 already succeeded).
   - Pack: Draft GitHub release only -> upload assets -> sign & verify -> pre-publish drift check -> flip `draft: false` -> readback verify. Orphaned drafts from interrupted runs for `nextTag` are cleaned safely on retry; players NEVER see a half-uploaded release.
   - CAS: Upload immutable manifest (`PUT #1`) -> HTTPS readback verify -> conditional pointer promotion (`PUT #2`, `IfMatch` on observed ETag) -> pointer readback verify. If `PUT #1` or `PUT #2` fails, the live pointer remains 100% valid and retry recovers cleanly.
5. **Zero Unchanged CAS Blob Re-Uploads (Hard Guard + Evidence):** `executeCasRenewalWorkflow` throws `POLICY_VIOLATION` if any PUT key targets `cas/blobs/`, asserts `inventoryHashBefore === inventoryHashAfter`, and emits structured `putRequests: { total: 2, manifestPuts: 1, pointerPuts: 1, blobPuts: 0, keys: [...] }`.
6. **Dry-Run Zero-Mutation Guarantee:** `--dry-run` acquires zero local/remote locks and performs zero disk, R2, or GitHub writes.
7. **Three Real Production Ledgers Verified:** Pack `VersionLedger`, CAS `CasManifestLedger`, and Launcher `LauncherUpdateLedger` are verified directly against compiled TypeScript production source.
8. **Legacy `v0.2.0` Zero-Redownload Compatibility:** Verified via real compiled `v0.2.0` `CasClient` syncing from `seq=1` to renewed 90d `seq=2` with **`blobsDownloaded === 0`, `bytesDownloaded === 0`, `httpRequests === 0`**.
9. **Key Custody & Rotation Governance:** Governed by [SIGNING_KEY_ROTATION_PLAN.md](SIGNING_KEY_ROTATION_PLAN.md). Private keys never enter Git, ASAR, or logs.
10. **Fail-Closed Exit Codes:** `0` = all active classes healthy (`NOT_ACTIVE` allowed for inactive optional classes); `2` = renewal window reached (`<= 96h` / `<= 336h`) or expired; `1` = tampered, revoked, pointer mismatch, or HTTP/network error.

---

## 4. Emergency Revocation Limitations for Legacy Launcher `v0.2.0` (Honest Boundary)

Because `v0.2.0` (`66c17321`) is feature-frozen and does NOT fetch a Phase B dynamic freshness/revocation envelope, operators MUST understand both what works immediately today and what remains bounded until Phase B:

| Threat Scenario | What Works Immediately on Legacy `v0.2.0` (Phase A) | Honest Hard Limitation on Legacy `v0.2.0` | Required Mitigation |
|---|---|---|---|
| **Compromised / Bad Modpack or Pack Release (Publisher Key Intact)** | 1. Add `releaseId`/`packVersion`/`contentFingerprint`/`manifestHash` to `docs/ops/metadata-revocations.json` -> blocks ALL automated/manual renewal immediately (including rename/sequence-bump bypass attempts).<br>2. Publish a clean compensating CAS release at `sequence + 1` (or clean Pack at patch `1.0.(x+1)`) -> all online `v0.2.0` Launchers advance cleanly and their local ledgers permanently reject rollback to the bad `sequence`/`version`. | `PRODUCTION_CAS_CONFIG.revokedReleaseIds` is statically compiled into `v0.2.0` `app.asar`. An offline/MITM attacker who captured an already-signed 90-day CAS manifest could still present it to a *brand-new* `v0.2.0` install that has never recorded the higher `sequence`. | Publish compensating `sequence + 1` immediately for online fleet; for a severe bad payload, ship an emergency `v0.2.x` patch adding the bad `releaseId` to `revokedReleaseIds` (or wait for Phase B short-lived signed revocation envelope). |
| **Compromised Ed25519 Publisher Private Key** | 1. Disable GitHub Actions workflow + revoke R2/GitHub tokens immediately.<br>2. Add `keyId` to `docs/ops/metadata-revocations.json` -> halts all renewal scripts immediately. | `productionSource.keys[keyId].revoked` and `PRODUCTION_CAS_CONFIG.trustKeys[keyId].revoked` are statically compiled into `v0.2.0` `app.asar`. Installed `v0.2.0` clients will continue trusting signatures made by the compromised key until `2027-10-16` unless updated. | Mandatory emergency Launcher `v0.2.x` maintenance release flipping `revoked: true` on the compromised `keyId` and pinning a clean offline-generated replacement key (per [SIGNING_KEY_ROTATION_PLAN.md](SIGNING_KEY_ROTATION_PLAN.md)). |
| **Compromised Runtime Policy (`steam-1170.json`)** | Natural worst-case exposure window is strictly capped at **`<= 7 days`** by `v0.2.0`'s hard 7-day validator cap; publishing a clean signed replacement overwrites R2 immediately. | Same static-key pin limitation if the signing key itself is compromised. | Same as above; never relax the 7-day cap on `v0.2.0` endpoints. |
