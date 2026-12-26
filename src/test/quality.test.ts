import { journalNight } from '../night/clock.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { resolveRig } from '../astro/acquisition/devices.js';
import { INITIAL_POINTS_MAX, VALID_DAYS, initialPoints, modelSky, rigMoonK, skyNoiseRate, solveQuality, validate, type QualityInput } from '../astro/acquisition/quality.js';
import { forgetQuality, qualitySamples, recordQuality, resetStoreCache, type QualitySample } from '../astro/acquisition/store.js';
import { probing, qualityJob, startQualityJob, stopQualityJob, whileProbing } from '../astro/acquisition/probe.js';
import { adviseFor, qualityFor, targetFilter, targetInfo } from '../astro/acquisition/index.js';
import type { SkySlice, TargetInfo } from '../astro/acquisition/advise.js';
import { Journal } from '../night/journal.js';
import { JournalRecorder, type ScopeSnapshot } from '../night/recorder.js';
import * as sky from '../astro/sky.js';

const SITE = { lat: 31.5, lon: -99.4, elev: 450 };
const NOW = Date.UTC(2026, 10, 14, 5, 0, 0);
const dwarfEq = () => resolveRig({ driver: 'dwarf', model: 'DWARF3', eqMode: true });
const target: TargetInfo = { name: 'NGC 224', raHours: 0.71, decDeg: 41.3, type: 'G', sb: 22, emission: 'broadband' };
const slices = (n = 8, o: Partial<SkySlice> = {}): SkySlice[] => Array.from({ length: n }, (_, i) => ({ at: NOW + i * 900e3, altDeg: 60, azDeg: 180, moon: null, ...o }));
const model = { settings: { filter: 'Astro', gain: 60, subS: 30, frames: 100, ditherEverySubs: 6, gainNote: '' }, alternatives: [{ filter: 'Duo-Band', gain: 60, subS: 60, relative: 0.6, note: '' }, { filter: 'Astro', gain: 80, subS: 30, relative: 0.9, note: '' }] };

let n = 0;
/** A cohort as the probe would store it: sky noise rate nSky e⁻/s, read noise rnE e⁻ through 0.25 e⁻/ADU. */
function sample(o: { filter?: string; gain?: number; subS: number; nSky?: number; rnE?: number; stars?: number; fwhm?: number; round?: number; at?: number; moon?: { alt: number; sep: number; illum: number } | null; target?: string }): QualitySample {
  const k = 0.25;
  const nSky = o.nSky ?? 0.5;
  return {
    id: `t${n++}`,
    at: o.at ?? NOW - 600e3,
    device: 'dwarf-3',
    target: o.target ?? 'ngc 224',
    targetName: 'M 31',
    filter: o.filter ?? 'Astro',
    gain: o.gain ?? 60,
    subS: o.subS,
    frames: ['a.fits', 'b.fits'],
    source: 'probe',
    valid: true,
    skyAduPerS: nSky / k,
    skyVarAduPerS: (nSky + 0.02) / k ** 2,
    readNoiseAdu: (o.rnE ?? 4) / k,
    ePerAdu: k,
    swamp: 1,
    efficiency: 0.9,
    backgroundPct: 2,
    clippedPct: 0,
    stars: o.stars ?? 200,
    fwhmArcsec: o.fwhm ?? 8,
    roundness: o.round ?? 0.9,
    skyMag: 20,
    modelSkyMag: 20,
    modelMoonlessMag: 20,
    cond: { altDeg: 60, azDeg: 180, moonAltDeg: o.moon ? o.moon.alt : -30, moonSepDeg: o.moon ? o.moon.sep : 120, moonIllum: o.moon ? o.moon.illum : 0.5, sunAltDeg: -30, mount: 'eq' },
  };
}

const input = (samples: QualitySample[], o: Partial<QualityInput> = {}): QualityInput => ({ rig: dwarfEq(), target, site: SITE, zenithSqm: 21, filterMode: 'Astro', slices: slices(), model, samples, now: NOW, ...o });

