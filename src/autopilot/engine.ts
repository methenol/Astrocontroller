/**
 * The autopilot: runs the night plan without an LLM. One step at a time: read the situation,
 * decide() the next step, carry it out on the telescope, reduce() what it taught, save, again.
 *
 * It holds no judgement of its own (that is decide.ts) and no telescope knowledge (that is the
 * driver's OperatorDevice). What it owns is the carrying out: one operation at a time, a time limit
 * and an abort on each, the state kept across a restart, and the log of what was decided and why.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { errMsg, logger } from '../log.js';
import { estop } from '../safety/estop.js';
import { SafeEmitter } from '../util/events.js';
import { writeFileAtomic } from '../util/fs.js';
import { sameFilter } from '../astro/acquisition/devices.js';
import type { PlanAction, SessionChecks } from '../night/service.js';
import { decide, freshMemory, holdMinutes, isStartedBefore, newRun, reduce, START_SHOWS_MS, type Memory, type Outcome, type RoofView, type Situation, type Step } from './decide.js';
import type { GotoSpec, Look, OperatorDevice, SubStats } from './device.js';
import { loadPolicy, type Facts, type Policy, type Rule } from './policy.js';
import { evaluateRules, type RuleStates } from './rules.js';
import { trailCause, type WeatherView } from './weather.js';

const log = logger('autopilot');
const MIN = 60_000;
const TICK_MS = 15_000;
/** a step that failed is not repeated sooner than this */
const RETRY_MS = 30_000;
const LOG_KEPT = 400;
/** steps in one tick at most: a chain of quick steps runs on, a loop does not */
const MAX_CHAIN = 12;

const LIMIT_MIN: Partial<Record<Step['do'], number>> = { connect: 15, prepare: 8, goto: 12, look: 5, focus: 15, autofocus: 8, sweep: 25, quality: 5, shutdown: 3, transfer: 5, dark: 40, start: 10, check: 8, sample: 8, recover: 10, reboot: 8, stop: 5, park: 8, close: 10, calibrate: 25 };

export interface Decision {
  at: number;
  step: Step['do'];
  target?: string;
  why: string;
  /** what came of it; absent while it runs, or in shadow mode */
  result?: string;
  failed?: boolean;
  image?: string;
  /** the forecast it was weighed with */
  weather?: string;
}

export interface QualityView {
  status: 'running' | 'done' | 'failed' | 'cancelled';
  settings: { filter: string; gain: number; subS: number } | null;
}

export interface EngineDeps {
  device: OperatorDevice;
  night(): string | null;
  pastDawn(): boolean;
  action(): Promise<PlanAction | null>;
  leadMs(): number;
  checks(): SessionChecks | null;
  /** the forecast from now until a target's block ends */
  weather?(until: number): WeatherView | null;
  /** pointing and device facts for the rules */
  facts?(): Facts;
  quality: { view(target: string): QualityView | null; begin(name: string, refresh: boolean): Promise<boolean> };
  calibration: { begin(field: string): Promise<void>; skip(why: string): Promise<void> };
  /** null: Starfront's autonomous nights are off */
  roof?(): RoofView | null;
  panel?(projectId: string): { goto: GotoSpec; minutes: number; complete: boolean } | null;
  startNative?(projectId: string): Promise<void>;
  hold(target: string, o: { cause: 'cloud' | 'obstruction' | 'other'; minutes: number; skip: boolean; reason: string }): Promise<void>;
  /** the night's sessions not in the library yet; a transfer hold is the caller's to respect */
  transfer(why: string, o?: { exceptRunning?: string | null }): Promise<string>;
  /** sessions on the scope that are not in the library: it is not switched off with any left */
  untransferred?(): Promise<number>;
  /** transfers queued or running, and an end to them (they resume later, copied files are skipped) */
  transfers?(): number;
  cancelTransfers?(): void;
  note(text: string, target?: string): void;
  notify(text: string): void;
  onDuty(): boolean;
  policy?(): Policy;
  now?(): number;
  file?: string;
}

interface Saved {
  memory: Memory;
  rules: RuleStates;
  fired: Rule[];
  baseline: Baseline | null;
}
/** a target's first good subs: what its later ones are measured against */
interface Baseline {
  key: string;
  stars: number | null;
  hfrPx: number | null;
  flux: number | null;
  hfrMeter?: string;
  light?: number | null;
  field?: string | null;
}

