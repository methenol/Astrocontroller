import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config.js';
import { scopeValues, skyValues, Telemetry, thin } from '../telemetry/sampler.js';
import { collectionHistory, frameTime, recordLook, recordReading, setCollectionContext } from '../telemetry/collection.js';
import type { Forecast } from '../astro/weather.js';

const T0 = Date.parse('2026-12-24T03:10:00Z');
const site = { lat: 31.5, lon: -99.4, elev: 500 };
const forecast = { hours: [{ time: '2026-12-24T03:00:00.000Z', temperatureC: 8, dewSpreadC: 5.5, humidity: 60, cloudTotal: 12, windKmh: 9, gustKmh: 14, seeingIdx: 4, transparencyIdx: 2, score: 88 }] } as unknown as Forecast;
const up = {
  connected: true, battery: 80, charging: false, temperatureC: 12, storage: { availableGB: 40 }, focusPosition: 820,
  link: { quality: { rttMs: 210, jitterMs: 40, lossPct: 0, samples: 30 } },
  stacking: { tele: { state: 'running', currentCount: 10, stackedCount: 8 }, wide: { state: 'idle' } },
  pointing: { raHours: 5.588, decDeg: -5.39 },
};

beforeEach(() => {
  config.paths.data = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  setCollectionContext({});
});

test('a scope that is away gives no values: its last ones are not repeated', () => {
  assert.deepEqual(scopeValues({ ...up, connected: false }, site, new Date(T0)), {});
  assert.deepEqual(scopeValues({ ...up, released: true }, site, new Date(T0)), {});
  const v = scopeValues(up, site, new Date(T0));
  assert.equal(v.kept, 8);
  assert.equal(v.rejected, 2);
  assert.equal(v.charging, 0);
  assert.ok(typeof v.altDeg === 'number');
  // the last GoTo's position says nothing once nothing follows it
  assert.equal(scopeValues({ ...up, stacking: {} }, site, new Date(T0)).altDeg, undefined);
});

test('the forecast is the hour under way, and nothing outside its hours', () => {
  assert.equal(skyValues(forecast, T0).seeingIdx, 4);
  assert.deepEqual(skyValues(forecast, T0 + 3600e3), {});
  assert.deepEqual(skyValues(null, T0), {});
});

test('samples survive a restart, and one a crash cut short is skipped', async () => {
  let now = T0;
  const o = { state: () => up, site: () => site, forecast: async () => forecast, now: () => now };
  const a = new Telemetry(o);
  await a.sample();
  now += 60_000;
  await a.sample();
  fs.appendFileSync(path.join(config.paths.data, 'telemetry', '2026-12-24.jsonl'), '{"t":17');
  const b = new Telemetry(o);
  await b.restore();
  const h = b.history(1);
  assert.deepEqual(h.rows.map((r) => r.t), [T0, T0 + 60_000]);
  assert.equal(h.rows[0].battery, 80);
  assert.equal(h.rows[0].cloudPct, 12);
});

test('a failing forecast still leaves the scope recorded', async () => {
  const t = new Telemetry({ state: () => up, site: () => site, forecast: async () => { throw new Error('offline'); }, now: () => T0 });
  await t.sample();
  assert.equal(t.history(1).rows[0].battery, 80);
  assert.equal(t.history(1).rows[0].cloudPct, undefined);
});

test('a long range is averaged, counts keep their last value, and a gap stays a gap', () => {
  const from = T0;
  const rows = Array.from({ length: 1440 }, (_, i) => ({ t: from + i * 60_000, battery: i % 2 ? 50 : 60, kept: i })).filter((_, i) => i < 400 || i >= 800);
  const r = thin(rows, from, from + 1440 * 60_000);
  assert.equal(r.stepMs, 240_000);
  assert.ok(r.rows.length <= 360);
  assert.equal(r.rows[0].battery, 55);
  assert.equal(r.rows[0].kept, 3);
  const widest = Math.max(...r.rows.slice(1).map((x, i) => x.t - r.rows[i].t));
  assert.ok(widest >= 400 * 60_000);
});

test('the same frame looked at and then checked is one reading, filed with who was on duty', async () => {
  setCollectionContext({ by: () => 'autopilot' });
  recordReading({ at: T0, source: 'look', stars: 900, fwhmArcsec: Number.NaN, driftPx: null });
  recordReading({ at: T0, source: 'check', verdict: 'KEEP', skyMag: 20.1 });
  recordReading({ at: T0, source: 'look', effectivePct: 92 });
  assert.deepEqual(await collectionHistory(0), [{ by: 'autopilot', at: T0, source: 'check', stars: 900, verdict: 'KEEP', skyMag: 20.1, effectivePct: 92 }]);
  assert.deepEqual(await collectionHistory(T0 + 1), []);
});

test('a look is filed at the time its newest sub was taken, not when it was read', async () => {
  const stars = (n: number) => ({ count: n, medianHfrPx: 2, medianFwhmArcsec: 6, medianRoundness: 0.9, meter: 'fit' as const });
  await recordLook([
    { at: T0, widthPx: 100, stars: stars(10), header: { OBJECT: 'M 42' } },
    { at: T0 + 60_000, widthPx: 100, stars: stars(20), header: { OBJECT: 'M 42', EXPTIME: 60, GAIN: '', FILTER: 'LP' } },
  ]);
  const [r] = await collectionHistory(0);
  assert.equal(r.at, T0 + 60_000);
  assert.equal(r.stars, 15);
  assert.equal(r.subS, 60);
  assert.equal(r.gain, undefined);
  assert.equal(frameTime({ header: { 'DATE-OBS': '2026-12-24T03:10:00' } }), T0);
});
