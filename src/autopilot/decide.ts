/**
 * The autopilot's judgement, as two pure functions: decide() says the next step from what is known,
 * reduce() says what is known after the step. Neither touches the telescope, the clock or a file,
 * so a whole night can be simulated, and shadow mode is decide() with nothing carried out.
 *
 * The order of the target procedure is the agent's (night/procedure.ts P2/P3): GoTo, look, focus,
 * measure, dark, stack, first check. A stack is only ever started from the step after a focus that
 * was confirmed, which is what keeps "never stack on an unconfirmed focus" true by construction.
 */
import type { CheckCall } from '../astro/acquisition/check.js';
import type { ActionTarget, PlanAction, SessionChecks } from '../night/service.js';
import type { TargetSettings } from '../night/procedure.js';
import type { GotoSpec, Look, ScopeSnapshot } from './device.js';
import type { Policy, Rule } from './policy.js';
import { trailCause, type WeatherView } from './weather.js';

const MIN = 60_000;
/** sweeps re-centred while the sharpest position is on the edge */
const MAX_RECENTRES = 3;
/** a second look at a sky that hid the target: only what is still there is filed */
const SECOND_LOOK_MS = 4 * MIN;
/** steps on one target that may fail before the target is held */
const MAX_STEP_FAILURES = 3;
/** targets in a row that could not be collected before the whole sky is waited for */
const TARGETS_BEFORE_SKY_WAIT = 3;
const FIRST_CHECK_SUBS = 5;
/** a shortened sub needs this many frames of evidence, most of them rejected, at two samples */
const TRAIL_FRAMES = 10;
/** most frames rejected under stars this bright (% of the first subs): trails, though the frames that were kept are round */
const CLEAR_PCT = 70;
/** samples in a row before trails are acted on: seen in the subs, and only inferred from the rejections (a burst of gusts is over by then) */
const TRAILS_SEEN = 2;
const TRAILS_INFERRED = 3;
/** a stack that keeps ending within this long is not started again and again */
const SHORT_STACK_MS = 10 * MIN;
const MAX_SHORT_STACKS = 3;
/** GoTos made on one target because the tracking had ended: past these the report is not believed */
const MAX_TRACKING_GOTOS = 3;
/**
 * The target's light is gone below this share of what its first subs had. Over 35 Dwarf 3 sessions it
 * stayed above 43% in all but four, which fell to 8–31% and stayed there; the star count did not move.
 */
const LIGHT_GONE_PCT = 35;
/** or the firmware keeps next to nothing */
const NOTHING_KEPT = 0.9;
/** passing cloud is left to the rejections: gone means at this many samples in a row */
const GONE_SAMPLES = 2;
const MAX_CLOSE_TRIES = 3;
/** a stack just started may show nothing for this long (the scope's own darks) */
export const START_SHOWS_MS = 8 * MIN;
/** steps that fail when the telescope's own services hang; a focus or a look that fails is the sky's more often */
const REBOOT_CURES = new Set<Acquire>(['goto', 'autofocus', 'dark', 'start']);

export type Acquire = 'goto' | 'look' | 'focus' | 'autofocus' | 'sweep' | 'quality' | 'quality-wait' | 'dark' | 'start' | 'collect';

export interface TargetRun {
  key: string;
  /** the half of an SHO target this is: through the other filter it is another run */
  leg?: ActionTarget['leg'];
  /** what the scope goes to: the target, or a mosaic's panel */
  goto: GotoSpec;
  displayName: string;
  settings: TargetSettings;
  at: Acquire;
  sweepCenter: number | null;
  recentres: number;
  sweeps: number;
  /** the focuser is where a check or a recorded sweep put it, since the last GoTo */
  focused: boolean;
  failures: number;
  recovered: boolean;
  /** the first look that hid the target */
  hiddenSince: number | null;
  hiddenVerdict: Look['verdict'] | null;
  lookAgainAt: number | null;
  startedAt: number | null;
  firstChecked: boolean;
  shortened: boolean;
  /** samples in a row whose rejections were trails nothing else explains */
  trailing: number;
  /** trails in calm air: the target was centred and focused again before its sub was blamed */
  retracked: boolean;
  /** stacks in a row that ended by themselves soon after they started */
  shortStacks: number;
  /** GoTos made because the scope had stopped tracking */
  trackingGotos?: number;
  /** worked by the firmware's own mosaic: the project it runs */
  native: string | null;
  lastSampleAt: number | null;
  /** samples in a row that got next to nothing from the target */
  gone: number;
  /** that was looked into, and no sample since has been good */
  goneLooked: boolean;
  /** a mosaic panel is asked for again at this time */
  panelUntil: number | null;
}

