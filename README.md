# Local Irrigation Monitor — v2.1

A standalone, zero-dependency local-network monitoring and telemetry stack for an autonomous ESP32 irrigation controller. All watering decisions and safety interlocks run locally on the ESP32; the PC backend and web dashboard are strictly read-only monitoring tools.

## Architecture

- **ESP32 Firmware (`esp32-firmware/`):** Single PlatformIO project supporting both **USB Serial bridge (`[env:usb]`, default)** and **direct Wi-Fi HTTP POST (`[env:wifi]`)** via compile-time flags (`TRANSPORT_USB`).
- **Local Backend (`backend/`):** Zero-dependency Node.js server (`node:http` + `node:sqlite`) with WAL-mode persistence, clean shutdown checkpointing, and a Growing Degree Days (`/api/gdd`) endpoint.
- **Web Dashboard (`iot-webapp/`):** Same-origin responsive UI with native Canvas charts, raw ADC calibration range visibility (0–25% GSM anchors), and stale-telemetry detection.
- **USB Bridge (`irrigation-usb.ps1`):** Portable Windows PowerShell serial-to-HTTP forwarder with automatic COM port checks, 3-attempt HTTP retries, and optional `-ShowSerial` diagnostics.
- **Documentation (`docs/`):** Startup manual PDF, calibration visibility notes, and USB quick-start reference.

## Quick Start (Windows)

### 1. Start the Backend (No Hardware Required)

1. Install **Node.js 22.13+ or 24 LTS**.
2. Open PowerShell in `backend/`:
   ```powershell
   .\setup.cmd
   npm.cmd test
   .\start.cmd
   ```
3. Open `http://localhost:3000`. Optionally send a synthetic reading from another terminal with `npm.cmd run simulate`.

### 2. Flash the ESP32

Disconnect pump power before flashing or bench testing.

- **USB Serial mode (default — no `secrets.h` needed):**
  ```powershell
  .\irrigation-usb.ps1 -Mode BuildUsb
  ```
- **Wi-Fi HTTP mode:**
  1. Copy `esp32-firmware/include/secrets.h.example` to `esp32-firmware/include/secrets.h` and fill in your 2.4 GHz Wi-Fi credentials, PC URL (`http://YOUR_PC_IP:3000`), and `DEVICE_API_KEY` from `backend/.env`.
  2. Flash with:
     ```powershell
     .\irrigation-usb.ps1 -Mode BuildWifi
     ```

### 3. Run the USB Telemetry Bridge

With `backend\start.cmd` running, open a second PowerShell window in the repository root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\irrigation-usb.ps1 -Mode Bridge -Port COM6
```

Add `-ShowSerial` to display raw `[SOIL]` sensor logs alongside state/fault messages.

## API Contract

| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/ingest` | Authenticated telemetry ingest (`x-device-key` header) |
| `GET` | `/api/data/latest` | Latest reading and 3-minute freshness indicator |
| `GET` | `/api/history?limit=120` | Chronological last N readings (max 1000) |
| `GET` | `/api/gdd?start=YYYY-MM-DD&base=10&upper=30` | Daily and accumulated Growing Degree Days |
| `GET` | `/api/health` | Server health check |
| `ANY` | `/api/pump`, `/api/pump/command` | Returns `403` (remote actuation disabled by design) |

## Safety Notes

- **Local interlocks on ESP32:** Immediate soil ADC rail check (`<= 50` or `>= 4045`), ultrasonic stale/missing-echo pump inhibition, and a 3-strike insufficient moisture-drop fault lockout (`MIN_ADC_DROP = 25`, `MAX_STRIKES = 3`) in `State::SOAK`.
- **Calibration bounds:** Experimental anchors are `2369 = 0%`, `1695.24 = 12.5%`, and `1530 = 25%` GSM. Readings outside these anchors are clamped and flagged on both serial output and the dashboard.
- **Secrets & data:** `backend/.env`, `esp32-firmware/include/secrets.h`, `backend/data/*.db*`, and build caches are excluded via `.gitignore`.
