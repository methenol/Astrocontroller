/**
 * Measurements (the control groups): the tab to leave open. On top what the scope is doing and how
 * far it is, then gauges of now, then everything over time: the collection as the agent and the
 * autopilot measure it, the sky, the scope and its link. The measuring buttons are at the bottom.
 *
 * "Now" follows the state socket; the history is the server's (/api/measurements), which records
 * whether or not a page is open. Nothing is fetched or drawn while the group is not on screen.
 */
import { $, $$, esc, fmtDur, store } from './dom.js';
import { api } from './api.js';
import { on } from './bus.js';
import { state, isPanelActive } from './state.js';
import { imperial, speedUnit } from './units.js';
import { STEP } from './autopilot.js';
import { drawChart, gauge, hideTip } from './charts.js';

const RELOAD_MS = 60_000;
const LIVE_MS = 5_000;
const RANGES = [[1, '1 h'], [6, '6 h'], [12, '12 h'], [24, '24 h'], [168, '7 days']];
/** a firmware counter at or above this means "until stopped" */
const OPEN_ENDED = 999;
/** three hues told apart under every colour vision, on this page's dark panels */
const C = ['#338ced', '#e76624', '#00a888'];
/** 7Timer's indices, 1 best … 8 worst (astro/weather/score.ts) */
const SEEING = ['', '<0.5″', '0.5–0.75″', '0.75–1″', '1–1.25″', '1.25–1.5″', '1.5–2″', '2–2.5″', '>2.5″'];
const TRANSPARENCY = ['', 'excellent', 'very good', 'good', 'above avg', 'average', 'below avg', 'poor', 'very poor'];

const group = $('#grp-measure');
let data = null;
let error = '';
let seq = 0;
let hours = Number(store.get('ms-hours'));
if (!RANGES.some(([h]) => h === hours)) hours = 12;

