/**
 * The focus model at work, the same for every driver:
 * - observeSweep: every star_focus sweep (and every reference sweep of a focus-offset calibration)
 *   is judged (quality.ts) and recorded with the temperatures, filter and pointing;
 * - applyFocus (focus_model action=apply): the focuser goes to the predicted best focus, one frame
 *   is measured there, and the answer is FOCUSED (stack on it) or SWEEP (with the sweep to run).
 *   A frame with too few stars to judge (cloud passing) does not send the agent sweeping into the
 *   cloud: a confident prediction stands, and the cloud is the procedure's to handle;
 * - refocusDue: the night plan's refocus line, from the temperature change since the focus and
 *   the fitted slope rather than a fixed number of degrees or minutes.
 */
import { errMsg, logger } from '../../log.js';
import type { FocusSweepResult } from '../../media/focus.js';
import type { StarSharpness } from '../../media/focus/sharpness.js';
import { judgeSweep } from './quality.js';
import { focusFit, predictFocus, predictedShift, type DriverDefaults, type FocusPrediction } from './model.js';
import { focusRecord, recordCheck, recordPoint, type FocusCheck, type FocusPoint } from './store.js';
import { median } from '../../util/stats.js';

const log = logger('focus-model');

/** the check passes while the stars are within this of the usual best (plus 2σ of the reading) */
const CHECK_SOFT = 1.2;
/** a check this soft says the focus may be far off: autofocus before the sweep */
const CHECK_FAR = 2;
const CHECK_MIN_STARS = 8;

export interface FocusModelDriver {
  driver: 'seestar' | 'dwarf';
  defaults: DriverDefaults;
  device(): Promise<{ key: string; label: string }>;
  /** the tele filter now (the name the focus offsets use) */
  filter(): Promise<string | null>;
  scopeC(): number | undefined;
  airC(): number | undefined;
  pointing(): { altDeg?: number; azDeg?: number; target?: string };
  night(): string;
  position(): Promise<number | null>;
  moveTo(position: number): Promise<number | null>;
  /** one measured frame at the focuser's position */
  measure(): Promise<StarSharpness>;
  /** why the focuser must not move now (a stack collecting, an operation), else null */
  blocked(): string | null;
  min: number;
  max: number;
  /** come onto a position from this many units below it, as the driver's own sweep does (0: straight there) */
  approach?: number;
  /** the sweep line the procedure runs when a sweep is needed */
  sweepCall(center: number): string;
  autofocusCall: string;
  /** tell the journal what the focus is collecting on */
  journal?(text: string, position: number): void;
}

/** What the last focus of this process was, for the refocus line (per process: one scope each). */
interface LastFocus {
  device: string;
  filter: string;
  at: number;
  position: number;
  scopeC?: number;
  airC?: number;
  defaults: DriverDefaults;
}
let last: LastFocus | null = null;
let live: FocusModelDriver | null = null;

/** The driver whose temperatures the refocus line reads. */
export function setFocusModelDriver(d: FocusModelDriver | null): void {
  live = d;
}

const notePoint = (d: FocusModelDriver, device: string, filter: string, position: number) => {
  last = { device, filter, at: Date.now(), position, scopeC: d.scopeC(), airC: d.airC(), defaults: d.defaults };
};

