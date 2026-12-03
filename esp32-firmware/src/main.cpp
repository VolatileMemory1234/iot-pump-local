#include <Arduino.h>
#include <ArduinoJson.h>
#include <SHT1x-ESP.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>

// Set TRANSPORT_USB to 1 for USB Serial bridge (default), or 0 for direct Wi-Fi HTTP POST.
// Controlled automatically via PlatformIO environments: [env:usb] and [env:wifi].
#ifndef TRANSPORT_USB
#define TRANSPORT_USB 1
#endif

#if !TRANSPORT_USB
#include <HTTPClient.h>
#include <WiFi.h>
#include "secrets.h"
#endif

// Local automatic irrigation controller. The backend only monitors it.

// ============================================================================
// Configuration & Calibration Constants
// ============================================================================

// Hardware pins
constexpr uint8_t SOIL      = 34;
constexpr uint8_t PWM       = 4;
constexpr uint8_t TRIG      = 33;
constexpr uint8_t ECHO      = 18;
constexpr uint8_t SHT_DATA  = 21;
constexpr uint8_t SHT_CLOCK = 22;

// Soil moisture & water volume lookup tables (do not modify without supervised calibration)
constexpr float ADC_POINTS[] = {2369.0f, 1695.24f, 1530.0f};
constexpr float GSM_POINTS[] = {0.0f, 12.5f, 25.0f};
constexpr float WATER_ADC[]  = {2549.0f, 1810.0f, 1357.0f, 1291.5f, 1239.5f, 1195.0f};
constexpr float WATER_ML[]   = {0, 50, 100, 150, 200, 250};

// Irrigation thresholds
constexpr float START_GSM    = 12.0f;
constexpr float STOP_GSM     = 22.0f;
constexpr float WET_FLOOR    = 1357.0f;
constexpr float MIN_ADC_DROP = 25.0f;

// Tank geometry & ultrasonic filter
constexpr float TANK_HEIGHT = 19.5f;
constexpr float BLIND_ZONE  = 3.0f;
constexpr float ALPHA       = 0.2f;

// Timings (ms) & fault limits
constexpr uint32_t RAMP_MS       = 300;
constexpr uint32_t SOAK_MS       = 20000;
constexpr uint32_t SOIL_MS       = 5000;
constexpr uint32_t SHT_MS        = 5000;
constexpr uint32_t TANK_MS       = 200;
constexpr uint32_t TANK_STALE_MS = 1200;
constexpr uint32_t REPORT_MS     = 5000;
constexpr uint8_t  MAX_MISSES    = 5;
constexpr uint8_t  MAX_STRIKES   = 3;

// ============================================================================
// Types & Shared State
// ============================================================================

enum class State : uint8_t {
    IDLE,
    RAMP,
    PUMP,
    SOAK,
    LOW_WATER,
    FAULT
};

// Thread-safe snapshots. Only the main loop controls sensors and PWM.
struct Snapshot {
    uint32_t seq;
    float adc;
    float gsm;
    float temp;
    float rh;
    float fill;
    bool tankEmpty;
    bool tankValid;
    bool pumpOn;
    bool fault;
    State state;
};

SHT1x sht(SHT_DATA, SHT_CLOCK, SHT1x::Voltage::DC_3_3v);

State    state        = State::IDLE;
uint32_t entered      = 0;
uint32_t lastTank     = 0;
uint32_t lastSht      = 0;
uint32_t lastSoil     = 0;
uint32_t lastGoodTank = 0;
uint32_t lastReport   = 0;
uint32_t pulseMs      = 0;

float adc              = NAN;
float gsm              = NAN;
float temp             = NAN;
float rh               = NAN;
float fill             = NAN;
float filteredDistance = NAN;
float beforePulse      = NAN;

bool    tankValid = false;
bool    tankEmpty = true;
bool    pumpOn    = false;
uint8_t misses    = 0;
uint8_t strikes   = 0;

QueueHandle_t mailbox  = nullptr;
uint32_t      sequence = 0;

// ============================================================================
// Math & Formatting Helpers
// ============================================================================

const char* stateName(State s) {
    switch (s) {
        case State::IDLE:      return "IDLE";
        case State::RAMP:      return "RAMP";
        case State::PUMP:      return "PUMP";
        case State::SOAK:      return "SOAK";
        case State::LOW_WATER: return "LOW_WATER";
        default:               return "FAULT";
    }
}

bool adcFault(float v) {
    return !isfinite(v) || v <= 50.0f || v >= 4045.0f;
}

const char* calibrationRange(float v) {
    if (adcFault(v))       return "INVALID_ADC";
    if (v < ADC_POINTS[2]) return "ABOVE_WET_CALIBRATION";
    if (v > ADC_POINTS[0]) return "BELOW_DRY_CALIBRATION";
    return "WITHIN_CALIBRATION";
}

