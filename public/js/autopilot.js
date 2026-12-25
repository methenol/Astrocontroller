/**
 * Who runs this profile's nights: the Agent / Autopilot switch (Plan tab and duty bar), and the
 * Autopilot card with what it is doing, why, and everything it decided.
 */
import { $, esc, toast, fmtClock } from './dom.js';
import { api } from './api.js';
import { isPanelActive, state } from './state.js';
import { emit, on } from './bus.js';

const NAMES = { agent: 'Agent', autopilot: 'Autopilot' };
export const STEP = {
  goto: 'GoTo', look: 'Look', focus: 'Focus', autofocus: 'Autofocus', sweep: 'Focus sweep', quality: 'Measure settings', dark: 'Dark', start: 'Start stack', check: 'First check', sample: 'Sample',
  adopt: 'Keep stack', stop: 'Stop stack', hold: 'Hold target', calibrate: 'Focus calibration', 'skip-calibration': 'Skip calibration', connect: 'Connect', disconnect: 'Disconnect', prepare: 'Get ready',
  park: 'Park', close: 'Close the night', finish: 'Night closed', transfer: 'Transfer', recover: 'Recover', reboot: 'Reboot', idle: 'Wait', pause: 'Hold off', notify: 'Notice', dismiss: 'No action',
};
let busy = false;
let drawn = '';

/** The switch: two buttons, the pressed one runs the nights. */
function switchHtml() {
  const c = state.controller;
  if (!c) return '';
  const btn = (id) => {
    const off = id === 'agent' ? (c.agentAvailable ? '' : 'the agent is turned off for this profile (AGENT_ENABLED=false)') : (c.blocked ?? '');
    const what = id === 'agent' ? 'The LLM agent runs the nights' : 'The built-in procedure runs the nights, with the same measurements and no LLM';
    return `<button type="button" data-controller="${id}" aria-pressed="${c.controller === id}" ${busy || (off && c.controller !== id) ? 'disabled' : ''} title="${esc(off && c.controller !== id ? off : what)}">${NAMES[id]}</button>`;
  };
  return `<span class="ctl-switch" role="group" aria-label="Nights run by">${btn('agent')}${btn('autopilot')}</span>`;
}

/** Drawn only when it changed: the autopilot reports every step, and a redraw would drop a click or the focus on it. */
function drawSwitch() {
  const html = switchHtml();
  if (html === drawn) return;
  drawn = html;
  for (const slot of document.querySelectorAll('.ctl-slot')) slot.innerHTML = html;
}

async function choose(to) {
  const c = state.controller;
  if (!c || busy || c.controller === to) return;
  const handOver = state.duty?.status === 'active';
  if (handOver && !confirm(`Hand tonight over to the ${NAMES[to]} now?\n\nA stack running on the plan's target is kept.`)) return;
  busy = true;
  renderController(c);
  try {
    const r = await api('controller', { controller: to });
    busy = false;
    renderController(r);
    toast(`${NAMES[to]} runs this telescope's nights${handOver ? ', from now on' : ''}`);
  } catch (e) {
    busy = false;
    renderController(state.controller);
    toast(e.message, true);
  }
}

// one listener for both tabs' switch
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-controller]');
  if (b) choose(b.dataset.controller);
});