export interface Memory {
  night: string | null;
  prepared: boolean;
  target: TargetRun | null;
  /** targets given up in a row, distinct */
  failedTargets: string[];
  /** holds tonight for something other than a seen cloud or obstruction, per target: each is longer than the last */
  otherHolds: Record<string, number>;
  skyWaitUntil: number | null;
  /** autopilot holds off: the owner has the controls, or the E-Stop */
  paused: { why: string; until: number | null } | null;
  needsYou: string | null;
  calibration: { at: 'goto' | 'look' | 'focus' | 'run'; failures: number; until: number } | null;
  closed: boolean;
  closeTries: number;
  /** the duty is over: stop, park and transfer although no duty runs any more */
  closingOut: string | null;
  /** what is left of putting the scope away under a closed roof, or fetching a night after it */
  errand: 'transfer' | 'wait' | 'release' | 'power-off' | null;
  /** switch the scope off once this close-out has parked it and its copies are done */
  thenShutdown: boolean;
  /** a target was left tonight and its sessions are not copied yet */
  transferDue: boolean;
  /**
   * A restart cut in just after this target's stack was started. The Seestar shoots its darks first and
   * need not report a stack until they are done: it is waited for, not driven over with a GoTo.
   */
  startedBefore: { key: string; settings: TargetSettings; until: number } | null;
  /** reboots tonight: one is a cure, a second would be a habit */
  reboots: number;
}

export const freshMemory = (night: string | null = null): Memory => ({ night, prepared: false, target: null, failedTargets: [], otherHolds: {}, skyWaitUntil: null, paused: null, needsYou: null, calibration: null, closed: false, closeTries: 0, closingOut: null, errand: null, thenShutdown: false, transferDue: false, startedBefore: null, reboots: 0 });

/** Starfront's say over the scope, when its autonomous nights are on. */
export interface RoofView {
  /** null: no roof status, or one too old to trust */
  open: boolean | null;
  /** the app has just started and the first answer is not in yet */
  awaited?: boolean;
}

export interface Situation {
  now: number;
  night: string | null;
  /** the night's darkness has ended and the next evening has not begun */
  pastDawn: boolean;
  onDuty: boolean;
  snap: ScopeSnapshot;
  action: PlanAction | null;
  /** the plan's start: the scope is made ready this far ahead */
  leadMs: number;
  checks: SessionChecks | null;
  /** the quality measurement on the current target */
  quality: { status: 'running' | 'done' | 'failed' | 'cancelled'; settings: { filter: string; gain: number; subS: number } | null } | null;
  roof: RoofView | null;
  /** transfers queued or running */
  transfers: number;
  /** the driver may reboot, or switch off, this telescope */
  can?: { reboot: boolean; shutdown: boolean };
  /** the forecast for now and the hours left on the target; null when there is none */
  weather: WeatherView | null;
  policy: Policy;
  /** rules that fired on the last sample and are not carried out yet */
  fired: Rule[];
  /** the next panel of a mosaic block, when the block's target is one */
  panel: { goto: GotoSpec; until: number; complete: boolean } | null;
}

export type Step =
  | { do: 'idle'; why: string; until?: number }
  | { do: 'connect' | 'disconnect' | 'prepare' | 'recover' | 'reboot' | 'park' | 'finish' | 'shutdown'; why: string }
  /** stop, park, and the night's transfers; from a rule it also holds the autopilot until Resume */
  | { do: 'close'; why: string; rule?: Rule }
  | { do: 'goto'; goto: GotoSpec; settings: TargetSettings; run: TargetRun; why: string }
  | { do: 'look' | 'focus' | 'autofocus' | 'quality' | 'dark' | 'start' | 'check' | 'sample' | 'adopt'; why: string }
  | { do: 'sweep'; center: number | null; why: string }
  | { do: 'stop'; then: Acquire | 'leave'; why: string; rule?: Rule }
  | { do: 'hold'; key: string; cause: 'cloud' | 'obstruction' | 'other'; skip?: boolean; why: string; rule?: Rule }
  | { do: 'calibrate'; at: 'goto' | 'look' | 'focus' | 'run'; gotoName: string; why: string }
  | { do: 'skip-calibration'; why: string }
  | { do: 'notify'; rule: Rule; why: string }
  | { do: 'pause' | 'dismiss'; why: string; rule: Rule }
  | { do: 'transfer'; why: string; rule?: Rule };

const sameTarget = (a: string | null, b: string) => !!a && a.replace(/\s+/g, '').toLowerCase() === b.replace(/\s+/g, '').toLowerCase();

export function newRun(t: ActionTarget, goto: GotoSpec = { name: t.gotoName }, panelUntil: number | null = null): TargetRun {
  return { key: t.key, leg: t.leg, goto, displayName: t.displayName, settings: t.settings, at: 'goto', sweepCenter: null, recentres: 0, sweeps: 0, focused: false, failures: 0, recovered: false, hiddenSince: null, hiddenVerdict: null, lookAgainAt: null, startedAt: null, firstChecked: false, shortened: false, trailing: 0, retracked: false, shortStacks: 0, native: t.mosaic?.execution === 'native' ? t.mosaic.projectId : null, lastSampleAt: null, gone: 0, goneLooked: false, panelUntil };
}

