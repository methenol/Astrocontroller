import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { applyFocus, focusFit, focusRecord, judgeSweep, observeSweep, predictFocus, recordCheck, recordPoint, recordSweep, refocusDue, reloadLastFocus, setFocusModelDriver, type FocusModelDriver, type FocusPoint } from '../astro/focus-model/index.js';
import type { FocusSample, FocusSweepResult } from '../media/focus.js';
import type { StarSharpness } from '../media/focus/sharpness.js';
import { driverSteps, planObjective } from '../night/procedure.js';

/** A sweep from (offset from best, HFR) pairs, the way the drivers return one. */
function sweepOf(best: number, curve: Array<[number, number]>, o: { stars?: number | number[]; edge?: boolean } = {}): FocusSweepResult {
  const samples: FocusSample[] = curve.map(([d, h], i) => ({ position: best + d, score: Math.round(1000 / h), hfrPx: h, hfrUncertaintyPx: 0.03, stars: Array.isArray(o.stars) ? o.stars[i] : (o.stars ?? 60), saturated: 0, seconds: 5 }));
  const b = samples.reduce((a, s) => (s.hfrPx < a.hfrPx ? s : a));
  return { start: samples[0], samples, best: b, finalPosition: b.position, bestAtEdge: o.edge ?? false, improvementPct: 0, verdict: '', notes: [], settings: '', elapsedS: 1 };
}
const v = (h0: number, rel: Array<[number, number]>): Array<[number, number]> => rel.map(([d, r]) => [d, h0 * r]);

// real curves (relative HFR against offset from the best), 2026-11
const DWARF_GOOD = v(3.82, [[-10, 1.97], [-9, 1.6], [-8, 1.39], [-7, 1.24], [-6, 1.18], [-5, 1.1], [-4, 1.13], [-3, 1.09], [-2, 1.08], [-1, 1.0], [0, 1.0], [1, 1.34], [2, 1.61], [3, 1.98], [4, 2.53], [5, 2.95], [6, 3.45], [7, 3.75], [8, 4.15], [9, 4.54], [10, 4.95]]);
const SEESTAR_STEP = v(1.77, [[0, 1.0], [1, 1.02], [2, 1.02], [3, 1.0], [4, 1.02], [5, 1.46], [6, 1.46], [7, 1.45], [8, 1.44], [9, 1.44], [10, 1.45], [-1, 1.01], [-2, 1.02], [-3, 1.01]]);
const SEESTAR_FLAT_GOOD = v(2.62, [[-10, 1.02], [-9, 1.03], [-8, 1.03], [-7, 1.01], [-6, 1.07], [-5, 1.01], [-4, 1.02], [-3, 1.02], [-2, 1.03], [-1, 1.01], [0, 1.0], [1, 1.01], [2, 1.02], [3, 1.02], [4, 1.03], [5, 1.02], [6, 1.04], [7, 1.03], [8, 1.05], [9, 1.06], [10, 1.08]]);
const DWARF_CLOUD_FLAT = v(54.5, [[-9, 1.03], [-8, 1.03], [-7, 1.04], [-6, 1.03], [-5, 1.03], [-4, 1.04], [-3, 1.03], [-2, 1.03], [-1, 1.02], [0, 1.0], [1, 1.02], [2, 1.02], [3, 1.03], [4, 1.04], [5, 1.04], [6, 1.05]]);

