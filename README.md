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

## Remote Hosting & Sharing (Cloudflare Tunnel)

Expose `http://127.0.0.1:3000` over HTTPS without router port forwarding or revealing your home IP address. Start `backend\start.cmd` (Terminal 1) and `irrigation-usb.ps1` (Terminal 2) before opening a tunnel in a third PowerShell window.

### Install `cloudflared` (One-Time Setup)

`cloudflared.exe` is excluded from Git via `.gitignore`. Set it up using either method:

- **System-wide via `winget`:**
  ```powershell
  winget install -e --id Cloudflare.cloudflared
  ```
  Open a new PowerShell window and verify with `cloudflared --version`.
- **Standalone binary in repository root:** Download `cloudflared-windows-amd64.exe` from the official Cloudflare Tunnel downloads page, rename it to `cloudflared.exe`, and place it in `iot-pump-local/` next to `irrigation-usb.ps1`.

### Option A: Quick Tunnel (`trycloudflare.com` — No Domain Required)

Generates a temporary HTTPS URL that changes on every restart.

- **Public mode (anyone with the link can view):**
  ```powershell
  .\cloudflared.exe tunnel --url [http://127.0.0.1:3000](http://127.0.0.1:3000)
  ```
- **Authenticated mode (Email One-Time PIN — requires `cloudflared` 2026.9.3+):**
  Visitors enter their email and a one-time PIN sent to their inbox; neither you nor your visitors need a Cloudflare account.
  - Single viewer:
    ```powershell
    .\cloudflared.exe tunnel --url [http://127.0.0.1:3000](http://127.0.0.1:3000) --allowed-mail "friend@gmail.com"
    ```
  - Multiple viewers (comma-separated or repeated flag):
    ```powershell
    .\cloudflared.exe tunnel --url [http://127.0.0.1:3000](http://127.0.0.1:3000) --allowed-mail "alice@gmail.com,bob@gmail.com"
    ```
  - Entire domain:
    ```powershell
    .\cloudflared.exe tunnel --url [http://127.0.0.1:3000](http://127.0.0.1:3000) --allowed-mail "*@yourdomain.com"
    ```

> **Rate limit note:** Frequent Quick Tunnel restarts or exceeding 200 in-flight requests can return `HTTP 429`. Keep Terminals 1 and 2 running, wait 15–30 minutes, or switch to Option B below.

### Option B: Named Tunnel + Custom Domain (Permanent URL)

Provides a permanent custom URL (e.g., `https://irrigation.yourdomain.com`) without Quick Tunnel rate limits.

1. **Add your domain to Cloudflare:** Sign up at [dash.cloudflare.com](https://dash.cloudflare.com), click **Add a domain** (Free plan), and update your registrar's nameservers to the two Cloudflare nameservers shown.
2. **Create and connect the tunnel:**
   - Open [one.dash.cloudflare.com](https://one.dash.cloudflare.com) → **Networks → Tunnels** → **Create a tunnel** → **Cloudflared**.
   - Name it `esp32-irrigation`, save it, select **Windows**, and copy the tunnel token.
   - Run on demand in Terminal 3:
     ```powershell
     .\cloudflared.exe tunnel run --token <PASTE_YOUR_TUNNEL_TOKEN>
     ```
   - Or install as an automatic Windows service (starts on boot):
     ```powershell
     .\cloudflared.exe service install <PASTE_YOUR_TUNNEL_TOKEN>
     ```
3. **Route the public hostname (public by default):**
   - Under **Public Hostnames**, set **Subdomain** to `irrigation`, **Domain** to `yourdomain.com`, **Service Type** to `HTTP`, and **URL** to `127.0.0.1:3000`, then click **Save hostname**.
   - Stop here for public access, or continue to Step 4 to require login authentication.
4. **Add authentication with Cloudflare Access (optional):**
   - Go to **Zero Trust → Integrations → Identity providers → Add new identity provider**, enable **One-time PIN**, and save (Google or GitHub OAuth can also be added here).
   - Go to **Zero Trust → Access Controls → Applications → Add an application → Self-hosted**, set **Application name** to `ESP32 Irrigation Monitor`, and set **Public Hostname** to `irrigation.yourdomain.com`.
   - Under **Access policies**, add an **Allow** policy matching approved **Emails** or **Emails ending in** (`@yourdomain.com`), ensure **One-time PIN** is enabled under **Identity providers**, and save.

### Verify & Shut Down

- **Verify:** Open your tunnel URL on a phone over mobile data (not local Wi-Fi) to confirm live updates (and confirm the email PIN gate works when authentication is enabled).
- **Shutdown order:** Stop running windows in reverse order with `Ctrl+C`: **Cloudflare Tunnel → USB Bridge (`irrigation-usb.ps1`) → Backend (`backend\start.cmd`)**.
