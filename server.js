// F1 dashboard backend: one merged data model fed by three free sources.
//   Live    -> F1 live timing SignalR (timing, tyres, race control, weather…)
//   Replay  -> F1 static archive (everything, incl. full car telemetry + positions)
//   Context -> Jolpica (standings, calendar, last race results)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { F1State } from './lib/state.js';
import { LiveClient } from './lib/live.js';
import { ReplayEngine, listYear } from './lib/replay.js';
import { standings } from './lib/jolpica.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');

const state = new F1State();
let mode = 'idle';
let status = { source: 'idle', connected: false, message: 'Pick Live or a Replay session' };
const setStatus = (s) => { status = { ...status, ...s }; };

const live = new LiveClient(state, { token: process.env.F1_LIVE_TOKEN, onStatus: setStatus });
const replay = new ReplayEngine(state, { onStatus: setStatus });

function stopAll() { live.stop(); replay.stop(); state.reset(); }

// ---------- SSE: push a fresh view ~4x per second ----------
const clients = new Set();
let lastPayload = '';
setInterval(() => {
  if (!clients.size) return;
  const payload = JSON.stringify({
    mode, status, replay: mode === 'replay' ? replay.info() : null, ...state.view(),
  });
  if (payload === lastPayload) return;
  lastPayload = payload;
  for (const res of clients) res.write(`data: ${payload}\n\n`);
}, 250);

// ---------- helpers ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ mode, status, replay: mode === 'replay' ? replay.info() : null, ...state.view() })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (p === '/api/live/start' && req.method === 'POST') {
      stopAll(); mode = 'live';
      live.start();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/stop' && req.method === 'POST') {
      stopAll(); mode = 'idle'; setStatus({ source: 'idle', connected: false, message: 'Stopped' });
      return json(res, 200, { ok: true });
    }
    const yearMatch = /^\/api\/archive\/(\d{4})$/.exec(p);
    if (yearMatch) return json(res, 200, await listYear(yearMatch[1]));
    if (p === '/api/replay/load' && req.method === 'POST') {
      const { path: sp } = await body(req);
      if (!sp || !/^\d{4}\/[^?#\\]+\/$/.test(sp) || sp.includes('..')) return json(res, 400, { error: 'Invalid session path' });
      stopAll(); mode = 'replay';
      try { return json(res, 200, await replay.load(sp)); }
      catch (e) { setStatus({ connected: false, message: e.message }); return json(res, 502, { error: e.message }); }
    }
    if (p === '/api/replay/control' && req.method === 'POST') {
      const { action, value } = await body(req);
      if (action === 'play') replay.play();
      else if (action === 'pause') replay.pause();
      else if (action === 'seek') replay.seek(Number(value) || 0);
      else if (action === 'speed') replay.setSpeed(value);
      else if (action === 'start') replay.seek(replay.sessionStart);
      return json(res, 200, replay.info());
    }
    if (p === '/api/analysis') return json(res, 200, state.analysis());
    if (p === '/api/telemetry') {
      const nums = (url.searchParams.get('nums') || '').split(',').filter((n) => /^\d+$/.test(n)).slice(0, 4);
      return json(res, 200, state.telemetry(nums));
    }
    if (p === '/api/track') return json(res, 200, state.track());
    if (p === '/api/standings') return json(res, 200, await standings(url.searchParams.get('season') || 'current'));
    if (p === '/api/health') return json(res, 200, { ok: true, mode, status });

    // static files
    const file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => console.log(`F1 dashboard running at http://localhost:${PORT}`));
