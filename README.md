# Frostveil Launcher

Windows Electron/React/TypeScript launcher, version **0.2.0** (Development Candidate; provisional target under milestone `launcher-v2-aaa-player-experience`, not a public release).

## Current capabilities (v0.2.0 Development Candidate)

- **Smart Game Lifecycle (`FL-001`, `FL-002`, `FL-011`):** Lightweight persistent Windows `SkyrimSE.exe` process monitor (`onGameState`), disabled Play while running, Return to Game focus, confirmed managed-only graceful `WM_CLOSE` (zero force-kill), and evidence-based Crash Suspected recovery card.
- **Thai-First i18n, Errors & Settings (`FL-003`, `FL-004`, `FL-013`, `FL-019`):** Thai default with English toggle, structured `FV-*` error model stripping raw Electron IPC prefixes, contextual error cards & toasts, versioned atomic `settings.json` migrating cleanly from `v0.1.35`, and WCAG-aligned keyboard/focus/reduced-motion accessibility.
- **Security, Onboarding & Retail Cleanup (`FL-005`–`FL-008`, `FL-014`, `FL-015`, `FL-020`, `FL-029`):** Hardened `GraphicsPackService` (Ed25519 manifest support, per-volume `fs.statfs` preflight, strict HTTP `200`/`206`/`416`/`5xx` + ETag/prefix resume, `%SystemRoot%\System32\tar.exe` + `AbortSignal`, archive safety checks, `app.getPath('documents')`), offline fallback to valid signed bundled `runtime-1170.json`, crisp SVG `<SteamQrSvg>` modal, multi-library onboarding, retail removal of Steam version Restore (preserving all internal rollback/backups/recovery), and Development-Build-only gating for Developer Panels & dev mutation IPCs.
- **Unified Downloads, Per-File CAS & Pre-Download (`FL-016`, `FL-018`, `FL-023`, `FL-028`):** Token-bucket bandwidth cap, Pause/Resume with prefix verification, Per-File CAS (`blobs/<sha256>.zst`, signed manifests, rights-cleared publisher CLI `scripts/cas-publish.mjs`, HMAC Tier-2 warm cache, legacy ZIP fallback, safe GC), and isolated Pre-Download staging.
- **Desktop, Realm, Support & Pre-Public Readiness (`FL-009`, `FL-010`, `FL-012`, `FL-017`, `FL-021`, `FL-022`, `FL-024`–`FL-027`, `FL-030`):** System Tray with Minimize-on-Play & Restore-on-Exit, Resource Saver, clamped window bounds, opt-in notifications/Start-with-Windows/Discord RPC, 5-state Realm Status + read-only reverse-proxy templates, redacted Support Bundle export (`<= 2 MiB`), bounded Community Feed, and operational runbooks under `docs/ops/`.

## Development and verification

Node **24.11.1** was used. Dependencies are pinned in `package-lock.json`.

```powershell
npm ci
npm run typecheck
npm test
npm run build
npm run smoke
npm run package:nsis
node scripts/verify-artifacts.mjs
node scripts/verify-l3-artifacts.mjs
node scripts/verify-l4a-artifacts.mjs
node scripts/verify-l4b-artifacts.mjs
node scripts/verify-l4c-artifacts.mjs
```

The full suite builds/executes disposable Windows NSIS installers and launches an
isolated installed Electron application to test its update/restart. It also exercises
inert Skyrim-shaped fixtures and interrupted own-child recovery. It does not launch
Skyrim or change the real game/server. Do not package concurrently with the full
suite because the NSIS regression rebuilds `dist/`.

`npm start` opens the development application. Smoke uses generated fixtures and
blocks real game launch. To smoke the unpacked build:

```powershell
$env:LAUNCHER_SMOKE_EXE=(Resolve-Path 'release/win-unpacked/Skyrim RP Launcher.exe').Path
npm run smoke
Remove-Item Env:LAUNCHER_SMOKE_EXE
```

Builds use `--publish never`; CI repository permissions are read-only. Production
publication is an explicit reviewed operation. Candidate/signing scripts are offline
engineering tools; placeholder IDs must never become final release bindings.

## Runtime and storage

Local baseline: Skyrim Steam **1.6.1170.0**, SKSE release **2.2.6** (file version
**0.2.2.6**). `assets/local-baseline.json` deliberately contains no machine-specific
client hashes. An existing reviewed profile at
`%LOCALAPPDATA%/SkyrimRPLauncher/compatibility-profile.json` supplies the client
baseline; absent evidence blocks Play. A production pack manifest does not silently
replace this L1 profile. First-player baseline provisioning still needs review.

App ID `dev.skyrimrp.launcher`, product/executable `Skyrim RP Launcher` and existing
`%LOCALAPPDATA%/SkyrimRPLauncher` storage are preserved. Integration backups are not
full game/save backups. Private profiles/keys, downloaded bytes, ownership data,
journals and game assets are excluded from published source/packages.

## Acceptance limits

The owner previously verified Play opens Skyrim and connects to the local server.
Production pack installation and in-game acceptance remain pending. File integrity,
offline snapshot match and actual live compatibility are separate findings. Active
Creation Club light-plugin compatibility remains **UNVERIFIED**; activation is preserved.

Installed Launcher **0.1.4** needs one manual bootstrap to 0.1.6. The first release
does not prove a public 0.1.6 → 0.1.7 update; that requires a separately approved
later release. The installer lacks Authenticode; first installation may require
manual Windows confirmation. Subsequent update trust uses Ed25519 signatures and
exact installer bytes.

Earlier context: [L1](L1.md), [L2](L2.md), [L3](L3.md), [L4-A](L4A_REPORT.md),
[L4-B](L4B_REPORT.md), [L4-C](L4C_REPORT.md).