/** Whether the stack started just before a restart is the one this target wants (an SHO target's through the same filter). */
export const isStartedBefore = (b: Memory['startedBefore'], t: ActionTarget): boolean => b?.key === t.key && (!t.leg || b.settings.filter === t.settings.filter);

export function decide(s: Situation, m: Memory): Step {
  const { snap, policy, now } = s;
  // --- what comes before the plan, always in this order
  if (s.roof && s.roof.open !== true && (s.onDuty || m.closingOut || m.errand)) {
    // a restart is not a lost status: the stack it left running goes on until the first answer (2026-12-23)
    if (s.roof.open === null && s.roof.awaited) return { do: 'idle', why: 'waiting for the first roof status' };
    // closed, or not known: the scope is not left out under a roof nobody can vouch for
    const why = s.roof.open === false ? 'the roof is closed' : 'the roof status is unknown';
    if (snap.stacking) return { do: 'stop', then: 'leave', why };
    // not known to be parked: a scope left out under a closing roof is connected again to be parked
    if (snap.parked !== true) return snap.connected ? { do: 'park', why } : { do: 'connect', why: `${why} and the scope is not known to be parked` };
    if (s.roof.open === false && m.errand) return errand(s, m);
    // before dawn the roof may open again; after it, parked and copied, nothing is left of the night
    if (s.roof.open === false && m.closingOut && s.pastDawn && s.transfers === 0) return { do: 'finish', why: 'the roof is closed, it is past dawn and the transfers are finished' };
    return { do: 'idle', why };
  }
  if (m.paused && (m.paused.until === null || now < m.paused.until)) return { do: 'idle', why: m.paused.why, until: m.paused.until ?? undefined };
  if (m.closingOut) {
    if (snap.stacking) return { do: 'stop', then: 'leave', why: m.closingOut };
    return snap.connected ? { do: 'close', why: m.closingOut } : { do: 'connect', why: `${m.closingOut}: parking it` };
  }
  if (m.errand === 'power-off' && !s.roof) {
    if (s.transfers > 0) return { do: 'idle', why: `copying the night (${s.transfers} transfer${s.transfers === 1 ? '' : 's'}) before switching off` };
    return snap.connected ? { do: 'shutdown', why: 'the night is put away' } : { do: 'connect', why: 'to switch it off' };
  }
  if (!s.onDuty) return { do: 'idle', why: 'no duty' };
  if (snap.batteryPct !== null && snap.batteryPct < policy.thresholds.batteryStopPct && !snap.charging) {
    if (snap.stacking) return { do: 'stop', then: 'leave', why: `battery ${snap.batteryPct}%` };
    return m.closed ? { do: 'idle', why: `parked: battery ${snap.batteryPct}%` } : { do: 'close', why: `battery ${snap.batteryPct}%: parked before it runs out` };
  }
  const a = s.action;
  if (!a) return { do: 'idle', why: 'no plan yet' };
  if (a.kind === 'wait' && a.why === 'after') {
    if (snap.stacking) return { do: 'stop', then: 'leave', why: "the plan's night has ended" };
    return m.closed ? { do: 'idle', why: 'the night is done' } : { do: 'close', why: "the plan's night has ended" };
  }
  if (a.kind === 'wait' && a.why === 'before' && a.until !== null && now < a.until - s.leadMs) return { do: 'idle', why: 'waiting for the night', until: a.until - s.leadMs };
  if (!snap.connected) return { do: 'connect', why: snap.released ? 'the scope is released' : 'the scope is not connected' };

  // --- a stack found running on the plan's own target (a restart, a hand-over) is kept, not begun again
  if (snap.stacking && !m.target) {
    if (a.kind === 'stay' || (a.kind === 'target' && sameTarget(snap.target, a.target.gotoName) && !(a.target.leg && a.leaving))) return { do: 'adopt', why: `already stacking ${snap.target}` };
    return { do: 'stop', then: 'leave', why: `stacking ${snap.target ?? 'something'} the plan does not have now` };
  }
  const begun = m.startedBefore;
  if (begun && !m.target && now < begun.until && (a.kind === 'target' || a.kind === 'stay') && isStartedBefore(begun, a.target)) return { do: 'idle', why: `the stack of ${a.target.displayName} was started just before the restart: waiting for it to show`, until: begun.until };
  if (!m.prepared) return { do: 'prepare', why: 'getting the scope ready' };
  if (a.kind === 'wait') {
    if (snap.stacking) return { do: 'stop', then: 'leave', why: 'the plan has no target now' };
    return { do: 'idle', why: a.why === 'before' ? 'ready; the plan has not started' : 'no usable target now', until: a.until ?? undefined };
  }

  for (const r of s.fired) {
    const why = r.name;
    if (r.then === 'notify') return { do: 'notify', rule: r, why };
    if (r.then === 'pause') return { do: 'pause', why, rule: r };
    if (r.then === 'park' || r.then === 'end') return snap.stacking ? { do: 'stop', then: 'leave', why } : { do: 'close', why, rule: r };
    if (r.then === 'transfer') return { do: 'transfer', why, rule: r };
    if (!m.target) continue;
    if (r.then === 'hold' || r.then === 'skip') return { do: 'hold', key: m.target.key, cause: 'other', skip: r.then === 'skip', why, rule: r };
    // stars that grow in wind or poor seeing are the air's: a sweep into it finds a worse focus
    if (r.then === 'refocus' && s.weather && (s.weather.windy || s.weather.poorSeeing || s.weather.cloudy)) return { do: 'dismiss', rule: r, why: `${why}: not now, the weather explains it (${s.weather.line})` };
    if (m.target.at === 'collect') return { do: 'stop', then: r.then === 'regoto' ? 'goto' : 'focus', why, rule: r };
  }

  if (a.kind === 'calibrate') return calibrate(s, m, a);
  if (m.skyWaitUntil !== null && now < m.skyWaitUntil) return { do: 'idle', why: 'waiting for the sky: several targets in a row could not be collected', until: m.skyWaitUntil };

  // --- the target
  const t = a.target;
  const run = m.target;
  const wanted: GotoSpec = s.panel && !s.panel.complete ? s.panel.goto : { name: t.gotoName };
  if (t.mosaic?.execution === 'panels' && !s.panel) return { do: 'idle', why: `no panel of ${t.displayName} known yet` };
  if (s.panel?.complete) return { do: 'hold', key: t.key, cause: 'other', skip: true, why: 'every panel has its integration' };
  if (!run || run.key !== t.key || run.leg !== t.leg || run.goto.name !== wanted.name) {
    const what = `${wanted.name}${t.leg && t.settings.filter ? ` through ${t.settings.filter}` : ''}`;
    if (snap.stacking) return { do: 'stop', then: 'leave', why: `the plan moved on to ${what}` };
    return { do: 'goto', goto: wanted, settings: t.settings, run: newRun(t, wanted, s.panel?.until ?? null), why: `the plan has ${what} now` };
  }
  if (run.failures >= MAX_STEP_FAILURES && run.hiddenSince === null && REBOOT_CURES.has(run.at) && m.reboots === 0 && policy.steps.reboot && s.can?.reboot) return { do: 'reboot', why: `${run.at} still fails after the recovery` };
  if (run.failures >= MAX_STEP_FAILURES) {
    const cause = holdCause(run);
    return { do: 'hold', key: run.key, cause, why: run.hiddenSince !== null ? `still hidden at the second look (${run.hiddenVerdict})` : `${run.at} failed ${run.failures} times` };
  }
  if (run.gone >= GONE_SAMPLES && run.goneLooked) {
    // the look found it in view, yet the subs still get nothing: not worth the time now, and no cause was seen to file
    const why = 'its light is still gone although the look found it in view';
    return snap.stacking ? { do: 'stop', then: run.at, why } : { do: 'hold', key: run.key, cause: 'other', why };
  }
  if (run.failures === 2 && !run.recovered) return { do: 'recover', why: `${run.at} failed twice` };
  if (run.lookAgainAt !== null && now < run.lookAgainAt) return { do: 'idle', why: 'the target was hidden; looking again before saying why', until: run.lookAgainAt };

  // a Dwarf's test cohorts are small stacks: the measurement's own, not one in its way (both Dwarfs stopped every measurement seconds in, 2026-12-25)
  const measuring = run.at === 'quality-wait' && s.quality?.status === 'running';
  // every other step but collecting is for a scope that is not stacking
  if (snap.stacking && run.at !== 'collect' && !measuring) return { do: 'stop', then: run.at, why: run.at === 'start' ? 'collecting again with other settings' : run.at === 'look' && run.goneLooked ? 'the subs get next to nothing from the target: is it still in view?' : `before the ${run.at}` };
  // subs of a scope that no longer follows the sky are all trails: nothing is shot before a new GoTo (Dwarf mini, 2026-12-25 23:36)
  if (trackingLost(snap, run) && (run.at === 'start' || run.at === 'quality')) return { do: 'goto', goto: run.goto, settings: run.settings, run: { ...run, trackingGotos: (run.trackingGotos ?? 0) + 1 }, why: 'the tracking has ended: back to the target before anything is shot' };
  if (run.shortStacks >= MAX_SHORT_STACKS) return { do: 'hold', key: run.key, cause: 'other', why: `the stack ended by itself ${run.shortStacks} times in a row` };

  switch (run.at) {
    case 'goto':
      return { do: 'goto', goto: run.goto, settings: run.settings, run, why: run.failures ? 'trying the GoTo again' : 'on to the target' };
    case 'look':
      return { do: 'look', why: run.hiddenSince ? 'second look' : 'is the target in view?' };
    case 'focus':
      return { do: 'focus', why: "focus on the stars, checked on a frame" };
    case 'autofocus':
      return { do: 'autofocus', why: 'the focus model has nothing sure to go by' };
    case 'sweep':
      if (run.recentres > MAX_RECENTRES || run.sweeps > MAX_RECENTRES + 1) return { do: 'hold', key: run.key, cause: 'other', why: 'no focus could be confirmed' };
      return { do: 'sweep', center: run.sweepCenter, why: run.recentres ? 'the sharpest position was on the edge' : 'the prediction needs a sweep' };
    case 'quality':
      return { do: 'quality', why: `the settings for ${run.displayName} are ${run.settings.measure === 'needed' ? 'not measured yet' : run.settings.measure === 'more' ? 'not settled' : 'due again'}` };
    case 'quality-wait':
      return s.quality?.status === 'running' ? { do: 'idle', why: 'measuring the settings' } : { do: 'quality', why: 'the measurement ended' };
    case 'dark':
      return { do: 'dark', why: 'these settings have no dark yet' };
    case 'start':
      // focused is only ever true after a check or a recorded sweep (reduce)
      return run.focused ? { do: 'start', why: 'focused and in view' } : { do: 'focus', why: 'the focus is not confirmed' };
    case 'collect':
      return collect(s, m, run);
  }
}

