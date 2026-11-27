// Unit tests for pure pieces: delay buffer, clock parsing, session schedule window.
import assert from 'node:assert/strict';
import { DelayBuffer, parseClock } from '../lib/delay.js';
import { sessionsFromRaces, windowAt, BEFORE_MS } from '../lib/schedule.js';

let pass = 0; const ok = (n) => { pass++; console.log('  ✓', n); };

// delay buffer
const applied = [];
const fake = { apply: (t, d) => applied.push(d.v), reset: () => { applied.length = 0; } };
const buf = new DelayBuffer(fake); clearInterval(buf.timer);
const T = 1_000_000;
buf.log.push({ at: T, topic: 'X', data: { v: 1 } }, { at: T + 5000, topic: 'X', data: { v: 2 } }, { at: T + 10000, topic: 'X', data: { v: 3 } });
buf.flush(T + 10000); assert.deepEqual(applied, [1, 2, 3]);
buf.setDelay(6, T + 10000); assert.deepEqual(applied, [1]);            // raising delay rebuilds from log
buf.flush(T + 11000); assert.deepEqual(applied, [1, 2]);
buf.setDelay(0, T + 11000); assert.deepEqual(applied, [1, 2, 3]);     // lowering catches up
ok('delay buffer holds back, rebuilds on increase, catches up on decrease');

assert.equal(parseClock('1:02:03'), 3723); assert.equal(parseClock('02:03'), 123); assert.equal(parseClock('x'), null);
assert.equal(parseClock('52.30'), 3150); assert.equal(parseClock('52:30'), 3150); assert.equal(parseClock(' 0:52:30 '), 3150);
buf.log.push({ at: T, topic: 'ExtrapolatedClock', data: { Remaining: '00:10:00', Extrapolating: true, Utc: new Date(T).toISOString() } });
assert.equal(buf.liveRemaining(T + 60000), 540);
ok('session clock parsing and extrapolation');

// schedule
const races = [{ raceName: 'Test GP', round: '1', date: '2026-12-06', time: '13:00:00Z',
  FirstPractice: { date: '2026-12-04', time: '09:30:00Z' }, Qualifying: { date: '2026-12-05', time: '14:00:00Z' }, Sprint: { date: '2026-12-05', time: '10:00:00Z' } }];
const ss = sessionsFromRaces(races);
assert.deepEqual(ss.map((s) => s.name), ['Practice 1', 'Sprint', 'Qualifying', 'Race']);
const race = ss[3];
assert.equal(windowAt(ss, race.start - BEFORE_MS - 1000).current?.name, undefined);
assert.equal(windowAt(ss, race.start - BEFORE_MS + 1000).current?.name, 'Race');
assert.equal(windowAt(ss, race.start + 3 * 3600000).current?.name, 'Race');   // still on if it runs long
assert.equal(windowAt(ss, race.start + 5 * 3600000).current, null);
assert.equal(windowAt(ss, Date.parse('2026-12-01T00:00:00Z')).next.name, 'Practice 1');
ok('schedule: sessions from Jolpica, connect 1 h early, tolerate overruns');

console.log(`\nAll ${pass} unit checks passed.`);