float interpolate(float v, const float* x, const float* y, size_t n) {
    if (v >= x[0]) return y[0];
    for (size_t i = 1; i < n; i++) {
        if (v >= x[i]) {
            return y[i - 1] + (x[i - 1] - v) / (x[i - 1] - x[i]) * (y[i] - y[i - 1]);
        }
    }
    return y[n - 1];
}

uint32_t pulseFor(float v) {
    if (v > 1810.0f) return 2500;
    if (v > 1357.0f) return 1200;
    return 500;
}

void numberOrNull(JsonDocument& d, const char* key, float value) {
    if (isfinite(value)) {
        d[key] = value;
    } else {
        d[key] = nullptr;
    }
}

void buildPayload(const char* bootId, const Snapshot& data, String& out) {
    JsonDocument doc;
    doc["boot_id"]    = bootId;
    doc["seq"]        = data.seq;
    numberOrNull(doc, "soil_adc",    data.adc);
    numberOrNull(doc, "soil_pct",    data.gsm);
    numberOrNull(doc, "temperature", data.temp);
    numberOrNull(doc, "humidity",    data.rh);
    numberOrNull(doc, "fill_pct",    data.tankValid ? data.fill : NAN);
    doc["tank_empty"] = data.tankEmpty;
    doc["tank_valid"] = data.tankValid;
    doc["pump_state"] = data.pumpOn;
    doc["esp_fault"]  = data.fault;
    doc["state"]      = stateName(data.state);
    serializeJson(doc, out);
}

// ============================================================================
// Actuator & State Transitions
// ============================================================================

void off() {
    analogWrite(PWM, 0);
    pumpOn = false;
}

void transition(State next) {
    state   = next;
    entered = millis();
    Serial.printf("[STATE] %s\n", stateName(state));
}

void fault(const char* why) {
    off();
    Serial.printf("[FAULT] %s\n", why);
    transition(State::FAULT);
}

void startPulse() {
    beforePulse = adc;
    pulseMs     = pulseFor(adc);
    transition(State::RAMP);
}

// ============================================================================
// Sensor Polling
// ============================================================================

float medianADC() {
    uint16_t a[21];
    for (auto& v : a) {
        v = analogRead(SOIL);
        delay(5);
    }
    for (int i = 1; i < 21; i++) {
        uint16_t v = a[i];
        int j = i - 1;
        while (j >= 0 && a[j] > v) {
            a[j + 1] = a[j];
            j--;
        }
        a[j + 1] = v;
    }
    return a[10];
}

void readSoil() {
    adc = medianADC();
    gsm = adcFault(adc) ? NAN : interpolate(adc, ADC_POINTS, GSM_POINTS, 3);
    Serial.printf(
        "[SOIL] ADC %.1f | GSM %.2f | Linear %.2f | Water estimate %.1f mL | Range %s\n",
        adc,
        gsm,
        constrain(-0.02655f * adc + 62.01f, 0.0f, 100.0f),
        interpolate(adc, WATER_ADC, WATER_ML, 6),
        calibrationRange(adc)
    );
}

void pollTank(uint32_t now) {
    if (tankValid && (now - lastGoodTank > TANK_STALE_MS)) {
        tankValid        = false;
        tankEmpty        = true;
        fill             = NAN;
        filteredDistance = NAN;
    }

    if (state == State::RAMP || (now - lastTank < TANK_MS)) {
        return;
    }
    lastTank = now;

    digitalWrite(TRIG, LOW);
    delayMicroseconds(2);
    digitalWrite(TRIG, HIGH);
    delayMicroseconds(10);
    digitalWrite(TRIG, LOW);

    unsigned long us = pulseIn(ECHO, HIGH, 10000);
    if (!us) {
        if (misses < MAX_MISSES) ++misses;
        if (misses >= MAX_MISSES) {
            tankValid        = false;
            tankEmpty        = true;
            fill             = NAN;
            filteredDistance = NAN;
        }
        return;
    }

    misses       = 0;
    lastGoodTank = millis();
    tankValid    = true;

    float distance = us / 58.2f;
    filteredDistance = isfinite(filteredDistance)
        ? filteredDistance + ALPHA * (distance - filteredDistance)
        : distance;

    fill = constrain(
        (TANK_HEIGHT - max(BLIND_ZONE, filteredDistance)) / TANK_HEIGHT * 100.0f,
        0.0f,
        100.0f
    );

    if (distance >= TANK_HEIGHT || fill <= 0.0f) {
        tankEmpty = true;
    } else if (fill >= 5.0f && distance <= TANK_HEIGHT * 0.95f) {
        tankEmpty = false;
    }
}

