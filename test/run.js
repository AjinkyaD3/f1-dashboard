// Offline end-to-end test: simulated upstreams -> real server -> API + SSE checks.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { startMock, PATH } from './mock-f1.js';

const MOCK = 4001, APP = 3999;
const mock = await startMock(MOCK);
const app = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, F1_CACHE_DIR: '/tmp/f1test-cache/archive', F1_DATA_DIR: '/tmp/f1test-cache', PORT: String(APP), F1_STATIC_BASE: `http://localhost:${MOCK}/static/`, JOLPICA_BASE: `http://localhost:${MOCK}/jolpica/`, F1_LIVE_URL: `http://localhost:${MOCK}` },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((r) => app.stdout.on('data', (d) => /running/.test(d) && r()));
const base = `http://localhost:${APP}`;
const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) }).then((r) => r.json());
const get = (p) => fetch(base + p).then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function snapshot() {
  const ctrl = new AbortController();
  const r = await fetch(base + '/api/stream', { signal: ctrl.signal });
  const reader = r.body.getReader(); let buf = '';
  while (!buf.includes('\n\n')) buf += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  return JSON.parse(buf.split('\n\n')[0].replace(/^data: /, ''));
}

let pass = 0; const ok = (name) => { pass++; console.log('  ✓', name); };
try {
  assert.match(await (await fetch(base + '/')).text(), /PIT WALL/); ok('serves dashboard page');
  assert.equal((await fetch(base + '/charts.js')).status, 200); ok('serves chart library');
  assert.equal((await fetch(base + '/../server.js')).status, 404); ok('blocks path traversal');
  assert.equal((await post('/api/replay/load', { path: '../../etc/' })).error, 'Invalid session path'); ok('rejects bad session paths');

  const meetings = await get('/api/archive/2026');
  assert.equal(meetings[0].sessions[0].path, PATH); ok('lists archive meetings');

  const t0 = Date.now();
  const info = await post('/api/replay/load', { path: PATH });
  assert.equal(info.sessionStart, 60000); assert.equal(info.hasTelemetry, true);
  ok(`loads & indexes replay (${Date.now() - t0} ms)`);

  let v = await snapshot();
  assert.equal(v.drivers.length, 20); assert.equal(v.drivers[0].tla, 'NOR'); assert.equal(v.drivers[0].grid, 1);
  assert.equal(v.drivers[0].tyre.compound, 'SOFT'); assert.equal(v.track.label, 'Green');
  ok('state at lights out: 20 drivers, grid, tyres, track status');

  // jump to mid-race (after SC, after pit window)
  const t1 = Date.now();
  await post('/api/replay/control', { action: 'seek', value: 60000 + 8.5 * 100000 });
  const seekMs = Date.now() - t1;
  v = await snapshot();
  const nor = v.drivers.find((d) => d.tla === 'NOR');
  assert.ok(nor.laps >= 7, `laps=${nor.laps}`);
  assert.ok(nor.sectors.some((s) => s.segs.length === 8), 'mini-sectors present');
  assert.ok(v.drivers.some((d) => d.sectors.some((s) => s.segs.some((g) => g >= 2048))), 'coloured mini-sectors present');
  assert.ok(nor.ideal > 0 && nor.speeds.ST.best, 'ideal lap & speed trap');
  assert.ok(v.drivers.filter((d) => d.stints.length === 2).length >= 15, 'pit stops changed stints');
  assert.ok(v.drivers.some((d) => d.lastPitLane), 'pit lane time');
  assert.ok(v.rcm.some((m) => /SAFETY CAR/.test(m.Message)));
  assert.ok(v.car['4'].speed > 0 && v.pos['4'].x !== undefined);
  ok(`seek mid-race (${seekMs} ms): mini-sectors, ideal lap, traps, pit stops, RCM, telemetry`);

  const a = await get('/api/analysis');
  assert.ok(a.laps['4'].length >= 7); assert.ok(a.laps['4'][2].ms > 60000);
  assert.ok(Object.keys(a.lapSeries).length === 20 && a.lapSeries['4'][0][0] === 0);
  assert.ok(Object.values(a.trackStatusLaps).includes('4'), 'SC laps recorded');
  assert.ok(a.pitStops.length >= 15 && a.pitStops.some((p) => p.stop));
  assert.ok(a.weather.length > 3);
  assert.ok(a.laps['4'].some((l) => l.pitIn) || a.laps['4'].some((l) => l.pitOut));
  ok('analysis: lap history, positions by lap, SC laps, pit stops, weather series');

  const tel = await get('/api/telemetry?nums=4,44');
  for (const n of ['4', '44']) {
    const best = tel[n].best, last = tel[n].last;
    assert.ok(last && best, `traces for ${n}`);
    const L = last.samples[last.samples.length - 1][0];
    assert.ok(L > 4500 && L < 5500, `lap length ${L}`);
    assert.ok(last.samples.length > 300);
    assert.ok(tel[n].rolling.length > 100);
  }
  ok('telemetry: per-lap distance traces (~5 km), best & last laps, rolling 60s');

  // broadcast sync for recordings: jump to a lap or to the session clock
  let si = await post('/api/replay/sync', { lap: 5 });
  v = await snapshot(); assert.equal(v.lap.current, 5);
  si = await post('/api/replay/sync', { remaining: '1:55:00' });
  assert.equal(Math.round(si.t), 60000 + 300000);
  assert.ok((await post('/api/replay/sync', { remaining: 'nope' })).error);
  ok('replay sync to TV: by lap and by session clock');

  // team radio: same-origin proxy + transcript store
  const radioUrl = v.radio[0]?.url || `http://localhost:${MOCK}/static/${PATH}TeamRadio/LANNOR01_4_x.mp3`;
  const ar = await fetch(`${base}/api/radio/audio?url=${encodeURIComponent(radioUrl)}`);
  assert.equal(ar.status, 200); assert.equal(ar.headers.get('content-type'), 'audio/mpeg');
  assert.equal((await fetch(`${base}/api/radio/audio?url=${encodeURIComponent('https://evil.example/x.mp3')}`)).status, 400);
  await post('/api/radio/transcript', { url: radioUrl, text: 'Box box, box box' });
  assert.equal((await get('/api/radio/transcripts'))[radioUrl], 'Box box, box box');
  ok('team radio audio proxy (allow-listed) and transcript store');

  const track = await get('/api/track');
  assert.ok(track.outline && track.outline.length > 50); ok('track outline built from a clean lap');

  // second load comes from the disk cache
  const t2 = Date.now();
  const again = await post('/api/replay/load', { path: PATH });
  assert.ok(again.cache.hits > 0);
  v = await snapshot(); assert.match(v.status.message, /disk cache/);
  ok(`second load served from disk cache (${Date.now() - t2} ms)`);

  // seek backwards rebuilds cleanly
  await post('/api/replay/control', { action: 'seek', value: 60000 + 150000 });
  v = await snapshot();
  assert.ok(v.drivers.every((d) => d.stints.length === 1)); assert.equal(v.rcm.length, 1);
  ok('seek backwards rebuilds state');

  await post('/api/replay/control', { action: 'speed', value: 32 });
  await post('/api/replay/control', { action: 'play' });
  await sleep(800);
  v = await snapshot(); assert.ok(v.replay.t > 60000 + 160000, `t=${v.replay.t}`);
  await post('/api/replay/control', { action: 'pause' });
  ok('playback advances at chosen speed');

  await post('/api/replay/control', { action: 'seek', value: 1e9 });
  v = await snapshot();
  assert.ok(v.prediction?.drivers.length === 10); ok('championship prediction at race end');

  const st = await get('/api/standings');
  assert.equal(st.drivers[0].code, 'NOR'); assert.equal(st.lastRace.results[0].name, 'Max Verstappen');
  ok('Jolpica standings, calendar, last race');

  await post('/api/live/start');
  await sleep(800);
  v = await snapshot();
  assert.equal(v.mode, 'live'); assert.equal(v.status.connected, true); assert.equal(v.status.protocol, 'signalr-core');
  assert.equal(v.track.label, 'Yellow'); assert.equal(v.drivers.find((d) => d.num === '81').last, '1:34.000'); assert.equal(v.has.car, false);
  ok('live SignalR Core: handshake, cookie, subscribe, initial state, deltas');

  // broadcast delay + sync to TV clock
  const d1 = await post('/api/live/delay', { seconds: 30 });
  assert.equal(d1.delay, 30);
  v = await snapshot(); assert.equal(v.drivers.length, 0, 'everything held back by the delay');
  await post('/api/live/delay', { seconds: 0 });
  await sleep(300);
  v = await snapshot(); assert.equal(v.drivers.length, 20);
  const sy = await post('/api/live/sync', { remaining: '1:00:10' });
  assert.ok(sy.delay >= 9 && sy.delay <= 11, `delay=${sy.delay}`);
  assert.ok(v.schedule && 'enabled' in v.schedule);
  ok(`live broadcast delay and sync-to-TV (TV 10 s behind -> delay ${sy.delay}s)`);

  await post('/api/stop');
  console.log(`\nAll ${pass} checks passed.`);
} catch (e) {
  console.error('\nFAILED:', e.stack || e.message); process.exitCode = 1;
} finally {
  app.kill(); mock.close(); setTimeout(() => process.exit(), 100);
}
