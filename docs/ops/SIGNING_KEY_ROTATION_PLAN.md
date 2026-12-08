# Frostveil Signing Key Rotation & Compromise Response Plan (`M0`)

- **Document Version:** 1.0 (`metadata-lifecycle-m0`, Revision 2)
- **Date:** 2026-12-08 (Asia/Bangkok)
- **Strict Non-Disclosure Rule:** **NEVER** read, print, export, commit, bundle into ASAR, or move any Production Private Key without explicit Scoped Owner Approval.

---

## 1. Current Production Key Inventory (Public Metadata Only)

| Role | Key ID | Algorithm | Pinned Source Locations | Expiry (UTC) | Separation of Duties |
|---|---|---|---|---|---|
| **Modpack / Runtime / CAS Publisher** | `frostveil-modpack-publisher-20261016` | Ed25519 | `src/main/distribution/policy.ts`, `src/main/cas/distribution-config.ts` | `2027-10-16T00:00:00.000Z` | Signs Runtime Policy, Server Pack, and Per-File CAS Manifests ONLY (cannot sign Launcher `.exe` updates) |
| **Launcher Update Publisher** | `frostveil-launcher-update-20261016` | Ed25519 | `src/main/update-integrity.ts` (`productionLauncherUpdateSource`) | `2027-10-16T00:00:00.000Z` | Signs `frostveil-launcher-update.json` for `.exe` self-updates ONLY (cannot sign modpack/CAS manifests) |

### Key Custody Boundaries
- Production private keys remain solely on the Owner's protected offline/local custody until the Owner grants explicit Scoped Approval to provision `FROSTVEIL_PUBLISHER_PRIVATE_KEY_PEM` into the Protected GitHub Environment (`metadata-renewal`).
- The Launcher Update private key (`frostveil-launcher-update-20261016`) is **NEVER** stored in the recurring `metadata-renewal` GitHub Environment — it is used only during authorized Launcher binary releases.
- No private key may ever appear in Git, CI logs, build artifacts, `release/*.exe`, `app.asar`, or diagnostics JSON.

---

## 2. Planned Routine Key Rotation (Target: >= 90 Days Before Expiry, i.e., July 2027)

Zero-downtime rotation requires a **Dual-Key Overlap Window** so installed Launchers never fail closed while transitioning:

1. **Offline Generation (Owner Hardware Only):**
   - Generate a fresh Ed25519 keypair offline (`frostveil-modpack-publisher-YYYYMMDD` or `frostveil-launcher-update-YYYYMMDD`, expiry +12 to +18 months).
   - Store the private key exclusively in Owner's encrypted local vault; extract ONLY the SPKI public key PEM and SHA-256 fingerprint.
2. **Stage 1 — Add Next Public Key Pin (Dual-Trust Launcher Maintenance Release):**
   - Add the new public key entry alongside the existing active key in `productionSource.keys` / `PRODUCTION_CAS_CONFIG.trustKeys` (or `productionLauncherUpdateSource.keys`).
   - Ship the signed maintenance Launcher release and monitor adoption until active players run the dual-trust build (or raise `minimumLauncherVersion` once ready).
3. **Stage 2 — Cut Over Active Signing Key:**
   - Re-sign Runtime Policy, Server Pack (with patch semver bump), and CAS Manifest (with `sequence + 1` and `0` blob re-uploads) using the new `keyId` and update the protected `metadata-renewal` secret under Scoped Owner Approval.
   - Verify all 5 classes pass `npm run check:metadata` and verify old + new Launchers against the cutover window.
4. **Stage 3 — Retire Old Key:**
   - Mark the retired `keyId` as `revoked: true` in Launcher trust pins and add it to `docs/ops/metadata-revocations.json` (`revokedKeyIds`) once the overlap window closes and the old key is no longer signing.
   - Destroy redundant copies of the retired private key; retain audit record of rotation date and public key fingerprint.

---

## 3. Emergency Compromise Rotation (Suspected Key or Secret Leak)

If a signing key, GitHub Environment secret, or R2 credential is suspected compromised:

1. **Immediate Containment (Within Minutes):**
   - **Disable** the `metadata-renewal` GitHub Actions workflow immediately and **revoke** compromised GitHub PATs / R2 API tokens in GitHub & Cloudflare dashboards.
   - Add the compromised `keyId` AND any suspect `releaseId`, `packVersion`, `contentFingerprint`, and `manifestHash` into `docs/ops/metadata-revocations.json` so automated renewal fails closed immediately and cannot re-sign or rename compromised payloads.
   - Audit Cloudflare R2 object versions/access logs and GitHub `frostveil-distribution` / `frostveil-launcher` release audit logs for unauthorized publishes.
2. **Emergency Key Replacement:**
   - Generate a clean replacement Ed25519 keypair offline on trusted Owner hardware.
   - Publish an emergency Launcher patch setting `revoked: true` on the compromised `keyId` and pinning the clean replacement public key (and in Phase B, immediately push a signed Freshness Envelope revoking the compromised `keyId` + affected releases).
   - Re-verify all 7,391 CAS file/blob hashes against the trusted offline build inventory before re-signing clean manifests at a higher `sequence` / patch version.
3. **Post-Incident Verification:**
   - Confirm `npm run check:metadata` reports `OK` across all active classes, zero unexpected `cas/blobs/` writes occurred, and the old key is rejected fail-closed by automated tests and live validators.
   - **Legacy Launcher `v0.2.0` Static-Pin Boundary:** Because `v0.2.0` (`66c17321`) embeds public key pins statically inside `app.asar` (no dynamic Phase B revocation envelope yet), updating `docs/ops/metadata-revocations.json` halts all renewal tooling immediately, **but** installed `v0.2.0` clients will only reject signatures from a compromised private key once an emergency Launcher `v0.2.x` patch setting `revoked: true` is shipped (or for Runtime/Pack, within the hard `<= 7d` expiry cap once clean replacements are published). See [METADATA_LIFECYCLE_POLICY.md](METADATA_LIFECYCLE_POLICY.md#4-emergency-revocation-limitations-for-legacy-launcher-v020-honest-boundary).