describe('focus model: judging a sweep', () => {
  test('a real V-curve is accepted, with its curvature', () => {
    const j = judgeSweep(sweepOf(573, DWARF_GOOD));
    assert.equal(j.accepted, true, j.why);
    assert.ok(j.curvature && j.curvature > 0.005, `curvature ${j.curvature}`);
  });
  test('a step to a flat plateau is a frame artefact, not the focus curve', () => {
    const j = judgeSweep(sweepOf(883, SEESTAR_STEP));
    assert.equal(j.accepted, false);
    assert.match(j.why!, /step in the curve/);
  });
  test("a flat Seestar sweep (inside its depth of focus) is accepted", () => {
    assert.equal(judgeSweep(sweepOf(887, SEESTAR_FLAT_GOOD)).accepted, true);
  });
  test('a flat sweep of very soft stars is cloud', () => {
    const j = judgeSweep(sweepOf(545, DWARF_CLOUD_FLAT));
    assert.equal(j.accepted, false);
    assert.match(j.why!, /cloud/);
  });
  test('stars much softer than the usual best are cloud or haze', () => {
    const j = judgeSweep(sweepOf(573, DWARF_GOOD.map(([d, h]) => [d, h * 3] as [number, number])), { baselineHfrPx: 3.8 });
    assert.equal(j.accepted, false);
    assert.match(j.why!, /usual best/);
  });
  test('the star count falling mid-sweep is cloud crossing', () => {
    const stars = DWARF_GOOD.map((_, i) => (i >= 8 && i <= 11 ? 12 : 60));
    const j = judgeSweep(sweepOf(573, DWARF_GOOD, { stars }));
    assert.equal(j.accepted, false);
    assert.match(j.why!, /star count fell/);
  });
  test('the peak on the edge is not a best focus', () => {
    assert.equal(judgeSweep(sweepOf(573, DWARF_GOOD, { edge: true })).accepted, false);
  });
  test("the Dwarf mini's sweep of 2026-12-06, its stills measured again without the noise, is a curve", () => {
    // measured then: 2 px up to 583 and "20 px" from 584 (noise read as stars) — set aside as a step.
    // The same 21 stills measured on their stars (positions in the sweep's order):
    const r = sweepOf(0, [[577, 1.43], [576, 1.54], [578, 1.52], [575, 1.44], [579, 1.57], [574, 1.4], [580, 1.67], [573, 1.37], [581, 1.78], [572, 1.36], [582, 1.99], [571, 1.39], [583, 2.1], [570, 1.56], [584, 2.71], [571, 1.38], [584, 2.67], [569, 1.77], [585, 2.85], [568, 1.98], [586, 3.32]], { stars: 22 });
    const j = judgeSweep(r);
    assert.equal(j.accepted, true, j.why);
    assert.equal(j.position, 572);
  });
  test('one spike between two agreeing frames is left out, not a reason to reject', () => {
    const spiky = DWARF_GOOD.map(([d, h]) => (d === -6 ? [d, h * 1.8] : [d, h]) as [number, number]);
    assert.equal(judgeSweep(sweepOf(573, spiky)).accepted, true);
  });
  test('repeats at one position that disagree are an artefact', () => {
    const r = sweepOf(1352, SEESTAR_FLAT_GOOD);
    r.samples.push({ ...r.samples[5], hfrPx: r.samples[5].hfrPx * 1.6 });
    assert.match(judgeSweep(r).why ?? '', /same position/);
  });
});

let seq = 0;
const NIGHT = (i: number) => `2026-11-${String(10 + i).padStart(2, '0')}`;
function point(device: string, night: string, position: number, o: Partial<FocusPoint> = {}): FocusPoint {
  return { id: `p${seq++}`, device, at: Date.parse(`${night}T22:00:00Z`) + seq * 60e3, night, filter: 'IRCUT', position, hfrPx: 2.4, curvature: 0.0005, source: 'sweep', accepted: true, ...o };
}
const SEESTAR_DEF = { toleranceUnits: 10, sweepNoiseUnits: 6 };
const DWARF_DEF = { toleranceUnits: 2.5, sweepNoiseUnits: 3 };

