import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { bootUi, route, calls, stateSocket, videoSocket, tick, answerConfirm, type Ui } from './ui-harness.js';

let ui: Ui;
const lastSubscription = () => {
  const s = videoSocket().sent.map((d) => JSON.parse(d)).filter((m) => m.type === 'subscribe');
  return s.at(-1)?.sources as string[] | undefined;
};
/** Waits (at most `ms`) for the page to settle into `cond`. */
async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  // The harness unrefs the page's timers, so a setTimeout poll can let the loop drain and the
  // runner cancels the test. A setImmediate poll is ref'd: it waits without holding the process.
  while (Date.now() < end) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${what}`);
}
const text = (s: string) => ui.$(s).textContent ?? '';
const toastText = () => (ui.$('#toast').hidden ? '' : text('#toast'));
function pointer(el: Element, type: string, pointerId = 1): void {
  const w = ui.window as unknown as { PointerEvent?: typeof MouseEvent; MouseEvent: typeof MouseEvent };
  const Ctor = w.PointerEvent ?? w.MouseEvent;
  const ev = new Ctor(type, { bubbles: true, cancelable: true });
  if (!('pointerId' in ev) || (ev as unknown as { pointerId: number }).pointerId !== pointerId) Object.defineProperty(ev, 'pointerId', { value: pointerId });
  el.dispatchEvent(ev);
}
const click = (s: string) => ui.$(s).dispatchEvent(new ui.window.MouseEvent('click', { bubbles: true }));
const openTab = (name: string) => click(`#tabbar [data-tab="${name}"], .tabs-top [data-tab="${name}"]`);

before(async () => {
  ui = await bootUi();
});

test('boot opens the state socket and the video socket next to the page', () => {
  assert.equal(stateSocket().url, 'ws://localhost:8080/ws');
  assert.equal(videoSocket().url, 'ws://localhost:8080/ws/video');
  // a phone boots on the live view
  assert.ok(ui.$('#panel-view').classList.contains('active'));
  assert.equal(ui.document.body.dataset.screen, 'view');
});

test('the video subscription is the views on screen, without the stack until a stack runs', () => {
  stateSocket().open();
  videoSocket().open();
  assert.deepEqual(lastSubscription(), ['tele', 'wide']);
});

test('a hello renders the chips, the chat history and the transfers', () => {
  stateSocket().push({
    type: 'hello',
    config: { observer: { lat: 51.5, lon: -0.1 } },
    telescope: { connected: true, device: { name: 'DWARF3', firmware: '1.2' }, battery: 80, charging: true, shootingMode: { name: 'photo' } },
    agent: { ready: true, busy: false, model: 'test-model' },
    duty: { status: 'off', wakes: 0 },
    history: [{ kind: 'user', id: 'u1', text: 'hello there', at: Date.now() }],
    jobs: [{ id: 'j1', description: 'M 31 session', status: 'running', startedAt: 1, progress: { bytesDone: 50, bytesTotal: 100, filesDone: 1, filesTotal: 2 } }],
    processing: [],
    logs: [{ ts: Date.now(), level: 'info', scope: 'web', msg: 'listening' }],
  });
  assert.equal(text('#chip-conn span'), 'DWARF3');
  assert.ok(ui.$('#chip-conn').classList.contains('ok'));
  assert.equal(text('#chip-battery'), '🔋 80% ⚡');
  // the model's name is not in the bar (it is on the thinking selector's hover)
  assert.ok(ui.$('#agent-status').hidden);
  assert.equal((ui.$('.think') as HTMLElement).title, 'test-model');
  assert.equal(ui.$('#chat-inner').children.length, 1);
  assert.equal(text('#chat-inner .msg.user'), 'hello there');
  assert.ok(ui.$('#chat-empty').hidden);
  assert.match(text('#jobs'), /M 31 session — running 50% \(1\/2 files\)/);
  assert.match(text('#log'), /INFO \[web\] listening/);
  assert.match(text('#status-grid'), /Observer51\.500, -0\.100/);
});

test('a frame that is not JSON, or names no handler of the page, is ignored and the next one still lands', () => {
  const s = stateSocket();
  const before = ui.$('#log').children.length;
  s.push('not json {');
  for (const type of ['constructor', '__proto__', 'hasOwnProperty', 'toString', 'nope']) s.push({ type });
  s.push(null);
  s.push({ type: 'log', entry: { ts: Date.now(), level: 'warn', scope: 'x', msg: 'after the junk' } });
  assert.equal(ui.$('#log').children.length, before + 1);
  assert.match(ui.$('#log').lastElementChild!.textContent!, /WARN \[x\] after the junk/);
});

test('one handler that throws never stops the messages after it', () => {
  const s = stateSocket();
  // a job without an id is dropped; a telescope state the renderers cannot read must not throw past dispatch
  s.push({ type: 'telescope', state: { connected: true, motors: null, stacking: 'bogus', capture: 5 } });
  s.push({ type: 'duty', duty: { status: 'active', untilLabel: '05:00', nextWakeAt: null, wakes: 1, pendingEvents: 2 } });
  assert.equal(text('#duty-state'), 'On duty');
  assert.equal(text('#duty-text'), 'until 05:00 · next sample after this turn · 1 wake · 2 event(s) waiting');
  assert.equal(text('#btn-duty'), 'Stop duty');
  assert.equal(ui.$('#btn-duty-wake').hidden, false);
  // the header shows that a duty is armed
  assert.ok(ui.$('.topbar').classList.contains('duty-armed'));
  assert.equal(ui.$('#chip-duty').hidden, false);
  assert.equal(text('#chip-duty'), '● DUTY ARMED');
  s.push({ type: 'duty', duty: { status: 'paused', pausedReason: 'paused by the user', wakes: 1 } });
  assert.ok(!ui.$('.topbar').classList.contains('duty-armed'));
  assert.ok(ui.$('.topbar').classList.contains('duty-paused'));
  assert.equal(text('#chip-duty'), '❚❚ DUTY PAUSED');
  s.push({ type: 'duty', duty: { status: 'off', wakes: 3, endedReason: 'reached 05:00' } });
  assert.equal(text('#duty-state'), 'Duty off');
  assert.equal(text('#duty-text'), 'last: reached 05:00');
  assert.ok(!ui.$('.topbar').classList.contains('duty-armed'));
  assert.equal(ui.$('#chip-duty').hidden, true);
  assert.equal(ui.$('#btn-duty-pause').hidden, true);
});

