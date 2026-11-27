// Broadcast delay: live messages are logged as they arrive and applied to the
// state only once they are `delay` old, so the dashboard can match a TV feed
// (no spoilers). Raising the delay rebuilds the state from the log.
const MAX_LOG_MS = 4 * 60 * 60 * 1000;

export class DelayBuffer {
  constructor(state) {
    this.state = state;
    this.log = [];
    this.cursor = 0;
    this.delayMs = 0;
    this.timer = setInterval(() => this.flush(), 100);
    this.timer.unref?.();
  }

  clear() { this.log = []; this.cursor = 0; }

  push(topic, data, ts) {
    this.log.push({ at: Date.now(), topic, data, ts });
    if (this.delayMs === 0) this.flush();
  }

  apply(topic, data, ts) { this.push(topic, data, ts); } // LiveClient sink

  flush(now = Date.now()) {
    const cut = now - this.delayMs;
    while (this.cursor < this.log.length && this.log[this.cursor].at <= cut) {
      const e = this.log[this.cursor++];
      this.state.apply(e.topic, e.data, e.ts);
    }
    // trim very old history (only entries already applied)
    if (this.cursor > 5000 && now - this.log[0].at > MAX_LOG_MS) {
      const drop = this.log.findIndex((e) => now - e.at <= MAX_LOG_MS);
      if (drop > 0 && drop <= this.cursor) { this.log.splice(0, drop); this.cursor -= drop; }
    }
  }

  setDelay(seconds, now = Date.now()) {
    const ms = Math.max(0, Math.min(300, Number(seconds) || 0)) * 1000;
    const grew = ms > this.delayMs;
    this.delayMs = ms;
    if (grew) { // state is ahead of the new delay -> rebuild from the log
      this.state.reset();
      this.cursor = 0;
    }
    this.flush(now);
    return this.delayMs / 1000;
  }

  // Latest undelayed session clock, extrapolated to `now` (seconds remaining).
  liveRemaining(now = Date.now()) {
    let clock = null;
    for (let i = this.log.length - 1; i >= 0; i--) {
      const e = this.log[i];
      if (e.topic === 'ExtrapolatedClock' && e.data?.Remaining) { clock = { ...e.data, at: e.at }; break; }
    }
    if (!clock) return null;
    const rem = parseClock(clock.Remaining);
    if (rem == null) return null;
    if (!clock.Extrapolating) return rem;
    const since = clock.Utc ? (now - Date.parse(clock.Utc)) / 1000 : (now - clock.at) / 1000;
    return Math.max(0, rem - Math.max(0, since));
  }
}

// "1:02:03" / "02:03" -> seconds
export function parseClock(v) {
  // accept 0:52:30, 52:30, 52.30, 52,30 or 52 30
  const parts = String(v || '').trim().replace(/[.,\s]+/g, ':').split(':').filter((x) => x !== '').map(Number);
  if (!parts.length || parts.some((n) => Number.isNaN(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
