/** The duty loop: the agent wakes on a schedule to work toward an objective until a set time. */
import { $, toast, fmtClock } from './dom.js';
import { api } from './api.js';
import { state } from './state.js';
import { on } from './bus.js';
import { preflightText } from './autopilot.js';

const DEFAULT_INTERVAL_MIN = 5;

export function renderDuty(d) {
  if (!d || typeof d !== 'object') return;
  state.duty = d;
  const bar = $('#duty-bar');
  bar.className = `duty-bar ${d.status}`;
  // the header shows at a glance that a duty is armed (active) or held (paused)
  const top = document.querySelector('.topbar');
  top?.classList.toggle('duty-armed', d.status === 'active');
  top?.classList.toggle('duty-paused', d.status === 'paused');
  const chip = $('#chip-duty');
  if (chip) {
    chip.hidden = d.status === 'off';
    chip.textContent = d.status === 'paused' ? '❚❚ DUTY PAUSED' : '● DUTY ARMED';
    chip.title = d.objective ? `${d.status === 'paused' ? 'Duty paused' : 'On duty'}${d.untilLabel ? ` until ${d.untilLabel}` : ''}: ${d.objective}` : '';
  }
  $('#duty-state').textContent = d.status === 'active' ? 'On duty' : d.status === 'paused' ? 'Duty paused' : 'Duty off';
  const parts = [];
  if (d.status !== 'off') {
    if (d.untilLabel) parts.push(`until ${d.untilLabel}`);
    if (d.status === 'active' && d.controller !== 'autopilot') parts.push(d.nextWakeAt ? `next sample ${fmtClock(d.nextWakeAt)}` : 'next sample after this turn');
    if (d.status === 'paused' && d.pausedReason) parts.push(d.pausedReason);
    if (d.controller !== 'autopilot') parts.push(`${d.wakes} wake${d.wakes === 1 ? '' : 's'}`);
  } else if (d.endedReason) parts.push(`last: ${d.endedReason}`);
  if (d.pendingEvents) parts.push(`${d.pendingEvents} event(s) waiting`);
  $('#duty-text').textContent = parts.join(' · ');
  bar.title = d.objective ? `Objective: ${d.objective}` : '';
  // static markup only: the word in .wide-only is dropped on a phone so the bar stays one row
  $('#btn-duty').innerHTML = d.status === 'off' ? 'Start<span class="wide-only"> duty</span>…' : 'Stop<span class="wide-only"> duty</span>';
  $('#btn-duty-pause').hidden = d.status === 'off';
  $('#btn-duty-pause').textContent = d.status === 'paused' ? 'Resume' : 'Pause';
  dutyFor();
}

const autopilot = () => state.controller?.controller === 'autopilot';
/** On the autopilot there is nobody to wake, and a duty is tonight's plan: no objective to type. */
function dutyFor() {
  $('#btn-duty-wake').hidden = state.duty?.status !== 'active' || autopilot();
  if (autopilot()) $('#duty-form').hidden = true;
  $('#btn-duty').title = autopilot() ? 'Run tonight’s plan until its end' : 'Put the agent on duty: it is woken with fresh measurements every few minutes and on events until the end time';
}
on('controller', dutyFor);