test('live stacking shows the stack bar and subscribes to the stack feed; its end unsubscribes', () => {
  const s = stateSocket();
  s.push({ type: 'telescope', state: { connected: true, device: { name: 'DWARF3' }, stacking: { tele: { state: 'running', target: 'M 31', currentCount: 5, stackedCount: 4, totalCount: 10, stackedTimeS: 40, shootingTimeS: 75 } } } });
  assert.equal(ui.$('#stackbar').hidden, false);
  assert.equal(text('#stack-target'), 'Stacking · M 31');
  assert.equal(text('#stack-text'), '4 stacked / 5 taken of 10');
  assert.equal(ui.$('#stack-progress').style.width, '50%');
  assert.match(text('#stack-stats'), /integration 40s.*elapsed 1m 15s.*rejected 1/);
  // a stack that starts takes the main view (the tele goes to the stack's thumbnail)
  assert.deepEqual(lastSubscription(), ['stack', 'wide', 'tele']);
  assert.equal(ui.$('#view-main').dataset.src, 'stack');
  // open-ended: no fraction
  s.push({ type: 'telescope', state: { connected: true, stacking: { tele: { state: 'running', currentCount: 5, stackedCount: 5, totalCount: 999 } } } });
  assert.equal(ui.$('#stack-progress').style.width, '0%');
  assert.equal(text('#stack-text'), '5 stacked / 5 taken');
  s.push({ type: 'telescope', state: { connected: true, stacking: { tele: { state: 'idle' } } } });
  assert.equal(ui.$('#stackbar').hidden, true);
  // its end gives the main view back to the tele
  assert.deepEqual(lastSubscription(), ['tele', 'wide']);
  assert.equal(ui.$('#view-main').dataset.src, 'tele');
});

test('a camera stuck in a photo is told once, with the reboot that clears it', async () => {
  const s = stateSocket();
  ui.$('#toast').hidden = true;
  s.push({ type: 'telescope', state: { connected: true, photoStuckSince: { tele: 1 } } });
  await until(() => /tele camera is stuck in a photo.*reboot the telescope/.test(toastText()), 'the stuck toast');
  ui.$('#toast').hidden = true;
  s.push({ type: 'telescope', state: { connected: true, photoStuckSince: { tele: 1 } } });
  await tick();
  assert.equal(toastText(), '', 'not again for the same episode');
  s.push({ type: 'telescope', state: { connected: true } });
});

test('a video frame lands in the view showing its source; a short or unknown one is dropped', () => {
  const v = videoSocket();
  ui.$('#img-a').removeAttribute('src');
  v.frame(1);
  assert.match(ui.$('#img-a').getAttribute('src') ?? '', /^blob:/);
  assert.equal(ui.$('#img-a').style.visibility, 'visible');
  const main = ui.$('#img-main').getAttribute('src');
  v.frame(7);
  v.onmessage?.({ data: new ArrayBuffer(9) });
  v.onmessage?.({ data: 'text' });
  assert.equal(ui.$('#img-main').getAttribute('src'), main);
});

test('a running tool without a start time shows no timer rather than NaN', () => {
  stateSocket().push({ type: 'agent', event: { kind: 'entry', entry: { kind: 'tool', id: 't1', name: 'goto_target', status: 'running', args: { name: 'M 31' } } } });
  const st = ui.$('#e-t1 .tstate.running');
  assert.doesNotMatch(st.textContent ?? '', /NaN/);
  assert.equal(st.textContent, '');
  stateSocket().push({ type: 'agent', event: { kind: 'entry', entry: { kind: 'tool', id: 't2', name: 'goto_target', status: 'running', at: Date.now() - 3000 } } });
  assert.equal(text('#e-t2 .tstate.running'), '3s');
});

test('streamed deltas render the reasoning and the answer as markdown', async () => {
  const s = stateSocket();
  s.push({ type: 'agent', event: { kind: 'delta', id: 'a1', channel: 'thinking', delta: 'Considering ' } });
  s.push({ type: 'agent', event: { kind: 'delta', id: 'a1', channel: 'thinking', delta: 'the sky.' } });
  s.push({ type: 'agent', event: { kind: 'delta', id: 'a1', channel: 'text', delta: 'M 31 is **up**' } });
  await until(() => !!ui.document.querySelector('#e-a1 .content strong'), 'the streamed answer');
  assert.equal(text('#e-a1 .t-body'), 'Considering the sky.');
  assert.equal(ui.$('#e-a1 details.thinking').hidden, false);
  assert.equal(text('#e-a1 .content strong'), 'up');
  assert.ok(ui.$('#e-a1').classList.contains('typing'));
});

