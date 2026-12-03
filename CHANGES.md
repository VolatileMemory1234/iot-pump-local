# Changelog

## v2.1 — Unified & Hardened Release

- **Firmware safety restored (`esp32-firmware/src/main.cpp`):**
  - Restored the 3-strike anti-flooding check (`beforePulse - adc < MIN_ADC_DROP`) inside `State::SOAK` with latched `FAULT` lockout.
  - Restored immediate soil ADC rail fault detection (`<= 50` or `>= 4045`) at the top of `control()`.
  - Restored `calibrationRange()` serial diagnostic labels while keeping `TANK_HEIGHT = 19.5f` and 5-second reporting.
- **Clean transport switching (`platformio.ini`, `main.cpp`):**
  - Replaced in-place PowerShell regex rewriting and `.wifi-backup` files with PlatformIO `[env:usb]` (default) and `[env:wifi]` targets (`-DTRANSPORT_USB=1|0`).
  - Kept `printNetworkDiagnostics()` scoped cleanly to the Wi-Fi build.
- **Backend durability (`backend/server.js`):**
  - Preserved `/api/gdd` Growing Degree Days analytics and `received_at` indexing.
  - Added zero-dependency `.env` fallback loading when running `node server.js` directly.
  - Added `PRAGMA wal_checkpoint(TRUNCATE)` and `server.closeAllConnections()` on `SIGINT`/`SIGTERM` for clean SQLite shutdowns.
- **USB Bridge hardening (`irrigation-usb.ps1`):**
  - Replaced hardcoded `D:\` paths with `$PSScriptRoot`.
  - Added available COM port validation, PowerShell 5.1 `InnerException` timeout handling, 3-attempt HTTP retries, and `-ShowSerial` filtering.
- **Repository hygiene:**
  - Consolidated documentation into `docs/`, removed `.pio/`, `.vscode/`, live secrets, databases, and `cloudflared.exe.exe`, and hardened `.gitignore`.

## v2.0 — Local LAN Replacement

- Replaced Express/PostgreSQL/Twilio/GitHub Pages with zero-dependency Node.js (`node:http` + `node:sqlite`) and native Canvas charts.
- Added soil calibration visibility (raw ADC card, calibration range status, and ADC history chart) and `/api/gdd`.
- Enforced monitoring-only API (`403` on `/api/pump*`) with autonomous local ESP32 control.
