# Frostveil Launcher — Metadata Lifecycle & Backward-Compatible Renewal Policy (`M0`)

- **Document Version:** 1.0 (`metadata-lifecycle-m0`, Revision 1)
- **Audit Date:** 2026-12-08 (Asia/Bangkok)
- **Audited Launcher Baseline:** `v0.2.0` (`66c17321` live CAS baseline + `6e52485` metadata renewal)
- **Scope:** Covers all 5 signed metadata classes, exact validator constraints in source, Ed25519 signing key roles, replay/anti-rollback ledgers, and the two-phase backward-compatible rollout plan for installed `v0.2.0` Launchers.

---

## 1. Audited Metadata Validator & TTL Matrix (Source-Verified)

| # | Metadata Class | Artifact & Endpoint | Validator Source | Hard TTL Limit in Installed `v0.2.0` | Anti-Rollback / Mutation Ledger | Signing Key Role & Key Expiry | Target Lifetime (`D6`) | `v0.2.0` Compatible Today? |
|---|---|---|---|---|---|---|---|---|
| 1 | **Runtime Policy** | `assets/runtime-1170.json` & R2 `runtime/steam-1170.json` | `src/main/runtime/policy.ts:29` (`authenticateRuntimeCohort`) | **`<= 7 days` HARD CAP** (`expiresAt - createdAt > 7 * 86400000` throws `Invalid/expired runtime policy`) | `createdAt` skew guard (`+5 min`), `expiresAt > now`, SHA-256 sync check | `frostveil-modpack-publisher-20261016` (`2027-10-16T00:00:00Z`) | **365 days** (design target) | **NO (>7d REJECTED by `v0.2.0`)** — MUST keep `<= 7d` on `steam-1170.json` until Phase B! |
| 2 | **Server Pack / ServerProfile** | GitHub `kaktv2016/frostveil-distribution` `pack-v1.0.x` (`frostveil-manifest.json`) | `src/main/modpack/schema.ts:56` (`validateServerProfile`) + `src/main/distribution/policy.ts:21-29` (`authenticateRelease`) | **`<= 7 days` HARD CAP** (`server.expiresAt - server.generatedAt > 7 * 86400000` throws `Invalid snapshot lifetime`) | `VersionLedger` (`trusted-versions.json`): rejects semver downgrade AND same-version hash mutation (`policy.ts:38`) | `frostveil-modpack-publisher-20261016` (`2027-10-16T00:00:00Z`) | **90 days** (design target) | **NO (>7d REJECTED by `v0.2.0`)** — MUST keep `<= 7d` + patch semver bump (`1.0.x -> 1.0.(x+1)`) until Phase B! |
| 3 | **Live Per-File CAS Manifest** | R2 `cas/latest.json` -> `cas/manifests/<releaseId>.manifest.json` | `src/main/cas/manifest.ts:198,445` (`validateCasManifestPayload`, `verifyCasManifest`) | **No hard upper TTL cap** (`expiresAt > createdAt`, `expiresAt > now`, bounded by signing key expiry `2027-10-16`) | `CasManifestLedger`: rejects `sequence` anti-rollback downgrade or same-sequence hash mutation (allows compensating release at higher `sequence`); `revokedReleaseIds` denylist | `frostveil-modpack-publisher-20261016` (`2027-10-16T00:00:00Z`) | **90 days** | **YES (100% compatible with `v0.2.0` today!)** — Increment `sequence`, preserve unchanged blob hashes, **zero blob re-uploads**. |
| 4 | **Pre-Download CAS Manifest** | R2 `cas/latest-predownload.json` | `src/main/cas/manifest.ts:198,445` (`channel: 'predownload'`) | **No hard upper TTL cap** (same CAS validator as above) | `CasManifestLedger` (`channel: 'predownload'`) + `activateAfter` / `eligible` flags | `frostveil-modpack-publisher-20261016` (`2027-10-16T00:00:00Z`) | **30 days** | **YES (100% compatible with `v0.2.0` today!)** |
| 5 | **Launcher Update Metadata** | GitHub `kaktv2016/frostveil-launcher` `frostveil-launcher-update.json` | `src/main/update-integrity.ts:131` (`validateLauncherUpdateManifest`) | **No hard upper TTL cap** (`expiresAt > publishedAt`, bounded by key expiry `2027-10-16`) | `LauncherUpdateLedger` (`ERR_UPDATER_DOWNGRADE`, rejects downgrade & same-version mutation) | `frostveil-launcher-update-20261016` (`2027-10-16T00:00:00Z`) | **90 days** | **YES (100% compatible with `v0.2.0` today!)** |

### Live Expiry Snapshot (Verified 2026-12-08 via `npm run check:metadata`)
- **Local `assets/runtime-1170.json` & R2 `runtime/steam-1170.json`:** `sha256: 29cae177...7afe7d` — expires **`2026-12-14T12:44:55.387Z`** (`142.8h / 5.95d` left).
- **GitHub Pack `pack-v1.0.11`:** expires **`2026-12-14T12:47:02.468Z`** (`142.9h / 5.95d` left).
- **Live R2 CAS `frostveil-modpack-1.0.22` (`seq: 1`, `7,391` files / `6,636` blobs):** expires **`2027-01-06T09:00:57.358Z`** (~29d left).
- **Offline Bundled Fallback Note:** The packaged `SkyrimRPLauncher-0.2.0-x64-local.exe` built at `66c17321` bundles the pre-`6e52485` `assets/runtime-1170.json` (expiring Dec 13) as offline fallback only; online launches fetch R2 `runtime/steam-1170.json` (expiring Dec 14).

---