test('markdown from the model never makes a script link or renders raw HTML', () => {
  stateSocket().push({ type: 'agent', event: { kind: 'entry', entry: { kind: 'assistant', id: 'a2', at: Date.now(), text: '[click](javascript:alert(1)) [ok](https://example.org/x) ![i](data:text/html,x)\n\n<img src=x onerror="alert(1)"><script>alert(2)</script>' } } });
  const content = ui.$('#e-a2 .content');
  const hrefs = [...content.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  assert.deepEqual(hrefs, ['#', 'https://example.org/x']);
  assert.ok([...content.querySelectorAll('img')].every((i) => i.getAttribute('src') === '#'));
  assert.equal(content.querySelector('script'), null);
  assert.equal(content.querySelector('img[onerror]'), null);
  assert.match(content.textContent ?? '', /<img src=x onerror="alert\(1\)">/);
});

test('the library shows the newest captures first, at most 60', async () => {
  const caps = Array.from({ length: 65 }, (_, i) => ({ path: `agent/c${String(i).padStart(2, '0')}.jpg`, name: `c${i}` }));
  route('GET library', () => ({ root: '/data/library', targets: [{ target: 'M 31', sessions: [{ name: 's1', camera: 'tele', lights: 10 }, { name: 's2', camera: 'tele', lights: 12 }] }] }));
  route('GET captures', () => caps);
  route('GET processing', () => ({ items: [], server: { ok: true, url: 'http://studio', version: '1' }, queue: { running: [], queued: [] } }));
  openTab('library');
  await until(() => ui.$('#captures').children.length === 60, 'the captures strip');
  const shown = [...ui.$('#captures').children].map((c) => (c as HTMLElement).dataset.cap);
  assert.equal(shown[0], 'agent/c64.jpg');
  assert.equal(shown.at(-1), 'agent/c05.jpg');
  assert.match(text('#library'), /Process all 2 tele nights/);
  // one the agent just looked at goes in front, and the strip stays at 60
  stateSocket().push({ type: 'capture', path: 'agent/new #1.jpg', label: 'new' });
  assert.equal((ui.$('#captures').firstElementChild as HTMLElement).dataset.cap, 'agent/new #1.jpg');
  assert.equal(ui.$('#captures').firstElementChild!.getAttribute('src'), 'captures/agent/new%20%231.jpg');
  assert.equal(ui.$('#captures').children.length, 60);
});

test('a capture opens in the lightbox and Escape closes it', () => {
  click('#captures img');
  assert.equal(ui.$('#lightbox').hidden, false);
  assert.equal(text('#lightbox .lb-caption'), 'agent/new #1.jpg');
  ui.document.dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(ui.$('#lightbox').hidden, true);
});

test('processing a library session posts it and cancelling a transfer posts its id', async () => {
  route('POST processing', () => ({ id: 'p1' }));
  route('POST jobs/j1/cancel', () => ({ ok: true }));
  calls.length = 0;
  click('#library [data-process="s1"]');
  click('#jobs [data-cancel="j1"]');
  await until(() => calls.some((c) => c.method === 'POST' && c.path === 'processing') && calls.some((c) => c.path === 'jobs/j1/cancel'), 'the posts');
  assert.deepEqual(calls.find((c) => c.method === 'POST' && c.path === 'processing')!.body, { session: 's1' });
});

test('the album disables Next on a short page and keeps it on a full one', async () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ filePath: `/DWARF3/Astronomy/x${i}.jpg`, mediaType: 1 }));
  let n = 3;
  route('GET album', () => ({ counts: [{ mediaType: 1, count: 23 }], items: items(n), pageSize: 20 }));
  openTab('album');
  await until(() => ui.document.querySelectorAll('#album .tile').length === 3, 'the album');
  assert.equal((ui.$('#album-next') as HTMLButtonElement).disabled, true);
  assert.equal((ui.$('#album-prev') as HTMLButtonElement).disabled, true);
  assert.equal(text('#album-counts'), 'photos: 23');
  n = 20;
  ui.$('#sel-album').dispatchEvent(new ui.window.Event('change'));
  await until(() => ui.document.querySelectorAll('#album .tile').length === 20, 'a full page');
  assert.equal((ui.$('#album-next') as HTMLButtonElement).disabled, false);
});

test('deleting an album tile confirms and posts the album delete; refusing posts nothing', async () => {
  const items = [
    { filePath: '/DWARF3/Normal_Photos/DWARF_TELE_2026-10-11.jpg', mediaType: 1 },
    { filePath: '/DWARF3/Astronomy/DWARF_RAW_TELE_M 31_EXP_15_GAIN_60_2026-10-12-22-00-00-000/stacked.jpg', mediaType: 4, astroTargetName: 'M 31', astroImageDetails: { srcDir: '/Astronomy/DWARF_RAW_TELE_M 31_EXP_15_GAIN_60_2026-10-12-22-00-00-000/' } },
  ];
  route('GET album', () => ({ counts: [], items, pageSize: 20 }));
  openTab('album');
  await until(() => ui.document.querySelectorAll('#album .tile').length === 2, 'the album');
  const photoDel = ui.document.querySelector('#album .tile [data-del]') as HTMLElement;
  assert.equal(photoDel.dataset.astro, '0', 'the photo tile is not flagged astro');
  calls.length = 0;
  answerConfirm(false);
  photoDel.click();
  await tick();
  assert.equal(calls.filter((c) => c.path === 'album/delete').length, 0, 'refusing the confirm deletes nothing');
  answerConfirm(true);
  route('POST album/delete', () => ({ outcomes: [{ filePath: items[0].filePath, deleted: true }] }));
  photoDel.click();
  await until(() => calls.some((c) => c.path === 'album/delete'), 'the delete post');
  assert.deepEqual(calls.find((c) => c.path === 'album/delete')!.body, { paths: [items[0].filePath] });
  // an astro tile says the whole session goes
  await until(() => !!ui.document.querySelector('#album [data-astro="1"]'), 'the reloaded album');
});

test('the sessions card deletes transferred sessions from the card and keeps the library', async () => {
  const F = 'DWARF_RAW_TELE_M 31_EXP_15_GAIN_60_2026-10-12-22-00-00-000';
  const sessions = [
    { folder: F, target: 'M 31', camera: 'tele', exposureS: 15, gain: 60, fitsCount: 40, sizeMB: 640, transferred: true },
    { folder: 'DWARF_RAW_WIDE_Moon_EXP_1_GAIN_1_2026-10-12-20-00-00-000', target: 'Moon', camera: 'wide', exposureS: 1, gain: 1, fitsCount: 3, sizeMB: 12, transferred: false },
  ];
  route('GET sessions', () => ({ sessions }));
  route('POST sessions/delete', () => ({ outcomes: [{ folder: F, deleted: true }] }));
  openTab('library');
  calls.length = 0;
  click('#btn-sessions');
  await until(() => ui.document.querySelectorAll('#sessions .sess').length === 2, 'the session list');
  const bulk = ui.$('#btn-sessions-del') as HTMLButtonElement;
  assert.equal(bulk.disabled, false, 'one transferred session makes the bulk delete available');
  assert.deepEqual(JSON.parse(bulk.dataset.folders ?? '[]'), [F], 'only transferred sessions are offered for bulk delete');
  answerConfirm(true);
  click('#btn-sessions-del');
  await until(() => calls.some((c) => c.path === 'sessions/delete'), 'the bulk delete post');
  assert.deepEqual(calls.find((c) => c.path === 'sessions/delete')!.body, { folders: [F], force: false });
  // a single transferred session deletes without force
  await until(() => !!ui.document.querySelector('#sessions [data-transferred="1"]'), 'the reloaded session list');
  answerConfirm(true);
  (ui.document.querySelector('#sessions [data-transferred="1"]') as HTMLElement).click();
  await until(() => calls.filter((c) => c.path === 'sessions/delete').length >= 2, 'the single delete post');
  assert.deepEqual(calls.filter((c) => c.path === 'sessions/delete').at(-1)!.body, { folders: [F], force: false });
  // a not-transferred session is deleted with force (its confirm warns it is not in the library)
  await until(() => !!ui.document.querySelector('#sessions [data-transferred="0"]'), 'the reloaded session list');
  answerConfirm(true);
  (ui.document.querySelector('#sessions [data-transferred="0"]') as HTMLElement).click();
  await until(() => calls.filter((c) => c.path === 'sessions/delete').length >= 3, 'the forced delete post');
  assert.deepEqual(calls.filter((c) => c.path === 'sessions/delete').at(-1)!.body, { folders: [sessions[1].folder], force: true });
});

