# Frostveil CAS Publisher, Migration & Rollback Runbook

## 1. Rights-Clearance Rule (Mandatory)
Per-File CAS (`blobs/<sha256>.zst`) MUST distribute **ONLY** Frostveil-owned or expressly redistributable assets.
- `scripts/cas-publish.mjs` and `src/main/cas/publisher.ts` enforce a hard denylist rejecting Steam/Bethesda core files (`SkyrimSE.exe`, `Skyrim.esm`, `Update.esm`, `Dawnguard.esm`, `HearthFires.esm`, `Dragonborn.esm`, `Skyrim - *.bsa`, `bink2w64.dll`, `steam_api64.dll`, etc.), symlinks, path traversal, and case-insensitive path collisions.
- Steam ownership and `1.6.1170.0` verification via DepotDownloader remain intact.

## 2. Deterministic Local Publish Flow (Test / Staging)
```powershell
node scripts/cas-publish.mjs --source <reviewed-staging-dir> --out <local-cas-out> --release-id cas-1.0.0 --version 1.0.0 --sequence 1 --key-id test-cas-1 --private-key <test-ed25519-key.pem> --dry-run
node scripts/cas-publish.mjs --source <reviewed-staging-dir> --out <local-cas-out> --release-id cas-1.0.0 --version 1.0.0 --sequence 1 --key-id test-cas-1 --private-key <test-ed25519-key.pem>
```
1. Inventory hashes uncompressed canonical bytes (`SHA-256`) and deduplicates identical content across paths/releases.
2. Compresses each unique blob with Zstandard (`blobs/<sha256>.zst`), recording both uncompressed `sha256`/`size` and `transportSha256`/`transportSize`.
3. Verifies every referenced blob exists and decompresses cleanly before signing the canonical manifest (`Ed25519`) and writing the atomic pointer (`latest.json`).
4. Never mutate an existing immutable blob object on R2; upload all new blobs first, verify readback, and only then update the signed pointer.

## 3. Legacy ZIP Compatibility & Exclusive Writer Ownership
- Existing `v0.1.35` ZIP clients continue reading legacy manifests until migration cutover is explicitly approved.
- Exclusive path ownership prevents concurrent overwrites across `RuntimePreparation`, `GraphicsPackService`, `graphics-source-repair`, `client-repair`, and `CasClient`.
- Signed legacy fallback is permitted ONLY for compatibility or availability — **NEVER** when CAS manifest signature, expiry, anti-rollback, or payload hash verification fails.

## 4. Rollback & Remote GC Policy
- **Compensating-Release Rollback:** To roll back a bad CAS release without weakening anti-rollback ledgers, publish a new signed manifest with a **higher monotonic `sequence`** pointing back to the prior known-good blob SHA-256 hashes.
- **Local Client GC (`gcCasCache`):** Always run dry-run first. Protects blobs referenced by active release, staged/in-flight operations, pre-download staging, and rollback manifests. Never touches original-file backups.
- **Remote R2 GC (Design Only — Do Not Run in Production Without Approval):** Retain blobs referenced by the latest N releases + active pre-download + rollback window (>= 14 days) before pruning unreferenced blobs.