/** Resolves true when the server took it. */
async function dutyApi(body) {
  try {
    renderDuty(await api('duty', body));
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

$('#btn-duty').onclick = async () => {
  if (state.duty?.status && state.duty.status !== 'off') {
    if (confirm(`Stop the duty?\n\n${state.duty.objective ?? ''}`)) dutyApi({ action: 'stop' });
    return;
  }
  if (autopilot()) {
    if (!confirm(`Put the autopilot on duty to carry out tonight's plan until its end?${await preflightText()}`)) return;
    try {
      renderDuty(await api('plan/run', {}));
    } catch (e) {
      toast(e.message, true);
    }
    return;
  }
  const form = $('#duty-form');
  form.hidden = !form.hidden;
  if (!form.hidden) $('#duty-objective').focus();
};
$('#btn-duty-pause').onclick = () => dutyApi({ action: state.duty?.status === 'paused' ? 'resume' : 'pause' });
$('#btn-duty-wake').onclick = () => dutyApi({ action: 'wake' });
$('#duty-cancel').onclick = () => ($('#duty-form').hidden = true);
$('#duty-until').onchange = () => ($('#duty-time').hidden = $('#duty-until').value !== 'time');
$('#duty-form').onsubmit = async (e) => {
  e.preventDefault();
  const sel = $('#duty-until').value;
  const until = sel === 'time' ? $('#duty-time').value : sel;
  if (sel === 'time' && !until) return toast('pick an end time', true);
  const objective = $('#duty-objective').value.trim();
  if (!objective) return toast('write the objective', true);
  const minutes = Number($('#duty-interval').value);
  const intervalS = Math.round((Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_INTERVAL_MIN) * 60);
  // the form keeps what was typed when the server refuses it
  if (!(await dutyApi({ action: 'start', objective, until, intervalS }))) return;
  $('#duty-form').hidden = true;
  $('#duty-objective').value = '';
};

// ---- autonomous Starfront nights: offered only when the server says so (STARFRONT_REMOTE_ZWO over ZWO Telescope Network)
const NIGHTS_POLL_MS = 60_000;
let nightsTimer = null;

function renderNights(n) {
  const btn = $('#btn-auto-nights');
  const line = $('#auto-nights-text');
  state.starfront = n;
  btn.innerHTML = `Auto<span class="wide-only"> nights</span>: ${n.enabled ? 'on' : 'off'}`;
  btn.classList.toggle('on', !!n.enabled);
  const roof = `roof${n.building ? ` (building ${n.building})` : n.candidates ? ` (building unknown: ${n.candidates.length} candidates)` : ''} ${n.roof}`;
  const win = n.window?.astroDusk ? `dark ${n.window.astroDusk} → ${n.window.astroDawn}` : '';
  line.textContent = n.enabled ? [n.phase, roof, win, n.roofError ? `roof status unavailable: ${n.roofError}` : ''].filter(Boolean).join(' · ') : '';
  line.hidden = !n.enabled;
  renderRoofChip(n);
}

/** The top bar's roof chip: open / closed / unknown as Starfront's roof API reports it. */
function renderRoofChip(n) {
  const chip = $('#chip-roof');
  if (!chip) return;
  const roof = n.roof === 'open' || n.roof === 'closed' ? n.roof : 'unknown';
  chip.classList.remove('open', 'closed', 'unknown');
  chip.classList.add(roof);
  chip.querySelector('span').textContent = `roof ${roof}`;
  const where = n.building ? `building ${n.building}` : n.candidates ? `building unknown: ${n.candidates.length} candidates` : 'building unknown';
  chip.title = [
    `Starfront roof ${roof} (${where})`,
    n.roofAt ? `reported ${fmtClock(n.roofAt)}` : '',
    n.roofError ? `roof status unavailable: ${n.roofError}` : '',
  ].filter(Boolean).join(' · ');
}

async function loadNights() {
  try {
    renderNights(await api('starfront'));
  } catch {
    /* shown again on the next poll */
  }
}

on('config', (c) => {
  const offered = !!c?.starfront;
  $('#btn-auto-nights').hidden = !offered;
  $('#chip-roof').hidden = !offered;
  if (!offered) {
    $('#auto-nights-text').hidden = true;
    if (nightsTimer) clearInterval(nightsTimer);
    nightsTimer = null;
    return;
  }
  if (!nightsTimer) {
    nightsTimer = setInterval(loadNights, NIGHTS_POLL_MS);
    loadNights();
  }
});

$('#btn-auto-nights').onclick = async () => {
  const on = !state.starfront?.enabled;
  const what = on
    ? 'Turn on autonomous Starfront nights?\n\nEvery night the roof over the scope opens, the ' + (autopilot() ? 'autopilot' : 'agent') + ' is put on duty until astronomical dawn: it carries out the night plan (the Plan tab: your program, scheduled, with catalog fillers) from astronomical dark, parks when the roof closes or at dawn, and transfers the whole night once the roof has closed (Starfront asks that files are not transferred while others are imaging). ' +
      'A roof still reported closed at the roof-check time (19:00 unless set otherwise) is checked with the telescope. It stays on across nights until you turn it off.'
    : 'Turn off autonomous Starfront nights?\n\nA night already on duty continues until you stop the duty.';
  if (!confirm(what)) return;
  try {
    renderNights(await api('starfront', { enabled: on }));
  } catch (e) {
    toast(e.message, true);
  }
};