## 2. Two-Phase Backward-Compatible Rollout Architecture

Because installed `v0.2.0` Launchers (`66c17321`) strictly fail closed if `runtime/steam-1170.json` or `pack-v1.0.x` has a lifetime `> 7 days`, extending those two lifetimes MUST NEVER be pushed directly onto legacy endpoints.

### Phase A — Immediate Zero-Breakage Lifecycle (Compatible with Installed `v0.2.0`)
1. **Runtime Policy (`runtime/steam-1170.json`):** Maintain `<= 7 days` TTL on the `v0.2.0` endpoint and renew automatically every **3–4 days** (at `< 72h` remaining) via hardened `scripts/renew-metadata.mjs --renew --days 7`.
2. **Server Pack (`pack-v1.0.x`):** Maintain `<= 7 days` TTL on `kaktv2016/frostveil-distribution` and renew automatically every **3–4 days** via `scripts/renew-metadata.mjs --renew-pack --days 7` (incrementing patch semver `1.0.x -> 1.0.(x+1)` to satisfy `VersionLedger` with byte-identical payload assets).
3. **CAS Manifest (`cas/latest.json`):** Extend immediately up to **90 days** upon renewal via `scripts/renew-metadata.mjs --renew-cas --days 90` (incrementing `sequence`, preserving all `7,391` file hashes and `6,636` blob hashes with **zero blob re-uploads**).
4. **Pre-download Manifest (`cas/latest-predownload.json`):** Issue with **30 days** TTL when active.
5. **Launcher Update Metadata (`frostveil-launcher-update.json`):** Issue with **90 days** TTL on future Launcher releases.

### Phase B — Long-Lived Content + Short-Lived Freshness/Revocation Separation (Future `v0.2.x` Opt-In)
When the Owner authorizes a future Launcher `v0.2.x` maintenance release (outside `M0`'s frozen `v0.2.0` UI scope):
1. **Separate Concerns Cryptographically (`scripts/lib/freshness-envelope.mjs` contract):**
   - **Content Manifests (Long-Lived):** Runtime Policy (`<= 365d` on versioned path `runtime/steam-1170-v2.json`), Server Pack (`<= 90d`), CAS Manifest (`<= 90d`), Launcher Update (`<= 90d`) pin immutable file/plugin/blob hashes.
   - **Signed Freshness & Revocation Envelope (Short-Lived, `<= 14d`, renewed every 3–4 days):** Small (~1–4 KiB) Ed25519-signed document (`meta/freshness-v1.json`, monotonic `sequence`, `issuedAt`, `expiresAt <= 14d`) listing:
     - `activeReleases` (exact authorized `runtimeSha256`, `casReleaseId` + `casSequence`, `packVersion`, `launcherVersion`)
     - `revokedReleaseIds[]` (immediately blocks compromised packs/CAS releases even before a 90d/365d content manifest expires!)
     - `revokedKeyIds[]` (immediate key kill-switch)
     - `minimumSupportedLauncherVersion`
2. **Dual-Endpoint Transition:** Keep publishing the 7-day `runtime/steam-1170.json` until `minimumSupportedLauncherVersion >= 0.2.x` is enforced, guaranteeing zero outage for existing `v0.2.0` users during upgrade.
3. **Offline Fallback Preservation:** Freshness envelopes support a bounded cached grace window only when cryptographically verified on disk and non-expired; once expired, client fails closed cleanly with an actionable renewal/connectivity message (never silently skipping verification).

---

## 3. Mandatory Automated Renewal Safety Invariants

Every automated renewal run MUST satisfy ALL 8 invariants (implemented in `scripts/lib/metadata-lifecycle.mjs` and verified in `tests/metadata-lifecycle.test.mjs`):

1. **Authorization & Revocation Gate:** Refuse renewal BEFORE signing if `keyId` is unknown/revoked/expired, `releaseId` is in `revokedReleaseIds`, or the source artifact fails current cryptographic verification.
2. **Content Immutability Proof:** Compare sorted `(path, size, sha256)` inventories before and after renewal; abort immediately if any content hash or count drifts.
3. **Zero Unchanged CAS Blob Re-Upload:** `--renew-cas` uploads ONLY the newly signed manifest JSON (`cas/manifests/<releaseId>.manifest.json`) and atomically updates `cas/latest.json` pointer after manifest readback — **zero `cas/blobs/*.zst` writes**.
4. **Anti-Rollback & No Same-Version Mutation:**
   - Pack renewals strictly bump patch semver (`1.0.11 -> 1.0.12`).
   - CAS renewals strictly increment `sequence` (`seq -> seq + 1`) and use a distinct immutable manifest release ID (`<base>-r<seq>` or bumped patch version) so `CasManifestLedger` never sees a same-sequence/same-version hash conflict.
5. **Concurrency Lock:** Acquire an exclusive atomic lockfile (`wx` flag with PID + timestamp + stale-lock check) before mutating local files, R2, or GitHub releases so overlapping scheduled jobs never race.
6. **Key Hygiene:** Private keys are read only from explicit `--key` / protected CI secret env (`FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM`), never committed to Git, never packaged in ASAR, and never printed in stdout/stderr/JSON reports.
7. **Post-Publish Readback Verification:** Every published artifact is fetched back over HTTPS (`Cache-Control: no-cache`), verified by SHA-256 equality, and re-authenticated through the real TypeScript production validator (`authenticateRuntimeCohort` / `authenticateRelease` / `verifyCasManifest`).
8. **Fail-Closed Reporting:** Any missing credential, lock contention, revocation match, hash drift, HTTP error, or readback failure returns a **non-zero exit code** and structured JSON diagnostic.