describe('collection quality: the points', () => {
  test('auto: both filters, a second gain and the sub lengths either side, at most five', () => {
    const pts = initialPoints({ rig: dwarfEq(), filterMode: 'auto', model });
    assert.ok(pts.length <= INITIAL_POINTS_MAX && pts.length >= 4, `${pts.length} points`);
    assert.ok(pts.some((p) => p.filter === 'Duo-Band'), 'the other filter');
    assert.ok(pts.some((p) => p.filter === 'Astro' && p.gain === 80), 'the other gain');
    const astro60 = pts.filter((p) => p.filter === 'Astro' && p.gain === 60).map((p) => p.subS);
    assert.ok(astro60.includes(15) && astro60.includes(30) && astro60.includes(60), astro60.join(','));
    // one filter at a time
    const order = pts.map((p) => p.filter);
    assert.deepEqual(order, [...order].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
  });

  test("a program filter is kept: every point through it", () => {
    const pts = initialPoints({ rig: dwarfEq(), filterMode: 'Duo-Band', model: { ...model, settings: { ...model.settings, filter: 'Duo-Band' } } });
    assert.ok(pts.length >= 3);
    assert.ok(pts.every((p) => p.filter === 'Duo-Band'));
  });

  test('nothing measured: needed, with the points and no settings', () => {
    const a = solveQuality(input([]));
    assert.equal(a.status, 'needed');
    assert.equal(a.settings, null);
    assert.ok(a.points.length >= 3 && a.points.length <= INITIAL_POINTS_MAX);
  });

  test(`stale after ${VALID_DAYS} days: needed again`, () => {
    const old = NOW - (VALID_DAYS + 1) * 86400e3;
    const a = solveQuality(input([15, 30, 60].map((t) => sample({ subS: t, at: old }))));
    assert.equal(a.status, 'needed');
  });
});

describe('collection quality: the solve', () => {
  test('measured trailing at the long sub: the best is the longest that holds round stars', () => {
    const a = solveQuality(input([sample({ subS: 15 }), sample({ subS: 30 }), sample({ subS: 60, round: 0.5, fwhm: 12 })]));
    assert.equal(a.settings?.subS, 30, JSON.stringify(a.table));
    assert.equal(a.status, 'established', a.why.join(' | '));
    assert.ok(a.table.find((r) => r.subS === 60)!.relative < 0.5, 'the trailed sub scores low');
  });

  test('established, the agent can still re-measure: the engine gives points around the answer', () => {
    const a = solveQuality(input([sample({ subS: 15 }), sample({ subS: 30 }), sample({ subS: 60, round: 0.5, fwhm: 12 })]));
    assert.equal(a.status, 'established');
    assert.equal(a.points.length, 0);
    assert.ok(a.refreshPoints?.some((p) => p.subS === 30 && p.filter === 'Astro'), JSON.stringify(a.refreshPoints));
  });

  test('the best at the edge of the tested subs: it asks for the next one', () => {
    const a = solveQuality(input([sample({ subS: 15 }), sample({ subS: 30 }), sample({ subS: 60 })]));
    assert.equal(a.status, 'more', a.why.join(' | '));
    assert.ok(a.points.some((p) => p.subS === 120), JSON.stringify(a.points));
  });

  test('a clouded cohort next to the best is a gap, shot once more', () => {
    const set = [sample({ subS: 15 }), sample({ subS: 30, stars: 5 }), sample({ subS: 60, round: 0.5, fwhm: 12 })];
    const checked = validate(set, dwarfEq());
    assert.ok(checked[1].gapWhy, 'the cloud is found');
    const a = solveQuality(input(set));
    assert.ok(a.set?.invalid.length === 1);
    assert.ok(a.points.some((p) => p.subS === 30 && p.retry), JSON.stringify(a.points));
    // after the retry it is not asked again
    const b = solveQuality(input([...set, sample({ subS: 30 })]));
    assert.ok(!b.points.some((p) => p.subS === 30), JSON.stringify(b.points));
    assert.equal(b.settings?.subS, 30);
  });

  test('auto: the filters compared on their measured sky', () => {
    // a bright sky through Astro, a dark one through Duo-Band: an emission target goes Duo-Band
    const t: TargetInfo = { ...target, name: 'NGC 7000', type: 'HII', emission: 'Ha_dominant' };
    const set = [sample({ subS: 30, nSky: 8 }), sample({ subS: 15, nSky: 8 }), sample({ filter: 'Duo-Band', subS: 30, nSky: 0.6 }), sample({ filter: 'Duo-Band', subS: 60, nSky: 0.6 })];
    const a = solveQuality(input(set, { target: t, filterMode: 'auto' }));
    assert.equal(a.settings?.filter, 'Duo-Band', JSON.stringify(a.table.slice(0, 4)));
  });

  test('the Moon: a moon-down and a moon-up cohort measure its scattering, and a moonlit block is brighter', () => {
    const dark = [15, 30, 60].map((t) => sample({ subS: t, round: t === 60 ? 0.5 : 0.9, at: NOW - 3 * 86400e3 }));
    const lit = [15, 30, 60].map((t) => sample({ subS: t, nSky: 3, round: t === 60 ? 0.5 : 0.9, moon: { alt: 40, sep: 60, illum: 0.8 } }));
    const moonlit = slices(8, { moon: { altDeg: 40, sepDeg: 60, phaseAngleDeg: 53 } as SkySlice['moon'] });
    const a = solveQuality(input([...dark, ...lit], { slices: moonlit }));
    assert.ok(a.moon?.measuredK !== null && a.moon?.measuredK !== undefined, JSON.stringify(a.moon));
    assert.ok((a.moon?.deltaMagBlock ?? 0) < 0, 'brighter');
  });

  test('refresh: measured moonless, the block moonlit without a measured Moon', () => {
    const set = [15, 30, 60].map((t) => sample({ subS: t, round: t === 60 ? 0.5 : 0.9 }));
    const moonlit = slices(8, { moon: { altDeg: 50, sepDeg: 25, phaseAngleDeg: 10 } as SkySlice['moon'] });
    const a = solveQuality(input(set, { slices: moonlit }));
    assert.equal(a.status, 'refresh', a.why.join(' | '));
    assert.ok(a.settings, 'still gives the rescaled settings');
    assert.ok(a.points.length && a.points.length <= 3);
  });
});

describe('collection quality: it learns across nights', () => {
  const NIGHT = 86400e3;
  const t: TargetInfo = { ...target, name: 'NGC 7000', type: 'HII', emission: 'Ha_dominant' };
  // last night: both filters measured, Duo-Band the clear winner
  const lastNight = () => [sample({ subS: 30, nSky: 8, at: NOW - NIGHT }), sample({ subS: 15, nSky: 8, at: NOW - NIGHT + 300e3 }), sample({ filter: 'Duo-Band', subS: 30, nSky: 0.6, at: NOW - NIGHT + 600e3 }), sample({ filter: 'Duo-Band', subS: 60, nSky: 0.6, at: NOW - NIGHT + 900e3 })];

  test("a new night does not start over: last night's measurements still settle the filter", () => {
    const a = solveQuality(input(lastNight(), { target: t, filterMode: 'auto' }));
    assert.notEqual(a.status, 'needed');
    assert.equal(a.settings?.filter, 'Duo-Band', JSON.stringify(a.table.slice(0, 4)));
    // tonight's budget is tonight's: nothing shot yet
    assert.equal(a.budget.used, 0);
  });

  test("tonight's few cohorts refine last night's set rather than replace it", () => {
    // tonight only an Astro point was shot (a refresh): last night's Duo-Band cohorts still count
    const a = solveQuality(input([...lastNight(), sample({ subS: 30, nSky: 8, at: NOW - 600e3 })], { target: t, filterMode: 'auto' }));
    assert.equal(a.settings?.filter, 'Duo-Band', JSON.stringify(a.table.slice(0, 4)));
    assert.equal(a.set?.sittings, 2);
    assert.equal(a.budget.used, 1);
    assert.ok(!a.points.some((p) => /not measured/.test(p.why)), JSON.stringify(a.points));
  });

  test('a point spoiled one night and measured another is no gap', () => {
    const spoiled = { ...sample({ filter: 'Duo-Band', subS: 30, at: NOW - 2 * NIGHT }), valid: false, invalidWhy: 'the analysis failed: timeout' };
    const a = solveQuality(input([spoiled, ...lastNight()], { target: t, filterMode: 'auto' }));
    assert.equal(a.set?.invalid.length, 0, JSON.stringify(a.set?.invalid));
  });

  test("a gap from an earlier night can be retried tonight", () => {
    const night = [sample({ subS: 15, at: NOW - NIGHT }), { ...sample({ subS: 30, at: NOW - NIGHT + 60e3 }), valid: false, invalidWhy: 'the analysis failed: timeout' }, sample({ subS: 30, at: NOW - NIGHT + 120e3, stars: 5 }), sample({ subS: 60, round: 0.5, fwhm: 12, at: NOW - NIGHT + 180e3 })];
    const a = solveQuality(input(night));
    assert.ok(a.points.some((p) => p.subS === 30 && p.retry), JSON.stringify(a.points));
  });

  test('refresh only when the block is unlike every night measured', () => {
    const moon = { alt: 50, sep: 25, illum: 0.97 };
    const dark = [15, 30, 60].map((s, k) => sample({ subS: s, round: s === 60 ? 0.5 : 0.9, at: NOW - 3 * NIGHT + k * 60e3 }));
    const lit = [15, 30, 60].map((s, k) => sample({ subS: s, nSky: 5, round: s === 60 ? 0.5 : 0.9, moon, at: NOW - NIGHT + k * 60e3 }));
    const moonless = solveQuality(input([...dark, ...lit]));
    assert.notEqual(moonless.status, 'refresh', moonless.why.join(' | '));
  });
});

describe('collection quality: the filter is the target\'s, not the night\'s', () => {
  const DAY = 86400e3;
  const t: TargetInfo = { ...target, name: 'IC 1848', type: 'HII', emission: 'Ha_dominant' };
  const full = { alt: 55, sep: 37, illum: 0.94 };
  const fullMoon = slices(8, { moon: { altDeg: 55, sepDeg: 37, phaseAngleDeg: 28 } as SkySlice['moon'] });
  // a sky so dark that Astro's extra light beats Duo-Band's darker sky, and a Moon that floods Astro
  const moonless = (at: number, astro = 0.05, duo = 0.045) => [sample({ subS: 60, nSky: astro, at }), sample({ filter: 'Duo-Band', subS: 60, nSky: duo, at: at + 120e3 })];
  const moonlit = (at: number) => [sample({ subS: 60, nSky: 12, moon: full, at }), sample({ filter: 'Duo-Band', subS: 60, nSky: 0.8, moon: full, at: at + 120e3 })];
  const solve = (s: QualitySample[], o: Partial<QualityInput> = {}) => solveQuality(input(s, { target: t, filterMode: 'auto', ...o }));

  test('a full Moon over the block does not change it', () => {
    const s = moonless(NOW - 2 * DAY);
    assert.equal(solve(s).settings?.filter, 'Astro', JSON.stringify(solve(s).table));
    assert.equal(solve(s, { slices: fullMoon }).settings?.filter, 'Astro', JSON.stringify(solve(s, { slices: fullMoon }).table));
  });

  test('nor do cohorts shot under the Moon, nor the moonless ones turning three weeks old (Soul Nebula, 2026-12-21)', () => {
    const s = [...moonless(NOW - (VALID_DAYS + 0.1) * DAY), ...moonlit(NOW - 1800e3)];
    const a = solve(s, { slices: fullMoon });
    assert.equal(a.settings?.filter, 'Astro', JSON.stringify(a.table));
    assert.deepEqual(a.unmeasuredFilters, []);
    assert.ok(a.table.filter((r) => r.filter === 'Duo-Band').every((r) => r.relative <= 1), 'the other filter never tops the table');
  });

  test('every cohort stale: measured again, collected through the same filter meanwhile', () => {
    const a = solve(moonless(NOW - (VALID_DAYS + 5) * DAY), { slices: fullMoon });
    assert.equal(a.status, 'needed');
    assert.ok(a.points.length);
    assert.equal(a.settings?.filter, 'Astro');
  });

  test('moonless cohorts through both filters that clearly say otherwise do move it', () => {
    const a = solve([...moonless(NOW - 3 * DAY), ...[1, 2].flatMap((d) => moonless(NOW - d * DAY, 6, 0.045))]);
    assert.equal(a.settings?.filter, 'Duo-Band', JSON.stringify(a.table));
  });

  test('a near-tie keeps the filter the target has', () => {
    const first = solve(moonless(NOW - 5 * DAY)).settings!.filter;
    for (const duo of [0.03, 0.04, 0.05]) assert.equal(solve([...moonless(NOW - 5 * DAY), ...moonless(NOW - DAY, 0.055, duo)]).settings?.filter, first);
  });

  test('one answer everywhere, every night of a month: targetFilter, the advice and the engine agree', () => {
    resetStoreCache();
    const facts = { driver: 'dwarf' as const, model: 'DWARF3', eqMode: true };
    const info = targetInfo('IC 1848');
    const key = 'ic 1848';
    const night = (d: number) => sky.nightWindow(SITE, new Date(NOW + d * DAY));
    const ask = (d: number) => {
      const w = night(d);
      const r = { facts, site: SITE, target: info, from: w.darkStart!, to: w.darkEnd!, conditions: null, journal: null };
      return { own: targetFilter({ facts, site: SITE, target: info }), advice: adviseFor(r).rec.settings.filter, quality: qualityFor({ ...r, filterMode: 'auto', now: w.darkEnd!.getTime() }) };
    };
    const dev = qualityFor({ facts, site: SITE, target: info, from: night(0).darkStart!, to: night(0).darkEnd!, conditions: null, journal: null }).rig.spec.id;
    forgetQuality(dev);
    // not measured yet: the model's filter, the same whatever the Moon
    const model = new Set(Array.from({ length: 30 }, (_, d) => ask(d).advice));
    assert.equal(model.size, 1, [...model].join(', '));
    for (const s of moonless(NOW - DAY)) recordQuality({ ...s, device: dev, target: key });
    const chosen = new Set<string>();
    for (let d = 0; d < 30; d++) {
      const a = ask(d);
      assert.equal(a.own.source, 'measured');
      for (const f of [a.own.filter, a.advice, a.quality.answer.settings?.filter ?? 'none']) chosen.add(f);
    }
    assert.equal(chosen.size, 1, [...chosen].join(', '));
    forgetQuality(dev);
  });

  test('one filter measured is no comparison: the other is measured first, the plan\'s filter meanwhile (Spaghetti Nebula, 2026-12-25)', () => {
    const duo = { ...model, settings: { ...model.settings, filter: 'Duo-Band', subS: 60 }, alternatives: [{ filter: 'Astro', gain: 60, subS: 30, relative: 0.6, note: '' }] };
    const astro = (at: number) => [15, 30].map((subS) => sample({ subS, at }));
    // recent Astro alone: Duo-Band's points, no settings of its own
    const a = solve(astro(NOW - DAY), { model: duo });
    assert.equal(a.status, 'needed');
    assert.equal(a.settings, null);
    assert.deepEqual(a.unmeasuredFilters, ['Duo-Band']);
    assert.ok(a.points.length >= 2 && a.points.every((p) => p.filter === 'Duo-Band'), JSON.stringify(a.points));
    assert.match(a.why[0], /measurements needed: Duo-Band/);
    // the old Astro cohorts alone: the whole set, both filters
    const old = solve(astro(NOW - (VALID_DAYS + 5) * DAY), { model: duo });
    assert.equal(old.status, 'needed');
    assert.equal(old.settings, null);
    assert.deepEqual([...new Set(old.points.map((p) => p.filter))].sort(), ['Astro', 'Duo-Band']);
    // the model's own filter measured: its settings, still needed until the other is
    const own = solve([30, 60].map((subS) => sample({ filter: 'Duo-Band', subS, at: NOW - DAY })), { model: duo });
    assert.equal(own.status, 'needed');
    assert.equal(own.settings?.filter, 'Duo-Band');
    assert.equal(own.points[0].filter, 'Astro');
    // both: compared
    const both = solve([...astro(NOW - DAY), ...[30, 60].map((subS) => sample({ filter: 'Duo-Band', subS, at: NOW - DAY + 600e3 }))], { model: duo });
    assert.notEqual(both.status, 'needed');
    assert.ok(both.settings);
  });

  test('the missing filter clouded out: shot again, then the plan\'s filter stands', () => {
    const duo = { ...model, settings: { ...model.settings, filter: 'Duo-Band', subS: 60 } };
    const spoiled = (k: number) => ({ ...sample({ filter: 'Duo-Band', subS: 60, at: NOW - 3600e3 + k * 60e3 }), valid: false, invalidWhy: 'cloud' });
    let set: QualitySample[] = [sample({ subS: 30, at: NOW - 3700e3 }), spoiled(0)];
    const a = solve(set, { model: duo });
    assert.ok(a.points.some((p) => p.filter === 'Duo-Band' && p.retry), JSON.stringify(a.points));
    for (let k = 1; k < 20; k++) {
      const p = solve(set, { model: duo }).points[0];
      if (!p) break;
      set = [...set, { ...spoiled(k), gain: p.gain, subS: p.subS }];
    }
    const end = solve(set, { model: duo });
    assert.equal(end.points.length, 0, JSON.stringify(end.points));
    assert.equal(end.settings, null);
    assert.equal(end.status, 'needed');
    assert.match(end.why.join(' | '), /collect with the plan's settings/);
  });

  test('a cohort without a star is cloud, whatever sitting showed the stars', () => {
    const s = [{ ...sample({ filter: 'Duo-Band', subS: 60, stars: 0, at: NOW - 5 * DAY }), fwhmArcsec: undefined, roundness: undefined }, sample({ subS: 60, at: NOW - 2 * DAY })];
    assert.deepEqual(solve(s).unmeasuredFilters, ['Duo-Band']);
  });
});

describe('collection quality: per target, out of the journal', () => {
  test("one target's cohorts are not another's", () => {
    resetStoreCache();
    forgetQuality('dwarf-3');
    recordQuality(sample({ subS: 30, target: 'ngc 224' }));
    assert.equal(qualitySamples('dwarf-3', 'ngc 224').length, 1);
    assert.equal(qualitySamples('dwarf-3', 'ngc 598').length, 0);
    forgetQuality('dwarf-3');
  });

  test('a capture the scope refuses stops the job at once and is stored as no sample', async () => {
    resetStoreCache();
    forgetQuality('dwarf-3');
    let shots = 0;
    const rig = dwarfEq();
    const job = startQualityJob({
      driver: { busy: () => null, shoot: async () => { shots++; throw new Error('command 11005 failed: CODE_ASTRO_DARK_TEMP_MISMATCH (-11530)'); } },
      cohort: { site: SITE, rig, devKey: 'dwarf-3', fetchDevice: async () => Buffer.alloc(0) },
      solve: () => ({ rig, model: model as never, measured: null, answer: solveQuality(input([])), slices: slices(), targetKey: 'ngc 40' }),
      target: { key: 'ngc 40', name: 'NGC 40', displayName: 'C 20', gotoName: 'C 20' },
      swamp: 10,
    });
    assert.equal(job.status, 'running');
    for (let i = 0; i < 50 && qualityJob('ngc 40')?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
    const j = qualityJob('ngc 40')!;
    assert.equal(j.status, 'failed');
    assert.match(j.error ?? '', /-11530/);
    assert.equal(shots, 1, 'not retried point after point');
    assert.equal(qualitySamples('dwarf-3', 'ngc 40').length, 0, 'no gap stored');
  });

  test('a stack or a setting ends a running measurement first and waits until its point has let go (2026-12-12 IC 1396)', async () => {
    resetStoreCache();
    forgetQuality('dwarf-3');
    const rig = dwarfEq();
    const order: string[] = [];
    startQualityJob({
      driver: {
        busy: () => null,
        // a point that only ends on the cancel, then puts its own filter back
        shoot: (o) =>
          new Promise((_resolve, reject) => {
            order.push('shooting');
            o.signal.addEventListener('abort', () => setTimeout(() => {
              order.push('point put its filter back');
              reject(new Error('cancelled'));
            }, 50));
          }),
      },
      cohort: { site: SITE, rig, devKey: 'dwarf-3', fetchDevice: async () => Buffer.alloc(0) },
      solve: () => ({ rig, model: model as never, measured: null, answer: solveQuality(input([])), slices: slices(), targetKey: 'ic 1396' }),
      target: { key: 'ic 1396', name: 'IC 1396', displayName: 'Elephant Trunk Nebula', gotoName: 'IC 1396' },
      swamp: 10,
    });
    for (let i = 0; i < 50 && !order.length; i++) await new Promise((r) => setTimeout(r, 10));
    const note = await stopQualityJob('start_stacking');
    order.push('stack started');
    assert.match(note ?? '', /Elephant Trunk Nebula was still running .* cancelled first, for start_stacking/);
    assert.deepEqual(order, ['shooting', 'point put its filter back', 'stack started']);
    assert.equal(qualityJob('ic 1396')?.status, 'cancelled');
    assert.equal(await stopQualityJob('start_stacking'), null, 'nothing to stop once it has ended');
    forgetQuality('dwarf-3');
  });

  test('old refusals stored as gaps are not measurements', () => {
    const refused = { ...sample({ subS: 90 }), valid: false, invalidWhy: 'the capture failed: command 11005 failed' };
    const a = solveQuality(input([refused, { ...refused, id: 'x2', subS: 60 }]));
    assert.equal(a.status, 'needed');
  });

  test('a probe stack opens no journal session', async () => {
    class FakeProbe extends EventEmitter {
      snap: ScopeSnapshot = { connected: true, goto: { state: 'idle' }, autofocus: { state: 'idle' }, fineFocus: { running: false }, stack: { running: false } };
      snapshot() {
        return structuredClone(this.snap);
      }
    }
    const journal = new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'journal-')) });
    const probe = new FakeProbe();
    const w = sky.nightWindow(SITE, new Date(NOW - 8 * 3600e3));
    let t = (w.astroDusk ?? new Date(NOW)).getTime() + 3600e3;
    const rec = new JournalRecorder({ journal, probe, site: () => SITE, now: () => t, settleMs: 0 });
    rec.observe();
    await whileProbing(async () => {
      assert.ok(probing());
      probe.snap.stack = { running: true, target: 'M 31', stacked: 2, subS: 30 };
      t += 60e3;
      rec.observe();
      probe.snap.stack = { running: false, target: 'M 31', stacked: 3, subS: 30 };
      t += 60e3;
      rec.observe();
    });
    assert.equal(journal.night(journalNight(t)).sessions.length, 0);
  });
});