test('the database fills its filters once however often it is opened', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  route('GET catalog/meta', async () => {
    await gate;
    return { total: 2, types: [{ type: 'galaxy', count: 2 }], catalogs: [{ id: 'messier', title: 'Messier', count: 2 }], constellations: [{ abbr: 'And', name: 'Andromeda', count: 2 }], sources: [] };
  });
  route('GET catalog/search', () => ({ items: [], total: 0 }));
  calls.length = 0;
  openTab('database');
  openTab('album');
  openTab('database');
  release();
  await until(() => /0 objects/.test(text('#db-count')), 'the search');
  assert.equal(calls.filter((c) => c.path === 'catalog/meta').length, 1);
  const andromeda = [...ui.document.querySelectorAll('option')].filter((o) => o.value === 'And');
  assert.equal(andromeda.length, 1);
});

test('the planner and the database can filter by a minimum percent of the tele frame width', async () => {
  route('GET plan', () => ({ window: { start: '20:00', end: '04:00', hours: 8 }, moon: { illuminationPercent: 10, phase: 'waxing crescent' }, minAltitude: 20, weather: 'clear', targets: [] }));
  calls.length = 0;
  openTab('tonight');
  await until(() => calls.some((c) => c.path.startsWith('plan')), 'the plan');
  const sel = ui.$('#sel-plan-fov') as HTMLSelectElement;
  sel.value = '25';
  sel.dispatchEvent(new ui.window.Event('change'));
  await until(() => /fills ≥25% of the tele frame/.test(text('#plan')), 'the plan with the frame filter');
  assert.ok(calls.some((c) => c.path.startsWith('plan?') && c.path.includes('minFovPercent=25')), 'the plan request carries the filter');

  let searchPath = '';
  route('GET catalog/search', (path) => {
    searchPath = path;
    return { items: [], total: 0 };
  });
  openTab('database');
  await until(() => !!searchPath, 'the database search');
  const input = ui.$('#db-minfov') as HTMLInputElement;
  input.value = '40';
  input.dispatchEvent(new ui.window.Event('input', { bubbles: true }));
  await until(() => searchPath.includes('minFovPercent=40'), 'the search with the frame filter');
});

test('the database catalog filter takes several catalogs, and "all catalogs" clears them', async () => {
  let searchPath = '';
  route('GET catalog/search', (path) => {
    searchPath = path;
    return { items: [], total: 0 };
  });
  openTab('database');
  await until(() => !!searchPath, 'the database search');
  const ms = ui.$('#db-catalog') as HTMLElement & { setOptions(o: string[][]): void; value: string };
  ms.setOptions([['messier', 'Messier', '110'], ['caldwell', 'Caldwell', '109'], ['sh2', 'Sharpless', '313']]);
  const box = (k: string) => ms.querySelector(k === '' ? 'input[data-all]' : `input[value="${k}"]`) as HTMLInputElement;
  const click = (k: string) => box(k).click();
  assert.equal(ms.querySelector('summary')!.textContent, 'all catalogs');
  click('messier');
  click('sh2');
  await until(() => decodeURIComponent(searchPath).includes('catalogs=messier,sh2'), 'the search with both catalogs');
  assert.equal(ms.querySelector('summary')!.textContent, 'Messier, Sharpless');
  assert.equal(box('').checked, false);
  click('caldwell');
  assert.equal(ms.querySelector('summary')!.textContent, '3 catalogs');
  click('');
  await until(() => !searchPath.includes('catalogs='), 'the search over every catalog');
  assert.equal(ms.value, '');
  assert.ok(box('').checked && !box('messier').checked);
});

test('the obstruction map card: empty, a map with its plot, clear reloads the plan, map starts a survey', async () => {
  route('GET plan', () => ({ window: { start: '20:00', end: '04:00', hours: 8 }, moon: { illuminationPercent: 10, phase: 'waxing crescent' }, minAltitude: 20, weather: 'clear', targets: [] }));
  let mask: unknown = null;
  route('GET horizon', () => ({ mask, survey: null }));
  calls.length = 0;
  openTab('tonight');
  await until(() => /No obstruction map/.test(text('#horizon')), 'the empty card');
  assert.equal(ui.document.querySelector('#hz-clear'), null);

  const profile = Array.from({ length: 360 }, (_, k) => (k < 20 ? null : k < 90 ? 25 : 8));
  mask = { id: 'm1', profile, capped: [40], summary: 'surveyed: highest 25° to the NE', notObserved: ['0–20°'], panoramaUrl: '/captures/horizon/m1.jpg' };
  openTab('view');
  openTab('tonight');
  await until(() => !!ui.document.querySelector('#horizon .hz-plot'), 'the profile plot');
  assert.match(text('#horizon'), /highest 25°.*not observed: 0–20°/);
  assert.ok(ui.document.querySelector('#horizon .hz-unknown') && ui.document.querySelector('#horizon .hz-capped'));
  assert.ok(ui.document.querySelector('#hz-pano'));

  route('DELETE horizon', () => {
    mask = null;
    return { ok: true };
  });
  answerConfirm(true);
  calls.length = 0;
  click('#hz-clear');
  await until(() => /No obstruction map/.test(text('#horizon')), 'the cleared card');
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === 'horizon'));
  await until(() => calls.some((c) => c.path.startsWith('plan')), 'the plan reloaded without the map');

  route('POST horizon/survey', () => ({ ok: true }));
  answerConfirm(false);
  click('#hz-run');
  await tick();
  assert.ok(!calls.some((c) => c.path === 'horizon/survey'), 'declining the confirm sends nothing');
  answerConfirm(true);
  click('#hz-run');
  await until(() => calls.some((c) => c.method === 'POST' && c.path === 'horizon/survey'), 'the survey request');
});