void pollEnvironment(uint32_t now) {
    if (state == State::RAMP || state == State::PUMP || (now - lastSht < SHT_MS)) {
        return;
    }
    lastSht = now;

    temp = sht.readTemperatureC();
    rh   = sht.readHumidity();

    if (!isfinite(temp) || temp < -40.0f || temp > 125.0f) temp = NAN;
    if (!isfinite(rh)   || rh   <   0.0f || rh   > 100.0f) rh   = NAN;
}

// ============================================================================
// Telemetry Task (USB Serial or Wi-Fi HTTP)
// ============================================================================

#if !TRANSPORT_USB
void printNetworkDiagnostics(const String& url) {
    Serial.print("[WiFi] SSID: ");     Serial.println(WiFi.SSID());
    Serial.print("[WiFi] ESP32 IP: "); Serial.println(WiFi.localIP());
    Serial.print("[WiFi] Gateway: ");  Serial.println(WiFi.gatewayIP());
    Serial.print("[WiFi] Subnet: ");   Serial.println(WiFi.subnetMask());
    Serial.printf("[WiFi] RSSI: %ld dBm\n", (long)WiFi.RSSI());
    Serial.print("[HTTP] Target: ");   Serial.println(url);

    String base = BACKEND_BASE_URL;
    if (!base.startsWith("http://")) {
        Serial.println("[TCP] Invalid backend URL: expected http://host:port");
        return;
    }

    String authority = base.substring(7);
    int slash = authority.indexOf('/');
    if (slash >= 0) authority = authority.substring(0, slash);

    int colon   = authority.lastIndexOf(':');
    String host = (colon >= 0) ? authority.substring(0, colon) : authority;
    long port   = (colon >= 0) ? authority.substring(colon + 1).toInt() : 80;

    if (host.length() == 0 || port < 1 || port > 65535) {
        Serial.println("[TCP] Invalid host or port");
        return;
    }

    WiFiClient probe;
    bool ok = probe.connect(host.c_str(), (uint16_t)port, 1500);
    Serial.printf("[TCP] %s:%ld -> %s\n", host.c_str(), port, ok ? "SUCCESS" : "FAILED");
    probe.stop();

    if (ok) {
        WiFiClient client;
        HTTPClient health;
        health.setConnectTimeout(1500);
        health.setTimeout(1500);
        if (health.begin(client, base + "/api/health")) {
            int code = health.GET();
            Serial.printf("[HEALTH] HTTP %d\n", code);
            if (code > 0) Serial.println(health.getString());
            else Serial.println(HTTPClient::errorToString(code));
            health.end();
        }
    }
}
#endif

void telemetryTask(void*) {
    char boot[17];
    snprintf(boot, sizeof(boot), "%08lx%08lx", (unsigned long)esp_random(), (unsigned long)esp_random());

#if TRANSPORT_USB
    Serial.println("[USB] Telemetry ready");
    for (;;) {
        Snapshot data;
        if (xQueueReceive(mailbox, &data, portMAX_DELAY) != pdTRUE) continue;
        String body;
        buildPayload(boot, data, body);
        Serial.printf("[TELEMETRY] %s\n", body.c_str());
    }
#else
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    Snapshot pending{};
    bool have = false;
    uint32_t lastTry = 0;
    uint32_t lastReconnect = millis();
    uint32_t lastDiag = 0;

    for (;;) {
        Snapshot incoming;
        if (xQueueReceive(mailbox, &incoming, pdMS_TO_TICKS(250)) == pdTRUE) {
            pending = incoming;
            have = true;
        }
        uint32_t now = millis();
        if (WiFi.status() != WL_CONNECTED) {
            if (now - lastReconnect >= 10000) {
                lastReconnect = now;
                WiFi.reconnect();
            }
            continue;
        }
        if (!have || now - lastTry < 1000) continue;
        lastTry = now;

        String body;
        buildPayload(boot, pending, body);
        String url = String(BACKEND_BASE_URL) + "/api/ingest";
        WiFiClient client;
        HTTPClient http;
        if (http.begin(client, url)) {
            http.addHeader("Content-Type", "application/json");
            http.addHeader("x-device-key", DEVICE_API_KEY);
            http.setConnectTimeout(1500);
            http.setTimeout(1500);
            int code = http.POST(body);
            http.end();
            Serial.printf("[NETWORK] HTTP %d, seq %lu\n", code, (unsigned long)pending.seq);
            if (code == 200) {
                have = false;
            } else if (code <= 0 && (now - lastDiag >= 30000)) {
                lastDiag = now;
                printNetworkDiagnostics(url);
            }
        }
    }
#endif
}

