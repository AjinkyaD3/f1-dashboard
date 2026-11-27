// Mock of the three upstreams (F1 archive, F1 SignalR Core, Jolpica) for offline tests.
// The archive session is a simulated 20-car, 10-lap race with 4 Hz telemetry,
// mini-sectors, pit stops, a safety car, speed traps and championship prediction.
import http from 'node:http';
import zlib from 'node:zlib';
import { WebSocketServer } from 'ws';

const RS = '\u001e';
export const PATH = '2026/2026-11-01_Test_Grand_Prix/2026-11-01_Race/';
const z = (obj) => JSON.stringify(zlib.deflateRawSync(Buffer.from(JSON.stringify(obj))).toString('base64'));
const ts = (ms) => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`; };
const fmt = (sec) => { const m = Math.floor(sec / 60); const s = (sec - m * 60).toFixed(3).padStart(6, '0'); return m ? `${m}:${s}` : (+s).toFixed(3); };

const TEAMS = [['McLaren', 'FF8000'], ['Ferrari', 'E8002D'], ['Red Bull Racing', '3671C6'], ['Mercedes', '27F4D2'], ['Aston Martin', '229971'], ['Alpine', '0093CC'], ['Williams', '64C4FF'], ['Racing Bulls', '6692FF'], ['Kick Sauber', '52E252'], ['Haas F1 Team', 'B6BABD']];
const TLAS = ['NOR', 'PIA', 'LEC', 'HAM', 'VER', 'TSU', 'RUS', 'ANT', 'ALO', 'STR', 'GAS', 'COL', 'ALB', 'SAI', 'LAW', 'HAD', 'HUL', 'BOR', 'OCO', 'BEA'];
const NUMS = ['4', '81', '16', '44', '1', '22', '63', '12', '14', '18', '10', '43', '23', '55', '30', '6', '27', '5', '31', '87'];
export const drivers = Object.fromEntries(NUMS.map((n, i) => [n, { RacingNumber: n, Tla: TLAS[i], FullName: `Driver ${TLAS[i]}`, TeamName: TEAMS[i >> 1][0], TeamColour: TEAMS[i >> 1][1], Line: i + 1 }]));
export const sessionInfo = { Meeting: { Name: 'Test Grand Prix', Location: 'Testville', Country: { Name: 'Testland' }, Circuit: { ShortName: 'Test Ring' } }, Name: 'Race', Type: 'Race', Path: PATH };

// ---- race simulation ----
function simulate() {
  const L = 5000, LAPS = 10, DT = 250, START = 60000;
  const segN = 8;
  const S = {};
  const add = (name, t, d) => (S[name] ||= []).push([t, structuredClone(d)]);
  add('SessionInfo.jsonStream', 0, sessionInfo);
  add('DriverList.jsonStream', 0, drivers);
  add('SessionStatus.jsonStream', 1000, { Status: 'Inactive' });
  add('SessionStatus.jsonStream', START, { Status: 'Started' });
  add('TrackStatus.jsonStream', START, { Status: '1', Message: 'AllClear' });
  add('LapCount.jsonStream', START, { CurrentLap: 1, TotalLaps: LAPS });
  add('ExtrapolatedClock.jsonStream', START, { Utc: '2026-11-01T14:01:00Z', Remaining: '02:00:00', Extrapolating: true });
  for (let k = 0; k < 15; k++) add('WeatherData.jsonStream', START + k * 60000, { AirTemp: (24 + k * 0.1).toFixed(1), TrackTemp: (36 - k * 0.3).toFixed(1), Humidity: '48', Pressure: '1011', Rainfall: '0', WindSpeed: '1.8', WindDirection: '210' });
  add('RaceControlMessages.jsonStream', START, { Messages: [{ Utc: '2026-11-01T14:00:00', Category: 'Flag', Flag: 'GREEN', Message: 'GREEN LIGHT - PIT EXIT OPEN' }] });

  const pace = NUMS.map((_, i) => 1 - i * 0.0025);
  const state = NUMS.map((n, i) => ({ n, i, dist: -i * 8, lap: 0, lapStart: START, segT: [], segStart: START, bestLap: Infinity, stints: [{ Compound: i % 3 ? 'MEDIUM' : 'SOFT', New: 'true', TotalLaps: 0, StartLaps: 0 }], pits: 0, inPit: false, maxSpd: 0, finished: false }));
  const bestSeg = Array(segN * 3).fill(Infinity), bestSec = [Infinity, Infinity, Infinity];
  const lapPos = Object.fromEntries(NUMS.map((n, i) => [n, [String(i + 1)]]));
  add('LapSeries.jsonStream', START, Object.fromEntries(NUMS.map((n, i) => [n, { RacingNumber: n, LapPosition: [String(i + 1)] }])));
  add('TimingAppData.jsonStream', START, { Lines: Object.fromEntries(state.map((s) => [s.n, { GridPos: String(s.i + 1), Stints: s.stints }])) });
  add('TimingData.jsonStream', START, { Lines: Object.fromEntries(state.map((s) => [s.n, { Position: String(s.i + 1), Line: s.i + 1, NumberOfLaps: 0, GapToLeader: s.i ? `+${(s.i * 0.3).toFixed(3)}` : 'LAP 1', IntervalToPositionAhead: { Value: s.i ? '+0.300' : '' }, Sectors: [0, 1, 2].map(() => ({ Value: '', Segments: Array.from({ length: segN }, () => ({ Status: 0 })) })), Speeds: {} }])) });
  const pitLaps = { 4: [3, 5, 7, 9, 11, 13], 6: [0, 1, 2, 4, 6, 8, 10, 12, 14, 15, 16, 17, 18, 19] };
  const scLaps = new Set([5]);
  let t = START, leaderLap = 0, sc = false;
  const carEntries = []; const posEntries = [];
  const speedAt = (f) => 160 + 150 * (0.5 + 0.5 * Math.cos(f * Math.PI * 8)) ** 2;

  while (t < START + 20 * 60000 && !state.every((s) => s.finished)) {
    t += DT;
    const cars = {}, pos = {};
    for (const s of state) {
      if (s.finished) continue;
      const f = ((s.dist % L) + L) % L / L;
      let v = speedAt(f) * pace[s.i] * (1 - 0.004 * (s.stints[s.stints.length - 1].TotalLaps));
      if (sc) v = Math.min(v, 140);
      if (s.inPit) v = Math.min(v, 80);
      s.dist += (v / 3.6) * (DT / 1000);
      s.maxSpd = Math.max(s.maxSpd, v);
      const thr = v > 280 ? 100 : Math.max(0, Math.min(100, Math.round((v - 150) / 1.3)));
      const brk = Math.cos(f * Math.PI * 8) > 0.85 && f % 0.25 > 0.2 ? 1 : 0;
      cars[s.n] = { Channels: { '0': Math.round(8000 + v * 15), '2': Math.round(v), '3': Math.min(8, Math.max(1, Math.round(v / 42))), '4': thr, '5': brk ? 100 : 0, '45': v > 290 && !sc ? 12 : 0 } };
      const ang = f * Math.PI * 2;
      pos[s.n] = { Status: 'OnTrack', X: Math.round(Math.cos(ang) * 4000 + Math.cos(ang * 3) * 600), Y: Math.round(Math.sin(ang) * 2500 + Math.sin(ang * 2) * 500), Z: 0 };

      const inLap = s.dist - s.lap * L;
      if (s.dist < 0) continue;
      const seg = Math.floor((inLap / L) * segN * 3);
      while (s.segT.length < Math.min(seg, segN * 3)) {
        const k = s.segT.length; const dur = t - s.segStart; s.segT.push(dur); s.segStart = t;
        const st = s.inPit ? 2064 : dur < bestSeg[k] ? 2051 : (k % 3 === s.i % 3 ? 2049 : 2048);
        bestSeg[k] = Math.min(bestSeg[k], dur);
        const sec = Math.floor(k / segN);
        const delta = { Sectors: { [sec]: { Segments: { [k % segN]: { Status: st } } } } };
        if (k % segN === segN - 1) {
          const secT = s.segT.slice(sec * segN, sec * segN + segN).reduce((a, b) => a + b, 0) / 1000;
          const ob = secT < bestSec[sec]; bestSec[sec] = Math.min(bestSec[sec], secT);
          delta.Sectors[sec].Value = secT.toFixed(3); delta.Sectors[sec].OverallFastest = ob; delta.Sectors[sec].PersonalFastest = !ob && s.i % 2 === 0;
          if (sec === 0) delta.Speeds = { I1: { Value: String(Math.round(v)), OverallFastest: false } };
        }
        add('TimingData.jsonStream', t, { Lines: { [s.n]: delta } });
      }
      if (inLap >= L) {
        s.lap++; const lapT = (t - s.lapStart) / 1000; s.lapStart = t; s.segT = [];
        const stint = s.stints[s.stints.length - 1]; stint.TotalLaps++;
        const pb = lapT < s.bestLap; s.bestLap = Math.min(s.bestLap, lapT);
        if (s.lap > leaderLap) { leaderLap = s.lap; add('LapCount.jsonStream', t, { CurrentLap: Math.min(LAPS, leaderLap + 1) }); }
        const order = [...state].sort((a, b) => b.dist - a.dist);
        const p = order.indexOf(s) + 1;
        const leader = order[0];
        const gap = p === 1 ? `LAP ${s.lap + 1}` : `+${(((leader.dist - s.dist) / 70)).toFixed(3)}`;
        const ahead = order[p - 2];
        const resetSegs = [0, 1, 2].map(() => ({ Segments: Object.fromEntries(Array.from({ length: segN }, (_, k) => [k, { Status: 0 }])) }));
        add('TimingData.jsonStream', t, { Lines: { [s.n]: { NumberOfLaps: s.lap, Position: String(p), LastLapTime: { Value: fmt(lapT), PersonalFastest: pb }, GapToLeader: gap, IntervalToPositionAhead: { Value: ahead ? `+${((ahead.dist - s.dist) / 70).toFixed(3)}` : '' }, Speeds: { ST: { Value: String(Math.round(s.maxSpd)), PersonalFastest: true } }, Sectors: resetSegs, InPit: false, PitOut: s.inPit } } });
        add('TimingAppData.jsonStream', t, { Lines: { [s.n]: { Stints: { [s.stints.length - 1]: { TotalLaps: stint.TotalLaps } } } } });
        lapPos[s.n].push(String(p));
        add('LapSeries.jsonStream', t, { [s.n]: { RacingNumber: s.n, LapPosition: { [lapPos[s.n].length - 1]: String(p) } } });
        add('TimingStats.jsonStream', t, { Lines: { [s.n]: { PersonalBestLapTime: { Value: fmt(s.bestLap), Lap: s.lap, Position: p }, BestSectors: [0, 1, 2].map((k) => ({ Value: (bestSec[k] * (1 + s.i * 0.001)).toFixed(3), Position: s.i === k ? 1 : s.i + 2 })), BestSpeeds: { I1: { Value: String(300 - s.i), Position: s.i + 1 }, I2: { Value: String(280 - s.i), Position: s.i + 1 }, FL: { Value: String(290 - s.i), Position: s.i + 1 }, ST: { Value: String(Math.round(s.maxSpd)), Position: s.i + 1 } } } } });
        s.maxSpd = 0;
        if (s.inPit) {
          s.inPit = false;
          s.stints.push({ Compound: 'HARD', New: 'true', TotalLaps: 0, StartLaps: 0 });
          add('TimingAppData.jsonStream', t + 500, { Lines: { [s.n]: { Stints: { [s.stints.length - 1]: s.stints[s.stints.length - 1] } } } });
          add('TimingData.jsonStream', t + 500, { Lines: { [s.n]: { NumberOfPitStops: s.pits, InPit: false, PitOut: true } } });
          add('PitLaneTimeCollection.jsonStream', t + 600, { PitTimes: { [s.n]: { RacingNumber: s.n, Duration: (21 + s.i * 0.1).toFixed(1), Lap: String(s.lap) } } });
          add('PitStopSeries.jsonStream', t + 600, { PitTimes: { [s.n]: [{ Timestamp: '', PitStop: { RacingNumber: s.n, PitStopTime: (2.2 + (s.i % 5) * 0.2).toFixed(1), PitLaneTime: (21 + s.i * 0.1).toFixed(1), Lap: String(s.lap) } }] } });
        }
        if ((pitLaps[s.lap + 1] || []).includes(s.i)) { s.inPit = true; s.pits++; add('TimingData.jsonStream', t + 1000, { Lines: { [s.n]: { InPit: true } } }); }
        if (s.i === 0 && scLaps.has(s.lap)) { sc = true; add('TrackStatus.jsonStream', t, { Status: '4', Message: 'SCDeployed' }); add('RaceControlMessages.jsonStream', t, { Messages: { 1: { Utc: '2026-11-01T14:08:00', Lap: s.lap + 1, Category: 'SafetyCar', Message: 'SAFETY CAR DEPLOYED' } } }); }
        if (s.i === 0 && scLaps.has(s.lap - 1)) { sc = false; add('TrackStatus.jsonStream', t, { Status: '1', Message: 'AllClear' }); add('RaceControlMessages.jsonStream', t, { Messages: { 2: { Utc: '2026-11-01T14:10:00', Lap: s.lap + 1, Category: 'Other', Message: 'CAR 14 (ALO) TIME 1:31.204 DELETED - TRACK LIMITS AT TURN 4' } } }); }
        if (s.lap >= LAPS) s.finished = true;
      }
    }
    if (t % 1000 === 0) {
      carEntries.push([t, { Entries: [{ Utc: new Date(Date.UTC(2026, 10, 1, 14) + t).toISOString(), Cars: cars }] }]);
      posEntries.push([t, { Position: [{ Timestamp: new Date(Date.UTC(2026, 10, 1, 14) + t).toISOString(), Entries: pos }] }]);
    } else {
      // pack 4 Hz samples into the most recent 1 s message, like F1 does
      const last = carEntries[carEntries.length - 1];
      if (last) last[1].Entries.push({ Utc: new Date(Date.UTC(2026, 10, 1, 14) + t).toISOString(), Cars: cars });
    }
  }
  // F1 sends batches stamped at the end of the batch
  S['CarData.z.jsonStream'] = carEntries.map(([tt, d]) => [tt + 750, d]);
  S['Position.z.jsonStream'] = posEntries;
  add('ChampionshipPrediction.jsonStream', t, { Drivers: Object.fromEntries(NUMS.slice(0, 10).map((n, i) => [n, { RacingNumber: n, CurrentPosition: i + 2, PredictedPosition: i + 1, CurrentPoints: 300 - i * 20, PredictedPoints: 325 - i * 20 }])), Teams: Object.fromEntries(TEAMS.slice(0, 5).map(([name], i) => [name, { TeamName: name, CurrentPosition: i + 1, PredictedPosition: i + 1, CurrentPoints: 600 - i * 80, PredictedPoints: 640 - i * 80 }])) });
  add('TeamRadio.jsonStream', START + 30000, { Captures: [{ Utc: '2026-11-01T14:00:30', RacingNumber: '4', Path: 'TeamRadio/LANNOR01_4_x.mp3' }] });
  for (const k of Object.keys(S)) S[k].sort((a, b) => a[0] - b[0]);
  return S;
}
export const streams = simulate();

function streamText(name) {
  const isZ = name.includes('.z.');
  return '﻿' + streams[name].map(([t, d]) => ts(t) + (isZ ? z(d) : JSON.stringify(d))).join('\r\n') + '\r\n';
}

const jol = {
  'current/driverStandings.json': { MRData: { StandingsTable: { StandingsLists: [{ DriverStandings: [{ position: '1', points: '400', wins: '9', Driver: { givenName: 'Lando', familyName: 'Norris', code: 'NOR' }, Constructors: [{ name: 'McLaren' }] }] }] } } },
  'current/constructorStandings.json': { MRData: { StandingsTable: { StandingsLists: [{ ConstructorStandings: [{ position: '1', points: '700', wins: '12', Constructor: { name: 'McLaren' } }] }] } } },
  'current.json': { MRData: { RaceTable: { season: '2026', Races: [{ round: '23', raceName: 'Qatar Grand Prix', date: '2026-11-29', Circuit: { circuitName: 'Lusail', Location: { country: 'Qatar' } } }] } } },
  'current/last/results.json': { MRData: { RaceTable: { Races: [{ raceName: 'Las Vegas Grand Prix', Results: [{ position: '1', points: '25', status: 'Finished', Driver: { givenName: 'Max', familyName: 'Verstappen' }, Constructor: { name: 'Red Bull' }, Time: { time: '1:22:05.969' } }] }] } } },
};

export function startMock(port) {
  const server = http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
    if (u === '/static/2026/Index.json') return send(200, '﻿' + JSON.stringify({ Year: 2026, Meetings: [{ Name: 'Test Grand Prix', Location: 'Testville', Country: { Name: 'Testland' }, Sessions: [{ Name: 'Race', Type: 'Race', StartDate: '2026-11-01T14:00:00', Path: PATH }] }] }));
    if (u === `/static/${PATH}Index.json`) return send(200, JSON.stringify({ Feeds: Object.fromEntries(Object.keys(streams).map((n) => { const t = n.replace('.jsonStream', ''); return [t, { KeyFramePath: `${t}.json`, StreamPath: n }]; })) }));
    if (u === `/static/${PATH}SessionInfo.json`) return send(200, JSON.stringify(sessionInfo));
    if (u === `/static/${PATH}DriverList.json`) return send(200, JSON.stringify(drivers));
    const name = u.slice(`/static/${PATH}`.length);
    if (u.startsWith(`/static/${PATH}`) && streams[name]) return send(200, streamText(name), 'text/plain');
    if (u === `/static/${PATH}TeamRadio/LANNOR01_4_x.mp3`) return send(200, Buffer.from('ID3fake-mp3-bytes'), 'audio/mpeg');
    if (u.startsWith('/jolpica/')) { const k = u.slice('/jolpica/'.length); return jol[k] ? send(200, JSON.stringify(jol[k])) : send(404, '{}'); }
    if (u === '/signalrcore/negotiate' && req.method === 'POST') { res.setHeader('Set-Cookie', 'AWSALBCORS=abc; Path=/'); return send(200, JSON.stringify({ connectionToken: 'tok123', negotiateVersion: 1 })); }
    send(404, 'not found', 'text/plain');
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, sock, head) => {
    if (!req.url.startsWith('/signalrcore?id=tok123') || !/AWSALBCORS=abc/.test(req.headers.cookie || '')) { sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, (ws) => {
      ws.on('message', (buf) => {
        for (const f of buf.toString().split(RS).filter(Boolean)) {
          const m = JSON.parse(f);
          if (m.protocol === 'json') ws.send('{}' + RS);
          else if (m.type === 1 && m.target === 'Subscribe') {
            ws.send(JSON.stringify({ type: 3, invocationId: m.invocationId, result: { SessionInfo: sessionInfo, DriverList: drivers, TimingData: streams['TimingData.jsonStream'][0][1], TrackStatus: { Status: '2', Message: 'Yellow' }, ExtrapolatedClock: { Utc: new Date().toISOString(), Remaining: '01:00:00', Extrapolating: true } } }) + RS);
            setTimeout(() => ws.send(JSON.stringify({ type: 1, target: 'feed', arguments: ['TimingData', { Lines: { '81': { LastLapTime: { Value: '1:34.000', OverallFastest: true } } } }, '2026-11-01T14:10:00Z'] }) + RS + JSON.stringify({ type: 6 }) + RS), 200);
          }
        }
      });
    });
  });
  return new Promise((r) => server.listen(port, () => r(server)));
}

if (process.argv[1]?.endsWith('mock-f1.js')) startMock(Number(process.env.MOCK_PORT || 4001)).then(() => console.log('mock on', process.env.MOCK_PORT || 4001));