test('a held nudge arrow is one press: it nudges at once, and its release stops that press at once and again after the nudge on the wire', async () => {
  openTab('view');
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  route('POST control', async (_p, { body }) => {
    if ((body as { action: string }).action === 'nudge') await held;
    return { ok: true };
  });
  calls.length = 0;
  const arrow = ui.$('[data-nudge]');
  pointer(arrow, 'pointerdown', 7);
  await tick();
  const nudges = calls.filter((c) => (c.body as { action?: string })?.action === 'nudge');
  assert.equal(nudges.length, 1);
  const body = nudges[0].body as { press: string };
  assert.match(body.press, /^\w+-\d+$/);
  assert.deepEqual(body, { action: 'nudge', angle: Number(arrow.dataset.nudge), speed: 0.4, ms: 1500, press: body.press });
  // another pointer's release is not this press ending
  pointer(arrow, 'pointerup', 8);
  await tick();
  assert.equal(calls.filter((c) => (c.body as { action?: string })?.action === 'stop').length, 0);
  pointer(arrow, 'pointerup', 7);
  await tick();
  // the stop names the press and does not wait for the nudge still on the wire (the server ignores a late renewal of a stopped press)
  const stops = () => calls.filter((c) => (c.body as { action?: string })?.action === 'stop');
  assert.equal(stops().length, 1);
  assert.deepEqual(stops()[0].body, { action: 'stop', press: body.press });
  answer();
  await until(() => stops().length === 2, 'the second stop');
  const order = calls.map((c) => (c.body as { action?: string })?.action);
  assert.ok(order.lastIndexOf('nudge') < order.lastIndexOf('stop'));
});

test('attachments: at most 8, images only, and one can be removed', async () => {
  openTab('chat');
  const w = ui.window;
  const input = ui.$('#file') as HTMLInputElement;
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const pick = (files: File[]) => {
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new w.Event('change'));
  };
  pick([new w.File(['hello'], 'notes.txt', { type: 'text/plain' })]);
  await until(() => /notes\.txt: only JPEG, PNG, WebP and GIF/.test(toastText()), 'the type refusal');
  assert.equal(ui.$('#attach-list').children.length, 0);
  pick(Array.from({ length: 9 }, (_, i) => new w.File([png], `p${i}.png`, { type: 'image/png' })));
  await until(() => ui.$('#attach-list').children.length === 8, 'eight attachments');
  await until(() => /at most 8 images per message/.test(toastText()), 'the count refusal');
  (ui.$('#attach-list img[data-i="0"]') as HTMLElement).click();
  assert.equal(ui.$('#attach-list').children.length, 7);
});

test('sending a prompt posts the text and the attachments once, then clears the composer', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  route('POST agent/prompt', async () => {
    await gate;
    return { ok: true };
  });
  calls.length = 0;
  const prompt = ui.$('#prompt') as HTMLTextAreaElement;
  prompt.value = '  What is up tonight?  ';
  const enter = () => prompt.dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  enter();
  enter();
  await tick();
  release();
  await until(() => prompt.value === '', 'the composer to clear');
  const sent = calls.filter((c) => c.path === 'agent/prompt');
  assert.equal(sent.length, 1);
  const body = sent[0].body as { text: string; images: unknown[]; mode: string };
  assert.equal(body.text, 'What is up tonight?');
  assert.equal(body.mode, 'steer');
  assert.equal(body.images.length, 7);
  assert.equal(ui.$('#attach-list').children.length, 0);
});

test('a refused control action toasts the server error', async () => {
  route('POST control', () => {
    throw new Error('the telescope is busy calibrating');
  });
  openTab('view');
  const b = ui.document.querySelector('[data-act]') as HTMLButtonElement;
  b.click();
  await until(() => /the telescope is busy calibrating/.test(toastText()), 'the error toast');
  assert.ok(ui.$('#toast').classList.contains('err'));
  await until(() => !b.disabled, 'the button to come back');
});

test('the state socket reconnects after it drops and says the UI is disconnected', async () => {
  const first = stateSocket();
  first.close();
  assert.equal(text('#chip-conn span'), 'UI disconnected');
  await until(() => stateSocket() !== first, 'a new socket');
  assert.equal(stateSocket().url, 'ws://localhost:8080/ws');
});