export class Autopilot extends SafeEmitter {
  memory: Memory = freshMemory();
  readonly decisions: Decision[] = [];
  private rules: RuleStates = {};
  private fired: Rule[] = [];
  private baseline: Baseline | null = null;
  private running = false;
  private stepNow: Step | null = null;
  private abort: AbortController | null = null;
  private settled: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private retryAt = 0;
  /** counts the interruptions: one that lands while the situation is being read has no step to abort yet */
  private interrupts = 0;
  /** the pause is the owner's use of the controls, not a Pause or a rule */
  private tookOver = false;
  private rain: (() => boolean | null) | null = null;
  private panelUntil: { name: string; until: number } | null = null;
  private readonly now: () => number;
  private readonly file: string;

  constructor(private readonly d: EngineDeps) {
    super();
    this.now = d.now ?? Date.now;
    this.file = d.file ?? path.join(config.paths.data, 'autopilot.json');
    this.load();
  }

  // ---------------------------------------------------------------- control
  get active(): boolean {
    return this.timer !== null;
  }

  /** Take over the night. What the scope is doing is read first: a stack on the plan's target is kept. */
  start(tickMs = TICK_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.timer.unref?.();
    void this.tick();
  }

  /**
   * Let go of the night (a hand-over to the agent, the duty's end). The step under way is aborted
   * and waited for, so that nobody else commands the scope while it is still being told to do
   * something; a running stack is left running.
   */
  async stop(why: string): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.interrupt(why);
    // whoever has the scope next may leave it anywhere: the next start reads it afresh
    this.memory = { ...freshMemory(this.memory.night), failedTargets: this.memory.failedTargets, skyWaitUntil: this.memory.skyWaitUntil };
    this.save();
  }

  /** The process is ending: the clock stops and the state stays as it is saved, for the next start. */
  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort?.abort(new Error('shutting down'));
  }

  /** End the step under way and wait until it has let go. */
  async interrupt(why: string): Promise<void> {
    this.interrupts++;
    this.abort?.abort(new Error(why));
    await this.settled;
  }

  /** The owner used the controls: hold off, and resume by itself after the policy's quiet time. */
  async takenOver(what: string): Promise<void> {
    const quiet = this.policy().thresholds.takeoverMin;
    const until = quiet ? this.now() + quiet * MIN : null;
    // already theirs: every further press only starts the quiet time again (none restarts a pause without an end)
    if (this.memory.paused && this.tookOver) {
      this.memory = { ...this.memory, paused: { ...this.memory.paused, until } };
      return;
    }
    this.tookOver = true;
    // a scope in use is not switched off under its owner's hands
    const errand = this.memory.errand === 'power-off' ? null : this.memory.errand;
    this.memory = { ...this.memory, errand, paused: { why: `you have the controls (${what})`, until }, target: null };
    this.record({ at: this.now(), step: 'pause', why: `you have the controls (${what})` });
    this.save();
    await this.interrupt('the owner took the controls');
  }

  pause(why: string): void {
    this.tookOver = false;
    this.memory = { ...this.memory, paused: { why, until: null } };
    this.save();
  }

  resume(): void {
    estop.assertClear();
    // the scope may have been moved meanwhile: the target is acquired again unless its stack still runs
    this.tookOver = false;
    this.memory = { ...this.memory, paused: null, needsYou: null, target: null, closed: false, closeTries: 0 };
    this.retryAt = 0;
    this.save();
    this.nudge();
  }

  /** The duty is over: stop, park, transfer, then let go of the clock. */
  async closeOut(why: string, o: { shutdown?: boolean } = {}): Promise<void> {
    await this.interrupt(why);
    this.memory = { ...this.memory, thenShutdown: !!o.shutdown, closingOut: why, target: null, paused: null };
    this.save();
    this.start();
  }

  /** The night is over and its roof closed: copy what is missing, then release the scope. */
  fetchNight(): void {
    this.memory = { ...this.memory, errand: 'transfer' };
    this.save();
    this.start();
  }

  /** The roof changed. Closing ends the step under way at once; reopened, the copying stops and the night goes on. */
  async roofChanged(open: boolean): Promise<void> {
    if (!open) await this.interrupt('the roof is closing');
    else {
      this.d.cancelTransfers?.();
      this.memory = { ...this.memory, errand: null, closed: false };
      this.save();
    }
    this.retryAt = 0;
    this.nudge();
  }

  /** It still has a scope to put away or a night to copy, duty or not. */
  get finishing(): boolean {
    return !!this.memory.closingOut || !!this.memory.errand;
  }

  /** Something changed (the plan, the roof, an event): look again now rather than at the next tick. */
  nudge(): void {
    if (this.timer) void this.tick();
  }

  snapshot = () => this.d.device.snapshot();
  get ownDarks(): boolean {
    return this.d.device.ownDarks();
  }

  status() {
    return { active: this.active, night: this.memory.night, step: this.stepNow ? { do: this.stepNow.do, why: this.stepNow.why } : null, target: this.memory.target ? { name: this.memory.target.displayName, goto: this.memory.target.goto.name, at: this.memory.target.at, settings: this.memory.target.settings } : null, paused: this.memory.paused, needsYou: this.memory.needsYou, last: this.decisions[this.decisions.length - 1] ?? null };
  }

  // ---------------------------------------------------------------- the loop
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let release!: () => void;
    this.settled = new Promise((r) => (release = r));
    try {
      for (let i = 0; i < MAX_CHAIN; i++) {
        if (estop.engaged) return this.idle({ do: 'idle', why: 'the E-Stop is engaged' });
        const before = this.interrupts;
        const s = await this.situation();
        // interrupted meanwhile: what was read is out of date, and the scope may be someone else's now
        if (before !== this.interrupts) return;
        // a new night starts from nothing learned about the last one's sky
        if (s.night && s.night !== this.memory.night) {
          // what is left of the last night (a scope to park, a card to copy) outlives it
          const { paused, closingOut, errand, thenShutdown } = this.memory;
          this.memory = { ...freshMemory(s.night), paused, closingOut, errand, thenShutdown };
          this.rules = {};
          this.fired = [];
          this.baseline = null;
        }
        if (this.memory.paused?.until && this.now() >= this.memory.paused.until) {
          this.tookOver = false;
          this.memory = { ...this.memory, paused: null, target: null };
        }
        const step = decide(s, this.memory);
        if (step.do === 'idle') return this.idle(step);
        if (this.now() < this.retryAt && !(step.do === 'stop' || step.do === 'park')) return;
        const ok = await this.carryOut(step, s);
        if (!ok) return;
      }
    } catch (e) {
      log.warn(`autopilot: ${errMsg(e)}`);
    } finally {
      this.running = false;
      release();
      this.emit('state', this.status());
    }
  }

  /**
   * What it would do now, for shadow mode beside an agent night: nothing is sent, nothing is
   * remembered. The agent's running stack on the plan's target is taken as its own, checked and
   * focused; a scope that is not stacking is one it would acquire the target with.
   */
  async wouldDo(): Promise<{ step: Step; situation: Situation }> {
    const s = await this.situation();
    const m: Memory = { ...freshMemory(s.night), prepared: true };
    const on = s.action?.kind === 'stay' || s.action?.kind === 'target' ? decide(s, m) : null;
    if (on?.do === 'adopt' && s.action && 'target' in s.action) m.target = { ...newRun(s.action.target, s.panel?.goto, s.panel?.until ?? null), at: 'collect', focused: true, firstChecked: true, startedAt: s.now, lastSampleAt: s.now };
    return { step: m.target ? decide(s, m) : (on ?? decide(s, m)), situation: s };
  }

  /** The Rain Guard's alarm, which lives with the web server. */
  setRainAlarm(read: () => boolean | null): void {
    this.rain = read;
  }

  private idle(step: Step): void {
    const last = this.decisions[this.decisions.length - 1];
    this.stepNow = step;
    if (last?.step !== 'idle' || last.why !== step.why) this.record({ at: this.now(), step: 'idle', target: this.memory.target?.displayName, why: step.why });
  }

  private async situation(): Promise<Situation> {
    const action = await this.d.action();
    const t = action?.kind === 'target' || action?.kind === 'stay' ? action.target : null;
    let panel: Situation['panel'] = null;
    if (t?.mosaic?.execution === 'panels') {
      const run = this.memory.target;
      // a panel is kept for the minutes it was given: asked every tick, two near-equal panels would trade places
      if (run?.key === t.key && this.panelUntil && this.panelUntil.name === run.goto.name && this.now() < this.panelUntil.until) panel = { goto: run.goto, until: this.panelUntil.until, complete: false };
      else {
        const p = this.d.panel?.(t.mosaic.projectId) ?? null;
        if (p) {
          panel = { goto: p.goto, until: this.now() + p.minutes * MIN, complete: p.complete };
          this.panelUntil = { name: p.goto.name, until: panel.until };
        }
      }
    }
    return {
      now: this.now(),
      night: this.d.night(),
      pastDawn: this.d.pastDawn(),
      onDuty: this.d.onDuty(),
      snap: this.d.device.snapshot(),
      action,
      leadMs: this.d.leadMs(),
      checks: this.d.checks(),
      quality: t ? this.d.quality.view(t.key) : null,
      roof: this.d.roof?.() ?? null,
      weather: this.d.weather?.(action && 'until' in action && action.until ? action.until : this.now()) ?? null,
      transfers: this.d.transfers?.() ?? 0,
      can: { reboot: !!this.d.device.reboot, shutdown: !!this.d.device.shutdown },
      policy: this.policy(),
      fired: this.fired,
      panel,
    };
  }

  private async carryOut(step: Step, s: Situation): Promise<boolean> {
    this.stepNow = step;
    const entry: Decision = { at: this.now(), step: step.do, target: step.do === 'goto' ? step.goto.name : this.memory.target?.displayName, why: step.why, weather: s.weather?.line };
    this.record(entry);
    this.emit('state', this.status());
    const abort = new AbortController();
    this.abort = abort;
    const limit = LIMIT_MIN[step.do];
    const timer = limit ? setTimeout(() => abort.abort(new Error(`${step.do} took over ${limit} min`)), limit * MIN) : null;
    timer?.unref?.();
    let out: Outcome;
    try {
      const r = await this.act(step, s, abort.signal);
      abort.signal.throwIfAborted();
      out = r.out;
      entry.result = r.line;
      entry.image = r.image;
    } catch (e) {
      out = { ok: false, error: errMsg(e) };
      entry.result = errMsg(e);
      entry.failed = true;
      log.warn(`autopilot: ${step.do} failed: ${errMsg(e)}`);
    } finally {
      if (timer) clearTimeout(timer);
      this.abort = null;
    }
    const interrupted = abort.signal.aborted;
    // interrupted is not failed: the target is not blamed for the roof, the owner or a hand-over
    // the process is ending: the scope is left as it is, a running stack included
    if (interrupted && /shutting down/.test(errMsg(abort.signal.reason))) return false;
    if (interrupted && !/took over/.test(errMsg(abort.signal.reason))) {
      await this.d.device.abort().catch((e) => log.warn(`autopilot: abort: ${errMsg(e)}`));
      if (this.memory.target) this.memory = { ...this.memory, target: null };
      this.save();
      return false;
    }
    if (interrupted) await this.d.device.abort().catch((e) => log.warn(`autopilot: abort: ${errMsg(e)}`));
    const needed = this.memory.needsYou;
    this.memory = reduce(this.memory, step, out, { now: this.now(), policy: s.policy, weather: s.weather, canShutdown: s.can?.shutdown && !s.roof });
    if (this.memory.needsYou && this.memory.needsYou !== needed) this.d.notify(`needs you: ${this.memory.needsYou}`);
    if ('rule' in step && step.rule) this.fired = this.fired.filter((r) => r.id !== step.rule!.id);
    this.retryAt = out.ok ? 0 : this.now() + RETRY_MS;
    this.save();
    this.emit('decision', entry);
    return out.ok;
  }

  private async act(step: Step, s: Situation, signal: AbortSignal): Promise<{ out: Outcome; line?: string; image?: string }> {
    const d = this.d.device;
    const run = this.memory.target;
    const ok: Outcome = { ok: true };
    const looked = (look: Look) => ({ out: { ok: true, look } as Outcome, line: `${look.verdict}: ${look.why}`, image: look.image });
    switch (step.do) {
      case 'connect':
        await d.connect(signal);
        return { out: ok, line: 'connected' };
      case 'disconnect':
        await d.disconnect();
        return { out: ok };
      case 'prepare':
        await d.prepare(signal);
        return { out: ok, line: 'ready' };
      case 'recover':
        return { out: ok, line: await d.recover(signal) };
      case 'reboot':
        if (!d.reboot) throw new Error('this telescope is not rebooted by the autopilot');
        await d.reboot(signal);
        return { out: ok };
      case 'goto': {
        const g = await d.goto(step.goto, step.settings, signal);
        return { out: { ok: true, solved: g.solved }, line: g.why };
      }
      case 'look':
        return looked(await this.look(run?.goto.name ?? '', s.policy, signal));
      case 'focus': {
        const f = await d.applyFocus(signal);
        return { out: { ok: true, focus: { decision: f.decision, ...f.sweep } }, line: f.line };
      }
      case 'autofocus':
        await d.autofocus(signal);
        return { out: ok };
      case 'sweep': {
        const w = await d.sweep(step.center, signal);
        return { out: { ok: true, sweep: { edge: w.edge, best: w.best, recorded: w.observation.recorded, confident: w.observation.confident } }, line: w.observation.line };
      }
      case 'quality': {
        if (!run) throw new Error('no target to measure');
        if (run.at === 'quality') {
          const begun = await this.d.quality.begin(run.settings.name ?? run.goto.name, run.settings.measure === 'refresh');
          if (begun) return { out: { ok: true, quality: { status: 'running', settings: null } }, line: 'measuring' };
        }
        const last = this.d.quality.view(run.key) ?? { status: 'done' as const, settings: null };
        // the last measurement may have been the other filter's of an SHO target
        const q = run.leg && last.settings && !sameFilter(last.settings.filter, run.settings.filter) ? { ...last, settings: null } : last;
        return { out: { ok: true, quality: q }, line: q.settings ? `collect with ${q.settings.filter} gain ${q.settings.gain} ${q.settings.subS}s` : `${q.status}: the plan's settings stand` };
      }
      case 'dark':
        if (!run?.settings.dark) throw new Error('no dark to take');
        await d.captureDark(run.settings.dark, signal);
        return { out: ok };
      case 'start':
        if (!run) throw new Error('no target to stack');
        if (run.native) {
          if (!this.d.startNative) throw new Error('this telescope has no mosaic of its own');
          await this.d.startNative(run.native);
        } else await d.startStack(run.settings, signal);
        return { out: ok, line: `${run.settings.filter ?? ''} ${run.settings.subS ? `${run.settings.subS}s` : ''}`.trim() || undefined };
      case 'check':
      case 'sample':
        return this.sample(step.do, s, signal);
      case 'adopt': {
        const a = s.action;
        if (!a || (a.kind !== 'stay' && a.kind !== 'target')) throw new Error('nothing to adopt');
        const r = newRun(a.target, s.panel?.goto, s.panel?.until ?? null);
        // begun just before a restart: its settings are the ones it was started with, and its first subs are still to be checked
        const begun = isStartedBefore(this.memory.startedBefore, a.target) ? this.memory.startedBefore : null;
        if (begun) r.settings = begun.settings;
        return { out: { ok: true, run: { ...r, at: 'collect', focused: true, firstChecked: !begun, startedAt: this.now(), lastSampleAt: null } }, line: 'the running stack is kept' };
      }
      case 'stop':
        await d.stopStack();
        return { out: ok };
      case 'hold': {
        this.d.note(`${run?.displayName ?? step.key}: ${step.why}`, run?.goto.name);
        const minutes = holdMinutes(this.memory, step, s.policy);
        await this.d.hold(run?.settings.name ?? step.key, { cause: step.cause, minutes, skip: !!step.skip, reason: step.why });
        return { out: ok, line: step.skip ? 'skipped tonight' : `held ${minutes} min (${step.cause})` };
      }
      case 'calibrate':
        return this.calibrate(step, s, signal, looked);
      case 'skip-calibration':
        await this.d.calibration.skip(step.why);
        return { out: ok };
      case 'park':
        await d.park();
        return { out: ok, line: 'parked' };
      case 'finish':
        return { out: ok, line: 'the night is closed' };
      case 'close': {
        await d.stopStack().catch((e) => log.warn(`autopilot: stopping the stack before the park: ${errMsg(e)}`));
        await d.park();
        // the park is what makes the scope safe: a transfer that cannot start does not undo it
        const t = await this.d.transfer(step.why).catch((e) => `transfer: ${errMsg(e)}`);
        return { out: ok, line: `parked; ${t}` };
      }
      case 'transfer':
        // the session still being written is left for later
        return { out: ok, line: await this.d.transfer(step.why, { exceptRunning: s.snap.stacking ? s.snap.target : null }) };
      case 'shutdown': {
        if (!d.shutdown) throw new Error('this telescope is not switched off by the autopilot');
        const left = (await this.d.untransferred?.()) ?? 0;
        if (left > 0) {
          this.d.notify(`the telescope is left on: ${left} session${left === 1 ? ' is' : 's are'} still not in the library`);
          return { out: ok, line: 'left on: not everything is copied' };
        }
        await d.shutdown();
        return { out: ok, line: 'switched off' };
      }
      case 'notify':
        this.d.notify(step.why);
        return { out: ok };
      case 'dismiss':
        return { out: ok };
      case 'pause':
        this.d.notify(`autopilot paused: ${step.why}`);
        return { out: ok };
      case 'idle':
        return { out: ok };
    }
  }

  /** Stars in the tele win over anything the wide frame suggests. */
  private async look(target: string, policy: Policy, signal: AbortSignal): Promise<Look> {
    const tele = await this.d.device.teleLook(target, signal);
    if (tele.verdict === 'clear' || !policy.steps.wideLook) return tele;
    const wide = await this.d.device.wideLook(signal);
    if (wide.verdict === 'clear' || wide.verdict === 'unknown') return { ...tele, why: `${tele.why}; wide: ${wide.why}` };
    return { ...wide, why: `${wide.why}; tele: ${tele.why}`, image: wide.image ?? tele.image };
  }

  private async calibrate(step: Extract<Step, { do: 'calibrate' }>, s: Situation, signal: AbortSignal, looked: (l: Look) => { out: Outcome; line: string; image?: string }) {
    const d = this.d.device;
    const ok: Outcome = { ok: true };
    if (step.at === 'goto') return { out: ok, line: (await d.goto({ name: step.gotoName }, {}, signal)).why };
    if (step.at === 'look') return looked(await this.look(step.gotoName, s.policy, signal));
    if (step.at === 'focus') {
      await d.autofocus(signal);
      const w = await d.sweep(null, signal);
      if (!w.observation.recorded) throw new Error(`the reference sweep was not good: ${w.observation.why ?? ''}`);
      return { out: ok, line: w.observation.line };
    }
    await this.d.calibration.begin(step.gotoName);
    return { out: ok, line: 'sweeping every filter' };
  }

  private async sample(kind: 'check' | 'sample', s: Situation, signal: AbortSignal): Promise<{ out: Outcome; line?: string; image?: string }> {
    const run = this.memory.target;
    const rejecting = s.checks?.rejecting ?? null;
    const read = () =>
      this.d.device.subs(signal).catch((e) => {
        if (!signal.aborted) log.info(`autopilot: subs not read: ${errMsg(e)}`);
        return null;
      });
    // once more: a fetch that failed on the link says nothing about the sky
    const subs = (await read()) ?? (signal.aborted ? null : await read());
    const key = run && `${run.key}/${run.settings.filter}/${run.settings.subS}/${run.settings.gain ?? ''}`;
    if (key && subs && this.baseline?.key !== key) this.baseline = { key, stars: subs.stars, hfrPx: subs.hfrPx, flux: subs.flux ?? null, hfrMeter: subs.hfrMeter, light: subs.light, field: subs.field };
    // the full check reads raw subs: the first one, and whenever most frames are being rejected
    const calls = kind === 'check' || rejecting ? await this.d.device.check(signal) : [];
    const facts = this.factsOf(s, subs);
    const r = evaluateRules(s.policy.rules, facts, this.rules, { now: this.now(), target: run?.key ?? null });
    this.rules = r.states;
    this.fired = [...this.fired.filter((f) => !r.fired.some((x) => x.id === f.id)), ...r.fired];
    const line = [subs ? `${subs.stars ?? '?'} stars, HFR ${subs.hfrPx?.toFixed(1) ?? '?'} px${facts.transparencyPct !== undefined ? `, star brightness ${Math.round(facts.transparencyPct)}% of the first subs` : ''}${facts.effectivePct !== undefined ? `, worth ${facts.effectivePct}% of this field's best` : ''}${facts.driftPx !== undefined ? `, drift ${facts.driftPx} px per sub` : ''}` : 'the subs could not be read', calls.map((c) => c.call).join(', '), rejecting ? `${rejecting.rejected} of ${rejecting.frames} rejected${calls.some((c) => c.call === 'TRACKING') ? ` (trails; ${trailCause(s.weather).why})` : ''}` : '', r.fired.length ? `rule: ${r.fired.map((x) => x.name).join('; ')}` : ''].filter(Boolean).join('; ');
    return { out: { ok: true, calls, rejecting, transparencyPct: facts.transparencyPct, unread: !subs }, line, image: subs?.image };
  }

  private factsOf(s: Situation, subs: SubStats | null): Facts {
    const b = this.baseline;
    const run = this.memory.target;
    const f: Facts = { ...(this.d.facts?.() ?? {}) };
    const put = (k: keyof Facts, v: number | null | undefined) => {
      if (typeof v === 'number' && Number.isFinite(v)) f[k] = v;
    };
    put('batteryPct', s.snap.batteryPct);
    put('storageFreeMB', s.snap.storageFreeMB);
    if (subs && b?.hfrPx && subs.hfrPx !== null && subs.hfrMeter === b.hfrMeter) put('hfrRisePct', (subs.hfrPx / b.hfrPx - 1) * 100);
    if (subs && b?.stars && subs.stars !== null) put('starLossPct', (1 - subs.stars / b.stars) * 100);
    put('altitudeDeg', s.snap.altDeg);
    const rain = this.rain?.();
    if (rain !== null && rain !== undefined) put('rainAlarm', rain ? 1 : 0);
    // the same stars when they are found again; the brightest ones' rank stands in under a cloud that hides most of them
    if (subs?.light && b?.light && subs.field === b.field) put('transparencyPct', (subs.light / b.light) * 100);
    else if (subs?.flux && b?.flux) put('transparencyPct', (subs.flux / b.flux) * 100);
    put('effectivePct', subs?.effectivePct);
    put('driftPx', subs?.driftPx);
    put('roundness', subs?.roundness);
    put('gustKmh', s.weather?.gustKmh);
    put('cloudPct', s.weather?.cloudPct);
    if (s.checks) put('rejectPct', s.checks.rejecting ? (100 * s.checks.rejecting.rejected) / s.checks.rejecting.frames : undefined);
    if (run?.startedAt) put('minutesOnTarget', (this.now() - run.startedAt) / MIN);
    return f;
  }

  private policy(): Policy {
    return this.d.policy?.() ?? loadPolicy();
  }

  // ---------------------------------------------------------------- record and persistence
  private record(e: Decision): void {
    this.decisions.push(e);
    if (this.decisions.length > LOG_KEPT) this.decisions.splice(0, this.decisions.length - LOG_KEPT);
  }

  private load(): void {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Saved>;
      if (!v.memory || typeof v.memory !== 'object') return;
      // the target is not carried over a restart: the scope is read, and its stack adopted or not
      const t = v.memory.target;
      const until = t?.at === 'collect' && !t.firstChecked && t.startedAt ? t.startedAt + START_SHOWS_MS : 0;
      const startedBefore = t && this.now() < until ? { key: t.key, settings: t.settings, until } : (v.memory.startedBefore ?? null);
      this.memory = { ...freshMemory(), ...v.memory, startedBefore, target: null, prepared: false, calibration: null };
      this.rules = v.rules ?? {};
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`ignoring an unreadable ${this.file}: ${errMsg(e)}`);
    }
  }

  private save(): void {
    try {
      writeFileAtomic(this.file, JSON.stringify({ memory: this.memory, rules: this.rules, fired: this.fired, baseline: this.baseline } satisfies Saved, null, 1));
    } catch (e) {
      log.warn(`cannot save the autopilot's state: ${errMsg(e)}`);
    }
  }
}
