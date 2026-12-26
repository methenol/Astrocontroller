/** The autopilot on a scripted scope and sky: whole nights with a fake clock, and what must always hold. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Autopilot, type EngineDeps, type QualityView } from '../autopilot/engine.js';
import { decide, freshMemory, newRun, reduce, type Outcome, type RoofView } from '../autopilot/decide.js';
import type { Look, OperatorDevice, ScopeSnapshot, SkyVerdict, SubStats } from '../autopilot/device.js';
import { atDriftLevel, defaultPolicy, DRIFT_LEVELS, PolicySchema, type Policy } from '../autopilot/policy.js';
import { evaluateRules } from '../autopilot/rules.js';
import { trailCause, weatherView, type WeatherView } from '../autopilot/weather.js';
import type { ActionTarget, PlanAction, SessionChecks } from '../night/service.js';
import type { CheckCall } from '../astro/acquisition/check.js';
import type { HourForecast } from '../astro/weather/score.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 22, 3, 0);

const target = (name: string, settings: ActionTarget['settings'] = { filter: 'Astro', subS: 30 }): ActionTarget => ({ key: name.toLowerCase().replace(/\s/g, ''), name, gotoName: name, displayName: name, settings: { name, ...settings }, cloudsForecast: false });
const hour = (h: number, o: Partial<HourForecast> = {}): HourForecast => ({ time: new Date(T0 + h * 60 * MIN).toISOString(), cloudTotal: 0, cloudLow: 0, cloudMid: 0, cloudHigh: 0, windKmh: 5, gustKmh: 8, temperatureC: 5, ...o }) as HourForecast;

/** A telescope with a script: every call is kept, moves cost time, and two at once are an error. */
class Scope implements OperatorDevice {
  readonly driver = 'seestar' as const;
  readonly looksWhileStacking = false;
  readonly reboot: (() => Promise<void>) | null = null;
  shutdown: (() => Promise<void>) | null = null;
  ownDarks = () => true;
  now = T0;
  calls: string[] = [];
  violations: string[] = [];
  snap: ScopeSnapshot = { connected: false, released: true, busy: null, parked: true, stacking: false, target: null, stacked: 0, rejected: 0, batteryPct: 90, charging: false, storageFreeMB: 20_000 };
  sky: (t: number, target: string | null) => SkyVerdict = () => 'clear';
  solves = true;
  focus: Array<'FOCUSED' | 'SWEEP'> = [];
  sweeps: Array<{ edge?: boolean; recorded?: boolean; confident?: boolean }> = [];
  checks: CheckCall[] = [{ call: 'KEEP' }];
  hfr = 2;
  extra: Partial<SubStats> = {};
  /** the stars' brightness on the raw subs, where the scope gives one */
  flux: ((t: number, target: string | null) => number) | null = null;
  fail: Record<string, number> = {};
  roof: RoofView | null = null;
  confirmed = false;
  /** a step that waits until it is aborted */
  hang: string | null = null;
  hung: (() => void) | null = null;
  private inUse: string | null = null;

  private async op(name: string, minutes: number, signal?: AbortSignal): Promise<void> {
    if (this.inUse) this.violations.push(`${name} while ${this.inUse}`);
    this.inUse = name;
    this.calls.push(name);
    try {
      const moves = !['stop', 'park', 'abort', 'connect', 'disconnect'].includes(name.split(' ')[0]);
      if (moves && this.roof && this.roof.open !== true) this.violations.push(`${name} under a roof that is not open`);
      if (this.hang === name.split(' ')[0]) {
        await new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason));
          this.hung?.();
        });
      }
      this.now += minutes * MIN;
      const key = name.split(' ')[0];
      if (this.fail[key]) {
        this.fail[key]--;
        throw new Error(`${key} failed`);
      }
    } finally {
      this.inUse = null;
    }
  }
  snapshot = () => ({ ...this.snap });
  async connect() {
    await this.op('connect', 5);
    Object.assign(this.snap, { connected: true, released: false });
  }
  async disconnect() {
    await this.op('disconnect', 0);
    this.snap.connected = false;
  }
  async prepare() {
    await this.op('prepare', 1);
    this.snap.parked = false;
  }
  async goto(g: { name: string }, _s: unknown, signal: AbortSignal) {
    this.confirmed = false;
    await this.op(`goto ${g.name}`, 2, signal);
    this.snap.target = g.name;
    return { solved: this.solves && this.sky(this.now, g.name) === 'clear', why: 'goto done' };
  }
  private look(): Look {
    const verdict = this.sky(this.now, this.snap.target);
    return { verdict, why: verdict };
  }
  async wideLook() {
    await this.op('wide', 0.2);
    return this.look();
  }
  async teleLook() {
    await this.op('tele', 0.5);
    const l = this.look();
    return l.verdict === 'clear' ? l : { ...l, verdict: 'unknown' as const };
  }
  async applyFocus() {
    await this.op('focus', 1);
    const decision = this.focus.shift() ?? 'FOCUSED';
    this.confirmed = decision === 'FOCUSED';
    return { decision, position: 900, prediction: {} as never, line: decision, sweep: decision === 'SWEEP' ? { autofocusFirst: false, center: 900 } : undefined };
  }
  async autofocus() {
    await this.op('autofocus', 2);
  }
  async sweep(center: number | null, signal: AbortSignal) {
    await this.op(`sweep ${center}`, 6, signal);
    const s = this.sweeps.shift() ?? {};
    const recorded = s.recorded ?? !s.edge;
    this.confirmed = recorded;
    return { edge: !!s.edge, best: (center ?? 900) + (s.edge ? 10 : 0), observation: { recorded, confident: !!s.confident, line: '' } };
  }
  async captureDark() {
    await this.op('dark', 5);
  }
  async startStack(s: { subS?: number }) {
    if (!this.confirmed) this.violations.push('a stack without a confirmed focus');
    if (this.snap.stacking) this.violations.push('a stack started over a stack');
    await this.op(`start ${s.subS}`, 0.5);
    this.snap.stacking = true;
    this.snap.stacked = 0;
  }
  async stopStack() {
    await this.op('stop', 0.2);
    this.snap.stacking = false;
  }
  async check() {
    await this.op('check', 0.5);
    return this.checks;
  }
  async subs() {
    return { subs: 5, stars: 200, hfrPx: this.hfr, roundness: 0.9, flux: this.flux?.(this.now, this.snap.target) ?? null, ...this.extra };
  }
  async recover() {
    await this.op('recover', 1);
    return 'recovered';
  }
  async park() {
    await this.op('park', 1);
    this.snap.parked = true;
    this.snap.stacking = false;
  }
  async abort() {
    this.calls.push('abort');
    this.snap.busy = null;
  }
}

