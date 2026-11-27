// Holds the merged F1 timing state, derives histories (laps, telemetry traces,
// weather, pit stops, track outline) and turns it into compact views for the UI.
import zlib from 'node:zlib';

export const STATIC_BASE = process.env.F1_STATIC_BASE || 'https://livetiming.formula1.com/static/';

// SignalR sends deltas: objects are merged, arrays arrive as {"index": value}.
export function deepMerge(target, src) {
  if (src === null || typeof src !== 'object') return src;
  if (Array.isArray(src)) return src.map((v) => deepMerge(undefined, v));
  if (target === null || typeof target !== 'object') target = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === '_kf' || k === '_deleted') continue;
    if (Array.isArray(target) && /^\d+$/.test(k)) target[Number(k)] = deepMerge(target[Number(k)], v);
    else target[k] = deepMerge(target[k], v);
  }
  return target;
}

// ".z" topics are base64 of raw-deflated JSON.
export function decodeZ(data) {
  if (typeof data !== 'string') return data;
  return JSON.parse(zlib.inflateRawSync(Buffer.from(data, 'base64')).toString('utf8'));
}

// "1:32.456" / "32.456" -> ms
export function lapMs(v) {
  if (!v || typeof v !== 'string') return null;
  const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(v.trim());
  return m ? Math.round(((+m[1] || 0) * 60 + +m[2]) * 1000) : null;
}
// "+1.234" -> 1.234, leader -> 0, lapped -> null
function gapSec(v) {
  if (v == null || v === '') return null;
  if (/^LAP/i.test(v)) return 0;
  const n = parseFloat(String(v).replace('+', ''));
  return /L/.test(v) || Number.isNaN(n) ? null : n;
}

const TRACK_STATUS = {
  '1': 'Green', '2': 'Yellow', '3': 'Unknown', '4': 'Safety Car',
  '5': 'Red Flag', '6': 'VSC Deployed', '7': 'VSC Ending',
};
const SEVERITY = { '1': 0, '2': 1, '7': 2, '6': 2, '4': 3, '5': 4 };
const vals = (o) => (o ? Object.values(o) : []);

export class F1State {
  constructor() { this.reset(); }

  reset() {
    this.topics = {};
    this.car = {}; this.pos = {};
    this.carSeen = false; this.posSeen = false;
    this.lastUpdate = null; this.clock0 = null; this.clock = null; this.clockAt = null;
    // derived histories
    this.laps = {};          // num -> {lapNo: {lap, ms, pos, gap, compound, age, pitIn, pitOut}}
    this.lapFlags = {};      // num -> {pitOut, pitIn} for the lap in progress
    this.trace = {};         // num -> {cur:[], last:{}, best:{}, d, lastUtc}
    this.rolling = {};       // num -> last ~60s of samples
    this.posLap = {};        // num -> positions during current lap
    this.outline = null;
    this.trackStatusLaps = {}; // lap -> worst status code
    this.statusLog = [];     // [{lap, code, label}]
    this.weatherSeries = [];
    this.pitLane = {};       // `${num}-${lap}` -> {num, lap, lane}
  }

  // ts: ISO string (live) or ms offset (replay)
  tick(ts) {
    const ms = typeof ts === 'number' ? ts : (ts ? Date.parse(ts) : NaN);
    if (!Number.isNaN(ms)) { this.clock = ms; if (this.clock0 == null) this.clock0 = ms; }
  }

  apply(topic, data, ts) {
    try {
      this.tick(ts);
      if (topic === 'CarData.z' || topic === 'CarData') this.onCarData(decodeZ(data));
      else if (topic === 'Position.z' || topic === 'Position') this.onPosition(decodeZ(data));
      else {
        const prev = topic === 'TimingData' ? this.snapshotLaps() : null;
        this.topics[topic] = deepMerge(this.topics[topic], data);
        if (topic === 'TimingData') this.onTiming(data, prev);
        else if (topic === 'TrackStatus') this.onTrackStatus();
        else if (topic === 'LapCount') this.onTrackStatus();
        else if (topic === 'WeatherData') this.onWeather();
        else if (topic === 'PitLaneTimeCollection') this.onPitLane(data);
        else if (topic === 'ExtrapolatedClock') this.clockAt = this.clock;
      }
      this.lastUpdate = typeof ts === 'string' ? ts : this.lastUpdate;
    } catch (e) {
      console.warn(`[state] failed to apply ${topic}: ${e.message}`);
    }
  }