/** Copy the night, wait for the copies, and let go of the scope. */
function errand(s: Situation, m: Memory): Step {
  if (m.errand === 'transfer') return s.snap.connected ? { do: 'transfer', why: 'the roof is closed: the night can be copied' } : { do: 'connect', why: 'to copy the night' };
  if (s.transfers > 0) return { do: 'idle', why: `copying the night (${s.transfers} transfer${s.transfers === 1 ? '' : 's'})` };
  return s.snap.connected ? { do: 'disconnect', why: 'the night is copied' } : { do: 'idle', why: 'the roof is closed' };
}

const trackingLost = (snap: ScopeSnapshot, run: TargetRun): boolean => snap.tracking === false && (run.trackingGotos ?? 0) < MAX_TRACKING_GOTOS;

function collect(s: Situation, m: Memory, run: TargetRun): Step {
  const { snap, now, policy } = s;
  if (!snap.stacking) return { do: 'look', why: 'the stack ended by itself: is the sky still there?' };
  // the report and a sub the scope refused, both: a stack that is going well is not stopped on a report alone
  if (snap.rejected > 0 && trackingLost(snap, run)) return { do: 'stop', then: 'goto', why: 'the tracking has ended and the subs are refused: back to the target' };
  if (!run.firstChecked && snap.stacked >= FIRST_CHECK_SUBS) return { do: 'check', why: `first ${FIRST_CHECK_SUBS} subs` };
  if (s.checks?.focus === 'due') return { do: 'stop', then: 'focus', why: `refocus: ${s.checks.focusWhy ?? 'due'}` };
  const last = run.lastSampleAt ?? run.startedAt ?? now;
  if (now - last >= policy.thresholds.sampleMin * MIN) return { do: 'sample', why: 'a look at the newest subs' };
  // the target before this one, once this one collects; under a Starfront roof the copies wait for it to close
  if (m.transferDue && run.firstChecked && policy.steps.transferDuringNight && !s.roof && s.transfers === 0) return { do: 'transfer', why: 'the targets already left, while this one collects' };
  return { do: 'idle', why: `collecting ${run.displayName}`, until: last + policy.thresholds.sampleMin * MIN };
}

