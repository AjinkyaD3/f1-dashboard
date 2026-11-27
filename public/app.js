// F1 Pit Wall front-end. The server pushes the live view over SSE; heavier
// datasets (lap history, telemetry traces, track outline) are fetched on demand.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json());
const getJSON = (url) => fetch(url).then((r) => r.json());
const hhmmss = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const utcTime = (u) => (u ? String(u).replace('Z', '').split('T')[1]?.slice(0, 8) : '');
const fmtLap = (sec, full) => { if (sec == null || Number.isNaN(sec)) return '–'; const m = Math.floor(sec / 60), s = sec - m * 60; return `${m}:${s.toFixed(full ? 3 : 1).padStart(full ? 6 : 4, '0')}`; };
const fmtMs = (ms) => (ms == null ? '' : fmtLap(ms / 1000, true));
const lapMs = (v) => { const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(String(v || '').trim()); return m ? Math.round(((+m[1] || 0) * 60 + +m[2]) * 1000) : null; };

const TYRE = { SOFT: ['S', '#ff3b3b'], MEDIUM: ['M', '#f5c518'], HARD: ['H', '#e8e8e8'], INTERMEDIATE: ['I', '#43b02a'], WET: ['W', '#2f7fd6'], UNKNOWN: ['?', '#777'], TEST_UNKNOWN: ['T', '#777'] };
const TYRE_COLORS = Object.fromEntries(Object.entries(TYRE).map(([k, v]) => [k, v[1]]));
const BAND = { '4': 'rgba(255,181,71,.10)', '6': 'rgba(255,181,71,.07)', '7': 'rgba(255,181,71,.05)', '5': 'rgba(225,6,0,.14)', '2': 'rgba(245,197,24,.04)' };

const MINI = new URLSearchParams(location.search).has('mini');
if (MINI) document.body.classList.add('mini');
let view = null, selected = null, tab = 'live', seeking = false, sessionKey = '', lastReplayT = 0;
let analysis = null, outline = null, clientPts = [], rcmFilter = 'all';
const chosen = new Set(); let chosenInit = false;

// ---------------- stream ----------------
const es = new EventSource('/api/stream');
es.onmessage = (e) => { view = JSON.parse(e.data); onView(); };
es.onerror = () => setStatus(false, 'Lost connection to local server, retrying…');
function setStatus(on, text) { $('#statusDot').classList.toggle('on', on); $('#statusText').textContent = text; }

function onView() {
  const v = view;
  const key = `${v.mode}|${v.session.path}`;
  const t = v.replay?.t ?? 0;
  if (key !== sessionKey || (v.mode === 'replay' && t < lastReplayT - 5000)) {
    if (key !== sessionKey) { outline = null; chosenInit = false; chosen.clear(); analysis = null; }
    sessionKey = key; clientPts = []; for (const k in anim) delete anim[k];
  }
  lastReplayT = t;
  if (!selected && v.drivers.length) selected = v.drivers[0].num;
  if (!chosenInit && v.drivers.length) { v.drivers.slice(0, 5).forEach((d) => chosen.add(d.num)); chosenInit = true; renderChips(); }
  for (const p of Object.values(v.pos || {})) if (p.status === 'OnTrack' && (p.x || p.y)) clientPts.push([p.x, p.y]);
  if (clientPts.length > 8000) clientPts = clientPts.filter((_, i) => i % 2 === 0);

  setStatus(!!v.status?.connected, `${v.status?.source && v.status.source !== 'idle' ? v.status.source + ': ' : ''}${v.status?.message || ''}`);
  updateTargets(v);
  if (MINI) { renderMini(v); return; }
  renderHeader(v); renderTransport(v); renderControls(v);
  if (tab === 'live') { renderTower(v); renderDriverCard(v); renderRcm(v); renderRadio(v); }
  if (tab === 'stats') renderStats();
  syncTelSelects(v);
}

// ---------------- header ----------------
function renderHeader(v) {
  const s = v.session;
  $('#sessTitle').textContent = s.meeting ? `${s.meeting} — ${s.name}` : (v.mode === 'live' ? 'Waiting for a live session…' : 'No session');
  $('#sessSub').textContent = [s.circuit || s.location, s.country, v.sessionStatus].filter(Boolean).join(' · ') || 'Choose Live or load a Replay';
  const tp = $('#trackPill');
  tp.textContent = v.track.label || '—';
  tp.className = 'pill ' + ({ '1': 'g', '2': 'y', '4': 'sc', '5': 'r', '6': 'sc', '7': 'sc' }[v.track.code] || '');
  $('#lapPill').hidden = !v.lap;
  $('#lapPill').textContent = v.lap ? `Lap ${v.lap.current ?? '–'}/${v.lap.total ?? '–'}` : '';
  $('#clockPill').textContent = v.clock?.remaining || '–:–:–';
  const pp = $('#partPill'); pp.hidden = !s.part; pp.className = 'pill q'; pp.textContent = s.part ? `Q${s.part}` : '';
  const w = v.weather;
  $('#wxStrip').innerHTML = w ? `<span>Air <b>${esc(w.AirTemp)}°</b></span><span>Track <b>${esc(w.TrackTemp)}°</b></span><span>Hum <b>${esc(w.Humidity)}%</b></span><span>Wind <b>${esc(w.WindSpeed)}</b></span><span>${w.Rainfall === '1' || w.Rainfall === 1 ? '<b style="color:#5aa9ff">RAIN</b>' : 'Dry'}</span>` : '';
}

