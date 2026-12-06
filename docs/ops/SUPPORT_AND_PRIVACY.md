# Frostveil Launcher — Support Export & Privacy Policy

## Data Minimization & No Automatic Upload
- Frostveil Launcher **never** uploads telemetry, logs, system inventories, or crash dumps (`.dmp`) automatically.
- All diagnostic exports (`Copy Diagnostic Summary` and `Export Redacted Support Bundle`) are explicitly user-triggered and bounded to `<= 2 MiB`.

## Mandatory Redaction Rules (`src/shared/errors.ts`, `src/main/diagnostics-export.ts`)
Before writing or copying any diagnostic output, the redaction scrubber removes:
1. Windows & Linux user profile directory names (`C:\Users\<user>`, `/home/<user>`).
2. SteamID64 identifiers (`7656119xxxxxxxxxx`).
3. Bearer tokens, API keys, cookies, authorization headers, and password-like key/value pairs.
4. Non-loopback private IPv4 addresses (`10.x`, `192.168.x`, `172.16-31.x`).

## Excluded Files
Support Bundles strictly exclude:
- Steam credentials, `.vdf` login/config files, and DepotDownloader auth tokens.
- Launcher authentication keys (`auth-key`), private signing keys, and raw `.dmp` crash dumps.
- Player Skyrim save files and unrelated user mod files.

## Discord Rich Presence Privacy (Opt-In, Default OFF)
- Disabled by default (`discordRpc: false`).
- When explicitly enabled by the player, communicates only with the local Discord IPC named pipe and shares coarse text only (`Frostveil Skyrim RP` / `In Skyrim (Local Session)`). Never exposes server IP/port, SteamID, character names, or local file paths.
