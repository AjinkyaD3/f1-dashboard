# 🏁 F1 Pit Wall: a free, pro-level F1 dashboard

A local F1 analysis dashboard that combines every free F1 data source into one data model and one UI. No API keys, no paid plans.

**Live** timing with mini-sectors · **Replay** of any session since 2018 with full car telemetry · **Race analysis** charts · **Telemetry** lap comparison with a delta-time chart · **Stats** (ideal laps, speed traps, pit stops, live championship) · **Season** standings

## Quick start

```bash
npm install
npm start
# open http://localhost:3000
```

Node 20 or newer is required.

1. **Replay**: pick a year, a Grand Prix and a session, then click **Load**. A race download is roughly 20–60 MB. Use **⏮ Start** for lights out, `Space` to play or pause, and speeds from 1× to 64×.
2. **Go Live** during a session to get F1's live timing feed.
3. Click a driver in the timing tower to see their telemetry and highlight them on the map.

## What's in it

| Tab | What you get |
|---|---|
| **Live** | Timing tower with **mini-sector colours** (purple, green, yellow, pit), gap and interval (DRS window highlighted), last and best lap, sector times, tyre compound and age, full tyre strategy, pit count and pit-lane time, laps, speed trap, places gained vs grid. Qualifying **elimination zone**. Track map with an outline built from a real lap. Driver card with live gauges (speed, gear, RPM, DRS, throttle, brake) and a 60-second speed trace. Filterable race control (flags, penalties, track limits, SC/VSC). Team radio audio. |
| **Race analysis** | Lap times (in/out laps filtered), gap to leader, **positions by lap** for all 20 cars, **tyre strategy** chart, **lap time vs tyre age** (degradation), track and air temperature. Safety Car, VSC and red-flag laps are shaded on every chart. Every chart has a hover crosshair and tooltip. |
| **Telemetry** | Compare any two drivers on their **personal best** or **last** lap: speed, **delta time** over distance, throttle, brake, gear, RPM, plus summary stats (top and average speed, full-throttle %, braking %). |
| **Stats** | Best sectors and **ideal lap** (time left on the table), **speed traps** (I1, I2, FL, ST), pit stops (stationary time, pit-lane time, tyres before → after), track status log, **live championship projection** (drivers and teams). |
| **Season** | Driver and constructor standings, last race result, calendar with the next race highlighted. |

## Data sources (all free)

| Source | Used for |
|---|---|
| **F1 live timing** (SignalR, `livetiming.formula1.com`) | Live: timing, mini-sectors, tyres, gaps, speed traps, race control, weather, track status, lap count, clock |
| **F1 static archive** (`livetiming.formula1.com/static/…`) | Replay: everything above **plus** car telemetry, car positions, team radio, pit stop times, championship prediction |
| **Jolpica** (`api.jolpi.ca`, Ergast successor) | Standings, calendar, results |

### What's free and what isn't
Since the 2025 Dutch GP, F1 only sends these live streams to F1 TV subscribers: `CarData.z` (telemetry), `Position.z` (car positions), `TeamRadio`, `PitStopSeries`, `DriverRaceInfo` and `ChampionshipPrediction`. The dashboard shows a "locked" note for those in Live mode. **All of them are in the free archive after the session**, so Replay gives you the complete dataset. If you have F1 TV, `F1_LIVE_TOKEN=<token> npm start` unlocks them live. This is optional.

### Why not OpenF1, F1 Insights, F1Dash, ESPN…
OpenF1's free tier is historical only, and it comes from the same archive this app reads directly. F1 Insights and F1Dash are wrappers around the same SignalR feed. ESPN, Sportmonks, Sportradar and API-Sports offer less data or require payment.

## How it works

```
server.js          HTTP + SSE server, routes, live/replay switching
lib/state.js       merges SignalR deltas, decodes .z streams, derives lap history,
                   per-lap distance-based telemetry traces, track outline, weather series
lib/live.js        SignalR Core client (legacy SignalR fallback), auto-reconnect
lib/replay.js      archive index + jsonStream parser, time-ordered playback, fast seek
lib/jolpica.js     standings/calendar/results with a 10-minute cache
public/            dashboard (vanilla JS + canvas charts, no build step)
test/              simulated 20-car race (mock F1 + Jolpica) and an end-to-end test
```

`npm test` runs the full stack against a simulated race (16 checks).

### API (if you want to build your own frontend)
- `GET /api/stream`: Server-Sent Events, with the merged live view about 4 times per second
- `GET /api/analysis`: lap history, positions by lap, pit stops, SC laps, weather series
- `GET /api/telemetry?nums=1,4`: best and last lap traces over distance, plus the last 60 seconds
- `GET /api/track`: track outline
- `GET /api/archive/:year`, `POST /api/replay/load {path}`, `POST /api/replay/control {action, value}`
- `POST /api/live/start`, `POST /api/stop`, `GET /api/standings`

This is an unofficial project and is not affiliated with Formula 1. F1's feed is undocumented and can change without notice.