// ---------------- timing tower ----------------
const tcls = (pb, ob) => (ob ? 'ob' : pb ? 'pb' : '');
function tyreHTML(t) {
  if (!t) return '';
  const [l, c] = TYRE[t.compound] || ['?', '#888'];
  return `<span class="tyre" title="${esc(t.compound)} · ${t.new ? 'new' : 'used'} set · ${t.age ?? '?'} laps old"><b style="border-color:${c};color:${c}">${l}</b>${t.age ?? ''}${t.new ? '' : '<small>u</small>'}</span>`;
}
function renderTower(v) {
  const tb = $('#tower tbody');
  if (!v.drivers.length) { tb.innerHTML = `<tr><td colspan="15" class="empty">No timing data yet.</td></tr>`; return; }
  const cutoff = v.session.cutoff;
  tb.innerHTML = v.drivers.map((d) => {
    const sec = d.sectors.map((s) => `<td><div class="segs">${s.segs.map((g) => `<i class="seg s${g}"></i>`).join('')}</div><div class="secv ${tcls(s.pb, s.ob)}">${esc(s.v || '')}</div></td>`).join('');
    const pit = d.inPit ? '<span class="badge pit">IN PIT</span>' : d.pitOut ? '<span class="badge pit">OUT</span>' : `${d.pits || ''}${d.lastPitLane ? ` <small class="hint">${esc(d.lastPitLane)}s</small>` : ''}`;
    const out = d.retired || d.stopped || d.knockedOut;
    const g = d.gained == null ? '' : d.gained > 0 ? `<span class="gain up">▲${d.gained}</span>` : d.gained < 0 ? `<span class="gain dn">▼${-d.gained}</span>` : '<span class="gain eq">–</span>';
    const intNum = parseFloat(String(d.interval).replace('+', ''));
    const drs = !Number.isNaN(intNum) && intNum > 0 && intNum < 1 && v.session.type === 'Race';
    const cls = [d.num === selected ? 'sel' : '', out ? 'out' : '', cutoff && d.pos > cutoff && d.pos !== 99 ? 'danger' : '', cutoff && d.pos === cutoff ? 'cut' : ''].join(' ');
    const strat = d.stints.map((s) => `<i title="${esc(s.c)}" style="background:${(TYRE[s.c] || ['', '#777'])[1]}"></i>`).join('');
    return `<tr data-num="${esc(d.num)}" class="${cls}">
      <td class="p">${d.pos === 99 ? '' : d.pos}</td><td>${g}</td>
      <td><span class="drv"><span class="bar" style="background:${esc(d.color)}"></span>${esc(d.tla)} <small>${esc(d.num)}</small>${d.retired ? ' <span class="badge out">OUT</span>' : ''}${d.knockedOut ? ' <span class="badge">KO</span>' : ''}</span></td>
      <td>${esc(d.gap)}</td><td class="${drs ? 'drs' : ''}${d.catching ? ' catch' : ''}" title="${drs ? 'Within 1s of car ahead' : ''}">${esc(d.interval)}</td>
      <td class="${tcls(d.lastPB, d.lastOB)}">${esc(d.last)}</td>
      <td class="${d.bestOB ? 'ob' : ''}">${esc(d.best)}</td>
      ${sec}<td>${tyreHTML(d.tyre)}</td><td><span class="strat">${strat}</span></td><td>${pit}</td><td>${d.laps ?? ''}</td>
      <td class="${d.speeds.ST.ob ? 'ob' : d.speeds.ST.pb ? 'pb' : ''}">${esc(d.speeds.ST.v)}</td></tr>`;
  }).join('');
}
$('#tower tbody').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-num]'); if (!tr) return;
  selected = tr.dataset.num; rolling = []; onView(); pollRolling();
});

// ---------------- driver card + live telemetry ----------------
let rolling = [];
const rollChart = new Charts.LineChart($('#rollChart'), { tipX: (v) => `${v.toFixed(1)}s`, yMin: 0, yMax: 360, padLeft: 36, xFmt: (v) => `${Math.round(v)}s`, empty: 'Waiting for telemetry' });
function renderDriverCard(v) {
  const d = v.drivers.find((x) => x.num === selected);
  $('#dcTitle').textContent = d ? `#${d.num}` : 'select a driver';
  if (d) {
    const kv = (k, val, cls = '') => `<div class="kv"><small>${k}</small><span class="${cls}">${val || '–'}</span></div>`;
    $('#driverCard').innerHTML = `<div class="name"><i style="background:${esc(d.color)}"></i>${esc(d.name)} <small>${esc(d.team)}</small></div>`
      + kv('Position', d.pos === 99 ? '' : `P${d.pos}`) + kv('Grid', d.grid ? `P${d.grid}` : '') + kv('Gap', esc(d.gap)) + kv('Interval', esc(d.interval))
      + kv('Last lap', esc(d.last), tcls(d.lastPB, d.lastOB)) + kv('Best lap', esc(d.best), d.bestOB ? 'ob' : '') + kv('Ideal lap', fmtMs(d.ideal)) + kv('Laps', d.laps ?? '')
      + kv('Tyre', d.tyre ? `${esc(d.tyre.compound)} · ${d.tyre.age ?? '?'}L` : '') + kv('Pit stops', String(d.pits ?? 0)) + kv('Top speed', d.speeds.ST.best ? `${esc(d.speeds.ST.best)} km/h` : '') + kv('Finish line', d.speeds.FL.best ? `${esc(d.speeds.FL.best)} km/h` : '');
  }
  const locked = v.mode === 'live' && !v.has.car;
  $('#telLocked').hidden = !locked;
  $('#telLive').hidden = locked;
  const c = (selected && v.car?.[selected]) || {};
  $('#tSpeed').textContent = c.speed ?? '–';
  $('#tGear').textContent = c.gear === 0 ? 'N' : (c.gear ?? '–');
  $('#tRpm').textContent = c.rpm ?? '–';
  $('#tDrs').textContent = c.drs == null ? '–' : (c.drs >= 10 ? 'OPEN' : c.drs === 8 ? 'ARMED' : 'OFF');
  $('#tDrs').style.color = c.drs >= 10 ? '#2fd36b' : '';
  $('#bThr').style.width = `${Math.min(100, c.throttle ?? 0)}%`; $('#vThr').textContent = c.throttle == null ? '–' : `${c.throttle}%`;
  const brk = c.brake ? 100 : 0; $('#bBrk').style.width = `${brk}%`; $('#vBrk').textContent = c.brake == null ? '–' : (c.brake ? 'ON' : 'OFF');
}
async function pollRolling() {
  if (tab !== 'live' || !selected || !view?.has?.car) return;
  try {
    const r = await getJSON(`/api/telemetry?nums=${selected}`);
    const rows = r[selected]?.rolling || [];
    const d = view.drivers.find((x) => x.num === selected);
    const end = rows.length ? rows[rows.length - 1][0] : 0;
    rollChart.set({ series: [{ id: 's', label: 'Speed', color: d?.color || '#fff', points: rows.map((x) => [(x[0] - end) / 1000, x[1]]) }], opts: { xMin: -60, xMax: 0, tipFmt: (y) => `${y} km/h` } });
  } catch {}
}
setInterval(pollRolling, 800);