  // ---------- derived: laps ----------
  snapshotLaps() {
    const out = {};
    for (const [n, l] of Object.entries(this.topics.TimingData?.Lines || {})) out[n] = { laps: l.NumberOfLaps, last: l.LastLapTime?.Value };
    return out;
  }

  onTiming(delta, prev) {
    const lines = this.topics.TimingData?.Lines || {};
    for (const num of Object.keys(delta?.Lines || {})) {
      const l = lines[num]; if (!l) continue;
      const flags = (this.lapFlags[num] ||= {});
      const dl = delta.Lines[num] || {};
      if (dl.PitOut === true) flags.pitOut = true;   // only when this message sets it
      if (dl.InPit === true) flags.pitIn = true;
      const before = prev[num] || {};
      const n = l.NumberOfLaps;
      const store = (this.laps[num] ||= {});
      if (n != null && n !== before.laps && n > (before.laps ?? 0)) {
        const stint = this.currentStint(num);
        store[n] = {
          lap: n, ms: lapMs(l.LastLapTime?.Value), pos: Number(l.Position) || null,
          gap: gapSec(l.GapToLeader), compound: stint?.Compound || null, age: stint?.TotalLaps ?? null,
          pitIn: !!(flags.pitIn || l.InPit), pitOut: !!(flags.pitOut || dl.PitOut),
        };
        this.lapFlags[num] = { pitOut: false, pitIn: !!l.InPit };
        this.closeLapTrace(num, n, store[n]);
      } else if (n != null && store[n] && l.LastLapTime?.Value !== before.last) {
        store[n].ms = lapMs(l.LastLapTime?.Value);
        const tr = this.trace[num];
        if (tr?.last?.lap === n) tr.last.ms = store[n].ms;
      }
    }
  }

  currentStint(num) {
    const st = vals(this.topics.TimingAppData?.Lines?.[num]?.Stints);
    return st[st.length - 1];
  }

  onTrackStatus() {
    const code = this.topics.TrackStatus?.Status;
    const lap = this.topics.LapCount?.CurrentLap ?? 0;
    if (!code) return;
    const cur = this.trackStatusLaps[lap];
    if (cur == null || (SEVERITY[code] ?? 0) > (SEVERITY[cur] ?? 0)) this.trackStatusLaps[lap] = code;
    const last = this.statusLog[this.statusLog.length - 1];
    if (!last || last.code !== code) this.statusLog.push({ lap, code, label: TRACK_STATUS[code] || code, at: this.relMin() });
  }

  relMin() { return this.clock != null && this.clock0 != null ? (this.clock - this.clock0) / 60000 : null; }

  onWeather() {
    const w = this.topics.WeatherData; if (!w) return;
    const row = { t: this.relMin(), air: +w.AirTemp, track: +w.TrackTemp, hum: +w.Humidity, wind: +w.WindSpeed, rain: w.Rainfall === '1' || w.Rainfall === 1 };
    const last = this.weatherSeries[this.weatherSeries.length - 1];
    if (last && last.air === row.air && last.track === row.track && last.hum === row.hum && last.rain === row.rain) return;
    this.weatherSeries.push(row);
    if (this.weatherSeries.length > 1000) this.weatherSeries.shift();
  }

  onPitLane(delta) {
    for (const [num, p] of Object.entries(delta?.PitTimes || {})) {
      if (p?.Duration && p.Lap) this.pitLane[`${num}-${p.Lap}`] = { num, lap: Number(p.Lap), lane: p.Duration };
    }
  }

