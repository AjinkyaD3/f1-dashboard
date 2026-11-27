// Replays any past session from F1's free static archive, including the full
// car telemetry (speed, RPM, throttle, brake, gear, DRS) and car positions.
import fs from 'node:fs';
import path from 'node:path';
import { STATIC_BASE } from './state.js';
import { parseClock } from './delay.js';

// Finished sessions never change, so archive files are cached on disk:
// the second load of a session is instant and works offline.
const CACHE_DIR = process.env.F1_CACHE_DIR || path.join(process.cwd(), '.cache', 'archive');
function cachePathFor(url) {
  if (!url.startsWith(STATIC_BASE)) return null;
  const rel = url.slice(STATIC_BASE.length);
  const m = /(\d{4}-\d{2}-\d{2})_/.exec(rel);
  if (!m || Date.now() - Date.parse(m[1]) < 2 * 86400000) return null; // too recent: may still change
  const safe = rel.split('/').map((p) => p.replace(/[^\w.\-]/g, '_')).join(path.sep);
  return path.join(CACHE_DIR, safe);
}
export const cacheStats = { hits: 0, misses: 0 };

const HEADERS = { 'User-Agent': 'f1-dashboard/1.0' };
const FEEDS = [
  'SessionInfo', 'DriverList', 'TimingData', 'TimingAppData', 'TimingStats', 'TrackStatus',
  'SessionStatus', 'ExtrapolatedClock', 'LapCount', 'WeatherData', 'RaceControlMessages',
  'TeamRadio', 'TopThree', 'PitLaneTimeCollection', 'TyreStintSeries', 'LapSeries', 'PitStopSeries',
  'ChampionshipPrediction', 'DriverRaceInfo', 'CarData.z', 'Position.z',
];
const WINDOW = 240000; // on seek, rebuild telemetry from the last 4 minutes
const Z = new Set(['CarData.z', 'Position.z']);

const indexCache = new Map();

async function get(url, as = 'text') {
  const cp = cachePathFor(url);
  let text = null;
  if (cp) { try { text = await fs.promises.readFile(cp, 'utf8'); cacheStats.hits++; } catch {} }
  if (text == null) {
    const r = await fetch(url, { headers: HEADERS });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    text = (await r.text()).replace(/^﻿/, '');
    if (cp) {
      cacheStats.misses++;
      try { await fs.promises.mkdir(path.dirname(cp), { recursive: true }); await fs.promises.writeFile(cp, text); } catch (e) { console.warn('[cache] write failed:', e.message); }
    }
  }
  return as === 'json' ? JSON.parse(text) : text;
}

export async function listYear(year) {
  if (indexCache.has(year)) return indexCache.get(year);
  const idx = await get(`${STATIC_BASE}${year}/Index.json`, 'json');
  const meetings = (idx.Meetings || []).map((m) => ({
    name: m.Name, location: m.Location, country: m.Country?.Name,
    sessions: (m.Sessions || []).filter((s) => s.Path).map((s) => ({
      name: s.Name, type: s.Type, start: s.StartDate, path: s.Path,
    })),
  })).filter((m) => m.sessions.length);
  indexCache.set(year, meetings);
  setTimeout(() => indexCache.delete(year), 10 * 60 * 1000);
  return meetings;
}

// Line format: "HH:MM:SS.mmm{json}" or, for .z feeds, "HH:MM:SS.mmm\"base64\"".
export function parseStream(text, topic) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^﻿/, '');
    const m = /^(\d+):(\d{2}):(\d{2})\.(\d{3})(.+)$/.exec(line);
    if (!m) continue;
    const t = ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4];
    try { out.push({ t, topic, data: JSON.parse(m[5]) }); } catch { /* skip bad line */ }
  }
  return out;
}

export class ReplayEngine {
  constructor(state, { onStatus } = {}) {
    this.state = state;
    this.onStatus = onStatus || (() => {});
    this.events = [];
    this.all = [];
    this.keyframes = [];
    this.t = 0; this.duration = 0; this.speed = 1; this.playing = false;
    this.cursor = 0; this.sessionStart = 0;
    this.path = null;
  }

  status(s) { this.onStatus({ source: 'replay', ...s }); }

  info() {
    return {
      path: this.path, t: this.t, duration: this.duration, speed: this.speed,
      playing: this.playing, sessionStart: this.sessionStart, loaded: this.events.length > 0, hasTelemetry: !!this.hasTelemetry,
    };
  }