// ---------------- map ----------------
async function pollTrack() {
  if (outline || !view?.has?.pos) return;
  try { const r = await getJSON('/api/track'); if (r.outline) outline = r.outline; } catch {}
}
setInterval(pollTrack, 4000);
// Smooth car movement: interpolate between position updates (~1 Hz from F1).
const anim = {};
function curPos(a, now) {
  if (now >= a.t1 || a.t1 === a.t0) return [a.tx, a.ty];
  const f = (now - a.t0) / (a.t1 - a.t0);
  return [a.fx + (a.tx - a.fx) * f, a.fy + (a.ty - a.fy) * f];
}
function updateTargets(v) {
  const now = performance.now();
  const fast = v.mode === 'replay' && ((v.replay?.speed || 1) > 4 || !v.replay?.playing);
  for (const [n, p] of Object.entries(v.pos || {})) {
    if (!(p.x || p.y)) continue;
    const a = anim[n];
    if (!a) { anim[n] = { fx: p.x, fy: p.y, tx: p.x, ty: p.y, t0: now, t1: now, last: now, status: p.status }; continue; }
    a.status = p.status;
    if (a.tx === p.x && a.ty === p.y) continue;
    const [cx, cy] = curPos(a, now);
    const dur = fast ? 0 : Math.min(1500, Math.max(150, now - a.last));
    Object.assign(a, { fx: cx, fy: cy, tx: p.x, ty: p.y, t0: now, t1: now + dur, last: now });
  }
}
function nearestIdx(pts, x, y) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < pts.length; i++) { const d = (pts[i][0] - x) ** 2 + (pts[i][1] - y) ** 2; if (d < bd) { bd = d; best = i; } }
  return best;
}
function drawMap(v, cv = $('#mapCanvas'), compact = false) {
  const [ctx, w, h] = Charts.fit(cv);
  ctx.clearRect(0, 0, w, h);
  const now = performance.now();
  const cars = Object.entries(anim).map(([n, a]) => [n, curPos(a, now), a.status]);
  const pts = outline || clientPts;
  if (!compact) {
    const note = $('#mapNote');
    note.textContent = !cars.length && !pts.length ? (v.mode === 'live' ? 'positions are F1 TV-only live' : '') : (outline ? '' : 'building track outline…');
  }
  if (!cars.length && !pts.length) {
    ctx.fillStyle = '#8a93a6'; ctx.font = '12px system-ui';
    ctx.fillText(v.mode === 'live' ? 'Live positions are locked by F1 — free in Replay.' : 'Load a replay to see cars on track.', 12, 22);
    return;
  }
  const all = pts.length ? pts : cars.map(([, p]) => p);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of all) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const pad = compact ? 12 : 22, s = Math.min((w - pad * 2) / ((maxX - minX) || 1), (h - pad * 2) / ((maxY - minY) || 1));
  const ox = (w - (maxX - minX) * s) / 2, oy = (h - (maxY - minY) * s) / 2;
  const P = (x, y) => [ox + (x - minX) * s, h - (oy + (y - minY) * s)];
  if (outline) {
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const [lw, col] of [[compact ? 6 : 9, '#1f2533'], [compact ? 2 : 3, '#3a4357']]) {
      ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.beginPath();
      outline.forEach(([x, y], i) => { const [a, b] = P(x, y); i ? ctx.lineTo(a, b) : ctx.moveTo(a, b); });
      ctx.closePath(); ctx.stroke();
    }
    const [sx, sy] = P(...outline[0]); ctx.fillStyle = '#fff'; ctx.fillRect(sx - 1, sy - 6, 3, 12);
  } else {
    ctx.fillStyle = '#3a4357'; for (const [x, y] of clientPts) { const [a, b] = P(x, y); ctx.fillRect(a, b, 1.5, 1.5); }
  }
  // Safety Car: F1 sends no GPS for it, so place it a little ahead of the leader on the outline
  if (v.track.code === '4' && outline && v.drivers[0] && anim[v.drivers[0].num]) {
    const [lx, ly] = curPos(anim[v.drivers[0].num], now);
    const i = nearestIdx(outline, lx, ly), step = Math.max(3, Math.round(outline.length * 0.025));
    const [a, b] = P(...outline[(i + step) % outline.length]);
    ctx.fillStyle = '#ffb547'; ctx.beginPath(); ctx.roundRect(a - 12, b - 8, 24, 16, 4); ctx.fill();
    ctx.fillStyle = '#0b0d12'; ctx.font = 'bold 10px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('SC', a, b + 0.5);
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  }
  const byNum = Object.fromEntries(v.drivers.map((d) => [d.num, d]));
  const order = cars.sort(([a], [b]) => (a === selected) - (b === selected));
  for (const [num, [x, y]] of order) {
    const d = byNum[num]; const [a, b] = P(x, y); const sel = num === selected && !compact;
    ctx.beginPath(); ctx.arc(a, b, sel ? 8 : compact ? 4.5 : 6, 0, Math.PI * 2); ctx.fillStyle = d?.color || '#fff'; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = sel ? '#fff' : '#0a0c11'; ctx.stroke();
    if (!compact || (d && d.pos <= 3)) { ctx.fillStyle = sel ? '#fff' : '#c9cfdb'; ctx.font = `${sel ? 'bold ' : ''}10px system-ui`; ctx.fillText(d?.tla || num, a + 8, b - 6); }
  }
}
(function loop() {
  if (view) { if (MINI) drawMap(view, $('#miniMap'), true); else if (tab === 'live') drawMap(view); }
  requestAnimationFrame(loop);
})();

// ---------------- mini window (picture-in-picture) ----------------
function renderMini(v) {
  const s = v.session;
  $('#miniTitle').textContent = s.meeting ? `${s.meeting} · ${s.name}` : 'Waiting for session…';
  const tp = $('#miniTrack'); tp.textContent = v.track.label || '—';
  tp.className = 'pill ' + ({ '1': 'g', '2': 'y', '4': 'sc', '5': 'r', '6': 'sc', '7': 'sc' }[v.track.code] || '');
  $('#miniLap').textContent = v.lap ? `L${v.lap.current ?? '–'}/${v.lap.total ?? '–'}` : (v.clock?.remaining || '');
  const race = s.type === 'Race';
  $('#miniTower').innerHTML = v.drivers.map((d) => {
    const [l, c] = d.tyre ? (TYRE[d.tyre.compound] || ['?', '#888']) : ['', '#888'];
    return `<tr class="${d.retired ? 'out' : ''}"><td class="p">${d.pos === 99 ? '' : d.pos}</td><td><span class="drv"><span class="bar" style="background:${esc(d.color)}"></span>${esc(d.tla)}</span></td>
      <td>${esc(race ? (d.pos === 1 ? d.gap : d.interval) : d.gap)}</td><td>${l ? `<b style="color:${c}">${l}</b>${d.tyre.age ?? ''}` : ''}</td><td class="${tcls(d.lastPB, d.lastOB)}">${esc(d.last)}</td></tr>`;
  }).join('');
  $('#miniRcm').innerHTML = v.rcm.slice(0, 4).map((m) => `<li><time>${esc(utcTime(m.Utc))}</time><span>${esc(m.Message)}</span></li>`).join('');
}
async function openMini() {
  const url = '/?mini=1';
  if ('documentPictureInPicture' in window) {
    try {
      const pip = await documentPictureInPicture.requestWindow({ width: 360, height: 640 });
      pip.document.body.style.cssText = 'margin:0;background:#0a0c11';
      const f = pip.document.createElement('iframe');
      f.src = url; f.style.cssText = 'border:0;width:100vw;height:100vh;display:block';
      pip.document.body.appendChild(f);
      return;
    } catch (e) { console.warn('PiP failed, opening a popup instead', e); }
  }
  window.open(url, 'pitwall-mini', 'width=380,height=700');
}
$('#btnPip').onclick = openMini;

