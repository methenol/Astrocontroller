import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootUi, calls, route, stateSocket, tick, type Ui } from './ui-harness.js';

let ui: Ui;
const now = Date.now();
const text = (s: string) => ui.$(s).textContent ?? '';
const fetched = () => calls.filter((c) => c.path.startsWith('measurements')).length;

before(async () => {
  route('GET measurements', () => ({
    hours: 12, from: now - 12 * 3600e3, to: now, stepMs: 120_000,
    rows: [{ t: now - 120_000, battery: 71, cloudPct: 10, seeingIdx: 4, transparencyIdx: 2, dewSpreadC: 1.5 }, { t: now, battery: 70, cloudPct: 10, seeingIdx: 4, transparencyIdx: 2, dewSpreadC: 1.5 }],
    readings: [{ at: now - 60_000, source: 'check', by: 'autopilot', target: '<i>M 42</i>', filter: 'LP', subS: 60, stars: 812, fwhmArcsec: 7.4, meter: 'fit', effectivePct: 88, verdict: 'KEEP' }],
    plan: { phase: 'night', block: { kind: 'target', name: 'M 42', start: now - 3600e3, end: now + 3600e3 }, next: { kind: 'target', name: 'NGC 5746', start: now + 3600e3, end: now + 7200e3 } },
    session: null,
  }));
  ui = await bootUi({ wide: true });
  stateSocket().open();
  stateSocket().push({ type: 'hello', config: { observer: { lat: 31, lon: -99, timezone: 'America/Chicago' } }, telescope: { connected: true, battery: 70, stacking: { tele: { state: 'running', target: 'M 42', currentCount: 50, stackedCount: 45, totalCount: 100 } } }, agent: {}, duty: { status: 'off', wakes: 0 }, history: [], jobs: [], processing: [], logs: [] });
  await tick();
});

test('the tab is called Measurements, asks for nothing while closed, and keeps the buttons at the bottom', async () => {
  const tab = [...ui.document.querySelectorAll('#ctl-picker button')].find((b) => b.textContent === 'Measurements') as HTMLElement;
  assert.ok(tab);
  assert.equal(fetched(), 0);
  tab.click();
  await tick(20);
  assert.ok(fetched() >= 1);
  const form = ui.$('#grp-measure [data-tool="sky_check"]');
  assert.ok(ui.$('#ms-charts').compareDocumentPosition(form) & ui.window.Node.DOCUMENT_POSITION_FOLLOWING);
});

test('the status says what the scope does and how far it is', () => {
  assert.match(text('#ms-status'), /Stacking M 42.*50 of 100 frames/s);
  assert.equal(ui.$('#ms-status [role="progressbar"]').getAttribute('aria-valuenow'), '50');
  assert.match(text('#ms-status'), /Next: NGC 5746/);
});

test('gauges and charts show what there is, and name what there is not', () => {
  assert.match(text('#ms-gauges'), /70%Battery/);
  assert.match(text('#ms-gauges'), /1–1\.25″Seeing/);
  assert.match(text('#ms-gauges'), /dew likely/);
  assert.match(text('#ms-charts'), /Star width \(FWHM\)7\.4″/);
  assert.match(text('#ms-charts'), /Nothing in this range for:.*link latency/);
});

test('a target name is text in the table, never markup', async () => {
  const box = ui.$('#ms-table-box') as HTMLDetailsElement;
  box.open = true;
  // drawn on the toggle event: later than a fixed wait on a loaded machine
  for (let i = 0; i < 100 && !text('#ms-table'); i++) await tick(20);
  assert.match(text('#ms-table'), /<i>M 42<\/i>/);
  assert.equal(ui.document.querySelector('#ms-table td i'), null);
});

test('released, the scope’s gauges go blank instead of keeping their last values', async () => {
  stateSocket().push({ type: 'telescope', state: { connected: false, released: true, battery: 70 } });
  await new Promise((r) => { const t = setInterval(() => { if (/Released/.test(text('#ms-status'))) { clearInterval(t); r(null); } }, 20); t.ref?.(); setTimeout(() => r(null), 2000).ref(); });
  assert.match(text('#ms-status'), /Released/);
  assert.match(text('#ms-gauges'), /–Battery/);
});
