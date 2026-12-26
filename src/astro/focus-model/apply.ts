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
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { errMsg, logger } from '../../log.js';
import { writeFileAtomic } from '../../util/fs.js';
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
/** the sweep's own sample at the model's position this much softer than its sharpest one: the sweep says the model is wrong */
const MODEL_CONTRADICTED = 1.15;
/** the check after the telescope's own autofocus waits no longer: it stands without one */
const OWN_CHECK_MS = 60_000;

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
  measure(o?: { timeoutMs?: number; wideAperturePx?: number }): Promise<StarSharpness>;
  /** why the focuser must not move now (a stack collecting, an operation), else null */
  blocked(): string | null;
  min: number;
  max: number;
  /** come onto a position from this many units below it, as the driver's own sweep does (0: straight there) */
  approach?: number;
  /** the sweep line the procedure runs when a sweep is needed */
  sweepCall(center: number): string;
  autofocusCall: string;
  /**
   * The telescope's own autofocus, where it beats the model: applyFocus runs it first and falls back
   * on the model. Resolves with the position it chose; throws when it failed.
   */
  autofocus?(): Promise<number | null>;
  /** tell the journal what the focus is collecting on */
  journal?(text: string, position: number): void;
}

/** What the last focus was, for the refocus line (one scope per process); kept in a file, so a restart mid-stack does not fall back to the clock. */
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
const lastFile = () => path.join(config.paths.data, 'last-focus.json');

function setLast(l: LastFocus): void {
  last = l;
  try {
    writeFileAtomic(lastFile(), JSON.stringify(l));
  } catch (e) {
    log.warn(`the last focus could not be kept for a restart: ${errMsg(e)}`);
  }
}

/** Read the last focus from its file (the first question after a start; a test asks for it). */
export function reloadLastFocus(): void {
  last = null;
  try {
    const l = JSON.parse(fs.readFileSync(lastFile(), 'utf8')) as LastFocus;
    if (typeof l.at === 'number' && typeof l.device === 'string' && typeof l.filter === 'string' && typeof l.position === 'number' && l.defaults) last = l;
  } catch {
    /* none kept */
  }
}
let live: FocusModelDriver | null = null;

/** The driver whose temperatures the refocus line reads. */
export function setFocusModelDriver(d: FocusModelDriver | null): void {
  live = d;
}