// ---------------- live controls: delay, TV sync, auto-live, next session ----------------
let delayDrag = false;
const fmtIn = (ms) => { const m = Math.round(ms / 60000); if (m < 60) return `${m}m`; const h = Math.floor(m / 60); if (h < 48) return `${h}h ${m % 60}m`; return `${Math.floor(h / 24)}d ${h % 24}h`; };
function renderControls(v) {
  $('#delayGroup').hidden = v.mode !== 'live';
  if (!delayDrag) { $('#delay').value = v.delay || 0; $('#delayLabel').textContent = `${v.delay || 0}s`; }
  $('#autoLive').checked = !!v.schedule?.enabled;
  const np = $('#nextPill'); const sc = v.schedule || {};
  np.classList.remove('live');
  if (sc.current && v.mode !== 'live') { np.hidden = false; np.classList.add('live'); np.textContent = `● ${sc.current.name} window open — go live`; }
  else if (sc.current) { np.hidden = false; np.textContent = `${sc.current.race} · ${sc.current.name}`; }
  else if (sc.next) { np.hidden = false; np.textContent = `Next: ${sc.next.race.replace(' Grand Prix', ' GP')} · ${sc.next.name} in ${fmtIn(sc.next.start - Date.now())}`; }
  else np.hidden = true;
}
$('#nextPill').onclick = () => { if ($('#nextPill').classList.contains('live')) post('/api/live/start'); };
$('#delay').oninput = (e) => { delayDrag = true; $('#delayLabel').textContent = `${e.target.value}s`; };
$('#delay').onchange = async (e) => { await post('/api/live/delay', { seconds: Number(e.target.value) }); delayDrag = false; };
$('#btnTvSync').onclick = async () => {
  const r = await post('/api/live/sync', { remaining: $('#tvClock').value });
  setStatus(!r.error, r.error ? r.error : `Synced to TV: delay ${r.delay}s`);
};
$('#autoLive').onchange = (e) => post('/api/auto', { enabled: e.target.checked });
$('#btnReplaySync').onclick = async () => {
  const raw = $('#replaySync').value.trim();
  const m = /^(?:lap\s*)?(\d{1,3})$/i.exec(raw);
  const r = await post('/api/replay/sync', m ? { lap: Number(m[1]) } : { remaining: raw });
  if (r.error) setStatus(false, r.error);
};

// ---------------- race control + radio ----------------
const RCM_F = {
  all: () => true,
  flag: (m) => m.Category === 'Flag',
  pen: (m) => /PENALTY|INVESTIGATION|NOTED|REPRIMAND|STEWARDS/i.test(m.Message || ''),
  tl: (m) => /TRACK LIMITS|DELETED/i.test(m.Message || ''),
  sc: (m) => m.Category === 'SafetyCar' || /SAFETY CAR|\bVSC\b/i.test(m.Message || ''),
};
$('#rcmFilter').onclick = (e) => { const b = e.target.closest('[data-f]'); if (!b) return; rcmFilter = b.dataset.f; $$('#rcmFilter .chip').forEach((x) => x.classList.toggle('on', x === b)); if (view) renderRcm(view); };
function renderRcm(v) {
  const list = v.rcm.filter(RCM_F[rcmFilter]);
  $('#rcm').innerHTML = list.length ? list.slice(0, 120).map((m) => {
    const flag = m.Category === 'SafetyCar' ? 'SC' : (m.Flag || '').split(' ')[0];
    return `<li><span class="flag ${esc(flag)}"></span><time>${esc(utcTime(m.Utc))}${m.Lap ? ` L${esc(m.Lap)}` : ''}</time><span>${esc(m.Message)}</span></li>`;
  }).join('') : '<li class="empty">No messages.</li>';
}
let radioSig = '', transcripts = {}, asr = null, asrLoading = null;
async function loadTranscripts() { try { transcripts = await getJSON('/api/radio/transcripts'); radioSig = ''; if (view) renderRadio(view); } catch {} }
loadTranscripts(); setInterval(loadTranscripts, 30000);
function renderRadio(v) {
  const sig = v.radio.map((r) => r.url).join('|') + v.drivers.length + Object.keys(transcripts).length;
  if (sig === radioSig) return; radioSig = sig;  // re-rendering would stop playing audio
  const byNum = Object.fromEntries(v.drivers.map((d) => [d.num, d]));
  $('#radio').innerHTML = v.radio.length ? v.radio.map((r) => {
    const tr = r.url && transcripts[r.url];
    return `<li class="rad"><time>${esc(utcTime(r.utc))}</time><b style="min-width:34px">${esc(byNum[r.num]?.tla || r.num)}</b>${r.url ? `<audio controls preload="none" src="${esc(r.url)}"></audio>` : ''}
      ${r.url && !tr ? `<button class="chip small" data-tr="${esc(r.url)}">Aa</button>` : ''}${tr ? `<span class="tr">“${esc(tr)}”</span>` : ''}</li>`;
  }).join('') : `<li class="empty">${v.mode === 'live' ? 'Live team radio is F1 TV-only; free in Replay.' : 'No radio clips yet.'}</li>`;
}
async function getAsr() {
  if (asr) return asr;
  if (!asrLoading) {
    const st = $('#trStatus'); st.hidden = false; st.textContent = 'Loading speech model (Whisper, ~75 MB, first time only)…';
    asrLoading = import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3')
      .then(({ pipeline }) => pipeline('automatic-speech-recognition', 'Xenova/whisper-base.en'))
      .then((p) => { asr = p; st.hidden = true; return p; })
      .catch((e) => { asrLoading = null; st.textContent = `Could not load the speech model: ${e.message}`; throw e; });
  }
  return asrLoading;
}
async function transcribe(url) {
  const st = $('#trStatus');
  try {
    const p = await getAsr();
    st.hidden = false; st.textContent = 'Transcribing…';
    const out = await p(`/api/radio/audio?url=${encodeURIComponent(url)}`);
    const text = (out?.text || '').trim() || '(no speech detected)';
    transcripts[url] = text; radioSig = '';
    await post('/api/radio/transcript', { url, text });
    st.hidden = true; if (view) renderRadio(view);
  } catch (e) { st.hidden = false; st.textContent = `Transcription failed: ${e.message}`; }
}
$('#radio').addEventListener('click', (e) => { const b = e.target.closest('[data-tr]'); if (b) { b.disabled = true; b.textContent = '…'; transcribe(b.dataset.tr); } });
$('#btnTrAll').onclick = async () => { for (const r of (view?.radio || [])) if (r.url && !transcripts[r.url]) await transcribe(r.url); };