  // ---------- derived: telemetry ----------
  onCarData(d) {
    for (const entry of d?.Entries || []) {
      const utc = Date.parse(entry.Utc);
      for (const [num, c] of Object.entries(entry.Cars || {})) {
        const ch = c.Channels || {};
        const s = { utc: entry.Utc, rpm: ch['0'] ?? null, speed: ch['2'] ?? null, gear: ch['3'] ?? null, throttle: ch['4'] ?? null, brake: ch['5'] ?? null, drs: ch['45'] ?? null };
        this.car[num] = s;
        if (Number.isNaN(utc)) continue;
        const tr = (this.trace[num] ||= { cur: [], d: 0, t0: utc, lastUtc: null, last: null, best: null, partial: true });
        if (tr.lastUtc != null && utc <= tr.lastUtc) continue;
        if (tr.lastUtc != null) {
          const dt = (utc - tr.lastUtc) / 1000;
          if (dt < 5) tr.d += ((s.speed || 0) / 3.6) * dt;
        }
        tr.lastUtc = utc;
        if (tr.cur.length < 2500) tr.cur.push([Math.round(tr.d), s.speed, s.throttle, s.brake ? 1 : 0, s.gear, s.rpm, Math.round(utc - tr.t0) / 1000]);
        const r = (this.rolling[num] ||= []);
        r.push([utc, s.speed, s.throttle, s.brake ? 1 : 0, s.gear, s.rpm]);
        while (r.length && utc - r[0][0] > 60000) r.shift();
      }
      this.carSeen = true;
    }
  }

  closeLapTrace(num, lap, info) {
    const tr = this.trace[num];
    if (tr && !tr.partial && tr.cur.length > 20) {
      const done = { lap, ms: info.ms, pitIn: info.pitIn, pitOut: info.pitOut, compound: info.compound, samples: tr.cur };
      tr.last = done;
      const clean = !info.pitIn && !info.pitOut && info.ms;
      if (clean && (!tr.best || info.ms < tr.best.ms)) tr.best = done;
    }
    if (tr) { tr.cur = []; tr.d = 0; tr.t0 = tr.lastUtc ?? tr.t0; tr.partial = false; }
    const pl = this.posLap[num];
    if (!this.outline && pl && !pl.partial && pl.length > 50 && !info.pitIn && !info.pitOut) this.outline = pl.slice();
    this.posLap[num] = [];
  }

  onPosition(d) {
    for (const snap of d?.Position || []) {
      for (const [num, p] of Object.entries(snap.Entries || {})) {
        this.pos[num] = { x: p.X, y: p.Y, z: p.Z, status: p.Status };
        if (p.Status === 'OnTrack' && (p.X || p.Y)) {
          if (!this.posLap[num]) { this.posLap[num] = []; this.posLap[num].partial = true; }
          const arr = this.posLap[num];
          const last = arr[arr.length - 1];
          if (!last || Math.abs(last[0] - p.X) + Math.abs(last[1] - p.Y) > 30) arr.push([p.X, p.Y]);
          if (arr.length > 3000) arr.shift();
        }
      }
      this.posSeen = true;
    }
  }

  // ---------- views ----------
  driverMeta() {
    const list = this.topics.DriverList || {};
    const timing = this.topics.TimingData?.Lines || {};
    const nums = new Set([...Object.keys(list).filter((k) => /^\d+$/.test(k)), ...Object.keys(timing)]);
    const meta = {};
    for (const num of nums) {
      const d = list[num] || {};
      meta[num] = { num, tla: d.Tla || num, name: d.FullName || d.BroadcastName || `#${num}`, team: d.TeamName || '', color: d.TeamColour ? `#${d.TeamColour}` : '#888888' };
    }
    // the second driver of each team gets a dashed line in charts
    const seen = {};
    for (const m of Object.values(meta).sort((a, b) => Number(a.num) - Number(b.num))) {
      m.dash = !!seen[m.team]; seen[m.team] = true;
    }
    return meta;
  }

