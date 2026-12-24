/** The Measurements dashboard's drawing: arc gauges, and small time charts with a crosshair readout. */
import { esc } from './dom.js';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** A half-circle gauge. o: { label, value (text), frac 0–1 or null, note, tone: '' | ok | warn | err, title } */
export function gauge(o) {
  const R = 36;
  const LEN = Math.PI * R;
  const f = finite(o.frac) ? Math.max(0, Math.min(1, o.frac)) : 0;
  const arc = `M 8 44 A ${R} ${R} 0 0 1 80 44`;
  return `<div class="ms-gauge ${esc(o.tone ?? '')}" title="${esc(o.title ?? '')}">
    <svg viewBox="0 0 88 50" aria-hidden="true"><path class="track" d="${arc}"/>${f > 0 ? `<path class="fill" d="${arc}" stroke-dasharray="${(f * LEN).toFixed(1)} 200"/>` : ''}</svg>
    <b${String(o.value).length > 7 ? ' class="long"' : ''}>${esc(o.value)}</b><span>${esc(o.label)}</span><small>${esc(o.note || '\u00a0')}</small></div>`;
}

/** Round tick values covering lo–hi, about `n` of them. */
export function ticks(lo, hi, n = 3) {
  const raw = (hi - lo) / n || 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw * 0.999);
  const from = Math.floor(lo / step + 1e-9);
  const to = Math.ceil(hi / step - 1e-9);
  return Array.from({ length: Math.max(2, to - from + 1) }, (_, i) => Number(((from + i) * step).toPrecision(12)));
}

const HOUR = 3600e3;
const X_STEPS = [0.25, 0.5, 1, 2, 3, 6, 12, 24, 48].map((h) => h * HOUR);
const H = 104;
const PAD = { l: 34, r: 8, t: 6, b: 16 };

let tip = null;
function showTip(ev, box, lines) {
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'ms-tip';
    document.body.append(tip);
  }
  tip.replaceChildren(...lines.map(({ value, name, color, head }) => {
    const row = document.createElement('div');
    if (head) row.className = 'head';
    if (color) {
      const key = document.createElement('i');
      key.style.background = color;
      row.append(key);
    }
    if (value !== undefined) {
      const b = document.createElement('b');
      b.textContent = value;
      row.append(b);
    }
    row.append(document.createTextNode(name));
    return row;
  }));
  tip.hidden = false;
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  tip.style.left = `${Math.max(4, Math.min(window.innerWidth - w - 4, ev.x + 14))}px`;
  tip.style.top = `${Math.max(4, box.top - h - 4)}px`;
}
export const hideTip = () => {
  if (tip) tip.hidden = true;
};

/**
 * One chart drawn into `el`. c: { title, unit, from, to, gapMs, fmt(v), clock(t), day(t), min, max (fixed ends of the scale),
 * dots (readings, not a line), series: [{ name, color, points: [{ t, v, note }] }] }
 */