interface NightOptions {
  plan?: (t: number) => PlanAction;
  policy?: Policy;
  weather?: HourForecast[];
  quality?: Record<string, QualityView>;
  file?: string;
  scope?: Scope;
}

function night(o: NightOptions = {}) {
  const scope = o.scope ?? new Scope();
  const holds = new Map<string, { until: number; cause: string; skip: boolean }>();
  const log: string[] = [];
  const names = ['M 1', 'M 2', 'M 3', 'M 4', 'M 5'];
  const end = T0 + 6 * 60 * MIN;
  const plan =
    o.plan ??
    ((t: number): PlanAction => {
      if (t < T0 + 20 * MIN) return { kind: 'wait', why: 'before', until: T0 + 20 * MIN };
      if (t >= end) return { kind: 'wait', why: 'after', until: null };
      const free = names.find((n) => !(holds.get(n.toLowerCase().replace(/\s/g, '')) && holds.get(n.toLowerCase().replace(/\s/g, ''))!.until > t));
      return free ? { kind: 'target', target: target(free), until: end, leaving: null } : { kind: 'wait', why: 'no-target', until: t + 10 * MIN };
    });
  const st = { duty: true, pastDawn: false, transfers: 0, checks: null as SessionChecks | null, sent: 0, onMeasure: null as (() => void) | null };
  const deps: EngineDeps = {
    device: scope,
    night: () => '2026-12-21',
    pastDawn: () => st.pastDawn,
    transfers: () => st.transfers,
    action: async () => plan(scope.now),
    leadMs: () => 15 * MIN,
    checks: () => st.checks,
    weather: (until) => weatherView(o.weather, scope.now, until),
    quality: { view: (k) => o.quality?.[k] ?? null, begin: async () => (log.push('measure'), st.onMeasure?.(), true) },
    calibration: { begin: async () => void log.push('calibrate'), skip: async (w) => void log.push(`skip calibration: ${w}`) },
    roof: () => scope.roof,
    hold: async (t, h) => void (holds.set(t.toLowerCase().replace(/\s/g, ''), { until: h.skip ? Infinity : scope.now + h.minutes * MIN, cause: h.cause, skip: h.skip }), log.push(`hold ${t} ${h.cause}`)),
    transfer: async () => (st.sent++, 'transferred'),
    note: () => undefined,
    notify: (t) => void log.push(`notify ${t}`),
    onDuty: () => st.duty,
    policy: () => o.policy ?? defaultPolicy(),
    now: () => scope.now,
    file: o.file ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-')), 'autopilot.json'),
  };
  const ap = new Autopilot(deps);
  /** Run until a time, in ticks of a minute; a stack collects two frames in each. */
  const run = async (minutes: number, each?: () => void) => {
    const until = scope.now + minutes * MIN;
    while (scope.now < until) {
      await ap.tick();
      each?.();
      if (scope.snap.stacking) scope.snap.stacked += 2;
      scope.now += MIN;
    }
  };
  return { ap, scope, holds, log, st, run };
}
const rejecting = (rejected = 12, frames = 15): SessionChecks => ({ focus: 'ok', rejecting: { rejected, frames, from: 0, to: 0 }, lines: [] });
const starts = (s: Scope) => s.calls.filter((c) => c.startsWith('start'));