  view() {
    const t = this.topics;
    const info = t.SessionInfo || {};
    const timing = t.TimingData?.Lines || {};
    const app = t.TimingAppData?.Lines || {};
    const stats = t.TimingStats?.Lines || {};
    const part = t.TimingData?.SessionPart || null;
    const cutoffs = t.TimingData?.NoEntries || null;
    const meta = this.driverMeta();

    const drivers = Object.values(meta).map((m) => {
      const num = m.num;
      const l = timing[num] || {};
      const a = app[num] || {};
      const s = stats[num] || {};
      const stints = vals(a.Stints);
      const cur = stints[stints.length - 1] || {};
      const sectors = [0, 1, 2].map((i) => {
        const sec = vals(l.Sectors)[i];
        return {
          v: sec?.Value || '', pb: !!sec?.PersonalFastest, ob: !!sec?.OverallFastest,
          segs: vals(sec?.Segments).map((g) => g?.Status ?? 0),
          best: vals(s.BestSectors)[i]?.Value || '', bestPos: vals(s.BestSectors)[i]?.Position ?? null,
        };
      });
      const qStats = vals(l.Stats);
      const qPart = part ? qStats[part - 1] : qStats.filter((x) => x?.TimeDiffToFastest).pop();
      const bestByPart = part ? vals(l.BestLapTimes)[part - 1]?.Value : null;
      const ideal = sectors.every((x) => lapMs(x.best)) ? sectors.reduce((acc, x) => acc + lapMs(x.best), 0) : null;
      const speeds = {};
      for (const k of ['I1', 'I2', 'FL', 'ST']) speeds[k] = { v: l.Speeds?.[k]?.Value || '', ob: !!l.Speeds?.[k]?.OverallFastest, pb: !!l.Speeds?.[k]?.PersonalFastest, best: s.BestSpeeds?.[k]?.Value || '', bestPos: s.BestSpeeds?.[k]?.Position ?? null };
      const pitLanes = Object.values(this.pitLane).filter((p) => p.num === num).sort((x, y) => x.lap - y.lap);
      const grid = Number(a.GridPos) || Number(t.LapSeries?.[num]?.LapPosition?.[0]) || null;
      const pos = Number(l.Position || l.Line || 99);
      return {
        ...m,
        pos, grid, gained: grid && pos !== 99 ? grid - pos : null,
        gap: l.GapToLeader ?? qPart?.TimeDiffToFastest ?? l.TimeDiffToFastest ?? '',
        interval: l.IntervalToPositionAhead?.Value ?? qPart?.TimeDifftoPositionAhead ?? l.TimeDiffToPositionAhead ?? '',
        catching: !!l.IntervalToPositionAhead?.Catching,
        last: l.LastLapTime?.Value || '', lastPB: !!l.LastLapTime?.PersonalFastest, lastOB: !!l.LastLapTime?.OverallFastest,
        best: bestByPart || l.BestLapTime?.Value || s.PersonalBestLapTime?.Value || '',
        bestLap: s.PersonalBestLapTime?.Lap ?? l.BestLapTime?.Lap ?? null,
        bestOB: s.PersonalBestLapTime?.Position === 1,
        ideal,
        sectors, speeds,
        laps: l.NumberOfLaps ?? null,
        pits: l.NumberOfPitStops ?? 0, lastPitLane: pitLanes[pitLanes.length - 1]?.lane || '',
        inPit: !!l.InPit, pitOut: !!l.PitOut,
        retired: !!l.Retired, stopped: !!l.Stopped, knockedOut: !!l.KnockedOut,
        tyre: cur.Compound ? { compound: cur.Compound, new: cur.New === 'true' || cur.New === true, age: cur.TotalLaps ?? null } : null,
        stints: stints.map((x) => ({ c: x.Compound, new: x.New === 'true' || x.New === true, total: x.TotalLaps ?? 0, start: x.StartLaps ?? 0 })),
      };
    }).sort((a, b) => a.pos - b.pos);

    const overall = { sectors: [0, 1, 2].map((i) => { let b = null; for (const d of drivers) { const s = d.sectors[i]; if (s.bestPos === 1) b = { tla: d.tla, v: s.best }; } return b; }) };
    const rcmRaw = vals(t.RaceControlMessages?.Messages);
    const radioRaw = vals(t.TeamRadio?.Captures);
    const ts = t.TrackStatus || {};
    const pred = t.ChampionshipPrediction || null;

    return {
      session: {
        name: info.Name || '', type: info.Type || '',
        meeting: info.Meeting?.Name || '', location: info.Meeting?.Location || '',
        country: info.Meeting?.Country?.Name || '', circuit: info.Meeting?.Circuit?.ShortName || '',
        path: info.Path || '', part, cutoff: part && cutoffs ? cutoffs[part] ?? null : null,
      },
      sessionStatus: t.SessionStatus?.Status || '',
      clock: t.ExtrapolatedClock ? { remaining: this.remaining(), extrapolating: !!t.ExtrapolatedClock.Extrapolating } : null,
      lap: t.LapCount ? { current: t.LapCount.CurrentLap, total: t.LapCount.TotalLaps } : null,
      track: { code: ts.Status || '', label: TRACK_STATUS[ts.Status] || ts.Message || '' },
      weather: t.WeatherData || null,
      drivers, overall,
      rcm: rcmRaw.slice(-200).reverse(),
      radio: radioRaw.slice(-40).reverse().map((r) => ({ utc: r.Utc, num: r.RacingNumber, url: info.Path ? `${STATIC_BASE}${info.Path}${r.Path}` : null })),
      prediction: pred ? {
        drivers: vals(pred.Drivers).map((d) => ({ num: d.RacingNumber, cur: d.CurrentPosition, pred: d.PredictedPosition, curPts: d.CurrentPoints, predPts: d.PredictedPoints })).sort((a, b) => (a.pred ?? 99) - (b.pred ?? 99)),
        teams: vals(pred.Teams).map((d) => ({ name: d.TeamName, cur: d.CurrentPosition, pred: d.PredictedPosition, curPts: d.CurrentPoints, predPts: d.PredictedPoints })).sort((a, b) => (a.pred ?? 99) - (b.pred ?? 99)),
      } : null,
      car: this.car, pos: this.pos,
      has: { car: this.carSeen, pos: this.posSeen, radio: radioRaw.length > 0, prediction: !!pred },
      lastUpdate: this.lastUpdate,
    };
  }