describe('quality: the sky noise a cohort stands for', () => {
  const g = 0.0254510410528073;
  test('a scatter in line with its level is the sky noise, the dark current taken off', () => {
    // the Soul Nebula's IRCUT cohort, 2026-11-30: 392 ADU²/s scatter, 12.4 ADU/s level
    const n = skyNoiseRate({ skyVarAduPerS: 392.3521, skyAduPerS: 12.4375, ePerAdu: g }, 0.09);
    assert.ok(Math.abs(n - (392.3521 * g * g - 0.09)) < 1e-9);
  });
  test('a scatter no wider than the read noise is not a black sky: the level stands (S50 Pro M 42, 2026-11-18)', () => {
    const s = { skyVarAduPerS: 0, skyAduPerS: 3.2, ePerAdu: g };
    assert.ok(Math.abs(skyNoiseRate(s, 0.09) - 3.2 * g) < 1e-9);
  });
  test('a scatter many times the level (a moonlit gradient) is not the sky either', () => {
    // the Soul Nebula under a 99% Moon, 2026-11-23: 4.7× its Poisson rate
    const s = { skyVarAduPerS: 71999.7475, skyAduPerS: 361.9285, ePerAdu: 0.023857435179156863 };
    assert.ok(Math.abs(skyNoiseRate(s, 0.09) - 361.9285 * 0.023857435179156863) < 1e-9);
  });
  test('without a level above the reference the scatter is all there is', () => {
    assert.equal(skyNoiseRate({ skyVarAduPerS: 0, skyAduPerS: -2, ePerAdu: g }, 0.09), 1e-6);
  });
});