// ---------------- analysis ----------------
const lapChart = new Charts.LineChart($('#lapChart'), { xInt: true, tipX: (v) => `Lap ${v}`, yFmt: (v) => fmtLap(v), tipFmt: (v) => fmtLap(v, true), xLabel: 'lap', empty: 'Lap times appear as laps are completed' });
const gapChart = new Charts.LineChart($('#gapChart'), { xInt: true, tipX: (v) => `Lap ${v}`, yFmt: (v) => `${v}s`, tipFmt: (v) => `+${v.toFixed(3)}s`, xLabel: 'lap', invertY: true, yMin: 0, yPad: false, empty: 'Gaps appear in races' });
const posChart = new Charts.LineChart($('#posChart'), { xInt: true, tipX: (v) => `Lap ${v}`, invertY: true, yMin: 1, yTicks: [1, 5, 10, 15, 20], yFmt: (v) => `P${v}`, tipFmt: (v) => `P${v}`, xLabel: 'lap', endLabels: true, padLeft: 40, yPad: false });
const degChart = new Charts.LineChart($('#degChart'), { xInt: true, tipX: (v) => `Tyre age ${v} laps`, yFmt: (v) => fmtLap(v), tipFmt: (v, p) => `${fmtLap(v, true)}`, xLabel: 'tyre age', xFmt: (v) => `${v}`, empty: 'Needs clean laps' });
const wxChart = new Charts.LineChart($('#wxChart'), { tipX: (v) => `${v.toFixed(0)} min`, yFmt: (v) => `${v}°`, tipFmt: (v) => `${v.toFixed(1)} °C`, xFmt: (v) => `${Math.round(v)}m`, endLabels: true, empty: 'Weather updates about once a minute' });
const stintChart = new Charts.StintChart($('#stintChart'));

function renderChips() {
  if (!view) return;
  $('#driverChips').innerHTML = view.drivers.map((d) => `<button class="dchip ${chosen.has(d.num) ? 'on' : ''}" data-num="${esc(d.num)}"><i class="${analysis?.meta?.[d.num]?.dash ? 'dash' : ''}" style="background:${esc(d.color)};color:${esc(d.color)}"></i>${esc(d.tla)}</button>`).join('');
}
$('#driverChips').onclick = (e) => { const b = e.target.closest('[data-num]'); if (!b) return; const n = b.dataset.num; chosen.has(n) ? chosen.delete(n) : chosen.add(n); renderChips(); renderAnalysis(); };
$$('[data-pick]').forEach((b) => b.onclick = () => {
  const k = b.dataset.pick; chosen.clear();
  if (k !== 'none') view.drivers.slice(0, k === 'all' ? 99 : Number(k)).forEach((d) => chosen.add(d.num));
  renderChips(); renderAnalysis();
});
$('#hidePit').onchange = () => renderAnalysis();

async function pollAnalysis() {
  if (tab !== 'analysis' && tab !== 'stats') return;
  try { analysis = await getJSON('/api/analysis'); } catch { return; }
  if (tab === 'analysis') { renderChips(); renderAnalysis(); } else renderStats();
}
setInterval(pollAnalysis, 2500);

function scBands() {
  const b = [];
  for (const [lap, code] of Object.entries(analysis?.trackStatusLaps || {})) if (BAND[code] && code !== '2') b.push({ x0: Number(lap) - 0.5, x1: Number(lap) + 0.5, color: BAND[code] });
  return b;
}
function renderAnalysis() {
  if (!analysis || !view) return;
  const meta = analysis.meta;
  const ser = (num, points, extra = {}) => ({ id: num, label: meta[num]?.tla || num, color: meta[num]?.color || '#888', dash: meta[num]?.dash, points, ...extra });
  const hide = $('#hidePit').checked;
  const allClean = Object.values(analysis.laps).flat().filter((l) => l.ms && !l.pitIn && !l.pitOut && l.lap > 1).map((l) => l.ms).sort((a, b) => a - b);
  const median = allClean[Math.floor(allClean.length / 2)] || null;
  const ok = (l) => l.ms && (!hide || (!l.pitIn && !l.pitOut && l.lap > 1 && (!median || l.ms < median * 1.07)));
  const nums = [...chosen].filter((n) => meta[n]);

  lapChart.set({ series: nums.map((n) => ser(n, (analysis.laps[n] || []).filter(ok).map((l) => [l.lap, l.ms / 1000]))), bands: scBands() });
  gapChart.set({ series: nums.map((n) => ser(n, (analysis.laps[n] || []).filter((l) => l.gap != null).map((l) => [l.lap, l.gap]))), bands: scBands() });
  const nDrivers = Object.keys(analysis.lapSeries).length;
  posChart.set({ series: Object.keys(analysis.lapSeries).filter((n) => meta[n]).map((n) => ser(n, analysis.lapSeries[n], { dim: chosen.size && !chosen.has(n) })), bands: scBands(), opts: { yMax: Math.max(nDrivers, 2), yTicks: [1, 5, 10, 15, 20].filter((x) => x <= Math.max(nDrivers, 2)) } });

  const rows = view.drivers.filter((d) => d.stints.length).map((d) => ({ label: d.tla, stints: d.stints.map((s) => ({ c: s.c, new: s.new, len: Math.max(0, (s.total ?? 0) - (s.start ?? 0)) })) }));
  stintChart.set(rows, analysis.totalLaps, TYRE_COLORS);

  degChart.set({ series: nums.map((n) => {
    const pts = []; let prevAge = -1;
    for (const l of (analysis.laps[n] || []).filter((l) => l.ms && !l.pitIn && !l.pitOut && l.lap > 1 && l.age != null && (!median || l.ms < median * 1.07))) {
      if (l.age < prevAge) pts.push([l.age, null]);
      pts.push([l.age, l.ms / 1000]); prevAge = l.age;
    }
    return ser(n, pts);
  }) });

  const w = analysis.weather.filter((r) => r.t != null);
  wxChart.set({ series: [
    { id: 'track', label: 'Track', color: '#ff8a3d', points: w.map((r) => [r.t, r.track]) },
    { id: 'air', label: 'Air', color: '#5aa9ff', points: w.map((r) => [r.t, r.air]) },
  ] });
}

