// Tiny canvas chart kit: line charts with crosshair + tooltip, and a stint bar chart.
// Dark theme only; colors of series come from team colors (entity identity).
(function () {
  const INK = '#e8ebf2', MUTED = '#8a93a6', GRID = '#222838', AXIS = '#394155';
  const FONT = '11px ui-monospace, Menlo, Consolas, monospace';

  function fit(cv) {
    const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const w = Math.max(10, r.width), h = Math.max(10, r.height);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return [ctx, w, h];
  }

  function niceTicks(min, max, n = 5) {
    if (!(max > min)) return [min];
    const span = max - min, step0 = span / n, mag = 10 ** Math.floor(Math.log10(step0));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || mag * 10;
    const out = []; for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(+v.toFixed(10));
    return out;
  }

  function tooltipEl(host) {
    let tip = host.querySelector('.chart-tip');
    if (!tip) { tip = document.createElement('div'); tip.className = 'chart-tip'; tip.hidden = true; host.appendChild(tip); }
    return tip;
  }

  function nearest(points, x) {
    let lo = 0, hi = points.length - 1;
    if (hi < 0) return null;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid][0] < x) lo = mid; else hi = mid; }
    return Math.abs(points[lo][0] - x) <= Math.abs(points[hi][0] - x) ? points[lo] : points[hi];
  }

  class LineChart {
    constructor(canvas, opts = {}) {
      this.cv = canvas; this.opts = opts; this.data = { series: [] }; this.hoverX = null;
      this.host = canvas.parentElement; this.host.style.position = 'relative';
      this.tip = tooltipEl(this.host);
      canvas.addEventListener('mousemove', (e) => { const r = canvas.getBoundingClientRect(); this.hoverPx = [e.clientX - r.left, e.clientY - r.top]; this.draw(); });
      canvas.addEventListener('mouseleave', () => { this.hoverPx = null; this.tip.hidden = true; this.draw(); });
    }

    set(data) { this.data = data; this.draw(); }

    draw() {
      const o = { ...this.opts, ...(this.data.opts || {}) };
      const [ctx, w, h] = fit(this.cv);
      ctx.clearRect(0, 0, w, h);
      const series = (this.data.series || []).filter((s) => s.points && s.points.length);
      const pad = { l: o.padLeft ?? 52, r: 12, t: 10, b: 24 };
      if (!series.length) {
        ctx.fillStyle = MUTED; ctx.font = '12px system-ui'; ctx.fillText(o.empty || 'No data yet', pad.l, 24); this.tip.hidden = true; return;
      }
      let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
      for (const s of series) for (const [x, y] of s.points) { if (y == null || Number.isNaN(y)) continue; if (x < xMin) xMin = x; if (x > xMax) xMax = x; if (y < yMin) yMin = y; if (y > yMax) yMax = y; }
      if (o.xMin != null) xMin = o.xMin; if (o.xMax != null) xMax = o.xMax;
      if (o.yMin != null) yMin = o.yMin; if (o.yMax != null) yMax = o.yMax;
      if (o.zero) { yMin = Math.min(yMin, 0); yMax = Math.max(yMax, 0); }
      if (yMax === yMin) { yMax += 1; yMin -= 1; }
      if (o.yPad !== false && o.yMin == null) { const p = (yMax - yMin) * 0.06; yMin -= p; yMax += p; }
      if (xMax === xMin) xMax = xMin + 1;
      const pw = w - pad.l - pad.r, ph = h - pad.t - pad.b;
      const X = (x) => pad.l + ((x - xMin) / (xMax - xMin)) * pw;
      const Y = (y) => (o.invertY ? pad.t + ((y - yMin) / (yMax - yMin)) * ph : pad.t + ph - ((y - yMin) / (yMax - yMin)) * ph);

      // bands (e.g. SC laps)
      for (const b of this.data.bands || []) {
        ctx.fillStyle = b.color; const x0 = X(Math.max(xMin, b.x0)), x1 = X(Math.min(xMax, b.x1));
        if (x1 > x0) ctx.fillRect(x0, pad.t, x1 - x0, ph);
      }
      // grid + axes
      ctx.font = FONT; ctx.lineWidth = 1;
      const yt = o.yTicks || niceTicks(yMin, yMax, Math.max(2, Math.floor(ph / 40)));
      for (const v of yt) {
        if (v < yMin || v > yMax) continue;
        const y = Math.round(Y(v)) + 0.5; ctx.strokeStyle = GRID; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
        ctx.fillStyle = MUTED; ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(o.yFmt ? o.yFmt(v) : v, pad.l - 6, y);
      }
      if (o.zero && yMin < 0 && yMax > 0) { ctx.strokeStyle = AXIS; const y = Math.round(Y(0)) + 0.5; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke(); }
      let xt = niceTicks(xMin, xMax, Math.max(2, Math.floor(pw / 70)));
      if (o.xInt) { xt = xt.filter((v) => Number.isInteger(v)); if (xt.length < 2) xt = [Math.ceil(xMin), Math.floor(xMax)]; }
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      for (const v of xt) { const x = X(v); ctx.fillStyle = MUTED; ctx.fillText(o.xFmt ? o.xFmt(v) : v, x, h - pad.b + 6); }
      ctx.strokeStyle = AXIS; ctx.beginPath(); ctx.moveTo(pad.l, pad.t + ph + 0.5); ctx.lineTo(w - pad.r, pad.t + ph + 0.5); ctx.stroke();

      // lines
      ctx.save(); ctx.beginPath(); ctx.rect(pad.l, pad.t - 2, pw, ph + 4); ctx.clip();
      const highlight = this.data.highlight;
      for (const s of series) {
        const dim = highlight && highlight !== s.id;
        ctx.strokeStyle = s.color; ctx.globalAlpha = s.dim ? 0.15 : dim ? 0.25 : 1;
        ctx.lineWidth = s.width || (highlight === s.id ? 2.5 : 2); ctx.setLineDash(s.dash ? [5, 4] : []); ctx.lineJoin = 'round';
        ctx.beginPath(); let started = false, prev = null;
        for (const [x, y] of s.points) {
          if (y == null || Number.isNaN(y)) { started = false; continue; }
          const px = X(x), py = Y(y);
          if (!started) { ctx.moveTo(px, py); started = true; }
          else if (s.step) { ctx.lineTo(px, Y(prev)); ctx.lineTo(px, py); }
          else ctx.lineTo(px, py);
          prev = y;
        }
        ctx.stroke();
        if (s.markers) { ctx.setLineDash([]); for (const m of s.markers) { ctx.beginPath(); ctx.arc(X(m[0]), Y(m[1]), 4, 0, Math.PI * 2); ctx.fillStyle = s.color; ctx.fill(); ctx.strokeStyle = '#141821'; ctx.lineWidth = 2; ctx.stroke(); } }
      }
      ctx.restore(); ctx.globalAlpha = 1; ctx.setLineDash([]);

      // direct end labels for a few series
      if (o.endLabels) {
        ctx.font = '10px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        for (const s of series) { if (s.dim) continue; const p = s.points[s.points.length - 1]; if (p && p[1] != null) { ctx.fillStyle = INK; ctx.fillText(s.label, Math.min(X(p[0]) + 4, w - 28), Y(p[1])); } }
      }

      // hover crosshair + tooltip
      if (this.hoverPx && this.hoverPx[0] >= pad.l && this.hoverPx[0] <= w - pad.r) {
        const hx = xMin + ((this.hoverPx[0] - pad.l) / pw) * (xMax - xMin);
        const rows = [];
        let snapX = null;
        for (const s of series) { if (s.dim) continue; const p = nearest(s.points, hx); if (p && p[1] != null) { rows.push({ s, p }); if (snapX == null || Math.abs(p[0] - hx) < Math.abs(snapX - hx)) snapX = p[0]; } }
        if (snapX != null) {
          const x = Math.round(X(snapX)) + 0.5;
          ctx.strokeStyle = '#5b6680'; ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + ph); ctx.stroke();
          const shown = rows.filter((r) => o.xInt ? r.p[0] === snapX : true).sort((a, b) => (o.invertY ? a.p[1] - b.p[1] : b.p[1] - a.p[1])).slice(0, 12);
          for (const r of shown) { ctx.beginPath(); ctx.arc(X(r.p[0]), Y(r.p[1]), 4, 0, Math.PI * 2); ctx.fillStyle = r.s.color; ctx.fill(); ctx.strokeStyle = '#141821'; ctx.lineWidth = 2; ctx.stroke(); }
          this.tip.innerHTML = `<div class="tt-h">${o.tipX ? o.tipX(snapX) : `${o.xFmt ? o.xFmt(snapX, true) : snapX}${o.xLabel ? ` ${o.xLabel}` : ''}`}</div>` + shown.map((r) =>
            `<div class="tt-r"><i style="background:${r.s.color}"></i><span>${r.s.label}</span><b>${o.tipFmt ? o.tipFmt(r.p[1], r.p) : (o.yFmt ? o.yFmt(r.p[1]) : r.p[1])}</b></div>`).join('');
          this.tip.hidden = false;
          const tw = this.tip.offsetWidth; const left = x + 14 + tw > w ? x - 14 - tw : x + 14;
          this.tip.style.left = `${left}px`; this.tip.style.top = `${pad.t + 4}px`;
        }
      } else this.tip.hidden = true;
    }
  }

  // Horizontal stint bars: rows = drivers, segments = stints colored by compound.
  class StintChart {
    constructor(canvas) {
      this.cv = canvas; this.rows = []; this.host = canvas.parentElement; this.host.style.position = 'relative';
      this.tip = tooltipEl(this.host);
      canvas.addEventListener('mousemove', (e) => { const r = canvas.getBoundingClientRect(); this.hover = [e.clientX - r.left, e.clientY - r.top]; this.draw(); });
      canvas.addEventListener('mouseleave', () => { this.hover = null; this.tip.hidden = true; this.draw(); });
    }
    set(rows, totalLaps, colors) { this.rows = rows; this.total = totalLaps; this.colors = colors; this.draw(); }
    draw() {
      const rows = this.rows || [];
      this.cv.style.height = `${Math.max(80, rows.length * 22 + 34)}px`;
      const [ctx, w, h] = fit(this.cv);
      ctx.clearRect(0, 0, w, h);
      if (!rows.length) { ctx.fillStyle = MUTED; ctx.font = '12px system-ui'; ctx.fillText('No tyre data yet', 52, 24); return; }
      const pad = { l: 52, r: 12, t: 6, b: 24 };
      const total = Math.max(this.total || 0, ...rows.map((r) => r.stints.reduce((a, s) => a + s.len, 0)), 1);
      const pw = w - pad.l - pad.r, rh = 22;
      const X = (lap) => pad.l + (lap / total) * pw;
      ctx.font = FONT; ctx.textBaseline = 'middle';
      for (const v of niceTicks(0, total, Math.floor(pw / 70)).filter(Number.isInteger)) { const x = Math.round(X(v)) + 0.5; ctx.strokeStyle = GRID; ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, h - pad.b); ctx.stroke(); ctx.fillStyle = MUTED; ctx.textAlign = 'center'; ctx.fillText(v, x, h - pad.b + 12); }
      let hit = null;
      rows.forEach((r, i) => {
        const y = pad.t + i * rh;
        ctx.fillStyle = INK; ctx.textAlign = 'right'; ctx.font = '11px system-ui'; ctx.fillText(r.label, pad.l - 8, y + rh / 2);
        let lap = 0;
        for (const s of r.stints) {
          const x0 = X(lap) + 1, x1 = X(lap + s.len) - 1;   // 2px gap between segments
          const c = this.colors[s.c] || '#888';
          ctx.fillStyle = c; ctx.globalAlpha = s.new ? 1 : 0.6;
          const bw = Math.max(2, x1 - x0); ctx.beginPath(); ctx.roundRect(x0, y + 4, bw, rh - 8, 4); ctx.fill(); ctx.globalAlpha = 1;
          if (bw > 22) { ctx.fillStyle = '#0b0d12'; ctx.font = 'bold 10px system-ui'; ctx.textAlign = 'center'; ctx.fillText(`${s.c[0]}${s.len}`, x0 + bw / 2, y + rh / 2); }
          if (this.hover && this.hover[0] >= x0 && this.hover[0] <= x1 && this.hover[1] >= y && this.hover[1] <= y + rh) hit = { r, s, from: lap + 1, to: lap + s.len, x: x1, y };
          lap += s.len;
        }
      });
      if (hit) {
        this.tip.innerHTML = `<div class="tt-h">${hit.r.label}</div><div class="tt-r"><i style="background:${this.colors[hit.s.c] || '#888'}"></i><span>${hit.s.c}${hit.s.new ? ' (new)' : ' (used)'}</span><b>${hit.s.len} laps</b></div><div class="tt-r"><span>Laps</span><b>${hit.from}–${hit.to}</b></div>`;
        this.tip.hidden = false; const tw = this.tip.offsetWidth;
        this.tip.style.left = `${Math.min(w - tw - 4, hit.x + 8)}px`; this.tip.style.top = `${hit.y}px`;
      } else this.tip.hidden = true;
    }
  }

  window.Charts = { LineChart, StintChart, fit };
})();