function calibrate(s: Situation, m: Memory, a: Extract<PlanAction, { kind: 'calibrate' }>): Step {
  if (!s.policy.steps.calibration) return { do: 'skip-calibration', why: 'turned off in the autopilot settings' };
  if (s.snap.stacking) return { do: 'stop', then: 'leave', why: 'the focus calibration is due' };
  if (a.running) return { do: 'idle', why: 'the focus calibration is running' };
  const c = m.calibration ?? { at: 'goto' as const, failures: 0, until: a.until };
  if (c.failures >= 2) return { do: 'skip-calibration', why: 'its field could not be reached or seen' };
  return { do: 'calibrate', at: c.at, gotoName: a.gotoName, why: 'the filter focus offsets still need measuring' };
}

// ------------------------------------------------------------------ what a step taught

export type Outcome =
  | { ok: false; error: string }
  | {
      ok: true;
      look?: Look;
      solved?: boolean;
      focus?: { decision: 'FOCUSED' | 'SWEEP'; autofocusFirst?: boolean; center?: number | null };
      sweep?: { edge: boolean; best: number; recorded: boolean; confident: boolean };
      quality?: { status: 'running' | 'done' | 'failed' | 'cancelled'; settings: { filter: string; gain: number; subS: number } | null; dark?: TargetSettings['dark'] };
      calls?: CheckCall[];
      /** frames rejected of the last ones, when it was most of them (the journal's session checks) */
      rejecting?: { rejected: number; frames: number } | null;
      /** the stars' brightness against the target's first subs, where raw subs were read */
      transparencyPct?: number;
      /** sample: the subs could not be read, so the stars' brightness is not known */
      unread?: boolean;
      /** adopt: the run the found stack belongs to */
      run?: TargetRun;
    };

