// F1 dashboard backend: one merged data model fed by three free sources.
//   Live    -> F1 live timing SignalR (timing, tyres, race control, weather…)
//   Replay  -> F1 static archive (everything, incl. full car telemetry + positions)
//   Context -> Jolpica (standings, calendar, session schedule)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { F1State, STATIC_BASE } from './lib/state.js';
import { LiveClient } from './lib/live.js';
import { DelayBuffer } from './lib/delay.js';
import { ReplayEngine, listYear, cacheStats } from './lib/replay.js';
import { standings } from './lib/jolpica.js';
import { Scheduler } from './lib/schedule.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');
const DATA_DIR = process.env.F1_DATA_DIR || path.join(process.cwd(), '.cache');

const state = new F1State();
let mode = 'idle';
let autoStarted = false;
let status = { source: 'idle', connected: false, message: 'Pick Live or a Replay session' };
const setStatus = (s) => { status = { ...status, ...s }; };

const delay = new DelayBuffer(state);
const live = new LiveClient(delay, { token: process.env.F1_LIVE_TOKEN, onStatus: setStatus });
const replay = new ReplayEngine(state, { onStatus: setStatus });

function stopAll() { live.stop(); replay.stop(); delay.clear(); state.reset(); autoStarted = false; }
function startLive(auto = false) { stopAll(); mode = 'live'; autoStarted = auto; live.start(); }

// ---------- auto-live: connect ~1 h before each session ----------
const scheduler = new Scheduler({
  onEnter: (s) => {
    console.log(`[auto] ${s.race} ${s.name} window open`);
    if (mode === 'idle') { startLive(true); setStatus({ message: `Auto-connected for ${s.race} — ${s.name}` }); }
  },
  onExit: (s) => {
    console.log(`[auto] ${s.race} ${s.name} window closed`);
    if (mode === 'live' && autoStarted) { stopAll(); mode = 'idle'; setStatus({ source: 'idle', connected: false, message: `${s.name} finished — auto-disconnected` }); }
  },
});
scheduler.enabled = process.env.AUTO_LIVE !== '0';
scheduler.start();

// ---------- team radio transcripts (made in the browser, stored here) ----------
const TRANSCRIPTS = path.join(DATA_DIR, 'transcripts.json');
let transcripts = {};
try { transcripts = JSON.parse(fs.readFileSync(TRANSCRIPTS, 'utf8')); } catch {}
function saveTranscripts() {
  fs.promises.mkdir(DATA_DIR, { recursive: true }).then(() => fs.promises.writeFile(TRANSCRIPTS, JSON.stringify(transcripts))).catch(() => {});
}

// ---------- SSE: push a fresh view ~4x per second ----------
function payload() {
  return {
    mode, status,
    replay: mode === 'replay' ? replay.info() : null,
    delay: delay.delayMs / 1000,
    schedule: scheduler.info(),
    ...state.view(),
  };
}
const clients = new Set();
let lastPayload = '';
setInterval(() => {
  if (!clients.size) return;
  const p = JSON.stringify(payload());
  if (p === lastPayload) return;
  lastPayload = p;
  for (const res of clients) res.write(`data: ${p}\n\n`);
}, 250);

// ---------- helpers ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
  });
}
const isRadioUrl = (u) => typeof u === 'string' && u.startsWith(STATIC_BASE) && /\.mp3$/i.test(u) && !u.includes('..');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(payload())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    // ----- live -----
    if (p === '/api/live/start' && req.method === 'POST') { startLive(false); return json(res, 200, { ok: true }); }
    if (p === '/api/stop' && req.method === 'POST') {
      stopAll(); mode = 'idle'; setStatus({ source: 'idle', connected: false, message: 'Stopped' });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/live/delay' && req.method === 'POST') {
      const { seconds } = await body(req);
      return json(res, 200, { delay: delay.setDelay(seconds) });
    }
    if (p === '/api/live/sync' && req.method === 'POST') {
      // user types the session clock shown on TV; the difference is the broadcast delay
      const { remaining } = await body(req);
      const tv = String(remaining || '').split(':').map(Number);
      if (!tv.length || tv.some(Number.isNaN)) return json(res, 400, { error: 'Use a clock like 0:45:12' });
      const tvSec = tv.reduce((a, n) => a * 60 + n, 0);
      const ours = delay.liveRemaining();
      if (ours == null) return json(res, 409, { error: 'No session clock received yet' });
      return json(res, 200, { delay: delay.setDelay(Math.max(0, Math.round(tvSec - ours))) });
    }
    if (p === '/api/auto' && req.method === 'POST') {
      const { enabled } = await body(req);
      scheduler.enabled = !!enabled;
      if (!enabled && autoStarted) autoStarted = false;
      return json(res, 200, scheduler.info());
    }
    // ----- replay -----
    const yearMatch = /^\/api\/archive\/(\d{4})$/.exec(p);
    if (yearMatch) return json(res, 200, await listYear(yearMatch[1]));
    if (p === '/api/replay/load' && req.method === 'POST') {
      const { path: sp } = await body(req);
      if (!sp || !/^\d{4}\/[^?#\\]+\/$/.test(sp) || sp.includes('..')) return json(res, 400, { error: 'Invalid session path' });
      stopAll(); mode = 'replay';
      try { return json(res, 200, { ...(await replay.load(sp)), cache: { ...cacheStats } }); }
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
    if (p === '/api/replay/sync' && req.method === 'POST') {
      const b = await body(req);
      try { return json(res, 200, replay.syncTo(b)); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    // ----- data -----
    if (p === '/api/analysis') return json(res, 200, state.analysis());
    if (p === '/api/telemetry') {
      const nums = (url.searchParams.get('nums') || '').split(',').filter((n) => /^\d+$/.test(n)).slice(0, 4);
      return json(res, 200, state.telemetry(nums));
    }
    if (p === '/api/track') return json(res, 200, state.track());
    if (p === '/api/standings') return json(res, 200, await standings(url.searchParams.get('season') || 'current'));
    // ----- team radio: same-origin audio proxy (for transcription) + transcript store -----
    if (p === '/api/radio/audio') {
      const u = url.searchParams.get('url');
      if (!isRadioUrl(u)) return json(res, 400, { error: 'Not an F1 team radio clip' });
      const r = await fetch(u, { headers: { 'User-Agent': 'f1-dashboard/1.0' } });
      if (!r.ok) return json(res, 502, { error: `HTTP ${r.status}` });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'max-age=86400' });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    if (p === '/api/radio/transcripts') return json(res, 200, transcripts);
    if (p === '/api/radio/transcript' && req.method === 'POST') {
      const { url: u, text } = await body(req);
      if (!isRadioUrl(u) || typeof text !== 'string') return json(res, 400, { error: 'bad transcript' });
      transcripts[u] = text.slice(0, 2000); saveTranscripts();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/health') return json(res, 200, { ok: true, mode, status, delay: delay.delayMs / 1000, cache: cacheStats });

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
