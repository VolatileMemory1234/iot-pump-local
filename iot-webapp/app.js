'use strict';
const el = id => document.getElementById(id);
let history = [];
let lastChartKey = '';
const format = (v, places = 1) => Number.isFinite(v) ? v.toFixed(places) : '—';

function status(text, cls) {
  const e = el('connection');
  e.textContent = text;
  e.className = 'status ' + cls;
}

function warning(text) {
  el('warning').hidden = !text;
  el('warning').textContent = text || '';
}

function display({ online, reading: r }) {
  if (!r) {
    status('Waiting for ESP32', 'down');
    warning('No readings received yet.');
    return;
  }
  status(online ? 'ESP32 online' : 'ESP32 stale', online ? 'live' : 'down');
  el('sync').textContent = 'Last received: ' + new Date(r.received_at).toLocaleString();
  el('soil').textContent = format(r.soil_pct);
  el('temp').textContent = format(r.temperature);
  el('humidity').textContent = format(r.humidity);
  el('tank').textContent = r.tank_valid ? format(r.fill_pct) : '—';
  el('tank-status').textContent = !r.tank_valid
    ? 'Water level unavailable'
    : r.tank_empty
      ? 'Low water / pump inhibited'
      : 'Water available';
  el('pump').textContent = r.pump_state ? 'ON' : 'OFF';
  el('controller').textContent = 'Controller: ' + r.state + (online ? '' : ' (last reported)');

  const adc = r.soil_adc;
  const valid = Number.isFinite(adc) && Number.isFinite(r.soil_pct) && adc > 50 && adc < 4045;
  if (el('raw-adc')) el('raw-adc').textContent = format(adc, 0);
  if (el('calibration-status')) {
    el('calibration-status').textContent = !valid
      ? 'No valid calibrated moisture reading.'
      : adc < 1530
        ? 'Beyond wet calibration endpoint (ADC 1530): GSM capped at 25%. Exact moisture unknown.'
        : adc > 2369
          ? 'Beyond dry calibration endpoint (ADC 2369): GSM capped at 0%. Exact moisture unknown.'
          : 'Within experimental calibration range (ADC 1530–2369).';
  }
  el('soil-label').textContent = !valid
    ? 'Unknown'
    : adc < 1530
      ? 'Above wet calibration'
      : adc > 2369
        ? 'Below dry calibration'
        : r.soil_pct < 12
          ? 'Below start threshold'
          : r.soil_pct >= 22
            ? 'At / above stop'
            : 'Hysteresis band';

  el('marker').hidden = r.soil_pct === null;
  if (r.soil_pct !== null) el('marker').style.left = `${r.soil_pct / 25 * 100}%`;

  const issues = [];
  if (!online) issues.push('Telemetry stale: values below are historical, not live.');
  if (r.esp_fault) issues.push('ESP32 fault lockout. Inspect locally before reset.');
  if (!r.tank_valid) issues.push('Ultrasonic measurement unavailable.');
  else if (r.tank_empty) issues.push('Reservoir low.');
  warning(issues.join(' '));
}

function chart(id, key, color, bounds) {
  const c = el(id);
  if (!c) return;
  const rect = c.getBoundingClientRect(), ratio = devicePixelRatio || 1;
  c.width = Math.round(rect.width * ratio);
  c.height = Math.round(rect.height * ratio);
  const ctx = c.getContext('2d');
  ctx.scale(ratio, ratio);
  const w = rect.width, h = rect.height, L = 38, R = 12, T = 12, B = 24;
  const style = getComputedStyle(document.documentElement);
  const ink = style.getPropertyValue('--muted'), line = style.getPropertyValue('--line');
  const good = history.filter(r => Number.isFinite(r[key]));
  ctx.font = '11px system-ui';
  ctx.fillStyle = ink;
  if (!good.length) {
    ctx.fillText('No measurements yet', L, 25);
    return;
  }
  const values = good.map(r => r[key]);
  let [min, max] = bounds || [Math.min(...values) - 1, Math.max(...values) + 1];
  if (max <= min) max = min + 1;
  const first = Date.parse(history[0].received_at), last = Date.parse(history.at(-1).received_at);
  const x = t => last === first ? (L + w - R) / 2 : L + (t - first) / (last - first) * (w - L - R);
  const y = v => T + (max - v) / (max - min) * (h - T - B);

  for (let i = 0; i <= 4; i++) {
    const v = min + (max - min) * i / 4, yy = y(v);
    ctx.strokeStyle = line;
    ctx.beginPath();
    ctx.moveTo(L, yy);
    ctx.lineTo(w - R, yy);
    ctx.stroke();
    ctx.fillText(v.toFixed(0), 3, yy + 4);
  }

  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  let previous = null;
  for (const r of history) {
    const t = Date.parse(r.received_at), v = r[key];
    if (!Number.isFinite(v)) { previous = null; continue; }
    if (previous === null || t - previous > 180000) ctx.moveTo(x(t), y(v));
    else ctx.lineTo(x(t), y(v));
    previous = t;
  }
  ctx.stroke();

  for (const r of good) {
    ctx.beginPath();
    ctx.arc(x(Date.parse(r.received_at)), y(r[key]), 2.1, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = ink;
  const label = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  ctx.fillText(label(first), L, h - 4);
  ctx.textAlign = 'right';
  if (last !== first) ctx.fillText(label(last), w - R, h - 4);
}

function draw() {
  chart('soil-chart', 'soil_pct', '#3989d9', [0, 25]);
  chart('adc-chart', 'soil_adc', '#9467bd', [0, 4095]);
  chart('temp-chart', 'temperature', '#d88a39');
  chart('humidity-chart', 'humidity', '#219f91', [0, 100]);
}

async function refresh() {
  try {
    const [a, b] = await Promise.all([
      fetch('/api/data/latest', { cache: 'no-store' }),
      fetch('/api/history?limit=120', { cache: 'no-store' })
    ]);
    if (!a.ok || !b.ok) throw Error('API failed');
    const latestPayload = await a.json();
    display(latestPayload);
    history = (await b.json()).readings;
    const chartKey = `${history.length}:${history.at(-1)?.id ?? 0}`;
    if (chartKey !== lastChartKey) {
      lastChartKey = chartKey;
      draw();
    }
  } catch {
    status('Server unreachable', 'down');
    warning('Server unavailable. Displayed values, if any, are historical.');
  } finally {
    setTimeout(refresh, 5000);
  }
}

window.addEventListener('resize', draw);
refresh();
