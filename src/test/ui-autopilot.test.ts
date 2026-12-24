/** The Agent / Autopilot switch and the autopilot's card, in the web UI. */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { answerConfirm, bootUi, calls, route, stateSocket, tick, type Ui } from './ui-harness.js';

let ui: Ui;
const status = (o: Record<string, unknown> = {}) => ({ controller: 'agent', agentAvailable: true, blocked: null, autopilot: { active: false, step: null, target: null, paused: null, needsYou: null }, decisions: [], ...o });
const btn = (id: string) => ui.$(`#duty-controller [data-controller="${id}"]`) as HTMLButtonElement;
const pressed = () => ['agent', 'autopilot'].filter((id) => btn(id).getAttribute('aria-pressed') === 'true');
const posts = (p: string) => calls.filter((c) => c.method === 'POST' && c.path === p);
const push = (controller: unknown) => stateSocket().push({ type: 'controller', controller });

before(async () => {
  ui = await bootUi();
  stateSocket().open();
  stateSocket().push({ type: 'hello', config: {}, telescope: { connected: true }, agent: { ready: true }, duty: { status: 'off', wakes: 0 }, controller: status(), history: [], jobs: [], processing: [] });
  await tick();
});

test('the switch is always there, showing who runs the nights', () => {
  assert.deepEqual(pressed(), ['agent']);
  assert.equal(ui.$('#ap-card').hidden, true, 'nothing of the autopilot on the agent’s nights');
});

test('pressing Autopilot saves it for the profile', async () => {
  route('POST controller', (_p, { body }) => status({ controller: (body as { controller: string }).controller }));
  btn('autopilot').click();
  await tick();
  assert.deepEqual(posts('controller').at(-1)?.body, { controller: 'autopilot' });
  assert.deepEqual(pressed(), ['autopilot']);
  assert.match(ui.$('#ap-now').textContent ?? '', /^Idle/);
});

test('one switch on each tab, usable again when the news of the change comes before the answer', async () => {
  assert.equal(ui.document.querySelectorAll('#panel-plan [data-controller]').length, 2);
  assert.equal(ui.document.querySelectorAll('#panel-chat [data-controller]').length, 2);
  route('POST controller', (_p, { body }) => {
    const s = status({ controller: (body as { controller: string }).controller });
    push(s);
    return s;
  });
  for (const to of ['agent', 'autopilot', 'agent', 'autopilot']) {
    (ui.$(`#plan-controller [data-controller="${to}"]`) as HTMLButtonElement).click();
    await tick();
    for (const b of ui.document.querySelectorAll<HTMLButtonElement>('[data-controller]')) {
      assert.equal(b.disabled, false, `${b.dataset.controller} after ${to}`);
      assert.equal(b.getAttribute('aria-pressed'), String(b.dataset.controller === to));
    }
    assert.equal(ui.$('#ap-card').hidden, to === 'agent');
  }
});

test('with a duty running it asks before handing the night over', async () => {
  stateSocket().push({ type: 'duty', duty: { status: 'active', objective: 'night plan', wakes: 1 } });
  const n = posts('controller').length;
  answerConfirm(false);
  btn('agent').click();
  await tick();
  assert.equal(posts('controller').length, n);
  answerConfirm(true);
  btn('agent').click();
  await tick();
  assert.equal(posts('controller').length, n + 1);
});

test('a refusal is shown and the switch stays where it is', async () => {
  route('POST controller', () => {
    throw new Error('only the agent can carry it out');
  });
  btn('autopilot').click();
  await tick();
  assert.deepEqual(pressed(), ['agent']);
  assert.match(ui.$('#toast').textContent ?? '', /only the agent/);
});

test('without the agent, its side is off and says why', () => {
  push(status({ controller: 'autopilot', agentAvailable: false }));
  assert.equal(btn('agent').disabled, true);
  assert.match(btn('agent').title, /turned off/);
});

test('the card says what it is doing and why, and pauses and resumes it', async () => {
  const step = { do: 'sweep', why: 'the model has no focus for this filter <yet>' };
  const autopilot = { active: true, step, target: { goto: 'M 42', settings: { filter: 'LP', subS: 20 } }, paused: null, needsYou: null };
  push(status({ controller: 'autopilot', autopilot, decisions: [{ at: Date.now(), step: 'goto', why: 'the plan', result: '<img src=x>', target: 'M 42', weather: 'gusts 12 km/h' }] }));
  assert.match(ui.$('#ap-now').textContent ?? '', /Focus sweep: the model has no focus for this filter <yet>/);
  assert.match(ui.$('#ap-target').textContent ?? '', /M 42 · LP · 20 s/);
  assert.match(ui.$('#ap-log').textContent ?? '', /gusts 12 km\/h/);
  assert.equal(ui.document.querySelector('#ap-log img'), null, 'log text is not markup');
  route('POST autopilot', () => status({ controller: 'autopilot', autopilot: { ...autopilot, paused: { why: 'paused by you', until: null } } }));
  (ui.$('#ap-pause') as HTMLButtonElement).click();
  await tick();
  assert.deepEqual(posts('autopilot').at(-1)?.body, { action: 'pause' });
  assert.equal(ui.$('#ap-pause').textContent, 'Resume');
  assert.match(ui.$('#ap-now').textContent ?? '', /Holding off: paused by you/);
});