test('the Rain Guard: an alarm from the server shows on every screen and is silenced through the API', async () => {
  const settings = { lookaheadMin: 60, thresholdMm: 0.01, probabilityPct: 60, gustKmh: 45, ringKm: 20, minTempC: -20 };
  const armed = (over: object) => ({ armed: true, armedAt: new Date().toISOString(), state: 'clear', sounding: false, alarm: null, assessment: { level: 'clear', hazards: [], slots: [], siteMm: 0, maxProbability: 0, maxGustKmh: 10, grid: { lat: 39.99, lon: -105.0 } }, lastCheck: new Date().toISOString(), lastAttempt: null, lastError: null, nextCheck: null, site: { lat: 40.0, lon: -105.0 }, settings, pollSec: 180, faultAfterMin: 12, ...over });
  stateSocket().push({ type: 'guard', guard: armed({}) });
  assert.equal(ui.$('#chip-guard').hidden, false);
  assert.equal(text('#chip-guard'), '☔ armed');

  const alarm = { since: new Date().toISOString(), kinds: ['rain'], message: 'precipitation forecast at the telescope from 22:30', acknowledgedAt: null };
  stateSocket().push({ type: 'guard', guard: armed({ state: 'alarm', sounding: true, alarm }) });
  assert.equal(text('#chip-guard'), '☔ ALARM');
  assert.match(text('#guard-text'), /from 22:30/);
  assert.equal(ui.$('#btn-guard-ack').hidden, false);

  route('POST guard/ack', () => armed({ state: 'alarm', sounding: false, alarm: { ...alarm, acknowledgedAt: new Date().toISOString() } }));
  route('GET weather/safety', () => ({ verdict: 'Bring the telescope in by 23:00: rain likely (70%) from then.', risk: 'danger', report: [{ subject: 'Precipitation', risk: 'danger', text: 'Expected 23:00–01:00.' }], hours: [], night: { from: 'Oct 27, 18:45', to: 'Oct 28, 07:36' }, limits: { gustKmh: 45, probabilityPct: 60, minTempC: -20 } }));
  calls.length = 0;
  click('#chip-guard');
  await until(() => /Bring the telescope in by 23:00/.test(text('#safety')), 'the night safety report');
  click('#btn-guard-ack');
  await until(() => calls.some((c) => c.method === 'POST' && c.path === 'guard/ack'), 'the acknowledgement');
  await until(() => ui.$('#btn-guard-ack').hidden, 'the silence button to go');
  assert.match(text('#guard-text'), /silenced at/);
});

test('the Switches group reads the switches when opened and sets one with On/Off', async () => {
  openTab('view');
  let heater: boolean | null = null;
  const list = () => [
    { id: 'lens_defog', label: 'Dew heater', hint: 'Heats the lens', on: heater },
    { id: 'ring_light', label: 'Ring light', hint: 'The ring', on: true },
  ];
  route('POST control', (_p, { body }) => {
    const b = body as { action: string; id?: string; on?: boolean };
    if (b.action === 'switches') return { switches: list() };
    if (b.action === 'switch') {
      heater = !!b.on;
      return { result: `Dew heater ${b.on ? 'on' : 'off'}`, switches: list() };
    }
    return { ok: true };
  });
  stateSocket().push({ type: 'telescope', state: { connected: true } });
  const g = ui.$('#grp-switches') as HTMLDetailsElement;
  g.open = true;
  g.dispatchEvent(new ui.window.Event('toggle'));
  await until(() => !!ui.document.querySelector('[data-sw="lens_defog"]'), 'the switch rows');
  const pressed = (id: string, v: '1' | '0') => ui.$(`[data-sw="${id}"] [data-on="${v}"]`).getAttribute('aria-pressed');
  // not reported yet: neither pressed; reported: the one it is
  assert.equal(pressed('lens_defog', '1'), 'false');
  assert.equal(pressed('lens_defog', '0'), 'false');
  assert.equal(pressed('ring_light', '1'), 'true');
  calls.length = 0;
  click('[data-sw="lens_defog"] [data-on="1"]');
  await until(() => pressed('lens_defog', '1') === 'true', 'the heater shown on');
  assert.deepEqual(calls.find((c) => (c.body as { action?: string })?.action === 'switch')?.body, { action: 'switch', id: 'lens_defog', on: true });
  assert.match(toastText(), /Dew heater on/);
});