void publish(uint32_t now) {
    static bool  first    = true;
    static bool  oldPump  = false;
    static bool  oldEmpty = true;
    static bool  oldValid = false;
    static State oldState = State::IDLE;

    if (!mailbox) return;

    bool unchanged =
        !first &&
        (now - lastReport < REPORT_MS) &&
        (oldPump  == pumpOn) &&
        (oldEmpty == tankEmpty) &&
        (oldValid == tankValid) &&
        (oldState == state);

    if (unchanged) return;

    Snapshot s {
        ++sequence,
        adc,
        gsm,
        temp,
        rh,
        fill,
        tankEmpty,
        tankValid,
        pumpOn,
        state == State::FAULT,
        state
    };
    xQueueOverwrite(mailbox, &s);

    first      = false;
    lastReport = now;
    oldPump    = pumpOn;
    oldEmpty   = tankEmpty;
    oldValid   = tankValid;
    oldState   = state;
}

// ============================================================================
// Irrigation State Machine
// ============================================================================

void control() {
    uint32_t now = millis();
    pollTank(now);

    // Immediate rail guard prevents pumping on a disconnected/shorted soil probe
    float instantADC = analogRead(SOIL);
    if (state != State::FAULT && adcFault(instantADC)) {
        adc = instantADC;
        gsm = NAN;
        fault("Soil sensor ADC rail");
        return;
    }

    // 1. FAULT lockout: keep pump off until local hardware inspection & reset
    if (state == State::FAULT) {
        off();
        pollEnvironment(millis());
        if (now - lastSoil >= SOIL_MS) {
            lastSoil = now;
            readSoil();
        }
        return;
    }

    // 2. LOW_WATER interlock: inhibit pump until ultrasonic reading recovers
    if (!tankValid || tankEmpty) {
        off();
        if (state != State::LOW_WATER) {
            transition(State::LOW_WATER);
        }
        pollEnvironment(millis());
        if (now - lastSoil >= SOIL_MS) {
            lastSoil = now;
            readSoil();
            if (adcFault(adc)) {
                fault("Invalid median ADC");
            }
        }
        return;
    }

    if (state == State::LOW_WATER) {
        strikes = 0;
        transition(State::IDLE);
        return;
    }

    // 3. Normal automatic watering cycle
    pollEnvironment(millis());
    now = millis();
    uint32_t elapsed = now - entered;

    switch (state) {
        case State::IDLE:
            if (now - lastSoil < SOIL_MS) break;
            lastSoil = now;
            readSoil();

            if (adcFault(adc)) {
                fault("Invalid median ADC");
                break;
            }
            if (gsm < START_GSM && adc > WET_FLOOR) {
                startPulse();
            }
            break;

        case State::RAMP:
            pumpOn = true;
            if (elapsed < RAMP_MS) {
                analogWrite(PWM, (uint8_t)(elapsed * 255 / RAMP_MS));
            } else {
                analogWrite(PWM, 255);
                transition(State::PUMP);
            }
            break;

        case State::PUMP:
            if (elapsed >= pulseMs) {
                off();
                transition(State::SOAK);
            }
            break;

        case State::SOAK:
            if (elapsed < SOAK_MS) break;
            readSoil();

            if (adcFault(adc)) {
                fault("Invalid post-soak ADC");
                break;
            }
            if (beforePulse - adc < MIN_ADC_DROP) {
                if (++strikes >= MAX_STRIKES) {
                    fault("Repeated insufficient moisture response");
                    break;
                }
            } else {
                strikes = 0;
            }

            if (gsm >= STOP_GSM || adc <= WET_FLOOR) {
                strikes = 0;
                transition(State::IDLE);
            } else {
                startPulse();
            }
            break;

        default:
            off();
            break;
    }
}

// ============================================================================
// Arduino Entry Points
// ============================================================================

void setup() {
    Serial.begin(115200);

    pinMode(PWM, OUTPUT);
    off();

    pinMode(TRIG, OUTPUT);
    digitalWrite(TRIG, LOW);
    pinMode(ECHO, INPUT);

    analogReadResolution(12);
    entered = millis();

    mailbox = xQueueCreate(1, sizeof(Snapshot));
    if (!mailbox) {
        Serial.println("[TELEMETRY] Failed to create queue");
    } else if (xTaskCreate(telemetryTask, "Telemetry", 8192, nullptr, 1, nullptr) != pdPASS) {
        vQueueDelete(mailbox);
        mailbox = nullptr;
        Serial.println("[TELEMETRY] Failed to create task");
    }

    Serial.println("Local irrigation controller ready");
}

void loop() {
    control();
    publish(millis());
    delay(1);
}