describe('focus model: the fit and the prediction', () => {
  test('too few sweeps: no prediction, a sweep is asked for', () => {
    const dev = 'test:cold';
    recordPoint(point(dev, NIGHT(0), 900));
    const p = predictFocus(dev, 'IRCUT', { night: NIGHT(1) }, SEESTAR_DEF);
    assert.equal(p.position, null);
    assert.equal(p.confident, false);
  });

  test("focus that follows the scope's temperature is fitted against it and predicted", () => {
    const dev = 'test:slope';
    // +3.8 units/°C, as the S50's brackets showed, a little noise
    const noise = [0.8, -1.1, 0.4, -0.3, 1.2, -0.7, 0.2, -0.9, 0.6, 0.1, -0.4, 0.9];
    for (let i = 0; i < 12; i++) {
      const T = 26 + i;
      recordPoint(point(dev, NIGHT(i % 6), Math.round(800 + 3.8 * T + noise[i]), { scopeC: T, airC: 10 + (i % 3) }));
    }
    const f = focusFit(dev, 'IRCUT', SEESTAR_DEF)!;
    assert.equal(f.variable, 'scope');
    assert.ok(Math.abs(f.slope! - 3.8) < 0.3, `slope ${f.slope}`);
    const p = predictFocus(dev, 'IRCUT', { night: NIGHT(9), scopeC: 30 }, SEESTAR_DEF);
    assert.ok(Math.abs(p.position! - (800 + 3.8 * 30)) <= 2, `predicted ${p.position}`);
    assert.equal(p.confident, true, p.line);
  });

  test('a scope that holds its focus gets a constant, and no slope is invented', () => {
    const dev = 'test:const';
    const pos = [570, 573, 568, 571, 575, 569, 572, 570, 574, 567];
    pos.forEach((x, i) => recordPoint(point(dev, NIGHT(i % 5), x, { filter: 'VIS', scopeC: 15 + (i % 7), hfrPx: 4.2, curvature: 0.02 })));
    const f = focusFit(dev, 'VIS', DWARF_DEF)!;
    assert.equal(f.variable, null);
    assert.ok(Math.abs(f.mean - 570.9) < 1);
    assert.equal(f.toleranceFrom, 'curves');
  });

  test("tonight's sweep anchors the night's level and narrows the prediction", () => {
    const dev = 'test:anchor';
    // the nights sit at different levels (between-night scatter), steady within each
    const levels = [560, 575, 566, 582, 570];
    levels.forEach((L, n) => [0, 1, -1].forEach((e) => recordPoint(point(dev, NIGHT(n), L + e, { filter: 'VIS', curvature: 0.02 }))));
    const cold = predictFocus(dev, 'VIS', { night: NIGHT(8) }, DWARF_DEF);
    recordPoint(point(dev, NIGHT(8), 590, { filter: 'VIS', curvature: 0.02 }));
    const warm = predictFocus(dev, 'VIS', { night: NIGHT(8) }, DWARF_DEF);
    assert.ok(warm.sigma! < cold.sigma!, `${warm.sigma} < ${cold.sigma}`);
    assert.ok(warm.position! > 585, `anchored near tonight's 590: ${warm.position}`);
    assert.equal(cold.confident, false);
    assert.equal(warm.anchors, 1);
  });

  test('a failed check tonight takes the confidence away until a sweep is recorded', () => {
    const dev = 'test:failed';
    for (let i = 0; i < 8; i++) recordPoint(point(dev, NIGHT(i % 4), 900 + (i % 2)));
    const night = NIGHT(9);
    assert.equal(predictFocus(dev, 'IRCUT', { night }, SEESTAR_DEF).confident, true);
    recordCheck(dev, { at: Date.now(), night, filter: 'IRCUT', predicted: 900, sigma: 1, result: 'fail', decision: 'sweep' });
    assert.equal(predictFocus(dev, 'IRCUT', { night }, SEESTAR_DEF).failedCheck, true);
    recordPoint(point(dev, night, 901, { at: Date.now() + 1000 }));
    assert.equal(predictFocus(dev, 'IRCUT', { night }, SEESTAR_DEF).confident, true);
  });

  test('rejected sweeps are kept in the record but not fitted', () => {
    const dev = 'test:rejected';
    for (let i = 0; i < 6; i++) recordPoint(point(dev, NIGHT(i % 3), 900));
    recordPoint(point(dev, NIGHT(1), 990, { accepted: false, rejectWhy: 'a step' }));
    assert.equal(focusFit(dev, 'IRCUT', SEESTAR_DEF)!.mean, 900);
    assert.equal(focusRecord(dev)!.points.length, 7);
  });
});