function card(c) {
  const box = $('#ap-card');
  // with the agent running the nights there is nothing of the autopilot to show
  box.hidden = c?.controller !== 'autopilot';
  if (box.hidden) return;
  const a = c.autopilot;
  const held = !!a.paused;
  const now = a.needsYou ? `Needs you: ${a.needsYou}` : held ? `Holding off: ${a.paused.why}${a.paused.until ? `, until ${fmtClock(a.paused.until)}` : ''}` : !a.active ? 'Idle: it starts with tonight’s plan' : a.step ? `${STEP[a.step.do] ?? a.step.do}: ${a.step.why}` : 'Starting';
  $('#ap-now').textContent = now;
  $('#ap-now').classList.toggle('warn', !!a.needsYou);
  $('#ap-target').textContent = a.target ? [a.target.goto, a.target.settings.filter, a.target.settings.subS ? `${a.target.settings.subS} s` : ''].filter(Boolean).join(' · ') : '';
  const skip = $('#ap-skip');
  skip.hidden = !a.active || !a.target;
  skip.onclick = async () => {
    if (!confirm(`Skip ${a.target.name} for the rest of tonight?`)) return;
    try {
      renderController(await api('autopilot', { action: 'skip' }));
      toast(`${a.target.name} is skipped tonight`);
    } catch (e) {
      toast(e.message, true);
    }
  };
  const b = $('#ap-pause');
  b.hidden = !a.active;
  b.textContent = held ? 'Resume' : 'Pause';
  b.onclick = async () => {
    try {
      renderController(await api('autopilot', { action: held ? 'resume' : 'pause' }));
    } catch (e) {
      toast(e.message, true);
    }
  };
  const shadow = [...(c.shadow ?? [])].reverse();
  $('#ap-shadow-box').hidden = !shadow.length;
  $('#ap-shadow').innerHTML = shadow.map((d) => `<tr><td>${esc(fmtClock(d.at))}</td><td><b>${esc(d.would)}</b></td><td>${esc(d.why)}<div class="muted small">the scope: ${esc(d.scope)}${d.weather ? ` · ${esc(d.weather)}` : ''}</div></td></tr>`).join('');
  $('#ap-log').innerHTML = [...c.decisions].reverse().map((d) => `<tr class="${d.failed ? 'failed' : ''}"><td>${esc(fmtClock(d.at))}</td><td><b>${esc(STEP[d.step] ?? d.step)}</b>${d.target ? ` ${esc(d.target)}` : ''}</td><td>${esc(d.why)}${d.result ? `<div class="muted small">${esc(d.result)}</div>` : ''}${d.weather ? `<div class="muted small">${esc(d.weather)}</div>` : ''}</td><td>${d.image ? `<a href="${esc(d.image)}" target="_blank" rel="noopener">image</a>` : ''}</td></tr>`).join('') || '<tr><td class="muted">Nothing decided yet</td></tr>';
}

/** One card, on the tab that is open: under the switch on the Agent tab, else under the plan's head. */
function place() {
  const box = $('#ap-card');
  const onAgent = isPanelActive('chat');
  const before = onAgent ? $('#panel-chat .chat-wrap') : null;
  if (before && box.nextElementSibling !== before) before.before(box);
  else if (!onAgent && box.previousElementSibling !== $('#np-head')) $('#np-head').after(box);
}
on('screen', place);

export function renderController(c) {
  state.controller = c ?? null;
  drawSwitch();
  place();
  card(c);
  emit('controller', c);
}

// ---- before a night: what is missing, and what the autopilot will not do
export async function preflightText() {
  try {
    const { items } = await api('autopilot/preflight');
    const open = items.filter((i) => i.level !== 'ok');
    return open.length ? `\n\nBefore you leave it alone:\n${open.map((i) => `• ${i.text}`).join('\n')}` : '';
  } catch {
    return '';
  }
}

async function loadPreflight() {
  try {
    const { items } = await api('autopilot/preflight');
    const MARK = { ok: '✓', warn: '!', fail: '✕' };
    $('#ap-pre').innerHTML = items.map((i) => `<li class="${esc(i.level)}"><span aria-hidden="true">${MARK[i.level] ?? ''}</span> ${esc(i.text)}</li>`).join('');
  } catch (e) {
    $('#ap-pre').innerHTML = `<li class="fail">${esc(e.message)}</li>`;
  }
}

