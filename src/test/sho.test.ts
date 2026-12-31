/** SHO from broadband: one target through two filters, in a ratio (night/sho.ts, the solver, the service, the autopilot, the processing). */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as sky from '../astro/sky.js';
import { findObject } from '../astro/catalog.js';
import { siiMoonlitKeep } from '../astro/detect.js';
import { config } from '../config.js';
import { decide, freshMemory, isStartedBefore, newRun, reduce, type Situation } from '../autopilot/decide.js';
import { defaultPolicy } from '../autopilot/policy.js';
import { dwarfLibrary } from '../drivers/dwarf/library.js';
import { setDeviceLibrary, type DeviceLibrary } from '../library/device-library.js';
import { drainJobs, getJob } from '../library/jobs.js';
import { parseSessionFolder } from '../library/sessions.js';
import { transferSession } from '../library/transfer.js';
import { planWindow } from '../night/clock.js';
import { Journal } from '../night/journal.js';
import { cappedByLeg, collected } from '../night/progress.js';
import { PLAN_DEFAULTS, addTarget, removeTarget, saveSettings, updateTarget, type PlanSettings } from '../night/program.js';
import { PlanService, type ActionTarget } from '../night/service.js';
import { legOfFilter, shoGoals, shoPlan, shoProblem, shoRatio, type ShoLeg } from '../night/sho.js';
import { solveNight, type Block, type Candidate } from '../night/solver.js';
import { ProcessingQueue, stopProcessing, type StudioClient } from '../processing/queue.js';
import { shoSessions } from '../processing/sho.js';
import type { StudioJob } from '../processing/studio.js';

const HOUR = 3600e3;
const SITE = { lat: 31.5475, lon: -99.3817, elev: 454 };
const SETTINGS: PlanSettings = { ...PLAN_DEFAULTS, minAltitude: 25, useForecast: false, fillers: false };
const NB = 'Duo-Band';
const BB = 'Astro';
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const saved = { sho: { ...config.plan.sho }, filters: config.plan.filters };
before(() => {
  config.plan.sho = { enabled: true, ratio: 3 };
  config.plan.filters = [NB, BB] as never;
});
after(() => {
  config.plan.sho = saved.sho;
  config.plan.filters = saved.filters;
});

describe('SHO: the goal and the ratio', () => {
  test('the goal is shared by the ratio and adds up', () => {
    assert.deepEqual(shoGoals(600, 3), { narrowband: 150, broadband: 450 });
    const g = shoGoals(601, 2.5);
    assert.equal(g.narrowband + g.broadband, 601);
  });

  test('met near the ratio on either side; else it says which half is short', () => {
    const at = (narrowband: number, broadband: number) => shoRatio({ ratio: 3 }, { narrowband, broadband });
    assert.equal(at(100, 300).met, true);
    assert.equal(at(100, 240).met, true);
    assert.deepEqual([at(100, 230).met, at(100, 230).short], [false, 'broadband']);
    assert.deepEqual([at(100, 390).met, at(100, 390).short], [false, 'narrowband']);
    assert.equal(at(0, 300).short, 'narrowband');
    assert.equal(at(100, 0).short, 'broadband');
    assert.equal(at(0, 0).met, false);
  });

  test("the scope's own filters are the halves; off, or without both, there is no SHO and it says why", () => {
    assert.deepEqual(shoPlan(), { narrowband: NB, broadband: BB, ratio: 3 });
    assert.equal(legOfFilter(shoPlan()!, 'IRCUT'), undefined);
    assert.equal(legOfFilter(shoPlan()!, 'astro'), 'broadband');
    config.plan.filters = [BB] as never;
    assert.equal(shoPlan(), null);
    assert.match(shoProblem()!, /dual-band/);
    config.plan.filters = [NB, BB] as never;
    config.plan.sho.enabled = false;
    assert.equal(shoPlan(), null);
    assert.match(shoProblem()!, /SHO_FROM_BROADBAND/);
    config.plan.sho.enabled = true;
  });

  test('a surplus through one filter does not stand in for the other', () => {
    const c = (totalMin: number) => ({ totalMin, libraryMin: totalMin, journalOnlyMin: 0, nights: 1, lastNight: '2026-11-01', effectiveMin: totalMin, byNight: { '2026-11-01': totalMin } });
    const got = cappedByLeg({ ...c(700), byFilter: { [NB]: c(600), [BB]: c(100) } }, [{ filter: NB, goalMin: 150 }, { filter: BB, goalMin: 450 }]);
    assert.equal(got.totalMin, 250);
    assert.equal(got.byFilter![NB].totalMin, 600, 'what there is stays as it is');
  });

  test('moonlight costs SII nearly all it costs a galaxy', () => {
    assert.equal(siiMoonlitKeep(0), 1);
    assert.ok(siiMoonlitKeep(1) < 0.2);
  });
});