describe('autopilot: a night', () => {
  test('a clear night: connect, one target, one stack, then park and transfer', async () => {
    const n = night();
    await n.run(8 * 60);
    assert.deepEqual(n.scope.calls.filter((c) => c !== 'check'), ['connect', 'prepare', 'goto M 1', 'focus', 'start 30', 'stop', 'stop', 'park']);
    assert.equal(n.st.sent, 1);
    assert.deepEqual(n.scope.violations, []);
  });

  test('passing cloud at the first look costs one target nothing: it is looked at again, not filed', async () => {
    const n = night();
    n.scope.sky = (t) => (t < T0 + 24 * MIN ? 'cloud' : 'clear');
    await n.run(90);
    assert.ok(!n.log.some((l) => l.startsWith('hold')), n.log.join());
    assert.equal(starts(n.scope).length, 1);
  });

  test('a tree over one target is filed as an obstruction after two looks, and the next is taken', async () => {
    const n = night();
    n.scope.sky = (_t, g) => (g === 'M 1' ? 'obstruction' : 'clear');
    await n.run(60);
    assert.equal(n.log[0], 'hold M 1 obstruction');
    assert.ok(n.scope.calls.includes('goto M 2'));
    assert.deepEqual(n.scope.violations, []);
  });

  test('frames that show nothing are never filed as cloud', async () => {
    const n = night();
    n.scope.sky = () => 'unknown';
    await n.run(120);
    assert.ok(n.log.some((l) => /hold .* other/.test(l)));
    assert.ok(!n.log.some((l) => /cloud|obstruction/.test(l)));
  });

  test('a sky lost for hours is waited out: never parked, and collected when it clears', async () => {
    const n = night();
    n.scope.sky = (t) => (t < T0 + 200 * MIN ? 'cloud' : 'clear');
    await n.run(260);
    assert.ok(!n.scope.calls.includes('park'));
    assert.ok(n.ap.decisions.some((d) => /waiting for the sky/.test(d.why)));
    assert.ok(n.scope.snap.stacking);
    assert.ok(n.scope.calls.filter((c) => c.startsWith('goto')).length < 40, 'no endless retries');
  });

  test('a sweep with its peak on the edge goes to the model when the model is sure', async () => {
    const n = night();
    n.scope.focus = ['SWEEP', 'FOCUSED'];
    n.scope.sweeps = [{ edge: true, recorded: false, confident: true }];
    await n.run(60);
    assert.deepEqual(n.scope.calls.filter((c) => /^(sweep|focus|start)/.test(c)), ['focus', 'sweep 900', 'focus', 'start 30']);
  });

  test('a sweep with its peak on the edge is re-centred; one that never settles holds the target', async () => {
    const n = night();
    n.scope.focus = ['SWEEP'];
    n.scope.sweeps = [{ edge: true }, {}];
    await n.run(60);
    assert.deepEqual(n.scope.calls.filter((c) => c.startsWith('sweep')), ['sweep 900', 'sweep 910']);
    assert.equal(starts(n.scope).length, 1);
    const m = night();
    m.scope.focus = ['SWEEP'];
    m.scope.sweeps = Array.from({ length: 9 }, () => ({ edge: true }));
    await m.run(90);
    assert.equal(m.scope.calls.filter((c) => c.startsWith('sweep')).length, 4);
    assert.equal(m.log[0], 'hold M 1 other');
    assert.deepEqual([...n.scope.violations, ...m.scope.violations], []);
  });

  test('a scope that fails twice is recovered once, then the target is held', async () => {
    const n = night();
    n.scope.fail.goto = 3;
    await n.run(60);
    assert.equal(n.scope.calls.filter((c) => c === 'recover').length, 1);
    assert.equal(n.log[0], 'hold M 1 other');
    assert.ok(n.scope.snap.stacking, 'the next target is collected');
  });

  test('a stack that keeps dying is not started for ever', async () => {
    const n = night();
    await n.run(240, () => (n.scope.snap.stacking = n.scope.snap.target !== 'M 1' && n.scope.snap.stacking));
    const holds = n.log.filter((l) => l === 'hold M 1 other').length;
    // held for longer each time: 15, 30, 60, 120 min
    assert.ok(holds >= 1 && holds <= 4, n.log.join());
    assert.ok(starts(n.scope).length <= 8 * holds, starts(n.scope).join());
  });

  test('a low battery stops, parks and transfers', async () => {
    const n = night();
    await n.run(60);
    n.scope.snap.batteryPct = 8;
    await n.run(20);
    assert.ok(n.scope.snap.parked);
    assert.equal(n.st.sent, 1);
  });

  test('a park that fails is tried again and never reported as done', async () => {
    const n = night();
    await n.run(30);
    n.scope.snap.batteryPct = 8;
    n.scope.fail.park = 99;
    await n.run(30);
    assert.match(n.ap.status().needsYou ?? '', /could not be parked/);
    assert.equal(n.st.sent, 0);
  });

  test('the settings are measured when the plan asks, and the stack uses the answer', async () => {
    const q: Record<string, QualityView> = { m1: { status: 'done', settings: { filter: 'Duo-Band', gain: 60, subS: 60 } } };
    const n = night({ quality: q, plan: () => ({ kind: 'target', target: target('M 1', { filter: 'Astro', subS: 30, measure: 'needed' }), until: T0 + 600 * MIN, leaving: null }) });
    await n.run(30);
    assert.deepEqual(n.log, ['measure']);
    assert.deepEqual(starts(n.scope), ['start 60']);
  });

  test("the measurement's own stacks are not stopped (Dwarf test cohorts, 2026-12-25)", async () => {
    const q: Record<string, QualityView> = {};
    const n = night({ quality: q, plan: () => ({ kind: 'target', target: target('M 1', { filter: 'Astro', subS: 30, measure: 'needed' }), until: T0 + 600 * MIN, leaving: null }) });
    n.st.onMeasure = () => {
      q.m1 = { status: 'running', settings: null };
      n.scope.snap.stacking = true;
      n.scope.snap.target = 'M 1';
    };
    await n.run(30);
    assert.deepEqual(n.log, ['measure']);
    assert.ok(!n.scope.calls.some((c) => /stop/.test(c)), n.scope.calls.join(', '));
    assert.deepEqual(starts(n.scope), []);
    n.scope.snap.stacking = false;
    q.m1 = { status: 'done', settings: { filter: 'Duo-Band', gain: 60, subS: 60 } };
    await n.run(5);
    assert.deepEqual(starts(n.scope), ['start 60']);
  });
});

