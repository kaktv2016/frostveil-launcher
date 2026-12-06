# Frostveil Launcher — External Infrastructure Readiness & Production Activation Runbook

**Status:** `PRODUCTION_INFRA_PENDING` · `PUBLIC_RELEASE_READY = BLOCKED / PENDING_OWNER`

This runbook documents the exact owner-authorized steps required to activate external production infrastructure. **No production keys, R2 uploads, GitHub releases, certificates, or server changes were performed automatically during local development.**

---

## 1. Urgent Signed Metadata Renewal Workflow (Expiring Dec 12–13, 2026 UTC)

Verified read-only via `npm run check:metadata` (`2026-12-07T01:31+07:00`):
- **`pack-v1.0.10`** (`kaktv2016/frostveil-distribution` latest release): expires **`2026-12-12T20:23:15.425Z`**
- **`assets/runtime-1170.json` & R2 `runtime/steam-1170.json`** (`sha256: 51a3802e...`, 7,394 managed files): expires **`2026-12-13T09:07:13.029Z`**

### Required Permissions & Secrets (Owner-Only)
1. Offline/protected Ed25519 publisher private key (`modpack-publisher-private.pem`, never committed to Git).
2. Cloudflare R2 write credentials (`scripts/upload-to-r2.mjs` or R2 S3 env credentials) for bucket key `runtime/steam-1170.json`.
3. GitHub release write access to `kaktv2016/frostveil-distribution` for renewing `pack-v1.0.10` (or publishing next signed pack tag).

### Authorized Renewal Commands
```powershell
cd skyrim-rp-launcher
# 1. Read-only expiry audit
npm run check:metadata
# 2. Cryptographic dry-run (verifies Ed25519 signature without modifying disk or R2)
node scripts/renew-metadata.mjs --renew --dry-run --days 7
# 3. Authorized runtime renewal + R2 sync + readback verification
node scripts/renew-metadata.mjs --renew --days 7
# 4. Re-verify synchronization after pack & runtime renewal
npm run check:metadata
```
> Never extend expiry by weakening `authenticateRuntimeCohort` or `authenticateRelease` validation.

---

## 2. CAS Publisher Dry-Run, Rights-Clearance Review & Staging Instructions

### Rights-Clearance Review Gate (Mandatory Before Every CAS Publish)
`src/main/cas/manifest.ts` (`assertCasRightsClearance`) automatically rejects forbidden Steam/Bethesda/Creation/executable assets. Before publishing any production CAS release, the Release Owner must verify:
- Zero Steam masters (`Skyrim.esm`, `Update.esm`, `Dawnguard.esm`, `HearthFires.esm`, `Dragonborn.esm`).
- Zero Skyrim/SKSE executables or runtime DLLs (`SkyrimSE.exe`, `skse64_loader.exe`, `skse64_*.dll`).
- Zero Bethesda Creation Club (`cc*.esl`/`cc*.esm`/`cc*.bsa`) content.
- Zero third-party mods lacking documented redistribution clearance (e.g. SkyUI remains `external-only`).

### Dry-Run & Isolated Staging Verification (Disposable Test Key Only)
```powershell
cd skyrim-rp-launcher
# Dry-run inventory & rights-clearance check (writes nothing)
node scripts/cas-publish.mjs --source <rights-cleared-dir> --output <staging-out> --release-id rel-1.0.0 --version 1.0.0 --channel stable --sequence 1 --dry-run

# Publish to isolated local staging directory with disposable test key
node scripts/cas-publish.mjs --source <rights-cleared-dir> --output <staging-out> --release-id rel-1.0.0 --version 1.0.0 --channel stable --sequence 1 --key-id staging-test-key --private-key <disposable-test-key.pem>
```

---

## 3. Cloudflare R2 Upload Plan & Signed Manifest Migration

### Existing R2 Bucket Layout (Reuse Existing Bucket — Do Not Create Paid Resources Without Authorization)
1. **Upload immutable blobs first (content-addressed, `Cache-Control: public, max-age=31536000, immutable`):**
   - `cas/blobs/<sha256>.zst`