const id = () => `fp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;

/** What became of a sweep, for a controller that acts on it (the tools quote its line). */
export interface SweepObservation {
  recorded: boolean;
  /** the model alone is sure enough to focus by now (apply it rather than sweep into the same sky) */
  confident: boolean;
  why?: string;
  line: string;
}

/** Judge and record a sweep; the line for the tool's answer. */
export async function observeSweep(d: FocusModelDriver, r: FocusSweepResult, o: { source?: FocusPoint['source']; filter?: string | null } = {}): Promise<string> {
  return (await recordSweep(d, r, o)).line;
}

/** Judge and record a sweep: whether it went into the model, and whether the model can stand in for it. */
export async function recordSweep(d: FocusModelDriver, r: FocusSweepResult, o: { source?: FocusPoint['source']; filter?: string | null } = {}): Promise<SweepObservation> {
  try {
    const dev = await d.device();
    const filter = o.filter ?? (await d.filter());
    if (!filter) return { recorded: false, confident: false, why: 'the filter is not known', line: 'focus model: not recorded (the filter is not known)' };
    const fit = focusFit(dev.key, filter, d.defaults);
    const j = judgeSweep(r, { baselineHfrPx: fit?.baselineHfrPx ?? undefined });
    const pt = d.pointing();
    const p: FocusPoint = {
      id: id(),
      device: dev.key,
      at: Date.now(),
      night: d.night(),
      filter,
      position: j.position,
      scopeC: d.scopeC(),
      airC: d.airC(),
      altDeg: pt.altDeg,
      azDeg: pt.azDeg,
      hfrPx: j.hfrPx,
      stars: j.stars,
      curvature: j.curvature,
      target: pt.target,
      source: o.source ?? 'sweep',
      accepted: j.accepted,
      rejectWhy: j.why,
    };
    recordPoint(p, dev.label);
    if (j.accepted) {
      notePoint(d, dev.key, filter, r.finalPosition);
      const pr = predictFocus(dev.key, filter, { night: p.night, scopeC: p.scopeC, airC: p.airC }, d.defaults);
      return { recorded: true, confident: pr.position !== null && pr.confident, line: `focus model: sweep recorded (best ${j.position} through ${filter}${fin(p.scopeC) ? `, scope ${p.scopeC} °C` : ''}). ${pr.position !== null ? `Model now: ${pr.line}` : pr.line}` };
    }
    const pr = predictFocus(dev.key, filter, { night: p.night, scopeC: p.scopeC, airC: p.airC }, d.defaults);
    const instead = pr.position !== null && pr.confident ? ` The model is confident (${pr.position} ±${pr.sigma}): focus_model action=apply puts the focuser there and checks it — use that instead of sweeping again into the same sky.` : pr.position !== null ? ` The model alone is not confident (${pr.position} ±${pr.sigma}, limit ±${pr.limit}).` : '';
    return { recorded: false, confident: pr.position !== null && pr.confident, why: j.why, line: `focus model: this sweep was NOT recorded — ${j.why}.${instead}` };
  } catch (e) {
    log.warn(`sweep not recorded: ${errMsg(e)}`);
    return { recorded: false, confident: false, why: errMsg(e), line: `focus model: not recorded (${errMsg(e)})` };
  }
}

export interface ApplyResult {
  decision: 'FOCUSED' | 'SWEEP';
  /** the next calls when SWEEP */
  next?: string;
  /** the same, typed: the telescope's autofocus first, and the sweep's centre (null: where the autofocus ends) */
  sweep?: { autofocusFirst: boolean; center: number | null };
  position: number | null;
  prediction: FocusPrediction;
  check?: { hfrPx?: number; hfrArcsec?: number; stars?: number; baselineHfrPx?: number | null; result: FocusCheck['result']; why?: string };
  line: string;
}

/** Put the focuser on the prediction and check one frame there. */
export async function applyFocus(d: FocusModelDriver, o: { force?: boolean } = {}): Promise<ApplyResult> {
  const why = d.blocked();
  if (why) throw new Error(`the focuser cannot move now: ${why}`);
  const dev = await d.device();
  const filter = await d.filter();
  if (!filter) throw new Error('the tele filter is not known');
  const night = d.night();
  const scopeC = d.scopeC();
  const airC = d.airC();
  const pr = predictFocus(dev.key, filter, { night, scopeC, airC }, d.defaults);
  if (pr.position === null) {
    return { decision: 'SWEEP', next: `${d.autofocusCall}, then ${d.sweepCall(NaN)}`, sweep: { autofocusFirst: true, center: null }, position: null, prediction: pr, line: `SWEEP: ${pr.line}. Run ${d.autofocusCall}, then ${d.sweepCall(NaN)}; the sweep is recorded into the model.` };
  }
  const target = Math.max(d.min, Math.min(d.max, pr.position));
  if (!pr.confident && !o.force) {
    return { decision: 'SWEEP', next: d.sweepCall(target), sweep: { autofocusFirst: false, center: target }, position: target, prediction: pr, line: `SWEEP: ${pr.line}. Run ${d.sweepCall(target)} (centred on the prediction; no autofocus needed); the sweep is recorded and anchors the rest of the night.` };
  }
  if (d.approach) await d.moveTo(Math.max(d.min, target - d.approach));
  const at = (await d.moveTo(target)) ?? target;
  let sharp: StarSharpness | null = null;
  let err: string | undefined;
  try {
    sharp = await d.measure();
  } catch (e) {
    err = errMsg(e);
  }
  // tonight's seeing first: the sharpest stars tonight's own sweeps found through this filter, else the usual
  const tonight = (focusRecord(dev.key)?.points ?? []).filter((p) => p.night === night && p.accepted && p.filter === filter && fin(p.hfrPx)).map((p) => p.hfrPx!);
  const baseline = tonight.length ? Math.round(median(tonight) * 100) / 100 : (pr.fit?.baselineHfrPx ?? null);
  let result: FocusCheck['result'] = 'unclear';
  let why2: string | undefined;
  if (!sharp || !sharp.ok || sharp.starsUsed < CHECK_MIN_STARS) why2 = `too few stars to judge (${err ?? sharp?.blocking ?? `${sharp?.starsUsed ?? 0} stars`})`;
  else if (!baseline) {
    result = 'pass';
    why2 = 'no usual HFR through this filter yet: not compared';
  } else {
    const lim = baseline * CHECK_SOFT + 2 * (sharp.hfrUncertaintyPx ?? 0);
    result = sharp.hfrPx <= lim ? 'pass' : 'fail';
    why2 = `HFR ${sharp.hfrPx.toFixed(2)} px against the usual ${baseline.toFixed(2)} (limit ${lim.toFixed(2)})`;
  }
  const decision: ApplyResult['decision'] = result === 'fail' ? 'SWEEP' : 'FOCUSED';
  recordCheck(dev.key, { at: Date.now(), night, filter, predicted: at, sigma: pr.sigma ?? 0, hfrPx: sharp?.ok ? sharp.hfrPx : undefined, baselineHfrPx: baseline ?? undefined, stars: sharp?.starsUsed, result, decision: decision === 'FOCUSED' ? 'model' : 'sweep' }, dev.label);
  const check = { hfrPx: sharp?.ok ? sharp.hfrPx : undefined, hfrArcsec: sharp?.ok ? sharp.hfrArcsec : undefined, stars: sharp?.starsUsed, baselineHfrPx: baseline, result, why: why2 };
  if (decision === 'FOCUSED') {
    last = { device: dev.key, filter, at: Date.now(), position: at, scopeC, airC, defaults: d.defaults };
    const text = `focus from the model at ${at} (${pr.position} ±${pr.sigma}${result === 'pass' ? `, checked: ${why2}` : `, check unclear: ${why2}`})`;
    d.journal?.(text, at);
    return {
      decision,
      position: at,
      prediction: pr,
      check,
      line: `FOCUSED at ${at} by the model: ${pr.line}. Check: ${result === 'pass' ? why2 : `unclear — ${why2}; the prediction stands (if it is cloud, the procedure's cloud rules apply, not a sweep)`}. Go on to the next step (no autofocus, no star_focus).`,
    };
  }
  const far = !!baseline && !!sharp?.ok && sharp.hfrPx > CHECK_FAR * baseline;
  const next = far ? `${d.autofocusCall}, then ${d.sweepCall(NaN)}` : d.sweepCall(at);
  return { decision, next, sweep: far ? { autofocusFirst: true, center: null } : { autofocusFirst: false, center: at }, position: at, prediction: pr, check, line: `SWEEP: the check failed at ${at} (${why2}). Run ${next}; the sweep is recorded and the model re-anchored.` };
}

export interface RefocusVerdict {
  due: boolean;
  line: string;
}

/**
 * Whether the best focus has moved enough since the last focus to refocus, by the model. Null when
 * the model cannot say (no fit with a slope, no temperature, a focus not seen by this process):
 * the caller falls back on its own rule.
 */
export function refocusDue(focusAt: number, now = Date.now()): RefocusVerdict | null {
  if (!live || !last || Math.abs(last.at - focusAt) > 10 * 60e3) return null;
  const sh = predictedShift(last.device, last.filter, { night: '', scopeC: last.scopeC, airC: last.airC }, { night: '', scopeC: live.scopeC(), airC: live.airC(), now }, last.defaults);
  if (!sh) {
    const fit = focusFit(last.device, last.filter, last.defaults, now);
    if (fit && !fit.variable) return { due: false, line: `the focus model finds no temperature slope (${fit.n} sweeps): the focus at ${last.position} holds` };
    return null;
  }
  const due = Math.abs(sh.shift) >= sh.limit;
  return { due, line: `the focus model puts the best focus ${sh.shift >= 0 ? '+' : ''}${sh.shift} from the focus at ${last.position} (${sh.variable === 'scope' ? "the scope's" : 'the air'} temperature since; limit ±${sh.limit})` };
}

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
