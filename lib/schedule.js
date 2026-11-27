// Session schedule from Jolpica (FP1–3, Sprint Qualifying, Sprint, Qualifying, Race)
// and the auto-live window: connect ~1 hour before a session, stay until it is
// well over. The window is generous on purpose: start times move (rain, red flags).
import { calendar } from './jolpica.js';

const SESSION_KEYS = [
  ['FirstPractice', 'Practice 1', 90], ['SecondPractice', 'Practice 2', 90], ['ThirdPractice', 'Practice 3', 90],
  ['SprintQualifying', 'Sprint Qualifying', 60], ['SprintShootout', 'Sprint Shootout', 60], ['Sprint', 'Sprint', 60],
  ['Qualifying', 'Qualifying', 75],
];
export const BEFORE_MS = 60 * 60 * 1000;   // connect 1 h early
export const AFTER_MS = 90 * 60 * 1000;    // keep going 1.5 h past the planned end

const at = (date, time) => (date ? Date.parse(`${date}T${time || '00:00:00Z'}`.replace(/Z?$/, 'Z')) : NaN);

export function sessionsFromRaces(races) {
  const out = [];
  for (const r of races || []) {
    for (const [key, name, mins] of SESSION_KEYS) {
      const s = r[key];
      if (s?.date) out.push({ race: r.raceName, round: r.round, name, start: at(s.date, s.time), durationMin: mins });
    }
    if (r.date) out.push({ race: r.raceName, round: r.round, name: 'Race', start: at(r.date, r.time), durationMin: 120 });
  }
  return out.filter((s) => !Number.isNaN(s.start)).sort((a, b) => a.start - b.start);
}

// Pure helper (unit-tested): what is live / next at time `now`.
export function windowAt(sessions, now) {
  let current = null, next = null;
  for (const s of sessions) {
    const end = s.start + s.durationMin * 60000;
    if (now >= s.start - BEFORE_MS && now <= end + AFTER_MS && !current) current = s;
    if (s.start > now && !next) next = s;
  }
  return { current, next };
}

export class Scheduler {
  constructor({ onEnter, onExit }) {
    this.sessions = [];
    this.enabled = true;
    this.onEnter = onEnter; this.onExit = onExit;
    this.active = null;
    this.loadedAt = 0;
  }

  async refresh() {
    if (Date.now() - this.loadedAt < 6 * 60 * 60 * 1000 && this.sessions.length) return;
    try { this.sessions = sessionsFromRaces(await calendar()); this.loadedAt = Date.now(); }
    catch (e) { console.warn('[schedule] calendar unavailable:', e.message); }
  }

  async tick(now = Date.now()) {
    await this.refresh();
    const { current } = windowAt(this.sessions, now);
    if (this.enabled && current && this.active !== current) { this.active = current; this.onEnter(current); }
    else if (this.active && !current) { const s = this.active; this.active = null; this.onExit(s); }
  }

  start() { this.tick(); this.timer = setInterval(() => this.tick(), 60000); this.timer.unref?.(); }

  info(now = Date.now()) {
    const { current, next } = windowAt(this.sessions, now);
    return { enabled: this.enabled, current, next };
  }
}