const notePoint = (d: FocusModelDriver, device: string, filter: string, position: number) => {
  setLast({ device, filter, at: Date.now(), position, scopeC: d.scopeC(), airC: d.airC(), defaults: d.defaults });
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
      wide: r.aperturePx !== undefined && r.best.readingHfrPx !== undefined ? { hfrPx: r.best.hfrPx, aperturePx: r.aperturePx } : undefined,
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
    // a curve still falling at its edge has measured the model's own position, and found it soft
    const there = r.bestAtEdge && pr.position !== null ? r.samples.filter((s) => !s.error && s.hfrPx > 0).sort((a, b) => Math.abs(a.position - pr.position!) - Math.abs(b.position - pr.position!))[0] : undefined;
    if (there && Math.abs(there.position - pr.position!) <= 1 && there.hfrPx - 2 * there.hfrUncertaintyPx > MODEL_CONTRADICTED * r.best.hfrPx) {
      const why = `${j.why}, and the model's ${pr.position} measured softer (HFR ${there.hfrPx} px against ${r.best.hfrPx} at ${r.best.position})`;
      return { recorded: false, confident: false, why, line: `focus model: this sweep was NOT recorded — ${why}. Sweep again: ${d.sweepCall(r.best.position)}.` };
    }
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

/** The stars to compare a check with: tonight's seeing first (the sharpest its own focusing found through this filter), else the usual. */
function baselineOf(device: string, filter: string, night: string, pr: FocusPrediction): number | null {
  const tonight = (focusRecord(device)?.points ?? []).filter((p) => p.night === night && p.accepted && p.filter === filter && fin(p.hfrPx)).map((p) => p.hfrPx!);
  return tonight.length ? Math.round(median(tonight) * 100) / 100 : (pr.fit?.baselineHfrPx ?? null);
}

/** The same through a sweep's common aperture: tonight's sharpest through this filter, else the latest night's that has one. */
function wideBaselineOf(device: string, filter: string, night: string): { hfrPx: number; aperturePx: number } | null {
  const pts = (focusRecord(device)?.points ?? []).filter((p) => p.accepted && p.filter === filter && p.wide).sort((a, b) => b.at - a.at);
  return (pts.find((p) => p.night === night) ?? pts[0])?.wide ?? null;
}

function judgeCheck(x: StarSharpness | null, baseline: number | null, err?: string, wide?: { hfrPx: number; aperturePx: number } | null): { result: FocusCheck['result']; why: string } {
  if (!x || !x.ok || x.starsUsed < CHECK_MIN_STARS) return { result: 'unclear', why: `too few stars to judge (${err ?? x?.blocking ?? `${x?.starsUsed ?? 0} stars`})` };
  if (wide && x.wide && x.wide.aperturePx === wide.aperturePx) {
    const lim = wide.hfrPx * CHECK_SOFT + 2 * x.wide.uncertaintyPx;
    return { result: x.wide.hfrPx <= lim ? 'pass' : 'fail', why: `HFR ${x.wide.hfrPx.toFixed(2)} px through ${wide.aperturePx} px against the last sweep's ${wide.hfrPx.toFixed(2)} (limit ${lim.toFixed(2)})` };
  }
  if (!baseline) return { result: 'pass', why: 'no usual HFR through this filter yet: not compared' };
  const lim = baseline * CHECK_SOFT + 2 * (x.hfrUncertaintyPx ?? 0);
  return { result: x.hfrPx <= lim ? 'pass' : 'fail', why: `HFR ${x.hfrPx.toFixed(2)} px against the usual ${baseline.toFixed(2)} (limit ${lim.toFixed(2)})` };
}

/**
 * The telescope's own autofocus, then one frame to check it. Null when it failed or its stars are
 * soft: the model takes over. (2026-12-24, both Seestars: their raw subs either side of a focus
 * change were sharper at the autofocus's position wherever the two differed much, S50 Pro 858 to 793:
 * HFR 1.98 to 1.38 px. The ±10 sweeps were centred on the model's own prediction and confirmed it.)
 */
async function ownAutofocus(d: FocusModelDriver, c: { dev: { key: string; label: string }; filter: string; night: string; scopeC?: number; airC?: number; prediction: FocusPrediction }): Promise<ApplyResult | null> {
  let at: number | null;
  try {
    at = (await d.autofocus!()) ?? (await d.position());
  } catch (e) {
    log.info(`the telescope's autofocus failed (${errMsg(e)}): the focus model takes over`);
    return null;
  }
  if (at === null) return null;
  const baselineHfrPx = baselineOf(c.dev.key, c.filter, c.night, c.prediction);
  let seen: StarSharpness | null = null;
  let verdict: ReturnType<typeof judgeCheck> = { result: 'unclear', why: 'not measured' };
  // a soft first frame may still have been settling: measured again before it counts
  for (let i = 0; i < 2 && (i === 0 || verdict.result === 'fail'); i++) {
    let err: string | undefined;
    seen = await d.measure({ timeoutMs: OWN_CHECK_MS }).catch((e) => {
      err = errMsg(e);
      return null;
    });
    verdict = judgeCheck(seen, baselineHfrPx, err);
  }
  if (verdict.result === 'fail') {
    log.info(`the telescope's autofocus at ${at} left soft stars (${verdict.why}): the focus model takes over`);
    return null;
  }
  if (verdict.result === 'pass') {
    const pt = d.pointing();
    recordPoint({ id: id(), device: c.dev.key, at: Date.now(), night: c.night, filter: c.filter, position: at, scopeC: c.scopeC, airC: c.airC, altDeg: pt.altDeg, azDeg: pt.azDeg, hfrPx: seen!.hfrPx, stars: seen!.starsUsed, target: pt.target, source: 'autofocus', accepted: true }, c.dev.label);
  }
  setLast({ device: c.dev.key, filter: c.filter, at: Date.now(), position: at, scopeC: c.scopeC, airC: c.airC, defaults: d.defaults });
  const checked = verdict.result === 'pass' ? `checked: ${verdict.why}` : `check unclear: ${verdict.why}`;
  d.journal?.(`focus from the telescope's autofocus at ${at} (${checked})`, at);
  return {
    decision: 'FOCUSED',
    position: at,
    prediction: c.prediction,
    check: { hfrPx: seen?.ok ? seen.hfrPx : undefined, hfrArcsec: seen?.ok ? seen.hfrArcsec : undefined, stars: seen?.starsUsed, baselineHfrPx, result: verdict.result, why: verdict.why },
    line: `FOCUSED at ${at} by the telescope's autofocus (${checked}). Go on to the next step (no autofocus, no star_focus).`,
  };
}

/** Put the focuser on the prediction and check one frame there. */
export async function applyFocus(d: FocusModelDriver, o: { force?: boolean; signal?: AbortSignal } = {}): Promise<ApplyResult> {
  const why = d.blocked();
  if (why) throw new Error(`the focuser cannot move now: ${why}`);
  const dev = await d.device();
  const filter = await d.filter();
  if (!filter) throw new Error('the tele filter is not known');
  const night = d.night();
  const scopeC = d.scopeC();
  const airC = d.airC();
  const pr = predictFocus(dev.key, filter, { night, scopeC, airC }, d.defaults);
  if (d.autofocus) {
    const own = await ownAutofocus(d, { dev, filter, night, scopeC, airC, prediction: pr });
    if (own) return own;
    // interrupted, or something else took the scope: the fallback must not move the focuser now
    if (o.signal?.aborted) throw new Error('the focus was interrupted');
    const busy = d.blocked();
    if (busy) throw new Error(`the focuser cannot move now: ${busy}`);
  }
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
  const wide = wideBaselineOf(dev.key, filter, night);
  const measure = async () => {
    try {
      sharp = await d.measure({ wideAperturePx: wide?.aperturePx });
      err = undefined;
    } catch (e) {
      sharp = null;
      err = errMsg(e);
    }
  };
  await measure();
  const baseline = baselineOf(dev.key, filter, night, pr);
  const judge = (x: StarSharpness | null) => judgeCheck(x, baseline, err, wide);
  let verdict = judge(sharp);
  // one soft frame is not a soft focus: just after a stack or a move it may have been exposed while
  // something still settled (2026-12-23, S30: 3.14 px, then 1.61 px ten steps away; a sweep for nothing)
  if (verdict.result === 'fail') {
    const first = verdict.why;
    await measure();
    verdict = judge(sharp);
    log.info(`focus check: ${first}; measured again: ${verdict.why}`);
  }
  const { result, why: why2 } = verdict;
  const seen = sharp as StarSharpness | null;
  const decision: ApplyResult['decision'] = result === 'fail' ? 'SWEEP' : 'FOCUSED';
  recordCheck(dev.key, { at: Date.now(), night, filter, predicted: at, sigma: pr.sigma ?? 0, hfrPx: seen?.ok ? seen.hfrPx : undefined, baselineHfrPx: baseline ?? undefined, stars: seen?.starsUsed, result, decision: decision === 'FOCUSED' ? 'model' : 'sweep' }, dev.label);
  const check = { hfrPx: seen?.ok ? seen.hfrPx : undefined, hfrArcsec: seen?.ok ? seen.hfrArcsec : undefined, stars: seen?.starsUsed, baselineHfrPx: baseline, result, why: why2 };
  if (decision === 'FOCUSED') {
    setLast({ device: dev.key, filter, at: Date.now(), position: at, scopeC, airC, defaults: d.defaults });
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
  const far = !!baseline && !!seen?.ok && seen.hfrPx > CHECK_FAR * baseline;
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
/** `share`: the part of the model's limit the drift must reach (1: the limit itself). */
export function refocusDue(focusAt: number, now = Date.now(), share = 1): RefocusVerdict | null {
  if (!last) reloadLastFocus();
  if (!live || !last || Math.abs(last.at - focusAt) > 10 * 60e3) return null;
  const sh = predictedShift(last.device, last.filter, { night: '', scopeC: last.scopeC, airC: last.airC }, { night: '', scopeC: live.scopeC(), airC: live.airC(), now }, last.defaults);
  if (!sh) {
    const fit = focusFit(last.device, last.filter, last.defaults, now);
    if (fit && !fit.variable) return { due: false, line: `the focus model finds no temperature slope (${fit.n} sweeps): the focus at ${last.position} holds` };
    return null;
  }
  const limit = Math.round(sh.limit * share * 10) / 10;
  const due = Math.abs(sh.shift) >= limit;
  return { due, line: `the focus model puts the best focus ${sh.shift >= 0 ? '+' : ''}${sh.shift} from the focus at ${last.position} (${sh.variable === 'scope' ? "the scope's" : 'the air'} temperature since; limit ±${limit})` };
}

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