// ---------------- telemetry compare ----------------
const telCharts = {
  speed: new Charts.LineChart($('#cSpeed'), { tipX: (v) => `${Math.round(v)} m`, xFmt: (v) => `${Math.round(v)}`, xLabel: 'm', tipFmt: (v) => `${Math.round(v)} km/h` }),
  delta: new Charts.LineChart($('#cDelta'), { tipX: (v) => `${Math.round(v)} m`, zero: true, xFmt: (v) => `${Math.round(v)}`, xLabel: 'm', yFmt: (v) => `${v}s`, tipFmt: (v) => `${v > 0 ? '+' : ''}${v.toFixed(3)}s` }),
  thr: new Charts.LineChart($('#cThr'), { tipX: (v) => `${Math.round(v)} m`, yMin: 0, yMax: 100, xFmt: (v) => `${Math.round(v)}`, tipFmt: (v) => `${Math.round(v)}%` }),
  brk: new Charts.LineChart($('#cBrk'), { tipX: (v) => `${Math.round(v)} m`, yMin: 0, yMax: 1.05, yTicks: [0, 1], yFmt: (v) => (v ? 'ON' : 'OFF'), tipFmt: (v) => (v ? 'ON' : 'OFF'), xFmt: (v) => `${Math.round(v)}` }),
  gear: new Charts.LineChart($('#cGear'), { tipX: (v) => `${Math.round(v)} m`, yMin: 0, yMax: 8.5, yTicks: [1, 2, 3, 4, 5, 6, 7, 8], xFmt: (v) => `${Math.round(v)}`, yPad: false }),
  rpm: new Charts.LineChart($('#cRpm'), { tipX: (v) => `${Math.round(v)} m`, xFmt: (v) => `${Math.round(v)}`, tipFmt: (v) => `${Math.round(v)} rpm` }),
};
let telSig = '';
function syncTelSelects(v) {
  const sig = v.drivers.map((d) => d.num).sort().join(',');
  if (sig === telSig) return; telSig = sig;
  const opts = v.drivers.map((d) => `<option value="${esc(d.num)}">${esc(d.tla)} — ${esc(d.name)}</option>`).join('');
  const a = $('#telA').value, b = $('#telB').value;
  $('#telA').innerHTML = opts; $('#telB').innerHTML = opts;
  $('#telA').value = a && v.drivers.some((d) => d.num === a) ? a : v.drivers[0]?.num || '';
  $('#telB').value = b && v.drivers.some((d) => d.num === b) ? b : v.drivers[1]?.num || v.drivers[0]?.num || '';
}
['#telA', '#telB', '#telKind', '#telSmooth'].forEach((s) => $(s).onchange = () => pollTelemetry());

function interpT(samples, d) { // time at distance d (samples sorted by distance)
  let lo = 0, hi = samples.length - 1;
  if (d <= samples[0][0]) return samples[0][6];
  if (d >= samples[hi][0]) return samples[hi][6];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (samples[m][0] < d) lo = m; else hi = m; }
  const a = samples[lo], b = samples[hi], f = (d - a[0]) / ((b[0] - a[0]) || 1);
  return a[6] + f * (b[6] - a[6]);
}
async function pollTelemetry() {
  if (tab !== 'telemetry' || !view) return;
  const A = $('#telA').value, B = $('#telB').value, kind = $('#telKind').value;
  if (!A) return;
  let r; try { r = await getJSON(`/api/telemetry?nums=${[...new Set([A, B])].join(',')}`); } catch { return; }
  const meta = Object.fromEntries(view.drivers.map((d) => [d.num, d]));
  const la = r[A]?.[kind], lb = B ? r[B]?.[kind] : null;
  const empty = !la && !lb;
  $('#telEmpty').hidden = !empty; $('#telPanels').hidden = empty;
  if (empty) {
    $('#telEmpty').textContent = view.mode === 'live' && !view.has.car
      ? 'Live car telemetry is locked by F1 (F1 TV only). Load this session in Replay after it ends to compare laps.'
      : 'No completed lap telemetry yet for these drivers. In Replay, let it play for a lap or two (or seek forward).';
    return;
  }
  const laps = [[A, la], [B, lb]].filter(([n, l]) => l && n);
  const sameTeam = A && B && meta[A]?.team === meta[B]?.team && A !== B;
  const colorOf = (n, i) => (i === 1 && sameTeam ? '#ffffff' : meta[n]?.color || '#888');
  // scale distance of B so both laps share A's lap length (integration drift)
  const L = laps[0][1].samples[laps[0][1].samples.length - 1][0] || 1;
  const norm = laps.map(([n, l], i) => { const Ln = l.samples[l.samples.length - 1][0] || 1; return { n, l, i, s: l.samples.map((x) => [x[0] * (L / Ln), ...x.slice(1)]) }; });
  const smooth = $('#telSmooth').checked;
  const ma = (pts) => { if (!smooth) return pts; const k = 2; return pts.map((p, j) => { let sum = 0, c = 0; for (let q = Math.max(0, j - k); q <= Math.min(pts.length - 1, j + k); q++) if (pts[q][1] != null) { sum += pts[q][1]; c++; } return [p[0], c ? sum / c : null]; }); };
  const mk = (idx) => norm.map(({ n, i, s }) => ({ id: n + i, label: `${meta[n]?.tla || n} L${laps[i][1].lap}`, color: colorOf(n, i), dash: i === 1, width: 1.6, points: [1, 2, 5].includes(idx) ? ma(s.map((x) => [x[0], x[idx]])) : s.map((x) => [x[0], x[idx]]) }));
  telCharts.speed.set({ series: mk(1) });
  telCharts.thr.set({ series: mk(2) });
  telCharts.brk.set({ series: mk(3).map((s) => ({ ...s, step: true })) });
  telCharts.gear.set({ series: mk(4).map((s) => ({ ...s, step: true })) });
  telCharts.rpm.set({ series: mk(5) });
  if (norm.length === 2) {
    const [a, b] = norm; const pts = [];
    for (let d = 0; d <= L; d += 10) pts.push([d, +(interpT(b.s, d) - interpT(a.s, d)).toFixed(3)]);
    telCharts.delta.set({ series: [{ id: 'd', label: `${meta[B]?.tla} vs ${meta[A]?.tla}`, color: '#e8ebf2', points: pts }] });
  } else telCharts.delta.set({ series: [] });

  $('#telSum').innerHTML = laps.map(([n, l], i) => {
    const s = l.samples, dur = s[s.length - 1][6] - s[0][6] || 1;
    let full = 0, brake = 0; for (let k = 1; k < s.length; k++) { const dt = s[k][6] - s[k - 1][6]; if (s[k][2] >= 98) full += dt; if (s[k][3]) brake += dt; }
    const top = Math.max(...s.map((x) => x[1] || 0)), avg = s.reduce((acc, x) => acc + (x[1] || 0), 0) / s.length;
    const kv = (k, v) => `<div class="kv"><small>${k}</small><span>${v}</span></div>`;
    return `<section class="card"><div class="who"><i style="background:${colorOf(n, i)}"></i>${esc(meta[n]?.tla || n)} <span class="hint">${i ? 'B' : 'A'} · lap ${l.lap}</span></div>`
      + kv('Lap time', fmtMs(l.ms) || '–') + kv('Tyre', esc(l.compound || '–')) + kv('Top speed', `${top} km/h`) + kv('Avg speed', `${avg.toFixed(0)} km/h`)
      + kv('Full throttle', `${((full / dur) * 100).toFixed(0)}%`) + kv('Braking', `${((brake / dur) * 100).toFixed(0)}%`) + kv('Lap length', `${(L / 1000).toFixed(2)} km`) + '</section>';
  }).join('');
  $('#telInfo').textContent = sameTeam ? 'Teammates: B is drawn in white' : '';
}
setInterval(pollTelemetry, 3000);