export function drawChart(el, c) {
  const W = Math.max(180, Math.round(el.clientWidth) || 300);
  const series = c.series.filter((s) => s.points.length);
  const all = series.flatMap((s) => s.points);
  const vs = all.map((p) => p.v);
  let lo = Math.min(...vs);
  let hi = Math.max(...vs);
  if (hi - lo < (c.span ?? 1)) {
    const mid = (hi + lo) / 2;
    lo = mid - (c.span ?? 1) / 2;
    hi = mid + (c.span ?? 1) / 2;
  }
  if (c.min !== undefined) lo = Math.max(c.min, Math.min(lo, Math.min(...vs)));
  if (c.zero) lo = 0;
  const ys = ticks(lo, c.max !== undefined ? Math.min(c.max, hi) : hi, 3);
  const y0 = ys[0];
  const y1 = ys[ys.length - 1];
  const x = (t) => PAD.l + ((t - c.from) / (c.to - c.from)) * (W - PAD.l - PAD.r);
  const y = (v) => PAD.t + (1 - (v - y0) / (y1 - y0)) * (H - PAD.t - PAD.b);

  const parts = ys.map((v) => `<line class="${v === y0 ? 'base' : 'grid'}" x1="${PAD.l}" x2="${W - PAD.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${PAD.l - 5}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end">${esc(c.tick ? c.tick(v) : v)}</text>`);
  const room = Math.max(2, Math.floor((W - PAD.l) / 62));
  const step = X_STEPS.find((s) => (c.to - c.from) / s <= room) ?? X_STEPS[X_STEPS.length - 1];
  for (let t = Math.ceil(c.from / step) * step; t < c.to; t += step) {
    const at = x(t);
    if (at < PAD.l + 12 || at > W - PAD.r - 12) continue;
    parts.push(`<text x="${at.toFixed(1)}" y="${H - 3}" text-anchor="middle">${esc(step >= 24 * HOUR ? c.day(t) : c.clock(t))}</text>`);
  }
  for (const s of series) {
    if (c.dots) {
      parts.push(...s.points.map((p) => `<circle cx="${x(p.t).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="4" fill="${s.color}"/>`));
      continue;
    }
    // a hole in the record (the scope away) is a hole in the line
    let d = '';
    let start = 0;
    s.points.forEach((p, i) => {
      const cut = !i || p.t - s.points[i - 1].t > c.gapMs;
      if (cut) start = i;
      d += `${cut ? 'M' : 'L'}${x(p.t).toFixed(1)} ${y(p.v).toFixed(1)}`;
      const next = s.points[i + 1];
      if (start === i && (!next || next.t - p.t > c.gapMs)) d += 'h.01'; // one lone sample still shows
    });
    parts.push(`<path class="ln" d="${d}" stroke="${s.color}"/>`);
    const end = s.points[s.points.length - 1];
    parts.push(`<circle cx="${x(end.t).toFixed(1)}" cy="${y(end.v).toFixed(1)}" r="4" fill="${s.color}"/>`);
  }

  const last = (s) => c.fmt(s.points[s.points.length - 1].v);
  const head = series.length > 1
    ? `<span class="ms-legend">${series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)} <b>${esc(last(s))}</b></span>`).join('')}</span>`
    : `<b>${esc(last(series[0]))}</b>`;
  const say = `${c.title}: ${series.map((s) => `${s.name ? `${s.name} ` : ''}now ${last(s)}, from ${c.fmt(Math.min(...s.points.map((p) => p.v)))} to ${c.fmt(Math.max(...s.points.map((p) => p.v)))}`).join('; ')}`;
  el.innerHTML = `<div class="ms-ch"><span>${esc(c.title)}</span>${head}</div>
    <svg viewBox="0 0 ${W} ${H}" height="${H}" tabindex="0" role="img" aria-label="${esc(say)}">${parts.join('')}<line class="cross" y1="${PAD.t}" y2="${H - PAD.b}" visibility="hidden"/></svg>`;

  // the crosshair snaps to the nearest moment anything was measured at
  const svg = el.querySelector('svg');
  const cross = el.querySelector('.cross');
  const times = [...new Set(all.map((p) => p.t))].sort((a, b) => a - b);
  let at = times.length - 1;
  const point = (i, clientX) => {
    at = Math.max(0, Math.min(times.length - 1, i));
    const t = times[at];
    const box = svg.getBoundingClientRect();
    cross.setAttribute('x1', x(t));
    cross.setAttribute('x2', x(t));
    cross.setAttribute('visibility', 'visible');
    const here = series.map((s) => ({ s, p: s.points.find((q) => q.t === t) })).filter((h) => h.p);
    const note = here.find((h) => h.p.note)?.p.note;
    showTip({ x: clientX ?? box.left + (x(t) / W) * box.width }, box, [
      { head: true, name: `${c.day(t)} ${c.clock(t)}` },
      ...here.map(({ s, p }) => ({ value: c.fmt(p.v), name: s.name ?? '', color: s.color })),
      ...(note ? [{ name: note }] : []),
    ]);
  };
  const off = () => {
    cross.setAttribute('visibility', 'hidden');
    hideTip();
  };
  svg.addEventListener('pointermove', (e) => {
    const box = svg.getBoundingClientRect();
    const t = c.from + ((((e.clientX - box.left) / box.width) * W - PAD.l) / (W - PAD.l - PAD.r)) * (c.to - c.from);
    let best = 0;
    times.forEach((v, i) => {
      if (Math.abs(v - t) < Math.abs(times[best] - t)) best = i;
    });
    point(best, e.clientX);
  });
  svg.addEventListener('pointerleave', off);
  svg.addEventListener('blur', off);
  svg.addEventListener('focus', () => svg.matches(':focus-visible') && point(at));
  svg.addEventListener('keydown', (e) => {
    const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    point(at + d);
  });
}