// ---- settings: steps, thresholds and rules
const STEPS = {
  wideLook: ['wide-camera look when the tele shows no stars', ''],
  quality: ['measure filter, gain and sub length on the target', 'when the plan asks for it; off: the plan’s own settings are used'],
  calibration: ['focus calibration blocks', 'the sweeps that learn how far each filter’s focus lies from the others'],
  transferDuringNight: ['copy each target while the next one collects', 'never on an autonomous Starfront night: those wait for the roof to close'],
  reboot: ['reboot a telescope that still hangs after a recovery', 'once a night; the Dwarf only'],
  shutdownAtEnd: ['switch the telescope off at the end', 'only once everything is copied; never one reached over ZWO Telescope Network'],
  shadow: ['shadow mode: during agent nights, log what the autopilot would do', 'nothing is sent to the telescope'],
};
const LIMITS = {
  sampleMin: ['look at the newest subs every', 'min', 1, 30],
  skyRetryMin: ['a sky that hid everything: try again after', 'min', 5, 30],
  holdMin: ['hold a target that failed for', 'min', 5, 120],
  batteryStopPct: ['stop and park below battery', '%', 5, 50],
  takeoverMin: ['after you used the controls, carry on after (0: only on Resume)', 'min', 0, 240],
};
const DRIFT = { relaxed: 'relaxed', balanced: 'balanced', eager: 'eager' };
const DRIFT_NOTE = {
  relaxed: 'Only a large drift stops a stack.',
  balanced: 'Refocuses when the drift reaches the focus model’s limit or the stars clearly grow.',
  eager: 'Refocuses on smaller drifts: sharper stars, more interruptions.',
};
const DO = { refocus: 'refocus', regoto: 'GoTo again', hold: 'hold the target', skip: 'skip the target tonight', pause: 'pause', park: 'stop and park', end: 'end the night', transfer: 'transfer', notify: 'notify' };
let policy = null;
let facts = {};