test('on the autopilot, Start runs the plan after telling what pre-flight found', async () => {
  push(status({ controller: 'autopilot' }));
  stateSocket().push({ type: 'duty', duty: { status: 'off', wakes: 0 } });
  route('GET autopilot/preflight', () => ({ items: [{ level: 'warn', text: 'notes the autopilot cannot follow' }] }));
  route('POST plan/run', () => ({ status: 'active', controller: 'autopilot', wakes: 0, objective: 'night plan' }));
  let asked = '';
  const g = globalThis as unknown as { confirm: (t: string) => boolean };
  const was = g.confirm;
  g.confirm = (t) => ((asked = t), true);
  (ui.$('#btn-duty') as HTMLButtonElement).click();
  await tick(20);
  g.confirm = was;
  assert.match(asked, /notes the autopilot cannot follow/);
  assert.equal(posts('plan/run').length, 1);
  assert.equal(ui.$('#duty-form').hidden, true);
  assert.equal(ui.$('#btn-duty-wake').hidden, true, 'nobody to wake');
});

test('settings and rules: a change is saved whole, and a refused one is drawn back', async () => {
  const policy = { steps: { shadow: false, reboot: true }, thresholds: { sampleMin: 5, holdMin: 15 }, rules: [{ id: 'a', name: 'Battery', enabled: true, when: [{ fact: 'batteryPct', op: '<', value: 15 }], samples: 1, then: 'notify', cooldownMin: 30, maxPerTarget: 0, maxPerNight: 0 }] };
  route('GET autopilot/policy', () => ({ policy, facts: { batteryPct: 'battery (%)', hfrRisePct: 'HFR rise (%)', minutesSinceFocus: 'minutes since focus' }, actions: [] }));
  route('POST autopilot/policy', (_p, { body }) => ({ policy: body }));
  const box = ui.$('#ap-settings-box') as HTMLDetailsElement;
  box.open = true;
  await new Promise((r) => setImmediate(r));
  box.dispatchEvent(new ui.window.Event('toggle'));
  await tick(20);
  const change = (sel: string, set: (el: HTMLInputElement) => void) => {
    const el = ui.$(sel) as HTMLInputElement;
    set(el);
    el.dispatchEvent(new ui.window.Event('change', { bubbles: true }));
  };
  change('[data-step="shadow"]', (el) => (el.checked = true));
  await tick();
  change('[data-r="0"][data-f="then"]', (el) => (el.value = 'park'));
  await tick();
  const sent = posts('autopilot/policy').at(-1)?.body as typeof policy;
  assert.equal(sent.steps.shadow, true);
  assert.equal(sent.rules[0].then, 'park');
  assert.equal(sent.rules[0].when[0].value, 15);
  route('POST autopilot/policy', () => {
    throw new Error('sampleMin: too small');
  });
  change('[data-limit="sampleMin"]', (el) => (el.value = '0'));
  await tick();
  assert.equal((ui.$('[data-limit="sampleMin"]') as HTMLInputElement).value, '5');
});

test('without the LLM the page hides what only the agent can do', () => {
  stateSocket().push({ type: 'config', config: { agentEnabled: false } });
  assert.ok(ui.document.body.classList.contains('no-agent'));
  stateSocket().push({ type: 'config', config: { agentEnabled: true } });
  assert.ok(!ui.document.body.classList.contains('no-agent'));
});

test('the card is on the open tab while the autopilot runs the nights, and hidden otherwise', () => {
  const tab = (n: string) => ui.document.querySelector(`[data-tab="${n}"]`)!.dispatchEvent(new ui.window.MouseEvent('click', { bubbles: true }));
  const where = () => ui.$('#ap-card').closest('.panel')?.id;
  push(status({ controller: 'autopilot' }));
  tab('chat');
  assert.equal(where(), 'panel-chat');
  tab('plan');
  assert.equal(where(), 'panel-plan');
  push(status());
  assert.equal(ui.$('#ap-card').hidden, true);
});

test('Skip target asks, then skips it', async () => {
  const autopilot = { active: true, step: null, target: { name: 'M 42', goto: 'M 42', settings: {} }, paused: null, needsYou: null };
  push(status({ controller: 'autopilot', autopilot }));
  route('POST autopilot', () => status({ controller: 'autopilot', autopilot: { ...autopilot, target: null } }));
  (ui.$('#ap-skip') as HTMLButtonElement).click();
  await tick();
  assert.deepEqual(posts('autopilot').at(-1)?.body, { action: 'skip' });
  assert.equal(ui.$('#ap-skip').hidden, true);
});

test('a decision\'s image link stays under the profile\'s own address', () => {
  push(status({ controller: 'autopilot', decisions: [{ at: Date.now(), step: 'sample', why: 'a look', image: 'captures/agent/x.jpg' }] }));
  // behind the hub the app lives at /p/<id>/: a link from the root misses it
  assert.equal(ui.$('#ap-log a').getAttribute('href'), 'captures/agent/x.jpg');
});