// ---------------- stats ----------------
function renderStats() {
  if (!view) return;
  const v = view; const meta = Object.fromEntries(v.drivers.map((d) => [d.num, d]));
  const name = (n) => `<span class="drv"><span class="bar" style="background:${esc(meta[n]?.color || '#888')};height:14px"></span>${esc(meta[n]?.tla || n)}</span>`;
  // sectors + ideal
  const rows = v.drivers.filter((d) => d.best || d.ideal).sort((a, b) => (lapMs(a.best) ?? 1e12) - (lapMs(b.best) ?? 1e12));
  $('#tSectors').innerHTML = '<tr><th>#</th><th>Driver</th><th>Best lap</th><th>Best S1</th><th>Best S2</th><th>Best S3</th><th>Ideal lap</th><th>Time left on table</th><th>Lap of best</th></tr>'
    + (rows.length ? rows.map((d, i) => {
      const lost = lapMs(d.best) && d.ideal ? lapMs(d.best) - d.ideal : null;
      return `<tr><td>${i + 1}</td><td>${name(d.num)}</td><td class="${d.bestOB ? 'ob' : ''}">${esc(d.best)}</td>${d.sectors.map((s) => `<td class="${s.bestPos === 1 ? 'ob' : ''}">${esc(s.best)}</td>`).join('')}<td>${fmtMs(d.ideal)}</td><td>${lost != null ? `+${(lost / 1000).toFixed(3)}s` : ''}</td><td>${d.bestLap ?? ''}</td></tr>`;
    }).join('') : '<tr><td colspan="9" class="empty">No timing stats yet.</td></tr>');
  // speed traps
  $('#traps').innerHTML = ['I1', 'I2', 'FL', 'ST'].map((k) => {
    const list = v.drivers.filter((d) => d.speeds[k].best).sort((a, b) => Number(b.speeds[k].best) - Number(a.speeds[k].best)).slice(0, 10);
    return `<div><h4>${k}</h4><table class="plain">${list.map((d, i) => `<tr><td>${i + 1}</td><td>${name(d.num)}</td><td class="num ${i === 0 ? 'ob' : ''}">${esc(d.speeds[k].best)}</td></tr>`).join('') || '<tr><td class="empty">–</td></tr>'}</table></div>`;
  }).join('');
  // pits
  const pits = analysis?.pitStops || [];
  const idx = {};
  $('#tPits').innerHTML = '<tr><th>Lap</th><th>Driver</th><th>Stop</th><th>Pit lane</th><th>Tyres</th></tr>' + (pits.length ? pits.map((p) => {
    const k = (idx[p.num] = (idx[p.num] ?? -1) + 1); const st = meta[p.num]?.stints || [];
    const from = st[k]?.c, to = st[k + 1]?.c;
    const chip = (c) => (c ? `<span class="tyre"><b style="border-color:${(TYRE[c] || ['', '#888'])[1]};color:${(TYRE[c] || ['', '#888'])[1]}">${(TYRE[c] || ['?'])[0]}</b></span>` : '');
    return `<tr><td>${p.lap ?? ''}</td><td>${name(p.num)}</td><td>${p.stop ? `${esc(p.stop)}s` : '–'}</td><td>${p.lane ? `${esc(p.lane)}s` : '–'}</td><td>${chip(from)} → ${chip(to)}</td></tr>`;
  }).join('') : '<tr><td colspan="5" class="empty">No pit stops yet.</td></tr>');
  // status log
  const log = analysis?.statusLog || [];
  $('#tStatus').innerHTML = '<tr><th>Lap</th><th>Status</th></tr>' + (log.length ? log.map((s) => `<tr><td>${s.lap ?? ''}</td><td>${esc(s.label)}</td></tr>`).join('') : '<tr><td colspan="2" class="empty">–</td></tr>');
  // prediction
  const p = v.prediction;
  const mv = (a, b) => (a && b && a !== b ? (b < a ? `<span class="gain up">▲${a - b}</span>` : `<span class="gain dn">▼${b - a}</span>`) : '');
  $('#tPredD').innerHTML = '<tr><th>Pred</th><th></th><th>Driver</th><th class="num">Now</th><th class="num">Projected</th></tr>' + (p?.drivers?.length ? p.drivers.map((d) => `<tr><td>P${d.pred ?? ''}</td><td>${mv(d.cur, d.pred)}</td><td>${name(d.num)}</td><td class="num">${d.curPts ?? ''}</td><td class="num"><b>${d.predPts ?? ''}</b></td></tr>`).join('') : '<tr><td colspan="5" class="empty">Only during races (F1 TV-only live, free in Replay).</td></tr>');
  $('#tPredT').innerHTML = '<tr><th>Pred</th><th></th><th>Team</th><th class="num">Now</th><th class="num">Projected</th></tr>' + (p?.teams?.length ? p.teams.map((d) => `<tr><td>P${d.pred ?? ''}</td><td>${mv(d.cur, d.pred)}</td><td>${esc(d.name)}</td><td class="num">${d.curPts ?? ''}</td><td class="num"><b>${d.predPts ?? ''}</b></td></tr>`).join('') : '<tr><td colspan="5" class="empty">–</td></tr>');
}