test('the calendar ranks targets, shows their progress, and opens a sheet with their actions', async () => {
  const nights = Array.from({ length: 60 }, (_, i) => ({ date: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`, hours: 10, moonPercent: i * 2 }));
  const hrs = Array.from({ length: 60 }, () => 8);
  const target = (key: string, group: string, deadline: number, extra = {}) => ({ key, name: key, displayName: key, gotoName: key, catalogId: key, raHours: 1, decDeg: 40, typeName: 'galaxy', constellation: 'And', mag: 4, majorArcmin: 60, aliases: [], inProgram: false, enabled: true, priority: null, goalMin: 600, goalSource: 'general', collectedMin: 300, collectedNights: 2, altitudeNow: 50, up: hrs, clear: hrs, optimal: { current: [0, deadline], next: null, runs: [[0, deadline]] }, collectable: { current: [0, 100], next: null }, group, deadline, needH: 5, expectedOptimalH: 12, expectedTotalH: 30, verdict: 'on-track', ...extra });
  route('GET catalog/meta', () => ({ groups: [{ key: 'galaxy', count: 5 }], lists: [], sources: [], constellations: [], total: 5 }));
  route('GET catalog/object', () => ({ tonight: null }));
  route('GET calendar', () => ({ generatedAt: 0, minAltitude: 25, minBlockMin: 45, efficiency: 0.75, generalGoalMin: 600, catalogTotal: 2, limit: 60, nights, targets: [target('Late Peak', 'peak', 80), target('Soon Gone', 'closing', 12, { inProgram: true, priority: 4, goalSource: 'program' })] }));
  route('POST control', () => ({ result: 'ok' }));
  openTab('calendar');
  await until(() => !!ui.document.querySelector('#cal-list .cal-card'), 'the calendar cards');
  const names = [...ui.document.querySelectorAll('#cal-list .cal-name')].map((e) => e.textContent ?? '');
  assert.match(names[0], /^Soon Gone/, 'the closing group comes first');
  assert.match(text('#cal-list'), /5 \/ 10 h/);
  assert.match(text('#cal-list'), /Needs 5 h/);
  click('#cal-list [data-cal-open="Soon Gone"]');
  await until(() => !ui.$('#cal-sheet').hidden, 'the detail sheet');
  assert.match(text('#cal-sheet'), /program goal/);
  assert.ok(ui.$('#cal-sheet [data-sky]') && ui.$('#cal-sheet [data-research]') && ui.$('#cal-sheet [data-prog-add]'), 'Stellarium, Research and Add to program are offered');
  assert.equal(ui.$('#cal-sheet button[type=submit]').textContent, 'Update program');
  answerConfirm(true);
  click('#cal-sheet [data-cal-goto]');
  await until(() => calls.some((c) => c.method === 'POST' && c.path.includes('control') && (c.body as { action?: string })?.action === 'goto'), 'the GoTo');
  click('#cal-sheet [data-cal-close]');
  assert.equal(ui.$('#cal-sheet').hidden, true);
});

test('the Research tab lists the packages, searches them and opens one with its images', async () => {
  const pkg = { name: 'M-33', title: 'M 33 — The Triangulum Galaxy (NGC 598)', hook: '', aliases: ['M 33', 'NGC 598'], date: '2026-11-09', image: 'captures/agent/m33.jpg', updatedAt: 1 };
  route('GET research', (p) => (p.includes('q=heart') ? [] : [pkg]));
  route('GET research/M-33', () => ({ ...pkg, content: '# M 33\n\n![M 33: DSS2](captures/agent/m33.jpg)\n\n<script>alert(1)</script>' }));
  openTab('research');
  await until(() => !!ui.document.querySelector('#rs-list [data-research-doc="M-33"]'), 'the list');
  assert.match(text('#rs-count'), /1 package/);
  (ui.$('#rs-q') as HTMLInputElement).value = 'heart';
  ui.$('#rs-q').dispatchEvent(new ui.window.Event('input', { bubbles: true }));
  await until(() => /0 matches for “heart”/.test(text('#rs-count')), 'the search');
  assert.ok(calls.some((c) => c.path === 'research?q=heart'));
  (ui.$('#rs-q') as HTMLInputElement).value = '';
  ui.$('#rs-q').dispatchEvent(new ui.window.Event('input', { bubbles: true }));
  await until(() => !!ui.document.querySelector('#rs-list [data-research-doc="M-33"]'), 'the full list again');
  click('#rs-list [data-research-doc="M-33"]');
  await until(() => !!ui.document.querySelector('#rs-doc .rs-body img'), 'the package');
  assert.equal(ui.$('#rs-doc .rs-body img').getAttribute('src'), 'captures/agent/m33.jpg');
  assert.equal(ui.document.querySelector('#rs-doc script'), null, 'raw HTML in a package is shown as text');
  assert.ok(ui.$('.research-layout').classList.contains('reading'));
  click('#rs-close');
  assert.ok(!ui.$('.research-layout').classList.contains('reading'));
});

// ---- the agent's tools in the UI (tools.js and the screens built on it)

const SEESTAR_TOOLS = [
  { name: 'move_motors', schema: { type: 'object', properties: { azimuth_deg: { type: 'number' }, altitude_deg: { type: 'number' }, relative: { type: 'boolean' } } } },
  { name: 'focus_position', schema: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'infinity', 'goto'] }, position: { type: 'integer' } }, required: ['action'] } },
  { name: 'dark_frames', schema: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'status', 'ensure_auto'] } } } },
  { name: 'sentry_mode', schema: { type: 'object', properties: { action: { type: 'string', enum: ['start', 'stop'] } } } },
  { name: 'set_camera_setting', schema: { type: 'object', properties: { camera: { type: 'string', enum: ['tele', 'wide'] }, setting: { type: 'string' }, value: {} } } },
  { name: 'get_camera_settings', schema: { type: 'object', properties: { camera: { type: 'string', enum: ['tele', 'wide'] } } } },
  { name: 'start_stacking', schema: { type: 'object', properties: { restart: { type: 'boolean' } } } },
];
const toolBody = (name: string) => calls.filter((c) => c.method === 'POST' && c.path === `tools/${name}`).map((c) => c.body);
const hiddenField = (form: string, name: string) => !!ui.$(`form[data-tool="${form}"] [name="${name}"]`).closest('[hidden]');

test("the tool forms follow the driver's schemas: its fields, its actions, its options and what it lacks", async () => {
  openTab('view');
  route('GET tools', () => ({ tools: SEESTAR_TOOLS }));
  stateSocket().push({ type: 'config', config: { driver: 'seestar', driverLabel: 'ZWO Seestar', capabilities: { trackObject: false, sentry: false } } });
  await until(() => hiddenField('move_motors', 'rotation_deg'), 'the Dwarf-only fields hidden');
  // the Seestar moves by azimuth/altitude, not the Dwarf's rotation/pitch
  assert.equal(hiddenField('move_motors', 'azimuth_deg'), false);
  assert.equal(hiddenField('move_motors', 'pitch_deg'), true);
  // an action its tool does not take, and a select's options its enum lacks
  assert.ok(ui.$('form[data-tool="focus_position"] button[value="save_infinity"]').hidden);
  assert.equal(ui.$('form[data-tool="focus_position"] button[value="infinity"]').hidden, false);
  const darks = [...(ui.$('form[data-tool="dark_frames"] select[name="action"]') as HTMLSelectElement).options].map((o) => o.value);
  assert.deepEqual(darks, ['list', 'status', 'ensure_auto']);
  // a tool this driver has not registered: the form is gone; one it has but cannot carry out (capabilities): hidden too
  assert.ok(ui.$('form[data-tool="goto_target"]').hidden);
  assert.ok(ui.$('form[data-tool="sentry_mode"]').hidden);
  assert.ok(ui.$('#btn-track-pick').closest('[hidden]'));
  // the Dwarf's stacking fields are not offered to the Seestar
  assert.ok(ui.$('#stack-form [name="frames"]').closest('[hidden]'));
  assert.equal(!!ui.$('#stack-form [name="restart"]').closest('[hidden]'), false);
});

test('a tool form posts its fields typed by the schema, and the answer opens in the results drawer', async () => {
  route('POST tools/move_motors', () => ({ tool: 'move_motors', text: '{}', json: { verdict: 'slew complete', pointing: { azDeg: 92.5, altDeg: 40 } }, images: ['captures/agent/2026_move.jpg'] }));
  calls.length = 0;
  const form = ui.$('form[data-tool="move_motors"]');
  (ui.$('form[data-tool="move_motors"] [name="azimuth_deg"]') as HTMLInputElement).value = '92.5';
  (ui.$('form[data-tool="move_motors"] [name="relative"]') as HTMLInputElement).checked = true;
  form.querySelector('button')!.click();
  await until(() => !ui.$('#tool-drawer').hidden, 'the drawer open');
  // empty fields are left out; the number is a number; the checkbox is true
  assert.deepEqual(toolBody('move_motors')[0], { azimuth_deg: 92.5, relative: true });
  assert.match(text('#td-list .td-lead'), /verdict\s+slew complete/);
  assert.match(text('#td-list .kv'), /az Deg\s*92\.5/);
  assert.equal(ui.$('#td-list .td-imgs img').getAttribute('src'), 'captures/agent/2026_move.jpg');
  click('#td-close');
  assert.ok(ui.$('#tool-drawer').hidden);
  // closed with results kept: the chip reopens it
  assert.equal(ui.$('#chip-results').hidden, false);
});

test('a refused tool shows its error in the drawer and a toast', async () => {
  route('POST tools/focus_position', () => {
    throw new Error('the focuser is busy');
  });
  ui.$('form[data-tool="focus_position"] button[value="infinity"]').click();
  await until(() => /the focuser is busy/.test(text('#td-list')), 'the error in the drawer');
  assert.deepEqual(toolBody('focus_position').at(-1), { action: 'infinity' });
  assert.match(toastText(), /the focuser is busy/);
  assert.equal(ui.$('#tool-drawer').hidden, false);
});

test("the camera's settings list: a row per setting with the control that fits it, applied when changed", async () => {
  route('POST tools/get_camera_settings', () => ({
    text: '{}',
    json: { camera: 'tele', exposure: { stackSubS: 10, liveS: 0.5 }, gain: 80, filterWheel: { position: 1, name: 'IRCUT', slots: ['Dark', 'IRCUT', 'LP'] }, settings: { auto_af: true, stack_dither: { pix: 50, interval: 5, enable: true }, exp_ms: {} } },
  }));
  route('POST tools/set_camera_setting', () => ({ text: 'ok', json: { result: 'ok' } }));
  calls.length = 0;
  click('#btn-cam-settings');
  await until(() => ui.document.querySelectorAll('#cam-settings .cs-row').length > 0, 'the settings rows');
  const labels = [...ui.document.querySelectorAll('#cam-settings .cs-label')].map((e) => e.textContent?.trim());
  assert.deepEqual(labels, ['Stack sub length', 'Live exposure', 'Gain', 'Filter', 'auto af', 'stack dither']);
  // a number set as a number, under the Seestar's own name for it
  const gain = ui.document.querySelectorAll<HTMLInputElement>('#cam-settings [data-cs]')[2]!;
  gain.value = '120';
  gain.dispatchEvent(new ui.window.Event('change', { bubbles: true }));
  await until(() => toolBody('set_camera_setting').length === 1, 'the gain set');
  assert.deepEqual(toolBody('set_camera_setting')[0], { camera: 'tele', setting: 'gain', value: 120 });
  // a switch: its Off pressed
  click('#cam-settings .sw-seg button[data-v="false"]');
  await until(() => toolBody('set_camera_setting').length === 2, 'the switch set');
  assert.deepEqual(toolBody('set_camera_setting')[1], { camera: 'tele', setting: 'auto_af', value: false });
});

test('stacking on the Seestar sets the sub length and gain the way the agent does, then starts', async () => {
  route('POST tools/start_stacking', () => ({ text: 'stacking', json: { stacking: true } }));
  calls.length = 0;
  const f = ui.$('#stack-form') as HTMLFormElement;
  (f.elements.namedItem('exposure') as HTMLInputElement).value = '20';
  (f.elements.namedItem('gain') as HTMLInputElement).value = '80';
  (f.elements.namedItem('restart') as HTMLInputElement).checked = true;
  click('#btn-stack-go');
  await until(() => toolBody('start_stacking').length === 1, 'the stack started');
  assert.deepEqual(
    calls.filter((c) => c.path.startsWith('tools/') && c.path !== 'tools/get_camera_settings').map((c) => [c.path, c.body]),
    [
      ['tools/set_camera_setting', { camera: 'tele', setting: 'exposure', value: '20' }],
      ['tools/set_camera_setting', { camera: 'tele', setting: 'gain', value: 80 }],
      ['tools/start_stacking', { restart: true }],
    ],
  );
});

test('one camera at a time (the Seestar): a stack that starts picks Stack, its end Tele, and a paused stream stays paused', () => {
  openTab('view');
  const s = stateSocket();
  s.push({ type: 'config', config: { driver: 'seestar', driverLabel: 'ZWO Seestar', capabilities: { singleView: true } } });
  const pressed = () => [...ui.document.querySelectorAll<HTMLElement>('[data-swap]')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.swap);
  const shown = () => ui.$('#view-main').dataset.src;
  const stackBtn = ui.$('[data-swap="stack"]');
  const camera = { selected: 'tele', exposing: 'tele', streamPaused: true };
  const stacking = (state: string) => s.push({ type: 'telescope', state: { connected: true, camera, stacking: { tele: { state }, wide: { state: 'idle' } } } });
  calls.length = 0;
  stacking('idle');
  assert.deepEqual(pressed(), ['tele']);
  assert.equal(stackBtn.hidden, true, 'no Stack to pick without a stack');
  stacking('running');
  assert.deepEqual(pressed(), ['stack'], 'a stack that starts is picked');
  // the live stack is the tele's own feed (the Seestar pushes the stack on it), never the get_stacked_img feed
  assert.equal(shown(), 'tele');
  assert.equal(ui.$('#view-main .view-name').textContent, 'Tele · live stack');
  assert.equal(stackBtn.hidden, false);
  assert.deepEqual(lastSubscription(), ['tele']);
  // Tele while stacking: the same feed, picked as Tele; Stack: the live stack again
  click('[data-swap="tele"]');
  assert.deepEqual(pressed(), ['tele']);
  assert.equal(shown(), 'tele');
  assert.equal(ui.$('#view-main .view-name').textContent, 'Tele');
  click('[data-swap="stack"]');
  assert.deepEqual(pressed(), ['stack']);
  assert.deepEqual(lastSubscription(), ['tele']);
  stacking('idle');
  assert.deepEqual(pressed(), ['tele'], 'its end goes back to Tele');
  assert.equal(shown(), 'tele');
  assert.equal(stackBtn.hidden, true);
  // the paused stream was never resumed by the switching
  assert.deepEqual(calls.filter((c) => c.path === 'seestar/stream'), []);
});