/** A scope for applyFocus: a focuser and a frame whose HFR grows away from `truth`. */
function fakeDriver(dev: string, o: { truth: number; filter?: string; stars?: number; scopeC?: number; defaults?: typeof SEESTAR_DEF; night?: string; seeing?: number }): FocusModelDriver & { at: number; moves: number[]; journalled: string[] } {
  const d = {
    at: 0,
    moves: [] as number[],
    journalled: [] as string[],
    driver: 'seestar' as const,
    defaults: o.defaults ?? SEESTAR_DEF,
    device: async () => ({ key: dev, label: dev }),
    filter: async () => o.filter ?? 'IRCUT',
    scopeC: () => o.scopeC,
    airC: () => undefined,
    pointing: () => ({ altDeg: 60, azDeg: 180 }),
    night: () => o.night ?? NIGHT(20),
    position: async () => d.at,
    moveTo: async (p: number) => {
      d.moves.push(p);
      d.at = p;
      return p;
    },
    measure: async (): Promise<StarSharpness> => {
      const stars = o.stars ?? 60;
      const h = 2.4 * (o.seeing ?? 1) * (1 + 0.02 * (d.at - o.truth) ** 2);
      return { ok: stars >= 3, blocking: stars >= 3 ? undefined : 'no stars', score: 1000 / h, scoreUnit: '', hfrPx: h, hfrUncertaintyPx: 0.03, fwhmPx: h * 2, roundness: 1, concentration: 0.5, starsUsed: stars, saturatedStars: 0, cautions: [] } as unknown as StarSharpness;
    },
    blocked: () => null,
    min: 0,
    max: 2600,
    sweepCall: (c: number) => `star_focus center=${Number.isFinite(c) ? c : '<the autofocus result>'} range=10 step=1`,
    autofocusCall: 'autofocus',
    journal: (t: string) => void d.journalled.push(t),
  };
  return d;
}

