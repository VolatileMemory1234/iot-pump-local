'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { timingSafeEqual } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const assets = path.resolve(__dirname, '../iot-webapp');
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']]
]);
const staleMs = 180_000;
const states = new Set(['IDLE', 'RAMP', 'PUMP', 'SOAK', 'LOW_WATER', 'FAULT']);

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

function authorized(value, key) {
  if (typeof value !== 'string') return false;
  const a = Buffer.from(value), b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function validate(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  const ranges = {
    soil_adc: [0, 4095],
    soil_pct: [0, 25],
    temperature: [-40, 125],
    humidity: [0, 100],
    fill_pct: [0, 100]
  };
  for (const [name, [min, max]] of Object.entries(ranges)) {
    const v = d[name];
    if (v !== null && (!Number.isFinite(v) || v < min || v > max)) return false;
  }
  for (const name of ['tank_empty', 'tank_valid', 'pump_state', 'esp_fault']) {
    if (typeof d[name] !== 'boolean') return false;
  }
  if (!states.has(d.state)) return false;
  if (!Number.isSafeInteger(d.seq) || d.seq < 0 || typeof d.boot_id !== 'string' || !/^[a-f0-9]{8,32}$/.test(d.boot_id)) {
    return false;
  }
  if (!d.tank_valid && d.fill_pct !== null) return false;
  if (d.soil_adc === null && d.soil_pct !== null) return false;
  if (d.soil_adc !== null && (d.soil_adc <= 50 || d.soil_adc >= 4045) && d.soil_pct !== null) return false;
  return true;
}

function createServer({ dbPath, key, clock = Date.now }) {
  if (typeof key !== 'string' || key.length < 24) {
    throw Error('DEVICE_API_KEY must be at least 24 characters');
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS readings (
      id INTEGER PRIMARY KEY, boot_id TEXT NOT NULL, seq INTEGER NOT NULL,
      soil_adc REAL, soil_pct REAL, temperature REAL, humidity REAL, fill_pct REAL,
      tank_empty INTEGER NOT NULL, tank_valid INTEGER NOT NULL, pump_state INTEGER NOT NULL,
      esp_fault INTEGER NOT NULL, state TEXT NOT NULL, received_at TEXT NOT NULL,
      UNIQUE(boot_id,seq));
    CREATE INDEX IF NOT EXISTS idx_readings_received_at ON readings(received_at);`);

  const insert = db.prepare(
    `INSERT INTO readings (boot_id,seq,soil_adc,soil_pct,temperature,humidity,fill_pct,tank_empty,tank_valid,pump_state,esp_fault,state,received_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(boot_id,seq) DO NOTHING`
  );
  const latest = db.prepare('SELECT * FROM readings ORDER BY id DESC LIMIT 1');
  const history = db.prepare('SELECT * FROM readings ORDER BY id DESC LIMIT ?');

  const gddToday = db.prepare(`
    SELECT
      date(?, 'localtime') AS day,
      ROUND(MAX(temperature), 2) AS t_max,
      ROUND(MIN(temperature), 2) AS t_min,
      COUNT(*) AS samples
    FROM readings
    WHERE received_at >= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-2 days')
      AND temperature IS NOT NULL
      AND temperature > -39 AND temperature < 80
      AND date(received_at, 'localtime') = date(?, 'localtime')
  `);

  const gddHistory = db.prepare(`
    WITH daily_raw AS (
      SELECT
        date(received_at, 'localtime') AS day,
        MAX(temperature) AS t_max,
        MIN(temperature) AS t_min,
        COUNT(*) AS samples
      FROM readings
      WHERE received_at >= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-1 day')
        AND temperature IS NOT NULL
        AND temperature > -39 AND temperature < 80
        AND date(received_at, 'localtime') >= ?
        AND date(received_at, 'localtime') < date(?, 'localtime')
      GROUP BY date(received_at, 'localtime')
    ),
    daily_gdd AS (
      SELECT
        day,
        ROUND(t_max, 2) AS t_max,
        ROUND(t_min, 2) AS t_min,
        samples,
        MAX(
          0.0,
          (MIN(MAX(t_max, ?), ?) + MIN(MAX(t_min, ?), ?)) / 2.0 - ?
        ) AS gdd
      FROM daily_raw
    )
    SELECT
      day,
      t_max,
      t_min,
      samples,
      ROUND(gdd, 2) AS daily_gdd,
      ROUND(SUM(gdd) OVER (ORDER BY day), 2) AS accumulated_gdd
    FROM daily_gdd
    ORDER BY day ASC
  `);

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  function normalize(r) {
    if (!r) return null;
    return {
      ...r,
      tank_empty: !!r.tank_empty,
      tank_valid: !!r.tank_valid,
      pump_state: !!r.pump_state,
      esp_fault: !!r.esp_fault
    };
  }

  function getLatest() {
    const reading = normalize(latest.get());
    const online = !!reading && clock() - Date.parse(reading.received_at) < staleMs;
    return { online, reading, stale_after_ms: staleMs, control_mode: 'AUTO / monitoring only' };
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'"
    );
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && staticFiles.has(url.pathname)) {
        const [filename, type] = staticFiles.get(url.pathname);
        res.writeHead(200, { 'Content-Type': type });
        res.end(fs.readFileSync(path.join(assets, filename)));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/data/latest') return json(res, 200, getLatest());
      if (req.method === 'GET' && url.pathname === '/api/history') {
        const requested = Number(url.searchParams.get('limit') ?? 120);
        const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 1000) : 120;
        return json(res, 200, { readings: history.all(limit).reverse().map(normalize) });
      }
      if (req.method === 'GET' && url.pathname === '/api/gdd') {
        const start = url.searchParams.get('start') || localDate(clock() - 30 * 86_400_000);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
          return json(res, 400, { error: 'Invalid start date; use YYYY-MM-DD' });
        }
        const rawBase = url.searchParams.get('base');
        const rawUpper = url.searchParams.get('upper');
        const base = rawBase === null || rawBase === '' ? 10 : Number(rawBase);
        const upper = rawUpper === null || rawUpper === '' ? 30 : Number(rawUpper);
        if (!Number.isFinite(base) || !Number.isFinite(upper) || base >= upper) {
          return json(res, 400, { error: 'Invalid base/upper temperature thresholds' });
        }
        const nowIso = new Date(clock()).toISOString();
        const today = gddToday.get(nowIso, nowIso, nowIso);
        const days = gddHistory.all(start, start, nowIso, base, upper, base, upper, base);
        const accumulated_gdd = days.length ? days[days.length - 1].accumulated_gdd : 0;
        return json(res, 200, { start, base_c: base, upper_c: upper, today, days, accumulated_gdd });
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return json(res, 200, { ok: true, mode: 'monitoring-only' });
      }
      if (url.pathname === '/api/pump' || url.pathname === '/api/pump/command') {
        return json(res, 403, { error: 'Remote actuation disabled; ESP32 controls irrigation locally' });
      }
      if (req.method === 'POST' && url.pathname === '/api/ingest') {
        if (!authorized(req.headers['x-device-key'], key)) {
          req.resume();
          return json(res, 401, { error: 'Invalid device key' });
        }
        if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          req.resume();
          return json(res, 415, { error: 'Expected JSON' });
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 8192) {
            json(res, 413, { error: 'Payload too large' });
            return;
          }
          chunks.push(chunk);
        }
        let d;
        try {
          d = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return json(res, 400, { error: 'Malformed JSON' });
        }
        if (!validate(d)) {
          return json(res, 400, { error: 'Invalid telemetry fields; check firmware API contract' });
        }
        const timestamp = new Date(clock()).toISOString();
        const result = insert.run(
          d.boot_id, d.seq, d.soil_adc, d.soil_pct, d.temperature, d.humidity, d.fill_pct,
          +d.tank_empty, +d.tank_valid, +d.pump_state, +d.esp_fault, d.state, timestamp
        );
        if (result.changes) {
          console.log(`[${timestamp}] ${d.state} | GSM ${d.soil_pct ?? 'unknown'} | Pump ${d.pump_state ? 'ON' : 'OFF'}`);
        }
        return json(res, 200, { ok: true, duplicate: !result.changes, desired_pump: false, locked: false, lock_reason: null });
      }
      return json(res, 404, { error: 'Not found' });
    } catch (e) {
      console.error(e.message);
      if (!res.headersSent) json(res, 500, { error: 'Server error' });
      else res.end();
    }
  });

  server.requestTimeout = 10_000;
  server.on('close', () => {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    db.close();
  });
  return server;
}

if (require.main === module) {
  loadDotEnv(path.join(__dirname, '.env'));
  const port = Number(process.env.PORT || 3000);
  const dbPath = path.resolve(__dirname, process.env.DB_PATH || 'data/irrigation.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const server = createServer({ dbPath, key: process.env.DEVICE_API_KEY });
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`Irrigation monitor: http://localhost:${port}\nDatabase: ${dbPath}\nMonitoring only; keep on trusted LAN.`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => process.exit(0));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer, validate };