/** After a focus: measure, dark, or straight to the stack. */
const afterFocus = (r: TargetRun, p: Policy): Acquire => (r.settings.measure && p.steps.quality ? 'quality' : r.settings.dark ? 'dark' : 'start');

export function reduce(m: Memory, step: Step, out: Outcome, o: { now: number; policy: Policy; weather?: WeatherView | null; canShutdown?: boolean }): Memory {
  const next: Memory = { ...m };
  const run = m.target;
  const set = (patch: Partial<TargetRun>) => {
    if (next.target) next.target = { ...next.target, ...patch };
  };
  if (!out.ok) {
    if (step.do === 'calibrate') next.calibration = { at: 'goto', failures: (m.calibration?.failures ?? 0) + 1, until: m.calibration?.until ?? o.now };
    else if (step.do === 'goto') next.target = { ...step.run, at: 'goto', focused: false, failures: step.run.failures + 1 };
    else if (step.do === 'reboot') next.reboots = m.reboots + 1;
    // still on is safe: it is parked, and its files are on its card
    else if (step.do === 'shutdown') next.errand = null;
    else if (step.do === 'transfer') next.transferDue = false;
    // a recovery that failed is not tried again on this target: the next failure holds it
    else if (step.do === 'recover') set({ recovered: true });
    else if (step.do === 'autofocus') set({ at: 'sweep', failures: (run?.failures ?? 0) + 1 });
    else if (step.do === 'quality') set({ at: run?.settings.dark ? 'dark' : 'start', failures: run?.failures ?? 0 });
    // a sample that could not be read is no news about the sky, and the stack goes on
    else if (step.do === 'sample') set({ lastSampleAt: o.now });
    else if (step.do === 'check') set({ firstChecked: true, lastSampleAt: o.now });
    // parked is only ever said of a park that worked; one that keeps failing is the owner's
    else if (step.do === 'close') {
      next.closeTries = m.closeTries + 1;
      if (next.closeTries >= MAX_CLOSE_TRIES) {
        next.needsYou = `the scope could not be parked: ${out.error}`;
        next.paused = { why: next.needsYou, until: null };
        next.closingOut = null;
      }
    }
    else if (run) set({ failures: run.failures + 1 });
    return next;
  }
  switch (step.do) {
    case 'prepare':
      next.prepared = true;
      next.closed = false;
      break;
    case 'park':
      next.prepared = false;
      next.target = null;
      // under a closed roof the night so far is copied and the scope let go
      next.errand = 'transfer';
      break;
    case 'transfer':
      if (m.errand === 'transfer') next.errand = 'wait';
      next.transferDue = false;
      break;
    case 'close':
      return { ...next, prepared: false, target: null, calibration: null, closed: true, closeTries: 0, closingOut: null, transferDue: false, thenShutdown: false, errand: !step.rule && o.canShutdown && (m.thenShutdown || o.policy.steps.shutdownAtEnd) ? 'power-off' : null, paused: step.rule ? { why: step.why, until: null } : m.paused };
    case 'finish':
      return { ...next, prepared: false, target: null, calibration: null, closed: true, closeTries: 0, closingOut: null, transferDue: false, thenShutdown: false };
    case 'disconnect':
      next.prepared = false;
      next.errand = null;
      break;
    case 'reboot':
      next.prepared = false;
      next.reboots = m.reboots + 1;
      // from the start, with one more failure allowed before the target is held
      set({ at: 'goto', focused: false, failures: MAX_STEP_FAILURES - 1, recovered: true });
      break;
    case 'shutdown':
      next.errand = null;
      next.prepared = false;
      break;
    case 'recover':
      set({ recovered: true });
      break;
    case 'pause':
      next.paused = { why: step.why, until: null };
      break;
    case 'adopt':
      next.target = out.run ?? null;
      next.prepared = true;
      next.startedBefore = null;
      break;
    case 'goto':
      next.calibration = null;
      next.startedBefore = null;
      // a plate solve is the target in view: no look needed after it
      next.target = { ...step.run, at: out.solved ? 'focus' : 'look', focused: false, sweeps: 0, recentres: 0, startedAt: null, firstChecked: step.run.firstChecked };
      break;
    case 'look': {
      if (!run || !out.look) break;
      const ended = run.at === 'collect';
      if (ended && run.startedAt !== null) set({ shortStacks: o.now - run.startedAt < SHORT_STACK_MS ? run.shortStacks + 1 : 0 });
      if (out.look.verdict === 'clear') set({ at: run.focused && ended ? 'start' : 'focus', hiddenSince: null, hiddenVerdict: null, lookAgainAt: null, failures: 0 });
      else if (run.hiddenSince === null) set({ at: 'look', hiddenSince: o.now, hiddenVerdict: out.look.verdict, lookAgainAt: o.now + SECOND_LOOK_MS });
      // still hidden at the second look: the engine files what both looks agree on (holdCause)
      else set({ at: 'look', failures: MAX_STEP_FAILURES, hiddenVerdict: out.look.verdict === run.hiddenVerdict ? out.look.verdict : 'unknown', lookAgainAt: null });
      break;
    }
    case 'focus':
      if (!run || !out.focus) break;
      if (out.focus.decision === 'FOCUSED') set({ focused: true, at: run.startedAt !== null ? 'start' : afterFocus(run, o.policy), failures: 0 });
      else set({ focused: false, at: out.focus.autofocusFirst ? 'autofocus' : 'sweep', sweepCenter: out.focus.center ?? null });
      break;
    case 'autofocus':
      set({ at: 'sweep', sweepCenter: null });
      break;
    case 'sweep': {
      if (!run || !out.sweep) break;
      const w = out.sweep;
      const sweeps = run.sweeps + 1;
      // a peak on the edge is swept again only while the model cannot say where it is: its word is checked on a frame
      if (w.edge && !w.confident) set({ sweeps, recentres: run.recentres + 1, sweepCenter: w.best });
      else if (w.recorded) set({ sweeps, focused: true, at: run.startedAt !== null ? 'start' : afterFocus(run, o.policy), failures: 0 });
      // the sky spoiled the sweep but the model is sure: the model focuses it
      else if (w.confident) set({ sweeps, at: 'focus' });
      else set({ sweeps, sweepCenter: w.best, failures: run.failures + 1 });
      break;
    }
    case 'quality': {
      if (!run || !out.quality) break;
      const q = out.quality;
      if (q.status === 'running') set({ at: 'quality-wait' });
      else {
        const settings: TargetSettings = { ...run.settings, ...(q.status === 'done' && q.settings ? q.settings : {}), measure: undefined, dark: q.dark ?? run.settings.dark };
        set({ settings, at: settings.dark ? 'dark' : 'start' });
      }
      break;
    }
    case 'dark':
      if (run) set({ settings: { ...run.settings, dark: undefined }, at: 'start' });
      break;
    case 'start':
      next.failedTargets = [];
      next.skyWaitUntil = null;
      set({ at: 'collect', startedAt: o.now, lastSampleAt: o.now, failures: 0 });
      break;
    case 'check':
    case 'sample': {
      if (!run) break;
      const patch: Partial<TargetRun> = { lastSampleAt: o.now, firstChecked: run.firstChecked || step.do === 'check' };
      Object.assign(patch, afterCheck(run, out.calls ?? [], step.do === 'check', out.rejecting ?? null, o.weather ?? null, out.transparencyPct));
      if (!patch.at) {
        const gone = lightGone(out, o.weather ?? null) ? run.gone + 1 : 0;
        // unread is no news: it neither adds to the suspicion nor clears it (2026-12-26, a covered target
        // at 15% of its light: the one failed read counted as a clear sky)
        if (gone === 0 && out.unread) patch.gone = run.gone;
        else if (gone === 0) Object.assign(patch, { gone: 0, goneLooked: false });
        else if (gone >= GONE_SAMPLES && !run.goneLooked) Object.assign(patch, { at: 'look', gone: 0, goneLooked: true });
        else patch.gone = gone;
      }
      set(patch);
      break;
    }
    case 'stop':
      if (step.then === 'leave') {
        next.target = null;
        next.transferDue = true;
      }
      else set({ at: step.then, focused: step.then === 'focus' || step.then === 'goto' ? false : (run?.focused ?? false), sweeps: 0, recentres: 0, ...(step.then === 'goto' ? { trackingGotos: (run?.trackingGotos ?? 0) + (m.target?.at === 'collect' ? 1 : 0) } : {}) });
      break;
    case 'hold': {
      const failed = m.failedTargets.includes(step.key) || step.skip ? m.failedTargets : [...m.failedTargets, step.key];
      next.target = null;
      if (step.cause === 'other') next.otherHolds = { ...m.otherHolds, [step.key]: (m.otherHolds[step.key] ?? 0) + 1 };
      next.failedTargets = failed;
      if (failed.length >= TARGETS_BEFORE_SKY_WAIT) {
        next.failedTargets = [];
        next.skyWaitUntil = o.now + o.policy.thresholds.skyRetryMin * MIN;
      }
      break;
    }
    case 'calibrate': {
      const c = m.calibration ?? { at: 'goto' as const, failures: 0, until: o.now };
      const order = ['goto', 'look', 'focus', 'run'] as const;
      if (step.at === 'look' && out.look && out.look.verdict !== 'clear') next.calibration = { ...c, at: 'goto', failures: c.failures + 1 };
      else next.calibration = step.at === 'run' ? null : { ...c, at: order[order.indexOf(step.at) + 1] };
      next.target = null;
      break;
    }
    case 'skip-calibration':
      next.calibration = null;
      break;
  }
  return next;
}