describe('SHO: the night', () => {
  const at = (iso: string) => planWindow(SITE, new Date(iso), SETTINGS);
  // new Moon 2026-11-09; full 2026-11-24
  const DARK = at('2026-11-09T18:00:00Z');
  const FULL = at('2026-11-24T18:00:00Z');
  const illum = (w: { start: Date }) => sky.moonState(SITE, new Date(w.start.getTime() + 5 * HOUR)).illuminationPercent / 100;
  function sho(w: { start: Date }, o: { goalMin?: number; nb?: number; bb?: number; ratio?: number } & Partial<Candidate> = {}): Candidate {
    const { goalMin = 2400, nb = 0, bb = 0, ratio = 3, ...rest } = o;
    const x = findObject('IC 1805')!;
    const g = shoGoals(goalMin, ratio);
    return {
      key: 'ic 1805', name: 'IC 1805', displayName: 'IC 1805', gotoName: 'IC 1805', raHours: x.raHours, decDeg: x.decDeg, source: 'program', priority: 3, goalMin,
      collectedMin: Math.min(nb, g.narrowband) + Math.min(bb, g.broadband), moonKeep: 1, filter: NB, narrowband: true,
      sho: { ratio, narrowband: { filter: NB, moonKeep: 1, goalMin: g.narrowband, collectedMin: nb }, broadband: { filter: BB, moonKeep: siiMoonlitKeep(illum(w)), goalMin: g.broadband, collectedMin: bb } },
      ...rest,
    };
  }
  const solve = (w: typeof DARK, cs: Candidate[], extra: Partial<Parameters<typeof solveNight>[0]> = {}) => solveNight({ site: SITE, start: w.start, end: w.end, candidates: cs, settings: SETTINGS, overheadMin: 8, efficiency: 0.75, mount: 'eq', ...extra });
  const blocks = (r: { blocks: Block[] }) => r.blocks.filter((b) => b.kind === 'target');
  const min = (r: { blocks: Block[] }, leg: ShoLeg) => blocks(r).filter((b) => b.target!.leg === leg).reduce((a, b) => a + b.expectedMin, 0);
  const show = (r: { blocks: Block[] }) => blocks(r).map((b) => `${b.target!.displayName}/${b.target!.leg} ${b.expectedMin}`).join(', ');

  for (const ratio of [2, 3, 4])
    test(`a dark night is shot ${ratio}:1, each half through its own filter`, () => {
      const r = solve(DARK, [sho(DARK, { ratio })]);
      const got = min(r, 'broadband') / min(r, 'narrowband');
      assert.ok(Math.abs(got - ratio) < 0.35, `${got}: ${show(r)}`);
      for (const b of blocks(r)) assert.equal(b.target!.filter, b.target!.leg === 'broadband' ? BB : NB);
      assert.ok(blocks(r).length <= 4, `few filter changes: ${show(r)}`);
      for (let i = 1; i < r.blocks.length; i++) assert.equal(r.blocks[i].start, r.blocks[i - 1].end);
      const o = r.outlook[0];
      assert.deepEqual(o.legs!.map((l) => l.filter), [NB, BB]);
      assert.equal(o.legs![0].plannedMin, min(r, 'narrowband'));
    });

  test('what one filter is ahead by, the night makes up through the other', () => {
    const r = solve(DARK, [sho(DARK, { nb: 300, bb: 0 })]);
    assert.equal(min(r, 'narrowband'), 0, show(r));
    const some = solve(DARK, [sho(DARK, { nb: 60, bb: 0 })]);
    const total = min(some, 'broadband') / (60 + min(some, 'narrowband'));
    assert.ok(Math.abs(total - 3) < 0.4, `${total}: ${show(some)}`);
  });

  test('under a full Moon the broadband is not shot, and the narrowband goes ahead', () => {
    const r = solve(FULL, [sho(FULL)]);
    assert.ok(min(r, 'narrowband') > 60, show(r));
    assert.equal(min(r, 'broadband'), 0, show(r));
  });

  test('on a night the Moon is up for part of, the broadband has the hours without it', () => {
    // a Moon past first quarter sets in the night
    const w = at('2026-11-18T18:00:00Z');
    const r = solve(w, [sho(w)]);
    const bb = blocks(r).filter((b) => b.target!.leg === 'broadband');
    assert.ok(bb.length, show(r));
    assert.ok(min(r, 'narrowband') > 0, show(r));
    for (const b of bb) assert.ok((b.moon?.upMin ?? 0) <= 20, `the Moon is up ${b.moon?.upMin} min of a broadband block`);
  });

  test('the Moon rule switched off puts the ratio back', () => {
    const r = solve(FULL, [sho(FULL)], { settings: { ...SETTINGS, moonAvoidance: false } });
    assert.ok(Math.abs(min(r, 'broadband') / min(r, 'narrowband') - 3) < 0.4, show(r));
  });

  test('the half being shot is kept to the end of its block', () => {
    const first = solve(DARK, [sho(DARK)]);
    const b0 = blocks(first)[0];
    const from = new Date(b0.start + 30 * 60e3);
    const leg = b0.target!.leg!;
    const again = solve(DARK, [sho(DARK)], { from, current: { key: 'ic 1805', since: b0.start, leg }, lock: { key: 'ic 1805', until: b0.end, leg }, history: first.blocks });
    const now = blocks(again).find((b) => b.start <= from.getTime() && b.end > from.getTime())!;
    assert.equal(now.target!.leg, leg, show(again));
    assert.ok(now.end >= b0.end - 60e3);
    assert.equal(now.start, b0.start, 'one block with what was shot of it');
  });

  test('beside another target it gives way as one target', () => {
    const m31 = findObject('M 31')!;
    const r = solve(DARK, [sho(DARK, { priority: 1 }), { key: 'ngc 224', name: 'NGC 224', displayName: 'M 31', gotoName: 'M 31', raHours: m31.raHours, decDeg: m31.decDeg, source: 'program', priority: 5, goalMin: 2000, collectedMin: 0, moonKeep: 1 }]);
    assert.ok(blocks(r).some((b) => b.target!.displayName === 'M 31' && b.target!.leg === undefined));
  });
});