describe('autopilot: a scope that stopped tracking', () => {
  test('refused subs and no tracking: the stack is stopped and the target gone to again (Dwarf mini, 2026-12-25)', async () => {
    const n = night();
    await n.run(35);
    assert.ok(n.scope.snap.stacking);
    const before = n.scope.calls.length;
    Object.assign(n.scope.snap, { tracking: false, rejected: 1 });
    const goto = n.scope.goto.bind(n.scope);
    n.scope.goto = async (g, s, sig) => (Object.assign(n.scope.snap, { tracking: true, rejected: 0 }), goto(g, s, sig));
    await n.run(20);
    const after = n.scope.calls.slice(before).filter((c) => c !== 'check' && c !== 'wide' && c !== 'tele');
    assert.deepEqual(after, ['stop', 'goto M 1', 'focus', 'start 30']);
    assert.deepEqual(n.scope.violations, []);
  });

  test('a report of no tracking alone does not stop a stack that keeps its subs', async () => {
    const n = night();
    await n.run(35);
    n.scope.snap.tracking = false;
    await n.run(20);
    assert.equal(starts(n.scope).length, 1);
  });

  test('a report that never changes is believed three times, then collected through', async () => {
    const n = night();
    n.scope.snap.tracking = false;
    await n.run(120);
    assert.equal(n.scope.calls.filter((c) => c === 'goto M 1').length, 4);
    assert.ok(n.scope.snap.stacking);
  });
});