describe('the Moon through a filter, from the rig\'s other targets', () => {
  const moon = { alt: 50, sep: 60, illum: 0.95 };
  const rig = dwarfEq();
  const astro = rig.filters.find((f) => f.name === 'Astro')!;
  const m = modelSky(rig, astro, 21, { altDeg: 60, moon: { altDeg: moon.alt, sepDeg: moon.sep, phaseAngleDeg: (Math.acos(2 * moon.illum - 1) * 180) / Math.PI } as Parameters<typeof modelSky>[3]['moon'] });
  const dark = [1, 2, 3].map((k) => sample({ subS: 30, target: `d${k}`, nSky: m.moonless }));
  const lit = (ks: number[]) => ks.map((k, i) => sample({ subS: 30, target: `l${i}`, nSky: m.moonless + k * m.moon, moon }));
  const pooled = (ks: number[]) => rigMoonK({ rig, zenithSqm: 21, rigSamples: [...dark, ...lit(ks)] }).get('Astro');

  test('sittings that agree calibrate it', () => {
    assert.ok(Math.abs(pooled([1.5, 1.7, 1.8, 1.6])! - 1.65) < 0.1);
  });
  test('scattered, negative or few, they say nothing', () => {
    assert.equal(pooled([0.4, 1, 3.5, 9]), undefined);
    assert.equal(pooled([-0.4, -0.5, -0.45]), undefined);
    assert.equal(pooled([1.6, 1.7]), undefined);
  });
});
