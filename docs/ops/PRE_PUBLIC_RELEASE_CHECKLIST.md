# Frostveil Launcher — Pre-Public Release Gate Checklist

**Current Status:** `PUBLIC_RELEASE_READY = BLOCKED / PENDING_OWNER`

This checklist separates local Development Candidate readiness (`v0.2.0` dev candidate) from actual public release activation. Fixture tests and self-signed builds NEVER satisfy public release gates.

## Mandatory External Prerequisites Before Public Launch

| # | Gate | Owner / Prerequisite | Current Status |
|---|---|---|---|
| 1 | **Windows Code Signing Certificate** | Provision EV Code Signing or Azure Trusted Signing certificate with protected HSM/key-vault signing (never commit private keys). | `PENDING_OWNER` |
| 2 | **Trusted Publisher Pinning** | Populate `trustedPublisherNames` in `src/main/update-bootstrap.ts` with exact verified certificate subject and re-run `scripts/release-preflight.mjs`. | `PENDING_OWNER` |
| 3 | **Mandatory Pack Policy Gate** | Flip `mandatoryPackPolicy` in `src/main/modpack/service.ts` once public server pack feed & manifest renewal cadence are locked. | `PENDING_OWNER` |
| 4 | **Public Status Reverse Proxy** | Deploy `skymp/docs/ops/status-proxy/nginx-status-only.conf` or `caddy-status-only.Caddyfile` over HTTPS; verify `GET /api/status` returns `200` and `POST /rpc/*`, `/metrics`, `/data/*` return `403`. Keep `uiListenHost = 127.0.0.1`. | `PENDING_OWNER` |
| 5 | **Production R2 Signed Manifests & CAS** | Upload rights-cleared CAS blobs, sign `frostveil-graphics-manifest.json`, `runtime/steam-1170.json`, and `frostveil-news.json` with protected production Ed25519 keys, and verify atomic pointer promotion. | `PENDING_OWNER` |
| 6 | **Discord Application ID (Optional)** | Register Frostveil Discord Application ID + `frostveil_crest` asset if live Discord Rich Presence is desired. | `PENDING_OWNER` (optional) |
| 7 | **Fresh-Machine Acceptance & SmartScreen** | Test signed NSIS install, upgrade from `v0.1.35`, Play, Tray, uninstall, and SmartScreen behavior on a clean Windows 11 machine. | `PENDING_OWNER` |
| 8 | **Rollback & Incident Monitoring** | Confirm archived prior known-good NSIS installer SHA-256, signed compensating-release rollback drill, and automated metadata expiry monitoring (`npm run check:metadata`). | `PENDING_OWNER` |