describe('SHO: the service', () => {
  let now = Date.parse('2026-11-10T02:00:00Z');
  const night = () => sky.localDate(new Date(now - 12 * HOUR), config.observer.timezone);
  const session = (filter: string | undefined, stacking: boolean, startedAt = now - HOUR) => ({ id: 's', target: 'IC 1805', startedAt, stats: { filter }, marks: [{ kind: 'goto-done', at: startedAt }, { kind: 'stack-start', at: startedAt + 60e3 }, ...(stacking ? [] : [{ kind: 'stack-end', at: now - 60e3 }])] });
  let active: ReturnType<typeof session> | null = null;
  let id = '';
  let svc: PlanService;
  beforeEach(async () => {
    now = Date.parse('2026-11-10T02:00:00Z');
    active = null;
    saveSettings({ minAltitude: 25, useForecast: false, fillers: false } as never);
    id = addTarget({ name: 'IC 1805', goalMin: 2400, filter: 'sho' }, night()).id;
    svc = new PlanService({ site: () => SITE, fovArcmin: () => ({ w: 83, h: 147 }), journal: new Journal({ dir: tmp('sho-j-') }), active: () => (active ? { night: svc.currentNight().night, session: active as never } : null), now: () => now, conditions: async () => null, forecastStamp: async () => null, dir: tmp('sho-p-') });
  });
  afterEach(() => removeTarget(id));

  test('planned through both filters; the program says what each half has and needs', async () => {
    const p = await svc.plan();
    const legs = new Set(p.blocks.map((b) => b.target?.leg).filter(Boolean));
    assert.deepEqual([...legs].sort(), ['broadband', 'narrowband']);
    const [t] = await svc.programView();
    assert.equal(t.filter, 'SHO');
    assert.deepEqual(t.sho!.legs.map((l) => [l.leg, l.filter, l.goalMin]), [['narrowband', NB, 600], ['broadband', BB, 1800]]);
    assert.equal(t.sho!.met, false);
  });

  test('at the change of filter the plan sends the scope to the other half; on the right one it stays', async () => {
    const p = await svc.plan();
    const mine = p.blocks.filter((b) => b.target?.leg);
    const i = mine.findIndex((b, k) => k > 0 && b.target!.leg !== mine[k - 1].target!.leg);
    assert.ok(i > 0, 'a filter change in the night');
    const [a, b] = [mine[i - 1], mine[i]];
    now = b.start + 60e3;
    active = session(a.target!.filter, true, a.start);
    const over = svc.viewOf(p, now);
    assert.equal(over.action?.kind, 'target');
    const t = (over.action as { target: ActionTarget }).target;
    assert.equal(t.leg, b.target!.leg);
    assert.equal(t.settings.filter, b.target!.filter);
    assert.match(over.instruction, new RegExp(`through ${a.target!.filter}.*through ${b.target!.filter}`));
    active = session(b.target!.filter, true, b.start);
    const on = svc.viewOf(p, now);
    assert.equal(on.action?.kind, 'stay');
    assert.match(on.instruction, /^On plan/);
    // between the two stacks the scope is there already: what is left to do is said
    active = session(a.target!.filter, false, a.start);
    const between = svc.viewOf(p, now);
    assert.equal(between.action?.kind, 'stay');
    assert.match(between.instruction, new RegExp(`collect it through ${b.target!.filter}`));
  });

  test('a re-solve keeps the half that is stacking', async () => {
    const p = await svc.plan();
    const b0 = p.blocks.find((b) => b.start <= now && b.end > now)!;
    active = session(b0.target!.filter, true, b0.start);
    const q = await svc.replan('the program changed');
    assert.equal(q.blocks.find((b) => b.start <= now && b.end > now)!.target!.leg, b0.target!.leg);
  });

  test('switched off, the target waits and says why', async () => {
    config.plan.sho.enabled = false;
    try {
      const p = await svc.plan();
      const o = p.outlook.find((x) => /1805/.test(x.gotoName))!;
      assert.equal(o.status, 'waiting');
      assert.match(o.reason, /SHO_FROM_BROADBAND/);
      assert.equal(updateTarget(id, { filter: 'SHO', priority: 4 }).priority, 4, 'the one it has stays editable');
      assert.throws(() => addTarget({ name: 'M 42', goalMin: 60, filter: 'SHO' }, night()), /SHO_FROM_BROADBAND/);
    } finally {
      config.plan.sho.enabled = true;
    }
  });
});