describe('autopilot: the weather behind the frames', () => {
  const trails = async (weather: HourForecast[] | undefined, minutes = 90) => {
    const n = night({ weather });
    n.scope.checks = [{ call: 'KEEP' }];
    await n.run(35);
    assert.ok(n.scope.snap.stacking);
    n.scope.checks = [{ call: 'TRACKING', subS: 10 }];
    n.st.checks = rejecting();
    await n.run(minutes);
    assert.deepEqual(n.scope.violations, []);
    return n;
  };
  const night6 = (o: (h: number) => Partial<HourForecast>) => Array.from({ length: 8 }, (_, h) => hour(h, o(h)));

  test('gusts that pass are left to the rejections; gusts that last shorten the sub, once', async () => {
    const passing = await trails(night6((h) => (h < 3 ? { gustKmh: 45 } : {})));
    assert.deepEqual(starts(passing.scope), ['start 30']);
    const lasting = await trails(night6(() => ({ gustKmh: 45 })));
    assert.deepEqual(starts(lasting.scope), ['start 30', 'start 10']);
  });

  test('rejections under forecast cloud are not trails: the sub stays', async () => {
    const n = await trails(night6(() => ({ cloudTotal: 100, cloudLow: 100, gustKmh: 45 })));
    assert.deepEqual(starts(n.scope), ['start 30']);
  });

  test('trails in calm air: the target is acquired again before its sub is blamed', async () => {
    const n = await trails(night6(() => ({})));
    assert.deepEqual(starts(n.scope), ['start 30', 'start 30', 'start 10']);
    assert.equal(n.scope.calls.filter((c) => c === 'goto M 1').length, 2);
  });

  test('most frames rejected under a bright sky are trails, though the kept subs are round', async () => {
    const n = night({ weather: night6(() => ({})) });
    n.scope.checks = [{ call: 'KEEP', shorter: 10 }];
    n.scope.flux = () => 9;
    await n.run(35);
    n.st.checks = rejecting();
    await n.run(90);
    assert.deepEqual(starts(n.scope), ['start 30', 'start 30', 'start 10']);
    // a short burst is left to the scope's rejections
    const burst = night({ weather: night6(() => ({})) });
    burst.scope.checks = [{ call: 'KEEP', shorter: 10 }];
    burst.scope.flux = () => 9;
    await burst.run(35);
    burst.st.checks = rejecting();
    await burst.run(9);
    burst.st.checks = null;
    await burst.run(60);
    assert.deepEqual(starts(burst.scope), ['start 30']);
  });

  test('a tree that moves in front of a running stack is noticed by its light, filed, and the next target taken', async () => {
    const n = night();
    const blocked = (t: number, g: string | null) => g === 'M 1' && t > T0 + 90 * MIN;
    n.scope.sky = (t, g) => (blocked(t, g) ? 'obstruction' : 'clear');
    n.scope.flux = (t, g) => (blocked(t, g) ? 0.9 : 9);
    await n.run(150);
    assert.ok(n.log.includes('hold M 1 obstruction'), n.log.join('; '));
    assert.equal(n.scope.snap.target, 'M 2');
    assert.deepEqual(n.scope.violations, []);
  });

  test('light lost at one sample, or by half, stops nothing', async () => {
    const n = night();
    n.scope.flux = (t) => (t > T0 + 90 * MIN && t < T0 + 95 * MIN ? 1 : t > T0 + 120 * MIN ? 4.5 : 9);
    await n.run(240);
    assert.deepEqual(starts(n.scope), ['start 30']);
  });

  test('nothing kept while the look says clear: one new try, then the target rests, filed as neither cloud nor obstruction', async () => {
    const n = night();
    await n.run(60);
    n.st.checks = rejecting(15, 15);
    await n.run(45);
    assert.deepEqual(n.log.filter((l) => l.startsWith('hold M 1')), ['hold M 1 other']);
    assert.equal(starts(n.scope).length >= 2, true);
    assert.deepEqual(n.scope.violations, []);
  });

  test('without a forecast the measurement still decides, once', async () => {
    const n = await trails(undefined, 200);
    assert.deepEqual(starts(n.scope), ['start 30', 'start 10']);
  });

  test('the forecast alone changes nothing: a clean stack runs on in wind and cloud', async () => {
    const n = night({ weather: night6(() => ({ gustKmh: 60, cloudTotal: 100, cloudLow: 100 })) });
    await n.run(200);
    assert.deepEqual(starts(n.scope), ['start 30']);
    assert.deepEqual(n.log, []);
  });

  test('stars that grow in calm steady air are refocused; in wind the refocus is dismissed', async () => {
    const grow = async (weather: HourForecast[]) => {
      const n = night({ weather });
      await n.run(40);
      n.scope.hfr = 2.6;
      await n.run(25);
      return n.scope.calls.filter((c) => c === 'focus').length;
    };
    assert.equal(await grow(night6(() => ({}))), 2);
    assert.equal(await grow(night6(() => ({ gustKmh: 45 }))), 1);
  });

  test('fading is read from the same stars where they were matched, and widths only against their own meter', async () => {
    const n = night({ weather: night6(() => ({})) });
    // the brightest stars are saturated and hold; the matched ones say three quarters of the light is gone
    n.scope.flux = () => 9;
    n.scope.extra = { light: 1, field: 'a', hfrMeter: 'fit' };
    await n.run(35);
    const holds = () => n.ap.decisions.filter((d) => d.step === 'hold').length;
    assert.equal(holds(), 0);
    n.scope.extra = { light: 0.1, field: 'b', hfrMeter: 'aperture' };
    n.scope.hfr = 4;
    const focused = n.scope.calls.filter((c) => c === 'focus').length;
    await n.run(20);
    assert.equal(holds(), 0, 'another field\'s scale is not this one\'s');
    assert.equal(n.scope.calls.filter((c) => c === 'focus').length, focused, 'another meter is no growth');
    n.scope.extra = { light: 0.1, field: 'a', hfrMeter: 'fit' };
    n.scope.hfr = 2;
    await n.run(20);
    assert.ok(holds() > 0);
  });

  test('subs that could not be read neither clear nor add to the suspicion that the light is gone', () => {
    const run = { ...newRun(target('M 1')), at: 'collect' as const, focused: true, firstChecked: true, gone: 1 };
    const after = (out: Partial<Outcome>) => reduce({ ...freshMemory(), target: run }, { do: 'sample', why: '' }, { ok: true, calls: [], ...out } as Outcome, { now: T0, policy: defaultPolicy(), weather: null }).target!;
    assert.equal(after({ unread: true, rejecting: { rejected: 4, frames: 6 } }).gone, 1);
    assert.equal(after({ transparencyPct: 95 }).gone, 0);
    assert.equal(after({ transparencyPct: 15 }).at, 'look');
  });

  test('a longer sub is not started into wind', () => {
    const run = { ...newRun(target('M 1')), at: 'collect' as const, focused: true };
    const windy = weatherView([hour(0, { gustKmh: 45 })], T0, T0 + MIN);
    const out: Outcome = { ok: true, calls: [{ call: 'LENGTHEN', subS: 60 }] };
    const after = (weather: WeatherView | null) => reduce({ ...freshMemory(), target: run }, { do: 'check', why: '' }, out, { now: T0, policy: defaultPolicy(), weather }).target!;
    assert.equal(after(windy).settings.subS, 30);
    assert.equal(after(null).settings.subS, 60);
  });

  test('the cause of trails', () => {
    assert.equal(trailCause(null).cause, 'unknown');
    assert.equal(weatherView([hour(0)], T0 + 5 * 60 * MIN, T0), null, 'a forecast that does not cover now says nothing');
  });
});