2. **Verify every blob exists via `HEAD` / readback before publishing any manifest.**
3. **Upload signed immutable manifest (`Cache-Control: public, max-age=300`):**
   - `cas/manifests/<releaseId>.manifest.json`
4. **Atomically promote channel pointer (`Cache-Control: no-cache`):**
   - Stable channel: `cas/latest.json`
   - Future pre-download channel: `cas/latest-predownload.json`

### Signed Graphics Manifest Migration (`requireSignedManifest: true`)
1. Sign existing `frostveil-graphics-manifest.json` with the production Ed25519 publisher key into a `SignedGraphicsManifestEnvelope` (`{keyId, payloadBase64, signatureBase64}`) with explicit `sequence`, `generatedAt`, and `expiresAt`.
2. Upload to existing R2 path `frostveil-graphics-manifest.json` with `Cache-Control: no-cache` and verify readback.
3. Flip `requireSignedManifest: true` in `src/main/index.ts` and re-run `node scripts/release-preflight.mjs`.

### Public Trust Key Pinning for Production CAS (`src/main/cas/distribution-config.ts`)
1. Pin ONLY the production Ed25519 **public** key PEM under `PRODUCTION_CAS_CONFIG.trustKeys` with explicit `expiresAt`.
2. Set `PRODUCTION_CAS_CONFIG.baseUrl` to the verified HTTPS R2 origin (`https://<bucket-public-origin>/cas/`).
3. Keep `allowTestKeys: false` and `allowLoopbackHttp: false` permanently in `PRODUCTION_CAS_CONFIG`.
4. Flip `PRODUCTION_CAS_CONFIG.enabled = true` only after staging soak verification passes.

---

## 4. Community News Feed (`FROSTVEIL_NEWS_FEED_URL`)

- Schema: [frostveil-news.schema.json](frostveil-news.schema.json)
- Validated sample: [frostveil-news.sample.json](frostveil-news.sample.json)
- Hosting: Upload validated JSON (`<= 32 KiB`, zero HTML, HTTPS-only URLs) to R2 `news/frostveil-news.json` with `Cache-Control: no-cache` and configure `FROSTVEIL_NEWS_FEED_URL` in the production build environment.

---

## 5. Discord Rich Presence (`FROSTVEIL_DISCORD_APP_ID`)

- Register an official Frostveil Discord Application in the Discord Developer Portal.
- Upload the official `frostveil_crest` Rich Presence art asset.
- Supply the numeric Application ID via build/runtime environment variable `FROSTVEIL_DISCORD_APP_ID`.
- Client remains strictly opt-in (`discordRpc: false` default) and transmits coarse status only (never IPs, ports, SteamIDs, or local paths).

---

## 6. Public HTTPS Status Reverse Proxy

- Keep `uiListenHost: "127.0.0.1"` on SkyMP port `3000` (never expose port `3000` directly to the internet).
- Deploy one of the audited least-privilege templates from `skymp/docs/ops/status-proxy/`:
  - `nginx-status-only.conf` or `caddy-status-only.Caddyfile`
- Verify after deployment:
  - `GET https://<status-domain>/api/status` -> `200 OK` (cached & rate-limited)
  - `POST https://<status-domain>/rpc/...`, `/metrics`, `/data/...` -> `403 Forbidden`
- Update `defaultServerEndpoint` in `src/main/server-status.ts` to the verified HTTPS endpoint in the release commit.

---

## 7. Windows Code Signing & Public Readiness Gate

1. Provision an EV Code Signing or Azure Trusted Signing certificate (HSM/key-vault protected).
2. Pin exact publisher subject in `trustedPublisherNames` (`src/main/update-bootstrap.ts`).
3. Lock public pack policy (`mandatoryPackPolicy = true` in `src/main/modpack/service.ts`).
4. Run the fail-closed public readiness gate:
   ```powershell
   node scripts/release-preflight.mjs --require-public-ready --artifact release/SkyrimRPLauncher-<ver>-x64.exe
   ```
   This command **exits non-zero** until EVERY public-release check passes.
5. Complete fresh Windows 11 SmartScreen, upgrade, Play, Tray, and clean uninstall acceptance before tagging a public release.