/** Next to nothing comes from the target: its stars have faded, or nearly every frame is rejected for something other than trails. */
function lightGone(out: Extract<Outcome, { ok: true }>, weather: WeatherView | null): boolean {
  if (out.transparencyPct !== undefined && out.transparencyPct < LIGHT_GONE_PCT) return true;
  const r = out.rejecting;
  if (!r || r.frames < TRAIL_FRAMES || r.rejected < NOTHING_KEPT * r.frames) return false;
  return !out.calls?.some((c) => c.call === 'TRACKING') || trailCause(weather).cause === 'cloud';
}

/** What a check of the subs changes: once per target at the first one, and one shortening for trails after it. */
function afterCheck(run: TargetRun, calls: CheckCall[], first: boolean, rejecting: { rejected: number; frames: number } | null, weather: WeatherView | null, transparencyPct?: number): Partial<TargetRun> {
  const has = (c: CheckCall['call']) => calls.find((x) => x.call === c);
  if (has('REFOCUS')) return { at: 'focus', focused: false, sweeps: 0, recentres: 0, trailing: 0 };
  if (first) {
    // a longer sub in wind only gives each gust more to spoil
    const c = has('SHORTEN') ?? has('CHANGE') ?? (weather?.windy ? undefined : has('LENGTHEN'));
    if (c?.subS !== undefined && c.subS !== run.settings.subS) {
      return { at: 'start', settings: { ...run.settings, subS: c.subS, ...(c.filter && !run.leg ? { filter: c.filter } : {}), ...(c.gain !== undefined && !run.settings.gainFixed ? { gain: c.gain } : {}) } };
    }
    return {};
  }
  if (!rejecting || rejecting.frames < TRAIL_FRAMES || rejecting.rejected * 2 <= rejecting.frames) return { trailing: 0 };
  // the Seestar saves few of the subs it rejects, so the ones checked are round while most are lost
  // (2026-12-24, S30 Pro: 6 of 10 rejected, the check said KEEP): a bright sky says it was trails
  const seen = has('TRACKING');
  const inferred = !seen && transparencyPct !== undefined && transparencyPct >= CLEAR_PCT && rejecting.rejected < NOTHING_KEPT * rejecting.frames;
  if (!seen && !inferred) return { trailing: 0 };
  const shorter = seen ? seen.subS : has('KEEP')?.shorter;
  const enough = seen ? TRAILS_SEEN : TRAILS_INFERRED;
  // the forecast says what the trails are: only wind that lasts, or trails that stay after the
  // target was acquired again in calm air, are worth a shorter sub
  const { cause } = trailCause(weather);
  if (cause === 'cloud' || cause === 'passing-wind') return { trailing: 0 };
  const trailing = run.trailing + 1;
  if (trailing >= enough && cause === 'mount' && !run.retracked) return { at: 'goto', focused: false, retracked: true, trailing: 0, sweeps: 0, recentres: 0 };
  if (trailing >= enough && !run.shortened && shorter !== undefined) return { at: 'start', shortened: true, trailing: 0, settings: { ...run.settings, subS: shorter } };
  return { trailing };
}

/** How long a hold lasts: the policy's, doubled each time the same target fails without a reason seen, up to 2 h. */
export function holdMinutes(m: Memory, step: Extract<Step, { do: 'hold' }>, policy: Policy): number {
  const base = policy.thresholds.holdMin;
  return step.cause === 'other' ? Math.max(base, Math.min(120, base * 2 ** (m.otherHolds[step.key] ?? 0))) : base;
}

/** What a hold on a hidden target is filed as: cloud or an obstruction only when both looks said so. */
export function holdCause(run: TargetRun | null): 'cloud' | 'obstruction' | 'other' {
  return run?.hiddenVerdict === 'cloud' || run?.hiddenVerdict === 'obstruction' ? run.hiddenVerdict : 'other';
}