describe('autopilot: who has the scope', () => {
  test('the roof closing interrupts the step under way: abort, park, and nothing moves after it', async () => {
    for (const step of ['goto', 'sweep']) {
      const n = night();
      n.scope.roof = { open: true };
      if (step === 'sweep') n.scope.focus = ['SWEEP'];
      n.scope.hang = step;
      const hung = new Promise<void>((r) => (n.scope.hung = r));
      const going = n.run(25);
      await hung;
      n.scope.roof = { open: false };
      n.scope.hang = null;
      await n.ap.interrupt('the roof is closing');
      await going;
      await n.run(10);
      const after = n.scope.calls.slice(n.scope.calls.indexOf('abort') + 1);
      assert.ok(after.includes('park'), `${step}: ${after.join()}`);
      assert.deepEqual(n.scope.violations, [], step);
      assert.deepEqual(n.log, [], 'the target is not blamed');
    }
  });

  test('a roof nobody can vouch for parks the scope; reopened, the night goes on', async () => {
    const n = night();
    n.scope.roof = { open: true };
    await n.run(60);
    n.scope.roof = { open: null };
    await n.run(10);
    assert.ok(n.scope.snap.parked);
    n.scope.roof = { open: true };
    await n.run(20);
    assert.ok(n.scope.snap.stacking);
    assert.deepEqual(n.scope.violations, []);
  });

  test('just restarted, the roof not answered for yet: a running stack is neither stopped nor parked', async () => {
    const n = night();
    n.scope.roof = { open: true };
    await n.run(60);
    assert.ok(n.scope.snap.stacking);
    const calls = n.scope.calls.length;
    n.scope.roof = { open: null, awaited: true };
    await n.run(2);
    assert.ok(n.scope.snap.stacking);
    assert.equal(n.scope.calls.length, calls, 'nothing is sent');
  });

  test('restarted while the scope still shoots its darks: the stack just started is waited for, then checked', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-')), 'autopilot.json');
    const n = night({ file });
    while (!n.scope.snap.stacking) await n.run(1);
    n.scope.snap.stacking = false;
    n.scope.snap.stacked = 0;
    const calls = n.scope.calls.length;
    const again = night({ file, scope: n.scope });
    await again.run(3);
    assert.equal(n.scope.calls.length, calls, `nothing is sent: ${n.scope.calls.slice(calls).join()}`);
    n.scope.snap.stacking = true;
    await again.run(6);
    assert.deepEqual(n.scope.calls.slice(calls), ['check']);
    assert.equal(again.ap.memory.target?.at, 'collect');
    // one that never shows is begun again
    const m = night({ file: `${file}.2` });
    while (!m.scope.snap.stacking) await m.run(1);
    m.scope.snap.stacking = false;
    const later = night({ file: `${file}.2`, scope: m.scope });
    await later.run(20);
    assert.equal(starts(m.scope).length, 2);
  });

  test('an interruption while it is still reading the situation starts no step', async () => {
    const plan = (): PlanAction => ({ kind: 'target', target: target('M 1'), until: T0 + 300 * MIN, leaving: null });
    for (const how of ['stop', 'takenOver'] as const) {
      let answer!: () => void;
      const reading = new Promise<void>((r) => (answer = r));
      const n = night({ plan });
      (n.ap as unknown as { d: EngineDeps }).d.action = async () => (await reading, plan());
      const tick = n.ap.tick();
      const left = n.ap[how]('the owner');
      answer();
      await Promise.all([tick, left]);
      assert.deepEqual(n.scope.calls, [], how);
    }
  });

  test('the owner taking the controls holds it off until the quiet time is over', async () => {
    const n = night();
    await n.run(40);
    await n.ap.takenOver('GoTo M 42');
    const before = n.scope.calls.length;
    await n.run(25);
    assert.equal(n.scope.calls.length, before);
    assert.ok(n.ap.memory.paused);
    await n.run(20);
    assert.equal(n.ap.memory.paused, null);
    // its stack was left running on the plan's target: kept, not begun again
    assert.equal(n.ap.memory.target?.at, 'collect');
  });

  test('a restart adopts the stack that runs on the target; another one is ended', async () => {
    const n = night();
    await n.run(60);
    const again = night({ scope: n.scope });
    const before = n.scope.calls.length;
    await again.run(4);
    assert.ok(!n.scope.calls.slice(before).some((c) => /stop|goto|start/.test(c)), n.scope.calls.slice(before).join());
    n.scope.snap.target = 'M 99';
    const other = night({ scope: n.scope });
    await other.run(8);
    assert.ok(n.scope.calls.slice(before).includes('stop'));
  });

  test('no duty, nothing done', async () => {
    const n = night();
    n.st.duty = false;
    await n.run(120);
    assert.deepEqual(n.scope.calls, []);
  });
});