describe('SHO: the autopilot', () => {
  const t = (leg: ShoLeg): ActionTarget => ({ key: 'ic 1805', name: 'IC 1805', gotoName: 'IC 1805', displayName: 'IC 1805', leg, settings: { name: 'IC 1805', filter: leg === 'broadband' ? BB : NB, subS: 30 }, cloudsForecast: false });
  test('a restart adopts only the stack through the filter wanted', () => {
    const begun = { key: 'ic 1805', settings: t('narrowband').settings, until: 0 };
    assert.equal(isStartedBefore(begun, t('narrowband')), true);
    assert.equal(isStartedBefore(begun, t('broadband')), false);
  });
  test('the other half of the target is another run: the stack is ended, then it goes there again', () => {
    const run = { ...newRun(t('narrowband')), at: 'collect' as const, focused: true, firstChecked: true, startedAt: 1, lastSampleAt: 1 };
    const snap = { connected: true, released: false, busy: null, parked: false, stacking: true, target: 'IC 1805', stacked: 40, rejected: 0, batteryPct: 90, charging: true, storageFreeMB: 20_000 };
    const s = { now: 10, night: 'n', pastDawn: false, onDuty: true, snap, action: { kind: 'target', target: t('broadband'), until: 1e13, leaving: 'IC 1805' }, leadMs: 0, checks: null, quality: null, roof: null, transfers: 0, weather: null, policy: defaultPolicy(), fired: [], panel: null } as unknown as Situation;
    const m = { ...freshMemory(), target: run, prepared: true };
    const stop = decide(s, m);
    assert.equal(stop.do, 'stop', JSON.stringify(stop));
    const go = decide({ ...s, snap: { ...snap, stacking: false } } as Situation, m);
    assert.equal(go.do, 'goto', JSON.stringify(go));
    assert.equal((go as { run: { leg?: ShoLeg } }).run.leg, 'broadband');
    assert.match(go.why, /through Astro/);
  });
  test("a check's filter advice never moves a half onto the other's filter", () => {
    const run = { ...newRun(t('broadband')), at: 'collect' as const, focused: true };
    const after = reduce({ ...freshMemory(), target: run }, { do: 'check', why: '' }, { ok: true, calls: [{ call: 'CHANGE', filter: NB, subS: 60 }] } as never, { now: 10, policy: defaultPolicy(), weather: null }).target!;
    assert.equal(after.settings.filter, BB);
  });
});