  // F1 only sends the clock when it starts/stops; count it down from there.
  remaining() {
    const c = this.topics.ExtrapolatedClock; if (!c?.Remaining) return '';
    const parts = String(c.Remaining).split(':').map(Number);
    let sec = parts.reduce((a, n) => a * 60 + n, 0);
    if (c.Extrapolating && this.clock != null && this.clockAt != null) sec = Math.max(0, sec - (this.clock - this.clockAt) / 1000);
    sec = Math.floor(sec);
    return `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }

  analysis() {
    const meta = this.driverMeta();
    const laps = {};
    for (const [num, byLap] of Object.entries(this.laps)) laps[num] = Object.values(byLap).sort((a, b) => a.lap - b.lap);
    const lapSeries = {};
    for (const [num, s] of Object.entries(this.topics.LapSeries || {})) {
      if (!/^\d+$/.test(num)) continue;
      lapSeries[num] = Object.entries(s.LapPosition || {}).map(([i, p]) => [Number(i), Number(p)]).filter(([, p]) => p > 0).sort((a, b) => a[0] - b[0]);
    }
    for (const [num, arr] of Object.entries(laps)) if (!lapSeries[num]) lapSeries[num] = arr.filter((x) => x.pos).map((x) => [x.lap, x.pos]);

    const pitStops = [];
    for (const [num, list] of Object.entries(this.topics.PitStopSeries?.PitTimes || {})) {
      for (const p of vals(list)) {
        const ps = p?.PitStop || {};
        pitStops.push({ num, lap: Number(ps.Lap) || null, stop: ps.PitStopTime || '', lane: ps.PitLaneTime || '' });
      }
    }
    for (const p of Object.values(this.pitLane)) {
      if (!pitStops.some((x) => x.num === p.num && x.lap === p.lap)) pitStops.push({ num: p.num, lap: p.lap, stop: '', lane: p.lane });
    }
    pitStops.sort((a, b) => (a.lap ?? 0) - (b.lap ?? 0));

    return {
      meta, laps, lapSeries, pitStops,
      trackStatusLaps: this.trackStatusLaps, statusLog: this.statusLog,
      weather: this.weatherSeries,
      totalLaps: this.topics.LapCount?.TotalLaps ?? null,
    };
  }

  telemetry(nums) {
    const out = {};
    const pack = (lap) => (lap ? { lap: lap.lap, ms: lap.ms, compound: lap.compound, pitIn: lap.pitIn, pitOut: lap.pitOut, samples: lap.samples } : null);
    for (const num of nums) {
      const tr = this.trace[num];
      out[num] = { last: pack(tr?.last), best: pack(tr?.best), rolling: this.rolling[num] || [] };
    }
    return out;
  }

  track() { return { outline: this.outline || null }; }
}