describe('autopilot: always', () => {
  test('over random nights: one operation at a time, no blind stack, nothing under a closed roof, one shortening a target', async () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 40; i++) {
      const n = night({ weather: Array.from({ length: 10 }, (_, h) => hour(h, { gustKmh: rnd() * 60, cloudLow: rnd() * 100, cloudTotal: 0 })) });
      n.scope.roof = { open: true };
      const skies: SkyVerdict[] = ['clear', 'clear', 'clear', 'cloud', 'obstruction', 'unknown'];
      let sky: SkyVerdict = 'clear';
      n.scope.sky = () => sky;
      await n.run(7 * 60, () => {
        if (rnd() < 0.03) sky = skies[Math.floor(rnd() * skies.length)];
        if (rnd() < 0.02) n.scope.roof = { open: rnd() < 0.7 ? true : rnd() < 0.5 ? false : null };
        if (rnd() < 0.03) n.scope.fail[['goto', 'focus', 'tele', 'start', 'sweep', 'stop'][Math.floor(rnd() * 6)]] = 1 + Math.floor(rnd() * 3);
        if (rnd() < 0.1) n.scope.focus.push('SWEEP');
        if (rnd() < 0.1) n.scope.sweeps.push({ edge: rnd() < 0.5, recorded: false, confident: rnd() < 0.5 });
        n.st.checks = rnd() < 0.3 ? rejecting() : null;
        n.scope.checks = rnd() < 0.5 ? [{ call: 'TRACKING', subS: 10 }] : [{ call: 'KEEP' }];
      });
      assert.deepEqual(n.scope.violations, [], `night ${i}`);
      assert.ok(n.scope.calls.length < 900, `night ${i}: ${n.scope.calls.length} calls`);
    }
  });
});

describe('autopilot: what the settings switch', () => {
  test('the night left is copied while the next target collects, once, and not when turned off', async () => {
    for (const on of [true, false]) {
      const p = defaultPolicy();
      p.steps.transferDuringNight = on;
      const at = T0 + 90 * MIN;
      const plan = (t: number): PlanAction => ({ kind: 'target', target: target(t < at ? 'M 1' : 'M 2'), until: T0 + 300 * MIN, leaving: null });
      const n = night({ plan, policy: p });
      await n.run(80);
      assert.equal(n.st.sent, 0);
      await n.run(100);
      assert.equal(n.st.sent, on ? 1 : 0);
      assert.deepEqual(n.scope.violations, []);
    }
  });

  test('a hung telescope is rebooted once a night, where the driver allows it', async () => {
    const n = night();
    let reboots = 0;
    (n.scope as { reboot: unknown }).reboot = async () => void reboots++;
    n.scope.fail.goto = 3;
    await n.run(60);
    assert.equal(reboots, 1);
    assert.ok(n.scope.snap.stacking, 'the same target is collected after it');
    n.scope.snap.stacking = false;
    n.scope.fail.goto = 50;
    await n.ap.stop('test');
    await n.run(60);
    assert.ok(reboots <= 2);
  });

  test('it switches the telescope off at the end only when asked, and only when everything is copied', async () => {
    for (const [on, left, want] of [[true, 0, 1], [false, 0, 0], [true, 2, 0]] as const) {
      const p = defaultPolicy();
      p.steps.shutdownAtEnd = on;
      const n = night({ policy: p });
      let offs = 0;
      n.scope.shutdown = async () => void (offs++, (n.scope.snap.connected = false));
      (n.ap as unknown as { d: EngineDeps }).d.untransferred = async () => left;
      await n.run(400);
      assert.equal(offs, want, `on=${on} left=${left}`);
      assert.ok(n.scope.snap.parked);
    }
  });

  test('what is left of a night outlives the date turning over', async () => {
    const n = night();
    let date = '2026-12-21';
    (n.ap as unknown as { d: EngineDeps }).d.night = () => date;
    await n.run(30);
    n.st.duty = false;
    n.scope.roof = { open: false };
    n.scope.snap = { ...n.scope.snap, parked: true, stacking: false };
    n.ap.memory = { ...n.ap.memory, errand: 'transfer', target: null };
    date = '2026-12-22';
    await n.run(3);
    assert.equal(n.st.sent, 1);
    assert.equal(n.scope.snap.connected, false);
  });

  test('a night whose roof is closed is closed out past dawn, once its transfers are finished', async () => {
    const n = night();
    await n.run(60);
    n.scope.roof = { open: false };
    await n.ap.roofChanged(false);
    n.st.transfers = 1;
    await n.run(5);
    assert.ok(n.scope.snap.parked);
    n.st.duty = false;
    await n.ap.closeOut('end time reached');
    n.scope.calls.length = 0;
    await n.run(5);
    assert.ok(n.ap.finishing, 'before dawn the roof may open again');
    n.st.pastDawn = true;
    await n.run(5);
    assert.ok(n.ap.finishing, 'a transfer still runs');
    n.st.transfers = 0;
    await n.run(3);
    assert.equal(n.ap.finishing, false);
    assert.equal(n.ap.memory.closingOut, null);
    assert.deepEqual(n.scope.calls, ['disconnect']);
    await n.ap.stop('test');
  });

  test('a roof that closes in the middle of the night and opens again: the night goes on', async () => {
    const n = night();
    await n.run(60);
    n.scope.roof = { open: false };
    await n.ap.roofChanged(false);
    await n.run(30);
    assert.ok(n.scope.snap.parked);
    assert.ok(!n.ap.decisions.some((d) => d.step === 'finish'));
    n.scope.roof = { open: true };
    await n.ap.roofChanged(true);
    await n.run(40);
    assert.ok(n.scope.snap.stacking);
    assert.deepEqual(n.scope.violations, []);
  });

  test('shadow mode says what it would do and sends nothing', async () => {
    const n = night({ plan: () => ({ kind: 'target', target: target('M 1'), until: T0 + 300 * MIN, leaving: null }) });
    n.scope.snap = { ...n.scope.snap, connected: true, parked: false };
    assert.equal((await n.ap.wouldDo()).step.do, 'goto');
    n.scope.snap = { ...n.scope.snap, stacking: true, target: 'M 1', stacked: 30 };
    assert.equal((await n.ap.wouldDo()).step.do, 'idle');
    n.st.checks = { focus: 'due', focusWhy: 'colder', rejecting: null, lines: [] } as SessionChecks;
    assert.equal((await n.ap.wouldDo()).step.do, 'stop');
    n.scope.snap.target = 'M 99';
    assert.equal((await n.ap.wouldDo()).step.do, 'stop');
    assert.deepEqual(n.scope.calls, []);
    assert.equal(n.ap.memory.target, null);
  });
});