describe('SHO: the processing', () => {
  const savedPaths = { ...config.paths };
  const savedStudio = { ...config.studio };
  const driver = config.telescope.driver;
  const folder = (filter: string, day: string, exp = 60) => `SEESTAR_RAW_TELE_IC 1805_EXP_${exp}_GAIN_80_${day}-22-00-00_${filter}`;
  let dir = '';
  let id = '';
  const put = (f: string, subs: number) => {
    fs.mkdirSync(path.join(config.paths.library, f), { recursive: true });
    for (let i = 0; i < subs; i++) fs.writeFileSync(path.join(config.paths.library, f, `s${i}.fit`), 'x');
    return f;
  };
  beforeEach(() => {
    dir = tmp('sho-proc-');
    Object.assign(config.paths, { library: path.join(dir, 'library') });
    Object.assign(config.studio, { url: 'http://studio.test', fetchOutputs: false, libraryPath: 'nas', stackParams: {}, params: { palette: 'hoo', sharpen: 1 }, preset: '' });
    (config.telescope as { driver: string }).driver = 'seestar';
    config.plan.filters = ['LP', 'IRCUT'] as never;
    id = addTarget({ name: 'IC 1805', goalMin: 600, filter: 'SHO' }, '2026-11-09').id;
  });
  afterEach(() => {
    removeTarget(id);
    Object.assign(config.paths, savedPaths);
    Object.assign(config.studio, savedStudio);
    (config.telescope as { driver: string }).driver = driver;
    config.plan.filters = [NB, BB] as never;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const studio = (features?: string[]) => {
    const sent: Array<Record<string, unknown>> = [];
    const resolved: string[][] = [];
    const j = { id: 'j1', kind: 'all', folders: [], state: 'queued', progress: 0, outputs: [] } as StudioJob;
    const s = { sent, resolved, health: async () => ({ ok: true, version: 't', busy: false, queued: 0, features }), resolve: async (b: { paths: string[] }) => (resolved.push(b.paths), { folders: [], exists: true, n_fits: 1e6 }), submit: async (b: Record<string, unknown>) => (sent.push(b), j), submitMosaic: async () => j, job: async () => j, cancel: async () => j, download: async () => undefined };
    return s satisfies StudioClient & Record<string, unknown>;
  };

  test('every night of both filters is counted, and the ratio decides', () => {
    const a = put(folder('LP', '2026-11-08'), 10);
    const b = put(folder('IRCUT', '2026-11-09'), 10);
    let s = shoSessions('IC 1805')!;
    assert.deepEqual(s.sessions, { narrowband: [a], broadband: [b] });
    assert.equal(s.met, false);
    assert.match(s.line, /more IRCUT is needed/);
    const c = put(folder('IRCUT', '2026-11-10', 30), 40);
    s = shoSessions('IC 1805')!;
    assert.deepEqual(s.sessions.broadband, [b, c]);
    assert.deepEqual([s.minutes, s.met], [{ narrowband: 10, broadband: 30 }, true]);
    assert.equal(shoSessions('M 31'), null, 'not asked for in SHO');
  });

  test("the plan's progress and the processing count the same minutes", () => {
    put(folder('LP', '2026-11-08'), 10);
    put(folder('IRCUT', '2026-11-09'), 25);
    const c = [...collected(null, { filterOf: () => ['LP', 'IRCUT'] }).values()][0];
    const s = shoSessions('IC 1805')!;
    assert.deepEqual([c.byFilter!.LP.totalMin, c.byFilter!.IRCUT.totalMin], [s.minutes.narrowband, s.minutes.broadband]);
  });

  test('Studio gets the dual-band sessions, the broadband ones as the SII source, and the SHO palette', async () => {
    const [a, b] = [put(folder('LP', '2026-11-08'), 10), put(folder('IRCUT', '2026-11-09'), 30)];
    const st = studio(['sii_paths']);
    const q = new ProcessingQueue(st, () => path.join(dir, 'processing.json'));
    const it = q.enqueue({ sessions: [a], sho: { broadband: [b] }, target: 'IC 1805' });
    await q.settled();
    assert.equal(q.getItem(it.id)!.state, 'submitted');
    assert.deepEqual(st.sent[0].paths, [`nas/${a}`]);
    assert.deepEqual(st.sent[0].sii_paths, [`nas/${b}`]);
    assert.deepEqual(st.sent[0].params, { palette: 'sho', sharpen: 1 });
    assert.deepEqual(st.resolved[0], [`nas/${a}`, `nas/${b}`], 'both halves must be there');
    assert.match(String(st.sent[0].label), /SHO/);
    // the same sessions as an ordinary image are other work
    assert.notEqual(q.enqueue({ sessions: [a], target: 'IC 1805' }).id, it.id);
    assert.equal(q.enqueue({ sessions: [a], sho: { broadband: [b] }, target: 'IC 1805' }).id, it.id);
    await q.settled();
    q.stop();
  });

  test('a Studio that would make up the SII is not sent the job: it waits for the update', async () => {
    const st = studio(undefined);
    const q = new ProcessingQueue(st, () => path.join(dir, 'processing.json'));
    const it = q.enqueue({ sessions: [put(folder('LP', '2026-11-08'), 1)], sho: { broadband: [put(folder('IRCUT', '2026-11-09'), 3)] }, target: 'IC 1805' });
    await q.settled();
    assert.equal(st.sent.length, 0);
    assert.equal(q.getItem(it.id)!.state, 'waiting');
    assert.match(q.getItem(it.id)!.message!, /update/);
    q.stop();
  });

  test("a night's transfers: nothing is sent short of the ratio, and the last session copied sends one job of them all", async () => {
    stopProcessing(); // the outbox only keeps the items: no server is asked
    const [lp, ir] = [folder('LP', '2026-11-09'), folder('IRCUT', '2026-11-10')];
    const subs: Record<string, number> = { [lp]: 10, [ir]: 30 };
    setDeviceLibrary({
      label: 'test',
      resolveSession: async (f: string) => parseSessionFolder(f)!,
      // (a copy takes a while: the night's other sessions are queued meanwhile)
      copySession: async (s: { folder: string }) => (await new Promise((r) => setTimeout(r, 30)), put(s.folder, subs[s.folder]), { filesDone: subs[s.folder], failed: [], calibrationDir: null }),
      isSessionLight: () => true,
    } as unknown as DeviceLibrary);
    const opts = { includeCalibration: false, includeSubframes: true, process: true };
    const said = (id: string) => (getJob(id)!.result as { processing: string | { sessions: string[]; sho?: { broadband: string[] } } }).processing;
    try {
      const alone = await transferSession(lp, opts);
      await drainJobs();
      assert.match(String(said(alone.id)), /not queued.*more IRCUT is needed/);
      const [a, b] = [await transferSession(ir, opts), await transferSession(lp, opts)];
      await drainJobs();
      assert.match(String(said(a.id)), /more sessions of IC 1805 are being copied/);
      const it = said(b.id) as { sessions: string[]; sho?: { broadband: string[] } };
      assert.deepEqual([it.sessions, it.sho], [[lp], { broadband: [ir] }]);
    } finally {
      setDeviceLibrary(dwarfLibrary);
    }
  });

  test('a broadband half that is not in the library is refused', () => {
    const q = new ProcessingQueue(studio(['sii_paths']), () => path.join(dir, 'processing.json'));
    const a = put(folder('LP', '2026-11-08'), 1);
    assert.throws(() => q.enqueue({ sessions: [a], sho: { broadband: [] }, target: 'x' }), /broadband/);
    assert.throws(() => q.enqueue({ sessions: [a], sho: { broadband: [folder('IRCUT', '2026-11-01')] }, target: 'x' }), /not in the library/);
  });
});