  async load(path) {
    this.stop();
    this.path = path;
    const h0 = cacheStats.hits, m0 = cacheStats.misses;
    this.status({ connected: false, message: 'Loading session from the F1 archive…' });
    let feeds = FEEDS.map((f) => ({ topic: f, stream: `${f}.jsonStream`, key: `${f}.json` }));
    try {
      const idx = await get(`${STATIC_BASE}${path}Index.json`, 'json');
      const avail = idx.Feeds || {};
      const filtered = feeds.filter((f) => avail[f.topic]);
      if (filtered.length) {
        feeds = filtered.map((f) => ({
          topic: f.topic,
          stream: avail[f.topic].StreamPath || f.stream,
          key: avail[f.topic].KeyFramePath || f.key,
        }));
      }
    } catch (e) { console.warn('[replay] session index unavailable, using default feed list:', e.message); }

    const results = await Promise.allSettled(feeds.map(async (f) => parseStream(await get(`${STATIC_BASE}${path}${f.stream}`), f.topic)));
    const all = [];
    const missing = [];
    results.forEach((r, i) => (r.status === 'fulfilled' ? all.push(...r.value) : missing.push(feeds[i].topic)));
    if (!all.length) throw new Error('No data found for this session in the archive');

    // Static keyframes make sure driver names and session info exist from t=0.
    this.keyframes = [];
    for (const k of ['SessionInfo', 'DriverList']) {
      try { this.keyframes.push({ topic: k, data: await get(`${STATIC_BASE}${path}${k}.json`, 'json') }); } catch {}
    }

    all.sort((a, b) => a.t - b.t);
    this.all = all;                                   // everything, time-ordered
    this.events = all.filter((e) => !Z.has(e.topic)); // timing only (fast rebuild)
    this.hasTelemetry = all.some((e) => e.topic === 'CarData.z');
    this.duration = all[all.length - 1].t;
    const started = this.events.find((e) => e.topic === 'SessionStatus' && /Started/i.test(e.data?.Status || ''));
    this.sessionStart = started ? started.t : 0;

    this.seek(this.sessionStart);
    const tel = this.hasTelemetry ? 'with full telemetry' : 'telemetry not in archive';
    const fromCache = cacheStats.hits > h0 && cacheStats.misses === m0;
    this.status({ connected: true, message: `Replay ready (${tel})${fromCache ? ' · instant from disk cache' : ''}${missing.length ? ` — missing: ${missing.join(', ')}` : ''}` });
    return this.info();
  }

  firstIndexAfter(list, t) {
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].t <= t) lo = mid + 1; else hi = mid; }
    return lo;
  }

  seek(t) {
    t = Math.max(0, Math.min(this.duration, t));
    this.state.reset();
    for (const k of this.keyframes) this.state.apply(k.topic, k.data, 0);
    // 1) timing events up to the window start, 2) everything (incl. telemetry) inside the window
    const cut = Math.max(0, t - WINDOW);
    const nCut = this.firstIndexAfter(this.events, cut);
    for (let i = 0; i < nCut; i++) { const e = this.events[i]; this.state.apply(e.topic, e.data, e.t); }
    let i = this.firstIndexAfter(this.all, cut);
    while (i < this.all.length && this.all[i].t <= t) { const e = this.all[i++]; this.state.apply(e.topic, e.data, e.t); }
    this.cursor = i;
    this.t = t;
  }

  tick(dtMs) {
    if (!this.playing) return;
    const next = Math.min(this.duration, this.t + dtMs * this.speed);
    while (this.cursor < this.all.length && this.all[this.cursor].t <= next) {
      const e = this.all[this.cursor++];
      this.state.apply(e.topic, e.data, e.t);
    }
    this.t = next;
    if (next >= this.duration) this.pause();
  }

  // Jump to what the TV broadcast shows: a lap number, or the session clock.
  syncTo({ lap, remaining }) {
    if (lap != null && lap !== '') {
      const n = Number(lap);
      const e = this.events.find((x) => x.topic === 'LapCount' && Number(x.data?.CurrentLap) >= n);
      if (!e) throw new Error(`Lap ${n} not found in this session`);
      this.seek(e.t); return this.info();
    }
    const target = parseClock(remaining);
    if (target == null) throw new Error('Give a lap number or a clock like 0:45:12');
    const clocks = this.events.filter((x) => x.topic === 'ExtrapolatedClock' && x.data?.Remaining);
    for (let i = 0; i < clocks.length; i++) {
      const c = clocks[i], rem = parseClock(c.data.Remaining);
      const next = clocks[i + 1]?.t ?? this.duration;
      const t = c.data.Extrapolating ? c.t + (rem - target) * 1000 : (rem === target ? c.t : NaN);
      if (t >= c.t && t <= next) { this.seek(t); return this.info(); }
    }
    throw new Error('That clock time does not occur in this session');
  }

  play() {
    if (!this.events.length) return;
    this.playing = true;
    clearInterval(this.timer);
    let last = Date.now();
    this.timer = setInterval(() => { const now = Date.now(); this.tick(now - last); last = now; }, 100);
  }

  pause() { this.playing = false; clearInterval(this.timer); }
  stop() { this.pause(); }
  setSpeed(s) { this.speed = Math.max(0.25, Math.min(64, Number(s) || 1)); }
}