// ---------------- replay controls ----------------
function renderTransport(v) {
  const r = v.replay;
  $('#transport').hidden = !(v.mode === 'replay' && r?.loaded);
  if (!r) return;
  $('#btnPlay').textContent = r.playing ? '❚❚' : '▶';
  if (!seeking) $('#seek').value = r.duration ? Math.round((r.t / r.duration) * 1000) : 0;
  $('#tLabel').textContent = `${r.t < r.sessionStart ? '−' : ''}${hhmmss(Math.abs(r.t - r.sessionStart))}`;
  if (document.activeElement !== $('#selSpeed')) $('#selSpeed').value = String(r.speed);
}
const ctl = (action, value) => post('/api/replay/control', { action, value });
$('#btnLive').onclick = () => post('/api/live/start');
$('#btnStop').onclick = () => post('/api/stop');
$('#btnPlay').onclick = () => ctl(view?.replay?.playing ? 'pause' : 'play');
$('#btnStart').onclick = () => ctl('start');
$('#btnBack').onclick = () => ctl('seek', (view?.replay?.t || 0) - 30000);
$('#btnFwd').onclick = () => ctl('seek', (view?.replay?.t || 0) + 30000);
$('#selSpeed').onchange = (e) => ctl('speed', Number(e.target.value));
$('#seek').oninput = () => { seeking = true; };
$('#seek').onchange = (e) => { seeking = false; ctl('seek', (Number(e.target.value) / 1000) * (view?.replay?.duration || 0)); };
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && view?.mode === 'replay' && !['INPUT', 'SELECT', 'BUTTON'].includes(document.activeElement.tagName)) { e.preventDefault(); $('#btnPlay').click(); }
});

let meetings = [];
async function loadYear(y) {
  $('#selMeeting').innerHTML = '<option>Loading…</option>'; $('#selSession').innerHTML = '';
  try { meetings = await getJSON(`/api/archive/${y}`); if (!Array.isArray(meetings)) throw new Error(); }
  catch { $('#selMeeting').innerHTML = '<option>Archive unavailable</option>'; return; }
  const now = Date.now();
  const past = meetings.map((m, i) => [m, i]).filter(([m]) => m.sessions.some((s) => new Date(s.start).getTime() < now));
  $('#selMeeting').innerHTML = meetings.map((m, i) => `<option value="${i}">${esc(m.name)}</option>`).join('');
  if (past.length) $('#selMeeting').value = past[past.length - 1][1];
  fillSessions();
}
function fillSessions() {
  const m = meetings[Number($('#selMeeting').value)]; const now = Date.now();
  $('#selSession').innerHTML = (m?.sessions || []).map((s) => `<option value="${esc(s.path)}" ${new Date(s.start).getTime() > now ? 'disabled' : ''}>${esc(s.name)}</option>`).join('');
  const done = (m?.sessions || []).filter((s) => new Date(s.start).getTime() < now);
  if (done.length) $('#selSession').value = done[done.length - 1].path;
}
$('#selYear').onchange = (e) => loadYear(e.target.value);
$('#selMeeting').onchange = fillSessions;
$('#btnLoad').onclick = async () => {
  const p = $('#selSession').value; if (!p) return;
  $('#btnLoad').disabled = true; $('#btnLoad').textContent = 'Loading…';
  const r = await post('/api/replay/load', { path: p });
  $('#btnLoad').disabled = false; $('#btnLoad').textContent = 'Load';
  if (r.error) setStatus(false, r.error);
};
const thisYear = new Date().getFullYear();
$('#selYear').innerHTML = Array.from({ length: thisYear - 2017 }, (_, i) => thisYear - i).map((y) => `<option>${y}</option>`).join('');
loadYear(thisYear);

// ---------------- tabs ----------------
$$('.tab').forEach((b) => b.onclick = () => {
  tab = b.dataset.tab;
  $$('.tab').forEach((x) => x.classList.toggle('active', x === b));
  for (const t of ['live', 'analysis', 'telemetry', 'stats', 'season']) $(`#tab-${t}`).hidden = t !== tab;
  if (tab === 'season') loadSeason();
  if (tab === 'analysis' || tab === 'stats') pollAnalysis();
  if (tab === 'telemetry') pollTelemetry();
  if (view) onView();
});

async function loadSeason() {
  let s; try { s = await getJSON('/api/standings'); } catch { return; }
  if (s.error) { $('#stDrivers').innerHTML = `<tr><td class="empty">${esc(s.error)}</td></tr>`; return; }
  $('#stDrivers').innerHTML = '<tr><th>P</th><th>Driver</th><th>Team</th><th class="num">Wins</th><th class="num">Pts</th></tr>' + s.drivers.map((d) => `<tr><td>${esc(d.pos)}</td><td>${esc(d.name)}</td><td>${esc(d.team)}</td><td class="num">${esc(d.wins)}</td><td class="num"><b>${esc(d.points)}</b></td></tr>`).join('');
  $('#stTeams').innerHTML = '<tr><th>P</th><th>Team</th><th class="num">Wins</th><th class="num">Pts</th></tr>' + s.constructors.map((d) => `<tr><td>${esc(d.pos)}</td><td>${esc(d.name)}</td><td class="num">${esc(d.wins)}</td><td class="num"><b>${esc(d.points)}</b></td></tr>`).join('');
  if (s.lastRace) {
    $('#lastRaceH').textContent = `Last race — ${s.lastRace.name}`;
    $('#lastRace').innerHTML = '<tr><th>P</th><th>Driver</th><th>Team</th><th>Time/Status</th><th class="num">Pts</th></tr>' + s.lastRace.results.map((r) => `<tr><td>${esc(r.pos)}</td><td>${esc(r.name)}</td><td>${esc(r.team)}</td><td>${esc(r.time || r.status)}</td><td class="num">${esc(r.points)}</td></tr>`).join('');
  }
  const today = new Date().toISOString().slice(0, 10);
  const next = s.calendar.find((r) => r.date >= today);
  $('#calendar').innerHTML = '<tr><th>Rd</th><th>Grand Prix</th><th>Country</th><th>Date</th></tr>' + s.calendar.map((r) => `<tr class="${r === next ? 'next' : ''}"><td>${esc(r.round)}</td><td>${esc(r.name)}${r === next ? ' <span class="badge pit">NEXT</span>' : ''}</td><td>${esc(r.country)}</td><td>${esc(r.date)}</td></tr>`).join('');
}

window.addEventListener('resize', () => { if (view) onView(); if (tab === 'analysis') renderAnalysis(); if (tab === 'telemetry') pollTelemetry(); });