const visible = () => group.open && isPanelActive('view') && !document.hidden;
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const dp = (v, d = 0) => (num(v) ? Number(v.toFixed(d)).toLocaleString('en-US', { maximumFractionDigits: d }) : '–');
const tz = () => state.config?.observer?.timezone || undefined;
const clock = (t) => new Intl.DateTimeFormat('en-GB', { timeZone: tz(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t);
const day = (t) => new Intl.DateTimeFormat('en-GB', { timeZone: tz(), weekday: 'short', day: 'numeric' }).format(t);
const degC = (c) => (imperial() ? (c * 9) / 5 + 32 : c);
const spreadC = (c) => (imperial() ? (c * 9) / 5 : c);
const degUnit = () => (imperial() ? '°F' : '°C');
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ---- what it is doing
const SETTLED = /^(idle|done|complete|completed|success|failed|stopped|stopping|cancelled|ended|unknown|state_.*)$/;
const going = (o) => !!o?.state && !SETTLED.test(o.state);

const runningStack = (t) => [t.stacking?.tele, t.stacking?.wide].find((s) => s?.state === 'running');

/** { title, detail, frac (0–1, when it has an end), left, tone } */
function doing(t) {
  if (!t) return { title: 'Waiting for the server…' };
  if (t.released) return { title: 'Released', detail: 'free for its own app; Connect takes it back' };
  if (!t.connected) return { title: 'Telescope offline', detail: t.link?.detail ?? t.tunnel?.detail, tone: 'warn' };
  const ft = t.focusTune;
  if (ft?.running) return { title: 'Focusing on the stars', detail: ft.message, frac: ft.total ? (ft.index ?? 0) / ft.total : undefined };
  if (t.polarAlign?.running) return { title: 'Measuring the polar alignment', detail: t.polarAlign.message };
  const hz = t.horizonSurvey;
  if (hz?.running) return { title: 'Surveying the horizon', detail: hz.message ?? hz.phase, frac: hz.total ? (hz.index ?? 0) / hz.total : undefined };
  const d = t.darkCapture;
  if (d?.state === 'running') {
    const span = d.expectedEndAt - d.startedAt;
    return { title: 'Taking darks', detail: d.exposureS ? `${d.exposureS} s, gain ${d.gain ?? '?'}, ${d.frames ?? '?'} frames` : '', frac: span > 0 ? Math.min(1, (Date.now() - d.startedAt) / span) : undefined, left: d.expectedEndAt ? `until about ${clock(d.expectedEndAt)}` : '' };
  }
  if (going(t.goto)) return { title: `Going to ${t.goto.target ?? 'the target'}`, detail: 'slewing, plate solving and centring' };
  if (t.operation) return { title: cap(t.operation) };
  if (going(t.autofocus)) return { title: 'Autofocus' };
  const s = runningStack(t);
  if (s) {
    const taken = s.currentCount ?? 0;
    const bounded = s.totalCount > 0 && s.totalCount < OPEN_ENDED;
    return { title: `Stacking ${s.target ?? 'the target'}`, frac: bounded ? taken / s.totalCount : undefined, left: bounded ? `${taken} of ${s.totalCount} frames` : '' };
  }
  const cam = Object.entries(t.capture ?? {}).find(([, v]) => /running/.test(v ?? ''));
  if (cam) return { title: `${cap(cam[0])} running` };
  if (going(t.objectTracking)) return { title: 'Tracking an object' };
  if (going(t.tracking)) return { title: `Tracking ${t.tracking.target ?? ''}`.trim() };
  if (t.mount?.parked) return { title: 'Parked' };
  return { title: 'Idle' };
}

/** Who has the night, and what they are at. */
function runner() {
  const duty = state.duty?.status;
  const c = state.controller;
  if (duty === 'paused') return `Duty paused${state.duty.pausedReason ? `: ${state.duty.pausedReason}` : ''}`;
  if (c?.controller === 'autopilot' && c.autopilot?.active) {
    const a = c.autopilot;
    if (a.needsYou) return `Autopilot needs you: ${a.needsYou}`;
    if (a.paused) return `Autopilot holding off: ${a.paused.why}`;
    return `Autopilot · ${a.step ? `${STEP[a.step.do] ?? a.step.do}: ${a.step.why}` : 'between steps'}`;
  }
  const a = state.agent;
  if (a?.busy) return `Agent · ${a.activity?.kind === 'tool' ? `running ${a.activity.tool ?? 'a tool'}` : (a.activity?.kind ?? 'working')}`;
  if (duty === 'active') return `Agent on duty${state.duty.nextWakeAt ? ` · next sample ${clock(state.duty.nextWakeAt)}` : ''}`;
  return 'Nobody on duty: the scope does what you tell it';
}

const bar = (frac, label) => `<div class="progress" role="progressbar" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(frac * 100)}"><div style="width:${(Math.max(0, Math.min(1, frac)) * 100).toFixed(1)}%"></div></div>`;

function renderStatus() {
  const t = state.telescope;
  const d = doing(t);
  const s = t?.connected ? runningStack(t) : null;
  const ses = data?.session;
  const now = Date.now();
  const rows = [`<div class="ms-now ${esc(d.tone ?? '')}"><strong>${esc(d.title)}</strong>${d.left ? `<span>${esc(d.left)}</span>` : ''}</div>`];
  if (num(d.frac)) rows.push(bar(d.frac, d.title));
  if (d.detail) rows.push(`<div class="ms-line">${esc(d.detail)}</div>`);
  rows.push(`<div class="ms-line muted">${esc(runner())}</div>`);
  const b = data?.plan?.block;
  if (b && b.start <= now && b.end > now) {
    rows.push(`<div class="ms-now small"><span>Plan: <b>${esc(b.name ?? (b.kind === 'weather' ? 'waiting for the weather' : 'nothing scheduled'))}</b> ${esc(clock(b.start))}–${esc(clock(b.end))}</span><span>${esc(fmtDur(Math.ceil((b.end - now) / 60e3) * 60))} left</span></div>`, bar((now - b.start) / (b.end - b.start), 'Plan block'));
  }
  const n = data?.plan?.next;
  if (n && n.start > now) rows.push(`<div class="ms-line muted">Next: ${esc(n.name ?? '–')} at ${esc(clock(n.start))}</div>`);
  const facts = [];
  if (ses) {
    facts.push(['Integration', fmtDur(ses.integrationS ?? s?.stackedTimeS)], ['Frames kept', dp(ses.stacked ?? s?.stackedCount)], ['Rejected', dp(ses.rejected ?? 0)]);
    if (ses.subS) facts.push(['Sub', `${ses.subS} s${ses.filter ? ` ${ses.filter}` : ''}${ses.gain !== undefined ? `, gain ${ses.gain}` : ''}`]);
    facts.push(['On target since', clock(ses.startedAt)]);
  } else if (s) facts.push(['Integration', fmtDur(s.stackedTimeS)], ['Frames kept', dp(s.stackedCount)], ['Rejected', dp(Math.max(0, (s.currentCount ?? 0) - (s.stackedCount ?? 0)))]);
  if (facts.length) rows.push(`<div class="ms-facts">${facts.map(([k, v]) => `<div><span>${esc(k)}</span>${esc(v)}</div>`).join('')}</div>`);
  $('#ms-status').innerHTML = rows.join('');
}

// ---- gauges
const GRADE = { good: 'ok', fair: '', poor: 'warn', bad: 'err' };
const newest = (rows, key, maxAge = Infinity) => {
  const r = rows?.findLast((x) => num(x[key]));
  return r && Date.now() - (r.t ?? r.at) <= maxAge ? r : undefined;
};

function renderGauges() {
  const t = state.telescope;
  const up = !!t?.connected && !t.released;
  const g = [];
  const bat = up ? t.battery : undefined;
  g.push({ label: 'Battery', value: num(bat) ? `${dp(bat)}%` : '–', frac: bat / 100, tone: !num(bat) ? '' : bat < 15 && !t.charging ? 'err' : bat < 30 && !t.charging ? 'warn' : 'ok', note: !num(bat) ? '' : t.charging ? 'charging' : bat < 15 ? 'very low' : bat < 30 ? 'low' : 'on battery' });
  const q = up ? t.link?.quality : null;
  const slow = q?.path === 'remote' ? 3000 : 1000;
  g.push({ label: 'Link', value: num(q?.rttMs) ? `${dp(q.rttMs)} ms` : '–', frac: num(q?.rttMs) ? Math.sqrt(q.rttMs / slow) : null, tone: GRADE[q?.grade] ?? '', note: q?.grade ? `${q.grade} · ${q.lossPct}% lost` : '', title: 'Median round trip to the telescope: a fuller arc is a slower link' });
  const sd = up ? t.storage : null;
  const free = sd?.totalGB ? sd.availableGB / sd.totalGB : null;
  g.push({ label: 'Storage free', value: sd ? `${dp(sd.availableGB)} GB` : '–', frac: free, tone: free === null ? '' : free < 0.05 ? 'err' : free < 0.15 ? 'warn' : 'ok', note: sd ? `of ${dp(sd.totalGB)} GB` : '' });
  const body = up ? t.temperatureC : undefined;
  const sensor = up ? t.cmosTempC?.tele : undefined;
  g.push({ label: 'Telescope', value: num(body) ? `${dp(degC(body))}${degUnit()}` : '–', frac: num(body) ? (body + 20) / 80 : null, note: num(sensor) ? `sensor ${dp(degC(sensor))}${degUnit()}` : 'body', title: 'Body temperature on a scale of −20 to 60 °C' });
  const w = newest(data?.rows, 'cloudPct', 2 * 3600e3);
  if (w) {
    g.push({ label: 'Clear sky', value: `${dp(100 - w.cloudPct)}%`, frac: 1 - w.cloudPct / 100, tone: w.cloudPct > 70 ? 'err' : w.cloudPct > 30 ? 'warn' : 'ok', note: 'forecast' });
    if (w.seeingIdx) g.push({ label: 'Seeing', value: SEEING[w.seeingIdx], frac: (9 - w.seeingIdx) / 8, tone: w.seeingIdx >= 7 ? 'warn' : 'ok', note: 'forecast', title: 'The atmosphere’s blur: a fuller arc is steadier air' });
    if (w.transparencyIdx) g.push({ label: 'Transparency', value: TRANSPARENCY[w.transparencyIdx], frac: (9 - w.transparencyIdx) / 8, tone: w.transparencyIdx >= 7 ? 'warn' : 'ok', note: 'forecast', title: 'How clear the air is between the clouds' });
    // the spreads dew forms at on optics under a clear sky (astro/weather/dew.ts)
    if (num(w.dewSpreadC)) g.push({ label: 'Dew margin', value: `${dp(spreadC(w.dewSpreadC), 1)}°`, frac: w.dewSpreadC / 12, tone: w.dewSpreadC <= 2 ? 'err' : w.dewSpreadC <= 4 ? 'warn' : 'ok', note: w.dewSpreadC <= 2 ? 'dew likely' : w.dewSpreadC <= 4 ? 'dew possible' : 'dry', title: 'Air temperature above its dew point (forecast)' });
  }
  const s = up ? runningStack(t) : null;
  if (s?.currentCount) {
    const kept = (s.stackedCount ?? 0) / s.currentCount;
    g.push({ label: 'Frames kept', value: `${dp(kept * 100)}%`, frac: kept, tone: kept < 0.5 ? 'err' : kept < 0.8 ? 'warn' : 'ok', note: `${dp(s.stackedCount)} of ${dp(s.currentCount)}` });
    const e = newest(data?.readings, 'effectivePct', 3600e3);
    if (e) g.push({ label: 'Sub worth', value: `${dp(e.effectivePct)}%`, frac: e.effectivePct / 100, tone: e.effectivePct < 30 ? 'err' : e.effectivePct < 60 ? 'warn' : 'ok', note: `at ${clock(e.at)}`, title: 'What a second of the newest subs adds to the stack, against the best this field gave' });
  }
  $('#ms-gauges').innerHTML = g.map(gauge).join('');
}

// ---- over time
const line = (key, name, color = C[0], to = (v) => v) => ({ key, name, color, to });
/** Telemetry charts are lines of `rows`; reading charts are dots of `readings`. */
const SECTIONS = () => [
  ['Collection', [
    { title: 'Star width (FWHM)', dots: true, series: [line('fwhmArcsec')], fmt: (v) => `${dp(v, 1)}″`, keep: sameMeter },
    { title: 'Stars found', dots: true, series: [line('stars')], fmt: (v) => dp(v), zero: true, span: 10 },
    { title: 'Star roundness', dots: true, series: [line('roundness')], fmt: (v) => dp(v, 2), min: 0, max: 1, span: 0.2 },
    { title: 'Sub worth', dots: true, series: [line('effectivePct')], fmt: (v) => `${dp(v)}%`, zero: true, max: 100, span: 100 },
    { title: 'Background, % of range', dots: true, series: [line('backgroundPct')], fmt: (v) => `${dp(v, 1)}%`, zero: true, span: 10 },
    { title: 'Drift in one sub', dots: true, series: [line('driftPx')], fmt: (v) => `${dp(v, 1)} px`, zero: true },
    { title: 'Frames of the stack', series: [line('kept', 'kept'), line('rejected', 'rejected', C[1])], fmt: (v) => dp(v), zero: true, span: 10 },
  ]],
  ['Sky', [
    { title: 'Sky brightness, mag/arcsec²', dots: true, series: [line('skyMag')], fmt: (v) => dp(v, 2) },
    { title: 'Seeing forecast', series: [line('seeingIdx')], fmt: (v) => SEEING[Math.round(v)] ?? '–', tick: (v) => v, min: 1, max: 8, span: 4, hint: '1 is steadiest, 8 worst' },
    { title: 'Transparency forecast', series: [line('transparencyIdx')], fmt: (v) => TRANSPARENCY[Math.round(v)] ?? '–', tick: (v) => v, min: 1, max: 8, span: 4, hint: '1 is clearest, 8 worst' },
    { title: 'Cloud forecast', series: [line('cloudPct')], fmt: (v) => `${dp(v)}%`, zero: true, max: 100, span: 100 },
    { title: `Wind, ${speedUnit()}`, series: [line('windKmh', 'wind', C[0], mph), line('gustKmh', 'gusts', C[1], mph)], fmt: (v) => dp(v), zero: true, span: 10 },
    { title: `Dew margin, ${degUnit()}`, series: [line('dewSpreadC', undefined, C[0], spreadC)], fmt: (v) => `${dp(v, 1)}°`, span: 4 },
    { title: 'Target and Moon altitude', series: [line('altDeg', 'target'), line('moonAltDeg', 'Moon', C[1])], fmt: (v) => `${dp(v)}°`, span: 20, hint: 'degrees above the horizon; below 0° it has set' },
  ]],
  ['Telescope', [
    { title: 'Battery', series: [line('battery')], fmt: (v) => `${dp(v)}%`, min: 0, max: 100, span: 20 },
    { title: `Temperature, ${degUnit()}`, series: [line('bodyC', 'body', C[0], degC), line('sensorC', 'sensor', C[1], degC), line('airC', 'air', C[2], degC)], fmt: (v) => `${dp(v)}°`, span: 6 },
    { title: 'Focus position', series: [line('focus')], fmt: (v) => dp(v), span: 10 },
    { title: 'Storage free', series: [line('storageFreeGB')], fmt: (v) => `${dp(v, 1)} GB`, min: 0, span: 4 },
  ]],
  ['Network', [
    { title: 'Link latency', series: [line('rttMs', 'median'), line('jitterMs', 'jitter', C[1])], fmt: (v) => `${dp(v)} ms`, zero: true, span: 20 },
    { title: 'Keepalives lost', series: [line('lossPct')], fmt: (v) => `${dp(v)}%`, zero: true, max: 100, span: 10 },
  ]],
];
function mph(v) {
  return imperial() ? v / 1.609344 : v;
}
/** Widths by the two star meters do not compare: the profile fit's, or the aperture's when there are no others. */
function sameMeter(rows) {
  const fit = rows.filter((r) => r.meter === 'fit');
  return fit.length ? fit : rows;
}

const SOURCE = { check: 'full check', sky: 'sky measurement', look: 'look at the subs', probe: 'settings test', focus: 'focus sweep', earlier: 'measured' };
const WHO = { agent: 'agent', autopilot: 'Autopilot' };
const settingOf = (r) => [r.filter, r.subS ? `${r.subS} s` : ''].filter(Boolean).join(' ');
const noteOf = (r) => [r.target, settingOf(r), [SOURCE[r.source], WHO[r.by]].filter(Boolean).join(', ')].filter(Boolean).join(' · ');

let drawn = [];
function pointsOf(chart, s) {
  let rows = (chart.dots ? data.readings : data.rows).filter((r) => num(r[s.key]));
  if (chart.keep) rows = chart.keep(rows);
  return rows.map((r) => ({ t: chart.dots ? r.at : r.t, v: s.to(r[s.key]), note: chart.dots ? noteOf(r) : undefined }));
}

function renderCharts() {
  const box = $('#ms-charts');
  hideTip();
  drawn = [];
  if (!data) {
    box.innerHTML = `<p class="muted small">${esc(error || 'Loading…')}</p>`;
    return;
  }
  const html = [];
  for (const [name, charts] of SECTIONS()) {
    const full = charts.map((c) => ({ ...c, series: c.series.map((s) => ({ ...s, points: pointsOf(c, s) })) }));
    const have = full.filter((c) => c.series.some((s) => s.points.length));
    const none = full.filter((c) => !have.includes(c)).map((c) => c.title.split(',')[0].toLowerCase());
    html.push(`<h4 class="sub-h">${esc(name)}</h4>`);
    if (have.length) html.push(`<div class="ms-grid">${have.map((c) => `<div class="ms-chart" data-i="${drawn.push(c) - 1}" title="${esc(c.hint ?? '')}"></div>`).join('')}</div>`);
    if (none.length) html.push(`<p class="muted small ms-none">Nothing in this range for: ${esc(none.join(', '))}.</p>`);
  }
  // the minute's redraw must not take the keyboard off a chart being read
  const focused = document.activeElement?.closest?.('.ms-chart')?.dataset.i;
  box.innerHTML = html.join('');
  drawAll();
  if (focused !== undefined) $(`[data-i="${focused}"] svg`, box)?.focus();
}

function drawAll() {
  if (!data) return;
  for (const el of $$('#ms-charts .ms-chart')) drawChart(el, { ...drawn[el.dataset.i], from: data.from, to: data.to, gapMs: Math.max(3 * data.stepMs, 5 * 60e3), clock, day });
}

function renderTable() {
  if (!data) return;
  const rows = [...data.readings].reverse().slice(0, 60);
  const cols = [['Taken', (r) => `${day(r.at)} ${clock(r.at)}`], ['By', (r) => [SOURCE[r.source], WHO[r.by]].filter(Boolean).join(', ')], ['Target', (r) => r.target], ['Settings', settingOf], ['Stars', (r) => num(r.stars) && dp(r.stars)], ['FWHM ″', (r) => num(r.fwhmArcsec) && dp(r.fwhmArcsec, 1)], ['HFR px', (r) => num(r.hfrPx) && dp(r.hfrPx, 1)], ['Round', (r) => num(r.roundness) && dp(r.roundness, 2)], ['Sky mag', (r) => num(r.skyMag) && dp(r.skyMag, 2)], ['Backgr. %', (r) => num(r.backgroundPct) && dp(r.backgroundPct, 1)], ['Worth %', (r) => num(r.effectivePct) && dp(r.effectivePct)], ['Drift px', (r) => num(r.driftPx) && dp(r.driftPx, 1)], ['Focus', (r) => r.focusPosition], ['Verdict', (r) => r.verdict]];
  const table = (head, body) => `<div class="td-scroll"><table class="td-table"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((v) => `<td>${esc(v || '–')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  const series = drawn.filter((c) => !c.dots).flatMap((c) => c.series.filter((s) => s.points.length).map((s) => {
    const v = s.points.map((p) => p.v);
    return [`${c.title}${s.name ? ` (${s.name})` : ''}`, c.fmt(v[v.length - 1]), c.fmt(Math.min(...v)), c.fmt(Math.max(...v))];
  }));
  $('#ms-table').innerHTML = `${rows.length ? table(cols.map((c) => c[0]), rows.map((r) => cols.map((c) => c[1](r)))) : '<p class="muted small">No subs were measured in this range.</p>'}${series.length ? table(['Over this range', 'Latest', 'Lowest', 'Highest'], series) : ''}`;
}

function renderRange() {
  $('#ms-range').innerHTML = RANGES.map(([h, l]) => `<button type="button" data-hours="${h}" aria-pressed="${h === hours}">${l}</button>`).join('');
}

function renderLive() {
  if (!visible()) return;
  renderStatus();
  renderGauges();
}

async function load() {
  if (!visible()) return;
  const mine = ++seq;
  $('#ms-charts').classList.add('loading');
  try {
    const r = await api(`measurements?hours=${hours}`);
    if (mine !== seq) return;
    data = r;
    error = '';
  } catch (e) {
    if (mine !== seq) return;
    error = `Measurements not loaded: ${e.message}`;
  }
  $('#ms-charts').classList.remove('loading');
  $('#ms-note').textContent = error || `updated ${clock(Date.now())}`;
  renderLive();
  renderCharts();
  if ($('#ms-table-box').open) renderTable();
}

$('#ms-range').addEventListener('click', (e) => {
  const h = Number(e.target.closest('[data-hours]')?.dataset.hours);
  if (!h || h === hours) return;
  hours = h;
  store.set('ms-hours', String(h));
  renderRange();
  void load();
});
$('#ms-table-box').addEventListener('toggle', (e) => e.target.open && renderTable());
group.addEventListener('toggle', () => (group.open ? void load() : hideTip()));
on('screen', () => (visible() ? void load() : hideTip()));
document.addEventListener('visibilitychange', () => void load());
on('config', () => void load());

// a burst of state messages is drawn once
let pending = false;
const soon = () => {
  if (pending || !visible()) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    renderLive();
  }, 250);
};
for (const ev of ['telescope', 'controller', 'duty']) on(ev, soon);
setInterval(renderLive, LIVE_MS);
setInterval(load, RELOAD_MS);
let width = 0;
new ResizeObserver(() => {
  const w = $('#ms-charts').clientWidth;
  if (w === width || !visible()) return;
  width = w;
  hideTip();
  drawAll();
}).observe($('#ms-charts'));
renderRange();