describe('focus model: apply', () => {
  const seed = (dev: string, at = 900) => {
    for (let i = 0; i < 8; i++) recordPoint(point(dev, NIGHT(i % 4), at + (i % 3) - 1));
  };

  test('confident and the check passes: FOCUSED on the prediction, journalled', async () => {
    const dev = 'test:apply-ok';
    seed(dev);
    const d = fakeDriver(dev, { truth: 900 });
    const r = await applyFocus(d);
    assert.equal(r.decision, 'FOCUSED', r.line);
    assert.equal(d.at, 900);
    assert.equal(r.check?.result, 'pass');
    assert.equal(d.journalled.length, 1);
  });

  test("a night of poor seeing: the check compares with tonight's sweeps, not the best night", async () => {
    const dev = 'test:apply-seeing';
    seed(dev);
    const night = NIGHT(21);
    // tonight's anchor sweep found soft-ish stars (seeing), at the right focus
    recordPoint(point(dev, night, 900, { hfrPx: 2.4 * 1.4 }));
    const r = await applyFocus(fakeDriver(dev, { truth: 900, seeing: 1.4, night }));
    assert.equal(r.decision, 'FOCUSED', r.line);
    assert.equal(r.check?.baselineHfrPx, 3.36);
  });

  test('a cloud over the check frame leaves a confident prediction standing (no sweep into the cloud)', async () => {
    const dev = 'test:apply-cloud';
    seed(dev);
    const r = await applyFocus(fakeDriver(dev, { truth: 900, stars: 1 }));
    assert.equal(r.decision, 'FOCUSED');
    assert.equal(r.check?.result, 'unclear');
  });

  test('the check fails: SWEEP centred where it checked, and the night is no longer confident', async () => {
    const dev = 'test:apply-fail';
    seed(dev);
    const d = fakeDriver(dev, { truth: 906 });
    const r = await applyFocus(d);
    assert.equal(r.decision, 'SWEEP');
    assert.match(r.next!, /star_focus center=900 range=10 step=1/);
    assert.equal(predictFocus(dev, 'IRCUT', { night: d.night() }, SEESTAR_DEF).confident, false);
  });

  test('one soft frame (still settling after a stack) is measured again, not swept', async () => {
    const dev = 'test:apply-settling';
    seed(dev);
    const d = fakeDriver(dev, { truth: 900 });
    const real = d.measure;
    let n = 0;
    d.measure = async () => {
      const x = await real();
      return ++n === 1 ? { ...x, hfrPx: x.hfrPx * 1.6 } : x;
    };
    const r = await applyFocus(d);
    assert.equal(n, 2);
    assert.equal(r.decision, 'FOCUSED', r.line);
  });

  test("the telescope's own autofocus goes first: its position stands, not the model's", async () => {
    // 2026-12-23, S50 Pro: the model said 824, the autofocus 778, and the stars were sharper there
    const dev = 'test:apply-af';
    seed(dev, 824);
    const d = fakeDriver(dev, { truth: 778 });
    d.autofocus = async () => (d.at = 778);
    const r = await applyFocus(d);
    assert.equal(r.decision, 'FOCUSED', r.line);
    assert.equal(r.position, 778);
    assert.deepEqual(d.moves, [], 'the model moved nothing');
    assert.match(d.journalled[0], /autofocus at 778/);
    assert.equal(focusRecord(dev)!.points.at(-1)!.source, 'autofocus');
  });

  test('an autofocus that fails, or leaves soft stars, hands over to the model', async () => {
    for (const [name, af] of [['fails', null], ['soft', 960]] as const) {
      const dev = `test:apply-af-${name}`;
      seed(dev);
      const d = fakeDriver(dev, { truth: 900 });
      d.autofocus = async () => {
        if (af === null) throw new Error('autofocus failed');
        return (d.at = af);
      };
      const r = await applyFocus(d);
      assert.equal(r.decision, 'FOCUSED', r.line);
      assert.equal(d.at, 900);
      assert.ok(!focusRecord(dev)!.points.some((p) => p.source === 'autofocus'), 'a soft autofocus is not recorded');
    }
  });

  test('interrupted during the autofocus: the focuser is left alone', async () => {
    const dev = 'test:apply-af-abort';
    seed(dev);
    const d = fakeDriver(dev, { truth: 900 });
    const c = new AbortController();
    d.autofocus = async () => {
      c.abort();
      throw new Error('stopped');
    };
    await assert.rejects(applyFocus(d, { signal: c.signal }), /interrupted/);
    assert.deepEqual(d.moves, []);
  });

  test('far off (stars over twice the usual): autofocus first', async () => {
    const dev = 'test:apply-far';
    seed(dev);
    const r = await applyFocus(fakeDriver(dev, { truth: 960 }));
    assert.equal(r.decision, 'SWEEP');
    assert.match(r.next!, /^autofocus, then star_focus center=<the autofocus result>/);
  });

  test('not confident: SWEEP centred on the prediction without moving or measuring', async () => {
    const dev = 'test:apply-unsure';
    for (let i = 0; i < 8; i++) recordPoint(point(dev, NIGHT(i % 4), 560 + (i % 4) * 8, { filter: 'VIS', curvature: 0.02 }));
    const d = fakeDriver(dev, { truth: 570, filter: 'VIS', defaults: DWARF_DEF });
    const r = await applyFocus(d);
    assert.equal(r.decision, 'SWEEP');
    assert.equal(d.moves.length, 0);
    assert.match(r.next!, /star_focus center=\d+ range=10 step=1/);
  });

  test('no model yet: autofocus, then the sweep', async () => {
    const r = await applyFocus(fakeDriver('test:apply-none', { truth: 900 }));
    assert.equal(r.decision, 'SWEEP');
    assert.match(r.next!, /^autofocus, then star_focus/);
  });

  test('a stack collecting refuses the move', async () => {
    const d = fakeDriver('test:apply-blocked', { truth: 900 });
    d.blocked = () => 'a stack is collecting';
    await assert.rejects(applyFocus(d), /stack is collecting/);
  });

  test('a curve still falling at its edge overrules a confident model it measured softer', async () => {
    const dev = 'test:observe-edge';
    for (let i = 0; i < 8; i++) recordPoint(point(dev, NIGHT(i % 4), 584 + (i % 3) - 1, { filter: 'VIS', hfrPx: 1.5 }));
    const d = fakeDriver(dev, { truth: 573, filter: 'VIS', defaults: DWARF_DEF });
    // 2026-12-25, Dwarf 3, through 10 px: 3.91 px at the model's 584 down to 2.48 at 574, the lowest swept
    const falling: Array<[number, number]> = [[0, 2.48], [1, 2.55], [2, 2.63], [3, 2.81], [4, 2.9], [5, 3.19], [6, 3.34], [7, 3.41], [8, 3.72], [9, 3.85], [10, 3.91]];
    const w = await recordSweep(d, sweepOf(574, falling, { edge: true }));
    assert.equal(w.recorded, false);
    assert.equal(w.confident, false, w.line);
    assert.match(w.line, /star_focus center=574/);
    // an edge that is only noise on a flat curve leaves the model its word
    const flat = await recordSweep(d, sweepOf(574, falling.map(([x]) => [x, x === 0 ? 1.5 : 1.52]), { edge: true }));
    assert.equal(flat.confident, true, flat.line);
  });

  test("the check reads the frame through the sweep's aperture, which sees softness the usual reading hides", async () => {
    const dev = 'test:apply-wide';
    for (let i = 0; i < 8; i++) recordPoint(point(dev, NIGHT(i % 4), 580 + (i % 3) - 1, { hfrPx: 1.75, wide: { hfrPx: 2.48, aperturePx: 10 } }));
    const at = (wide: number) => {
      const d = fakeDriver(dev, { truth: 580, defaults: DWARF_DEF });
      const asked: Array<number | undefined> = [];
      d.measure = async (o) => {
        asked.push(o?.wideAperturePx);
        return { ok: true, hfrPx: 1.78, hfrUncertaintyPx: 0.02, starsUsed: 60, wide: { hfrPx: wide, aperturePx: 10, uncertaintyPx: 0.04 }, cautions: [] } as unknown as StarSharpness;
      };
      return { d, asked };
    };
    const soft = at(3.34);
    assert.equal((await applyFocus(soft.d)).decision, 'SWEEP');
    assert.deepEqual(soft.asked, [10, 10]);
  });

  test('a check as sharp as the last sweep through its aperture passes', async () => {
    const dev = 'test:apply-wide-ok';
    for (let i = 0; i < 8; i++) recordPoint(point(dev, NIGHT(i % 4), 580 + (i % 3) - 1, { hfrPx: 1.75, wide: { hfrPx: 2.48, aperturePx: 10 } }));
    const d = fakeDriver(dev, { truth: 580, defaults: DWARF_DEF });
    d.measure = async () => ({ ok: true, hfrPx: 1.86, hfrUncertaintyPx: 0.02, starsUsed: 60, wide: { hfrPx: 2.6, aperturePx: 10, uncertaintyPx: 0.04 }, cautions: [] }) as unknown as StarSharpness;
    assert.equal((await applyFocus(d)).decision, 'FOCUSED');
  });

  test('observeSweep records a good sweep and sets aside an artefact, saying why', async () => {
    const dev = 'test:observe';
    const d = fakeDriver(dev, { truth: 573, filter: 'VIS', defaults: DWARF_DEF });
    assert.match(await observeSweep(d, sweepOf(573, DWARF_GOOD)), /sweep recorded/);
    assert.match(await observeSweep(d, sweepOf(883, SEESTAR_STEP)), /NOT recorded — a step/);
    const rec = focusRecord(dev)!;
    assert.deepEqual(rec.points.map((p) => p.accepted), [true, false]);
  });
});

