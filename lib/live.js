// Live client for F1's own live timing feed (the one behind formula1.com live timing).
// Tries ASP.NET Core SignalR first, falls back to the legacy SignalR endpoint.
// Without a token, F1 sends timing/tyres/race control/weather; car telemetry and
// positions are F1 TV-only during a live session (they arrive in the free archive afterwards).
import WebSocket from 'ws';

const HTTP_BASE = process.env.F1_LIVE_URL || 'https://livetiming.formula1.com';
const WS_BASE = HTTP_BASE.replace(/^http/, 'ws');
const RS = '\u001e';

export const TOPICS = [
  'Heartbeat', 'CarData.z', 'Position.z', 'ExtrapolatedClock', 'TopThree', 'RcmSeries',
  'TimingStats', 'TimingAppData', 'WeatherData', 'TrackStatus', 'SessionStatus',
  'DriverList', 'RaceControlMessages', 'SessionInfo', 'SessionData', 'LapCount',
  'TimingData', 'TeamRadio', 'PitLaneTimeCollection', 'TyreStintSeries',
  'ChampionshipPrediction', 'PitStopSeries', 'DriverRaceInfo', 'LapSeries', 'WeatherDataSeries',
];

function baseHeaders(token) {
  const h = { 'User-Agent': 'BestHTTP', 'Accept-Encoding': 'gzip, identity' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function cookieFrom(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

export class LiveClient {
  constructor(state, { token, onStatus } = {}) {
    this.state = state;
    this.token = token || null;
    this.onStatus = onStatus || (() => {});
    this.ws = null;
    this.stopped = true;
    this.retry = 0;
    this.protocol = null;
  }

  status(s) { this.onStatus({ source: 'live', protocol: this.protocol, ...s }); }

  async start() {
    this.stopped = false;
    this.retry = 0;
    await this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.ws) { try { this.ws.close(); } catch {} this.ws = null; }
    this.status({ connected: false, message: 'Stopped' });
  }

  async connect() {
    if (this.stopped) return;
    this.status({ connected: false, message: 'Connecting to F1 live timing…' });
    try {
      await this.connectCore();
    } catch (e1) {
      console.warn('[live] core SignalR failed:', e1.message);
      try {
        await this.connectLegacy();
      } catch (e2) {
        console.warn('[live] legacy SignalR failed:', e2.message);
        this.scheduleReconnect(`Could not connect (${e2.message})`);
      }
    }
  }

  scheduleReconnect(msg) {
    if (this.stopped) return;
    const delay = Math.min(30000, 1000 * 2 ** this.retry++);
    this.status({ connected: false, message: `${msg} — retrying in ${Math.round(delay / 1000)}s` });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  open(url, headers) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      const t = setTimeout(() => { ws.terminate(); reject(new Error('timeout')); }, 15000);
      ws.once('open', () => { clearTimeout(t); resolve(ws); });
      ws.once('error', (e) => { clearTimeout(t); reject(e); });
      ws.once('unexpected-response', (_req, res) => { clearTimeout(t); reject(new Error(`HTTP ${res.statusCode}`)); });
    });
  }

  attach(ws, onMessage) {
    this.ws = ws;
    this.retry = 0;
    ws.on('message', (buf) => onMessage(buf.toString()));
    ws.on('close', () => {
      if (this.ws === ws) this.ws = null;
      this.scheduleReconnect('Disconnected');
    });
    ws.on('error', (e) => console.warn('[live] socket error:', e.message));
  }

  applyInitial(obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const [topic, data] of Object.entries(obj)) this.state.apply(topic, data);
  }

  // ---- ASP.NET Core SignalR (current F1 endpoint) ----
  async connectCore() {
    const headers = baseHeaders(this.token);
    const neg = await fetch(`${HTTP_BASE}/signalrcore/negotiate?negotiateVersion=1`, { method: 'POST', headers });
    if (!neg.ok) throw new Error(`negotiate HTTP ${neg.status}`);
    const cookie = cookieFrom(neg);
    const j = await neg.json();
    const id = j.connectionToken || j.connectionId;
    if (!id) throw new Error('no connection token');
    const ws = await this.open(`${WS_BASE}/signalrcore?id=${encodeURIComponent(id)}`, { ...headers, ...(cookie ? { Cookie: cookie } : {}) });
    this.protocol = 'signalr-core';
    let handshaken = false;
    this.attach(ws, (text) => {
      for (const frame of text.split(RS)) {
        if (!frame) continue;
        let m;
        try { m = JSON.parse(frame); } catch { continue; }
        if (!handshaken) {
          handshaken = true;
          if (m.error) { this.status({ connected: false, message: `Handshake error: ${m.error}` }); return; }
          ws.send(JSON.stringify({ type: 1, target: 'Subscribe', arguments: [TOPICS], invocationId: '1' }) + RS);
          this.status({ connected: true, message: 'Connected — waiting for session data' });
          continue;
        }
        if (m.type === 1 && m.target === 'feed') {
          const [topic, data, ts] = m.arguments || [];
          this.state.apply(topic, data, ts);
        } else if (m.type === 3) {
          if (m.error) console.warn('[live] subscribe error:', m.error);
          this.applyInitial(m.result);
          this.status({ connected: true, message: 'Live' });
        } else if (m.type === 6) {
          ws.send(JSON.stringify({ type: 6 }) + RS);
        } else if (m.type === 7) {
          ws.close();
        }
      }
    });
    ws.send(JSON.stringify({ protocol: 'json', version: 1 }) + RS);
  }

  // ---- Legacy ASP.NET SignalR (older endpoint, kept as a fallback) ----
  async connectLegacy() {
    const headers = baseHeaders(this.token);
    const hub = encodeURIComponent(JSON.stringify([{ name: 'Streaming' }]));
    const neg = await fetch(`${HTTP_BASE}/signalr/negotiate?connectionData=${hub}&clientProtocol=1.5`, { headers });
    if (!neg.ok) throw new Error(`negotiate HTTP ${neg.status}`);
    const cookie = cookieFrom(neg);
    const j = await neg.json();
    const token = encodeURIComponent(j.ConnectionToken);
    const url = `${WS_BASE}/signalr/connect?clientProtocol=1.5&transport=webSockets&connectionToken=${token}&connectionData=${hub}`;
    const ws = await this.open(url, { ...headers, ...(cookie ? { Cookie: cookie } : {}) });
    this.protocol = 'signalr-legacy';
    this.attach(ws, (text) => {
      let m;
      try { m = JSON.parse(text); } catch { return; }
      if (m.R) { this.applyInitial(m.R); this.status({ connected: true, message: 'Live' }); }
      for (const msg of m.M || []) {
        if (msg.M === 'feed') {
          const [topic, data, ts] = msg.A || [];
          this.state.apply(topic, data, ts);
        }
      }
    });
    ws.send(JSON.stringify({ H: 'Streaming', M: 'Subscribe', A: [TOPICS], I: 1 }));
    this.status({ connected: true, message: 'Connected — waiting for session data' });
  }
}