const options = (o, v) => Object.entries(o).map(([k, l]) => `<option value="${esc(k)}" ${k === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
const num = (attr, v, min, max, label) => `<input type="number" ${attr} value="${esc(v)}" ${min === undefined ? 'step="any"' : `min="${min}" max="${max}"`} inputmode="decimal" aria-label="${esc(label)}">`;

function ruleHtml(r, i) {
  const when = r.when.map((c, j) => `<div class="ap-cond">${j ? 'and' : 'when'} <select data-r="${i}" data-c="${j}" data-f="fact" aria-label="measurement">${options(facts, c.fact)}</select> <select data-r="${i}" data-c="${j}" data-f="op" aria-label="comparison">${options({ '<': '<', '<=': '≤', '>': '>', '>=': '≥' }, c.op)}</select> ${num(`data-r="${i}" data-c="${j}" data-f="value"`, c.value, undefined, undefined, 'value')}${r.when.length > 1 ? ` <button type="button" class="ghost" data-delcond="${i},${j}" aria-label="Remove this condition">×</button>` : ''}</div>`).join('');
  return `<fieldset class="np-fs ap-rule"><legend><label><input type="checkbox" data-r="${i}" data-f="enabled" ${r.enabled ? 'checked' : ''}> <input type="text" data-r="${i}" data-f="name" value="${esc(r.name)}" maxlength="120" aria-label="Rule name"></label></legend>${when}
    <div class="ap-cond">for ${num(`data-r="${i}" data-f="samples"`, r.samples, 1, 60, 'samples in a row')} samples in a row, then <select data-r="${i}" data-f="then" aria-label="action">${options(DO, r.then)}</select></div>
    <div class="ap-cond muted small">again after ${num(`data-r="${i}" data-f="cooldownMin"`, r.cooldownMin, 0, 1440, 'cooldown in minutes')} min, at most ${num(`data-r="${i}" data-f="maxPerTarget"`, r.maxPerTarget, 0, 50, 'most per target')} per target and ${num(`data-r="${i}" data-f="maxPerNight"`, r.maxPerNight, 0, 200, 'most per night')} per night (0: no limit)</div>
    <div class="ctl-row"><button type="button" class="ghost" data-addcond="${i}" ${r.when.length >= 6 ? 'disabled' : ''}>And…</button><button type="button" class="ghost" data-delrule="${i}">Remove rule</button></div></fieldset>`;
}

function drawPolicy() {
  $('#ap-settings').innerHTML = `<fieldset class="np-fs"><legend>Steps</legend>${Object.entries(STEPS).map(([k, [l, t]]) => `<label title="${esc(t)}"><input type="checkbox" data-step="${k}" ${policy.steps[k] ? 'checked' : ''}> <span>${esc(l)}</span></label>`).join('')}</fieldset>
    <fieldset class="np-fs"><legend>Limits</legend>${Object.entries(LIMITS).map(([k, [l, u, lo, hi]]) => `<label><span>${esc(l)}</span> ${num(`data-limit="${k}"`, policy.thresholds[k], lo, hi, l)} ${esc(u)}</label>`).join('')}</fieldset>
    <fieldset class="np-fs"><legend>Focus drift</legend><label title="How soon a running stack is stopped to focus again when the temperature or the stars say the focus has moved. Each refocus costs a few minutes. Choosing a level also sets the numbers of the rule “Stars grew while their number held”, which you can still change below."><span>correct focus drift</span> <select id="ap-drift" aria-label="Focus drift correction">${options(DRIFT, policy.focusDrift)}</select></label><div class="muted small">${esc(DRIFT_NOTE[policy.focusDrift])}</div></fieldset>
    ${policy.rules.map(ruleHtml).join('')}
    <div class="ctl-row"><button type="button" class="ghost" id="ap-addrule">Add a rule</button><button type="button" class="ghost" id="ap-reset">Reset to defaults</button></div>
    <p class="muted small">No setting or rule can override the E-Stop, Sun avoidance, a closed roof, Starfront’s transfer hold, or the confirmed focus every stack needs, and none can delete files.</p>`;
}

async function loadPolicy() {
  try {
    const r = await api('autopilot/policy');
    policy = r.policy;
    facts = r.facts;
    drawPolicy();
  } catch (e) {
    $('#ap-settings').innerHTML = `<span class="muted">${esc(e.message)}</span>`;
  }
}

/** Saves the edited copy; one the server refuses is drawn again as it was. */
async function save(next) {
  try {
    policy = (await api('autopilot/policy', next)).policy;
    toast('Autopilot settings saved');
  } catch (e) {
    toast(e.message, true);
  }
  drawPolicy();
}
const edited = () => structuredClone(policy);

$('#ap-settings')?.addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'ap-drift') return save({ setFocusDrift: el.value });
  const n = edited();
  const v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
  if (el.type === 'number' && (el.value === '' || !Number.isFinite(v))) return drawPolicy();
  if (el.dataset.step) n.steps[el.dataset.step] = v;
  else if (el.dataset.limit) n.thresholds[el.dataset.limit] = v;
  else if (el.dataset.c !== undefined) n.rules[el.dataset.r].when[el.dataset.c][el.dataset.f] = v;
  else if (el.dataset.r !== undefined) n.rules[el.dataset.r][el.dataset.f] = v;
  else return;
  save(n);
});
$('#ap-settings')?.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const n = edited();
  if (b.id === 'ap-reset') {
    if (!confirm('Reset every autopilot setting and rule to its default?')) return;
    return save({});
  }
  if (b.id === 'ap-addrule') n.rules.push({ id: `rule-${Date.now().toString(36)}`, name: 'New rule', enabled: false, when: [{ fact: 'batteryPct', op: '<', value: 20 }], samples: 1, then: 'notify', cooldownMin: 30, maxPerTarget: 0, maxPerNight: 0 });
  else if (b.dataset.addcond) n.rules[b.dataset.addcond].when.push({ fact: 'minutesSinceFocus', op: '>', value: 60 });
  else if (b.dataset.delcond) {
    const [r, c] = b.dataset.delcond.split(',');
    n.rules[r].when.splice(Number(c), 1);
  } else if (b.dataset.delrule) {
    if (!confirm(`Remove the rule "${n.rules[b.dataset.delrule].name}"?`)) return;
    n.rules.splice(Number(b.dataset.delrule), 1);
  } else return;
  save(n);
});
$('#ap-settings-box')?.addEventListener('toggle', (e) => e.target.open && loadPolicy());
$('#ap-pre-box')?.addEventListener('toggle', (e) => e.target.open && loadPreflight());

// ---- without the LLM, what only it can do is not offered
on('config', (c) => document.body.classList.toggle('no-agent', c?.agentEnabled === false));