describe('focus model: refocus', () => {
  test('due when the slope times the temperature change passes the limit; not before', async () => {
    const dev = 'test:refocus';
    for (let i = 0; i < 12; i++) recordPoint(point(dev, NIGHT(i % 6), Math.round(800 + 3.8 * (26 + i)), { scopeC: 26 + i }));
    let T = 34;
    const d = fakeDriver(dev, { truth: Math.round(800 + 3.8 * 34), scopeC: 34 });
    d.scopeC = () => T;
    setFocusModelDriver(d);
    const r = await applyFocus(d);
    assert.equal(r.decision, 'FOCUSED', r.line);
    const at = Date.now();
    T = 33;
    assert.equal(refocusDue(at)!.due, false);
    assert.equal(refocusDue(at, Date.now(), 0.01)!.due, true, 'a smaller share of the limit is reached sooner');
    T = 30;
    const v2 = refocusDue(at)!;
    assert.equal(v2.due, true, v2.line);
    assert.match(v2.line, /-15\.2/);
    reloadLastFocus();
    assert.equal(refocusDue(at)!.line, v2.line, 'the same after a restart');
    assert.equal(refocusDue(at - 3600e3), null, 'a focus this process did not see: the old rule');
    setFocusModelDriver(null);
  });
});

describe('focus model: the procedures', () => {
  test("both drivers' target procedures focus by the model and sweep only on its word", () => {
    for (const drv of ['dwarf', 'seestar']) {
      const s = driverSteps(drv);
      const t = s.target('M 31');
      assert.match(t, /focus_model action=apply/);
      assert.doesNotMatch(t, /autofocus(?: mode=astro)?, (?:star_sharpness, )?star_focus/);
      assert.match(s.refocus, /focus_model action=apply/);
      assert.match(planObjective(drv), /focus_model action=apply/);
    }
  });
});
