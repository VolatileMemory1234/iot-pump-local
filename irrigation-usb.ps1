param(
    [ValidateSet('Bridge','BuildUsb','BuildWifi')][string]$Mode = 'Bridge',
    [string]$Project = $PSScriptRoot,
    [string]$Port = 'COM6',
    [switch]$ShowSerial
)
$ErrorActionPreference = 'Stop'

if ($Mode -eq 'BuildUsb' -or $Mode -eq 'BuildWifi') {
    $envName = if ($Mode -eq 'BuildUsb') { 'usb' } else { 'wifi' }
    $firmwareDir = Join-Path $Project 'esp32-firmware'
    Push-Location $firmwareDir
    try {
        pio run -e $envName -t upload
    } finally {
        Pop-Location
    }
    exit 0
}

$envPath = Join-Path $Project 'backend\.env'
if (!(Test-Path -LiteralPath $envPath)) {
    throw "Missing $envPath. Run backend\setup.cmd first."
}

$settings = @{}
foreach ($line in Get-Content -LiteralPath $envPath) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$') {
        $settings[$matches[1]] = $matches[2].Trim('"').Trim("'")
    }
}

$key = $settings['DEVICE_API_KEY']
if ([string]::IsNullOrWhiteSpace($key)) { throw 'Missing DEVICE_API_KEY in backend/.env.' }

$httpPort = if ($settings['PORT']) { [int]$settings['PORT'] } else { 3000 }
$hostAddress = if ($settings['HOST'] -and $settings['HOST'] -ne '0.0.0.0') { $settings['HOST'] } else { '127.0.0.1' }
$base = 'http://{0}:{1}' -f $hostAddress, $httpPort

try {
    $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 5
    if (!$health.ok) { throw 'Health endpoint returned ok=false.' }
} catch {
    throw "Backend not reachable at $base. Start backend\start.cmd first. $($_.Exception.Message)"
}

$availablePorts = [System.IO.Ports.SerialPort]::GetPortNames()
if ($availablePorts -notcontains $Port) {
    $listed = if ($availablePorts.Count) { $availablePorts -join ', ' } else { 'none detected' }
    throw "Serial port $Port not found. Available ports: $listed"
}

$serial = [System.IO.Ports.SerialPort]::new($Port, 115200, [System.IO.Ports.Parity]::None, 8, [System.IO.Ports.StopBits]::One)
$serial.Handshake = [System.IO.Ports.Handshake]::None
$serial.DtrEnable = $false
$serial.RtsEnable = $false
$serial.ReadTimeout = 1000
$serial.NewLine = "`n"
$serial.Encoding = [System.Text.Encoding]::ASCII
$headers = @{ 'x-device-key' = $key }
$marker = '[TELEMETRY] '

try {
    try {
        $serial.Open()
    } catch {
        throw "Cannot open $Port. Close Arduino IDE / Serial Monitor and other USB bridges, then reconnect the ESP32. $($_.Exception.Message)"
    }

    Write-Host "USB bridge running: $Port | 115200 baud | 8N1 -> $base/api/ingest" -ForegroundColor Cyan
    Write-Host 'Press EN/RST on ESP32 once if needed (keep pump power disconnected for testing). Ctrl+C stops the bridge.'
    while ($true) {
        try {
            $line = $serial.ReadLine().Trim()
        } catch {
            if (($_.Exception -is [System.TimeoutException]) -or ($_.Exception.InnerException -is [System.TimeoutException])) {
                continue
            }
            throw
        }
        if (!$line) { continue }

        $index = $line.IndexOf($marker, [System.StringComparison]::Ordinal)
        if ($index -lt 0) {
            if ($line.StartsWith('[USB]') -or $line.StartsWith('[STATE]') -or $line.StartsWith('[FAULT]') -or $line.StartsWith('Local irrigation controller') -or $ShowSerial) {
                Write-Host $line
            }
            continue
        }

        $body = $line.Substring($index + $marker.Length).Trim()
        try {
            $packet = ConvertFrom-Json -InputObject $body -ErrorAction Stop
        } catch {
            Write-Warning 'Malformed telemetry skipped; waiting for the next complete packet.'
            continue
        }

        for ($attempt = 1; $attempt -le 3; $attempt++) {
            try {
                $result = Invoke-RestMethod -Uri "$base/api/ingest" -Method Post -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 5
                if ($result.ok) {
                    $gsm = if ($null -eq $packet.soil_pct) { 'unknown' } else { $packet.soil_pct }
                    Write-Host "[USB -> HTTP 200] seq $($packet.seq) | GSM $gsm | state $($packet.state)" -ForegroundColor Green
                    break
                }
                Write-Warning 'Server returned an unexpected acknowledgement.'
            } catch {
                Write-Warning "Telemetry forwarding failed (attempt $attempt/3): $($_.Exception.Message)"
                if ($attempt -lt 3) { Start-Sleep -Seconds 1 }
            }
        }
    }
} finally {
    if ($serial.IsOpen) { $serial.Close() }
    $serial.Dispose()
}