describe('autopilot: rules and policy', () => {
  test('the focus drift level sets how soon a refocus is due, and the star-growth rule with it', () => {
    const p = defaultPolicy();
    assert.equal(p.focusDrift, 'balanced');
    assert.deepEqual(atDriftLevel(p, 'balanced'), p, 'balanced is what the autopilot did before the setting');
    const eager = atDriftLevel(p, 'eager');
    assert.equal(eager.rules.find((r) => r.id === 'hfr')!.when[0].value, 10);
    assert.deepEqual(eager.rules.slice(1), p.rules.slice(1));
    assert.deepEqual(atDriftLevel(eager, 'balanced'), p);
    assert.ok(DRIFT_LEVELS.eager.ready.modelShare < 1 && DRIFT_LEVELS.relaxed.ready.modelShare > 1);
    assert.equal(atDriftLevel({ ...p, rules: [] }, 'eager').rules.length, 0, 'a removed rule stays removed');
  });

  test('a rule needs its samples in a row, its cooldown, and facts that are known', () => {
    const rule = { ...defaultPolicy().rules[0], samples: 2, cooldownMin: 10, maxPerTarget: 2 };
    let states = {};
    const at = (min: number, facts: object, t = 'a') => {
      const r = evaluateRules([rule], facts, states, { now: min * MIN, target: t });
      states = r.states;
      return r.fired.length;
    };
    const bad = { hfrRisePct: 20, starLossPct: 0 };
    assert.deepEqual([at(0, bad), at(1, {}), at(2, bad), at(3, bad)], [0, 0, 0, 1]);
    assert.deepEqual([at(4, bad), at(5, bad), at(14, bad), at(30, bad), at(31, bad)], [0, 0, 1, 0, 0]);
    assert.equal(at(50, bad, 'b') + at(51, bad, 'b'), 1);
  });

  test('defaults are complete, and a policy with an unknown fact or action is refused', () => {
    const p = defaultPolicy();
    assert.equal(p.steps.wideLook, true);
    assert.equal(p.thresholds.batteryStopPct, 10);
    const rule = p.rules[0];
    assert.throws(() => PolicySchema.parse({ rules: [{ ...rule, then: 'delete' }] }));
    assert.throws(() => PolicySchema.parse({ rules: [{ ...rule, when: [{ fact: 'x', op: '<', value: 1 }] }] }));
  });

  test('decide is pure: the same situation gives the same step and leaves its input alone', () => {
    const m = Object.freeze({ ...freshMemory() });
    const s = { now: T0, night: 'n', pastDawn: false, onDuty: true, snap: new Scope().snapshot(), action: null, leadMs: 0, checks: null, quality: null, roof: null, transfers: 0, weather: null, policy: defaultPolicy(), fired: [], panel: null };
    assert.deepEqual(decide(s, m), decide(s, m));
  });
});
