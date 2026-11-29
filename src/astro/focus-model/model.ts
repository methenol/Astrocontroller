/**
 * What the recorded sweeps say about where the best focus is now, and how sure that is.
 *
 * The best focus through a filter is fitted as a straight line in a temperature — the scope's own
 * (the Seestar's body, the Dwarf's tele camera) or the forecast air temperature, whichever predicts
 * the left-out sweeps better — or as a constant when neither earns its slope. Sweeps through other
 * filters count too, moved by the measured filter offsets (focus-offsets). Two kinds of scatter
 * are told apart: between nights (dew, the tube, whatever the temperature does not capture) and
 * within a night. Tonight's own sweeps anchor the night's level, shrunk toward the line by how
 * much the nights usually differ, so after one good sweep the rest of the night follows the
 * temperature from there.
 *
 * Confident means the prediction's 1σ is no wider than what a sweep would give: the depth of
 * focus (how far the focus can be off before the stars grow by TOL_RISE, from the curves' own
 * curvature) or the sweep's own repeatability (two sweeps minutes apart on one target), the larger.
 * A sweep cannot place the focus better than its repeatability, and inside the depth of focus it
 * does not matter. A check that failed tonight (focus_model action=apply) takes the confidence
 * away until a sweep has been recorded after it.
 *
 * Altitude and azimuth are recorded and tested against what the line leaves unexplained (they are
 * reported, never used: on these mounts in EQ mode the compass direction does not set how the tube
 * hangs, and the data show nothing yet).
 */
import { median } from '../../util/stats.js';
import { offsetStatus, shiftBetween } from '../focus-offsets/model.js';
import { focusRecord, type FocusPoint } from './store.js';

export const MIN_POINTS = 5;
export const MIN_NIGHTS = 2;
/** points older than this are not fitted (a season apart, the scope serviced) */
const MAX_AGE_DAYS = 365;
const SLOPE_MIN_N = 6;
const SLOPE_MIN_RANGE_C = 3;
/** a slope is used only when it predicts the left-out sweeps this much better than a constant */
const SLOPE_GAIN = 0.9;
const OUTLIER_MADS = 3.5;
const MAD_SIGMA = 1.4826;
/** the stars may grow by this much (HFR) before the focus is off */
export const TOL_RISE = 0.1;
const TOL_MIN = 1.5;
const TOL_MAX = 25;
/** two sweeps this close in time on one night measure the sweep's own repeatability */
const PAIR_MS = 45 * 60e3;
const PAIR_MAX_DC = 1;
const MIN_PAIRS = 3;
const SIGMA_FLOOR = 0.5;

export interface DriverDefaults {
  /** focus units either side of the best the stars stay within TOL_RISE (before curves are measured) */
  toleranceUnits: number;
  /** a sweep's own repeatability, 1σ focus units (before pairs are measured) */
  sweepNoiseUnits: number;
}

export type Variable = 'scope' | 'air';

export interface FocusFit {
  device: string;
  filter: string;
  /** points fitted (accepted, in range, after outliers) */
  n: number;
  nights: number;
  outliers: number;
  variable: Variable | null;
  /** focus units per °C of the variable */
  slope: number | null;
  /** the variable's mean over the points (the line passes through mean, centreC) */
  centreC: number | null;
  mean: number;
  /** residual 1σ of the line, all points */
  residual: number;
  /** 1σ of a night's level about the line */
  betweenNights: number;
  /** 1σ within one night about its own level */
  withinNight: number;
  sweepNoise: number;
  sweepNoiseFrom: 'pairs' | 'default';
  tolerance: number;
  toleranceFrom: 'curves' | 'default';
  /** the confidence limit: max(tolerance, sweepNoise) */
  limit: number;
  /** leave-one-out RMS error of the chosen model, and of a constant */
  looRms: number;
  looRmsConst: number;
  /** pointing tested against the residuals */
  pointing: string;
  /** the usual sharpest HFR through this filter (px), for the check */
  baselineHfrPx: number | null;
}

export interface FocusPrediction {
  device: string;
  filter: string;
  position: number | null;
  sigma: number | null;
  limit: number | null;
  confident: boolean;
  /** tonight's sweeps that anchor the level */
  anchors: number;
  /** a check failed tonight with no sweep after it */
  failedCheck: boolean;
  variable: Variable | null;
  valueC: number | null;
  line: string;
  fit: FocusFit | null;
}

export interface PredictInput {
  night: string;
  scopeC?: number;
  airC?: number;
  now?: number;
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const varOf = (p: { scopeC?: number; airC?: number }, v: Variable) => (v === 'scope' ? p.scopeC : p.airC);

interface Pt {
  p: FocusPoint;
  /** in the filter's frame */
  pos: number;
}

/** The accepted points as positions through one filter (other filters moved by their offsets). */
function pointsFor(device: string, filter: string, now: number): Pt[] {
  const rec = focusRecord(device);
  if (!rec) return [];
  let st: ReturnType<typeof offsetStatus> | null = null;
  try {
    st = offsetStatus(device);
  } catch {
    st = null;
  }
  const out: Pt[] = [];
  for (const p of rec.points) {
    if (!p.accepted || !fin(p.position) || now - p.at > MAX_AGE_DAYS * 86400e3) continue;
    if (p.filter === filter) out.push({ p, pos: p.position });
    else if (st && st.status !== 'unknown') {
      const shift = shiftBetween(st, p.filter, filter, p.scopeC);
      if (shift !== null) out.push({ p, pos: p.position + shift });
    }
  }
  return out;
}

interface Line {
  variable: Variable | null;
  slope: number;
  centre: number;
  mean: number;
  sxx: number;
  n: number;
  /** residual variance (n − params) */
  s2: number;
  loo: number;
}

function fitLine(pts: Pt[], v: Variable | null): Line {
  const n = pts.length;
  const ys = pts.map((x) => x.pos);
  const mean = ys.reduce((a, b) => a + b, 0) / n;
  if (!v) {
    const ss = ys.reduce((a, y) => a + (y - mean) ** 2, 0);
    const s2 = n > 1 ? ss / (n - 1) : 0;
    // leave-one-out of a mean: e_i · n/(n−1)
    const loo = n > 1 ? Math.sqrt(ys.reduce((a, y) => a + ((y - mean) * n / (n - 1)) ** 2, 0) / n) : Infinity;
    return { variable: null, slope: 0, centre: 0, mean, sxx: 0, n, s2, loo };
  }
  const xs = pts.map((x) => varOf(x.p, v)!);
  const centre = xs.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - centre) * (ys[i] - mean);
    sxx += (xs[i] - centre) ** 2;
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  let ss = 0;
  let loo = 0;
  for (let i = 0; i < n; i++) {
    const e = ys[i] - (mean + slope * (xs[i] - centre));
    ss += e * e;
    const h = 1 / n + (sxx > 0 ? (xs[i] - centre) ** 2 / sxx : 0);
    loo += (e / Math.max(1e-6, 1 - h)) ** 2;
  }
  return { variable: v, slope, centre, mean, sxx, n, s2: n > 2 ? ss / (n - 2) : 0, loo: Math.sqrt(loo / n) };
}

const predictLine = (l: Line, x: number | undefined) => (l.variable && fin(x) ? l.mean + l.slope * (x - l.centre) : l.mean);

/** Drop the points more than OUTLIER_MADS robust deviations off the line, once. */
function robust(pts: Pt[], v: Variable | null): { pts: Pt[]; line: Line; outliers: number } {
  let line = fitLine(pts, v);
  const res = pts.map((x) => x.pos - predictLine(line, v ? varOf(x.p, v) : undefined));
  const mad = median(res.map((e) => Math.abs(e - median(res)))) * MAD_SIGMA;
  const lim = OUTLIER_MADS * Math.max(mad, 1);
  const kept = pts.filter((_, i) => Math.abs(res[i]) <= lim);
  if (kept.length < pts.length && kept.length >= MIN_POINTS) line = fitLine(kept, v);
  else return { pts, line, outliers: 0 };
  return { pts: kept, line, outliers: pts.length - kept.length };
}

function choose(pts: Pt[]): { pts: Pt[]; line: Line; outliers: number; looConst: number } {
  const constant = robust(pts, null);
  let best = { ...constant, looConst: constant.line.loo };
  for (const v of ['scope', 'air'] as const) {
    const sub = pts.filter((x) => fin(varOf(x.p, v)));
    if (sub.length < SLOPE_MIN_N) continue;
    const xs = sub.map((x) => varOf(x.p, v)!);
    if (Math.max(...xs) - Math.min(...xs) < SLOPE_MIN_RANGE_C) continue;
    const lin = robust(sub, v);
    // against a constant on the same points
    const c = robust(sub, null);
    if (lin.line.loo <= SLOPE_GAIN * c.line.loo && lin.line.loo < (best.line.variable ? best.line.loo : Infinity)) best = { ...lin, looConst: c.line.loo };
  }
  return best;
}

/** Between and within night scatter about the line. */
function nightScatter(pts: Pt[], line: Line): { between: number; within: number } {
  const byNight = new Map<string, number[]>();
  for (const x of pts) {
    const e = x.pos - predictLine(line, line.variable ? varOf(x.p, line.variable) : undefined);
    byNight.set(x.p.night, [...(byNight.get(x.p.night) ?? []), e]);
  }
  const groups = [...byNight.values()];
  let ssw = 0;
  let dfw = 0;
  for (const g of groups) {
    if (g.length < 2) continue;
    const m = g.reduce((a, b) => a + b, 0) / g.length;
    ssw += g.reduce((a, e) => a + (e - m) ** 2, 0);
    dfw += g.length - 1;
  }
  const total = Math.sqrt(Math.max(line.s2, SIGMA_FLOOR ** 2));
  if (!dfw || groups.length < 2) return { between: total / Math.SQRT2, within: total / Math.SQRT2 };
  const within = Math.sqrt(ssw / dfw);
  const means = groups.map((g) => g.reduce((a, b) => a + b, 0) / g.length);
  const mm = means.reduce((a, b) => a + b, 0) / means.length;
  const varMeans = means.reduce((a, m) => a + (m - mm) ** 2, 0) / Math.max(1, means.length - 1);
  const invN = groups.reduce((a, g) => a + 1 / g.length, 0) / groups.length;
  const between = groups.length >= 3 ? Math.sqrt(Math.max(0, varMeans - within ** 2 * invN)) : total / Math.SQRT2;
  return { between, within: Math.max(within, SIGMA_FLOOR) };
}

/** The sweep's own repeatability from pairs of sweeps minutes apart on one night. */
function sweepNoise(pts: Pt[]): number | null {
  const sorted = [...pts].sort((a, b) => a.p.at - b.p.at);
  const d2: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1];
    const b = sorted[i];
    if (a.p.night !== b.p.night || b.p.at - a.p.at > PAIR_MS) continue;
    if (fin(a.p.scopeC) && fin(b.p.scopeC) && Math.abs(a.p.scopeC - b.p.scopeC) > PAIR_MAX_DC) continue;
    d2.push((b.pos - a.pos) ** 2);
  }
  return d2.length >= MIN_PAIRS ? Math.sqrt(d2.reduce((a, b) => a + b, 0) / d2.length / 2) : null;
}

/** How far the focus can be off before the stars grow by TOL_RISE, from the curves' curvature. */
function toleranceOf(pts: Pt[]): number | null {
  const ks = pts.map((x) => x.p.curvature).filter((k): k is number => fin(k) && k > 0);
  if (ks.length < 3) return null;
  return Math.min(TOL_MAX, Math.max(TOL_MIN, Math.sqrt(TOL_RISE / median(ks))));
}

function pointingLine(pts: Pt[], line: Line): string {
  const rows = pts.filter((x) => fin(x.p.altDeg) && fin(x.p.azDeg)).map((x) => ({ e: x.pos - predictLine(line, line.variable ? varOf(x.p, line.variable) : undefined), alt: x.p.altDeg!, az: x.p.azDeg! }));
  if (rows.length < 12) return `altitude/azimuth: ${rows.length} sweeps with a pointing recorded, too few to test`;
  const r2 = (xs: number[], ys: number[]) => {
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let i = 0; i < n; i++) {
      sxy += (xs[i] - mx) * (ys[i] - my);
      sxx += (xs[i] - mx) ** 2;
      syy += (ys[i] - my) ** 2;
    }
    return sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;
  };
  const es = rows.map((r) => r.e);
  const alt = r2(rows.map((r) => r.alt), es);
  const az = Math.max(r2(rows.map((r) => Math.sin((r.az * Math.PI) / 180)), es), r2(rows.map((r) => Math.cos((r.az * Math.PI) / 180)), es));
  const word = (x: number) => (x >= 0.3 ? `explains ${Math.round(x * 100)} % of what is left (worth a look)` : `no effect (r² ${x.toFixed(2)})`);
  return `altitude: ${word(alt)}; azimuth: ${word(az)} (${rows.length} sweeps; not used in the prediction)`;
}

/** The fit for one filter on a device; null when there are too few points. */
export function focusFit(device: string, filter: string, defaults: DriverDefaults, now = Date.now()): FocusFit | null {
  const all = pointsFor(device, filter, now);
  const nights = new Set(all.map((x) => x.p.night)).size;
  if (all.length < MIN_POINTS || nights < MIN_NIGHTS) return null;
  const c = choose(all);
  const sc = nightScatter(c.pts, c.line);
  const noise = sweepNoise(c.pts);
  const tol = toleranceOf(c.pts);
  const sweepN = noise ?? defaults.sweepNoiseUnits;
  const tolerance = tol ?? defaults.toleranceUnits;
  const own = c.pts.filter((x) => x.p.filter === filter && fin(x.p.hfrPx)).sort((a, b) => b.p.at - a.p.at).slice(0, 10);
  return {
    device,
    filter,
    n: c.pts.length,
    nights: new Set(c.pts.map((x) => x.p.night)).size,
    outliers: c.outliers,
    variable: c.line.variable,
    slope: c.line.variable ? Math.round(c.line.slope * 100) / 100 : null,
    centreC: c.line.variable ? r1(c.line.centre) : null,
    mean: r1(c.line.mean),
    residual: r1(Math.sqrt(c.line.s2)),
    betweenNights: r1(sc.between),
    withinNight: r1(sc.within),
    sweepNoise: r1(sweepN),
    sweepNoiseFrom: noise === null ? 'default' : 'pairs',
    tolerance: r1(tolerance),
    toleranceFrom: tol === null ? 'default' : 'curves',
    limit: r1(Math.max(tolerance, sweepN)),
    looRms: r1(c.line.loo),
    looRmsConst: r1(c.looConst),
    pointing: pointingLine(c.pts, c.line),
    baselineHfrPx: own.length ? Math.round(median(own.map((x) => x.p.hfrPx!)) * 100) / 100 : null,
  };
}

/** Where the best focus through a filter is now, how sure, and whether that is enough to skip a sweep. */
export function predictFocus(device: string, filter: string, input: PredictInput, defaults: DriverDefaults): FocusPrediction {
  const now = input.now ?? Date.now();
  const fit = focusFit(device, filter, defaults, now);
  const base = { device, filter, anchors: 0, failedCheck: false, fit };
  if (!fit) {
    const n = pointsFor(device, filter, now).length;
    return { ...base, position: null, sigma: null, limit: null, confident: false, variable: null, valueC: null, line: `no focus model yet through ${filter}: ${n} good sweep(s) recorded, ${MIN_POINTS} over ${MIN_NIGHTS}+ nights needed — sweep, and every good sweep is recorded` };
  }
  // the variable the fit wants, if it is known now; else the constant level
  const pts = pointsFor(device, filter, now);
  let v = fit.variable;
  let x = v ? varOf(input, v) : undefined;
  let line: Line;
  let used: Pt[];
  if (v && !fin(x)) {
    v = null;
    x = undefined;
  }
  if (v) {
    const r = robust(pts.filter((p) => fin(varOf(p.p, v!))), v);
    line = r.line;
    used = r.pts;
  } else {
    const r = robust(pts, null);
    line = r.line;
    used = r.pts;
  }
  const atX = predictLine(line, x);
  const varFit = line.s2 * (1 / line.n + (v && line.sxx > 0 && fin(x) ? (x - line.centre) ** 2 / line.sxx : 0));
  const sc = nightScatter(used, line);
  const jitter2 = Math.max(0, sc.within ** 2 - fit.sweepNoise ** 2);
  // tonight's sweeps: the night's level
  const tonight = used.filter((p) => p.p.night === input.night);
  const res = tonight.map((p) => p.pos - predictLine(line, v ? varOf(p.p, v) : undefined));
  const k = res.length;
  const su2 = sc.between ** 2;
  const se2 = Math.max(sc.within ** 2, SIGMA_FLOOR ** 2);
  let level = 0;
  let varLevel = su2;
  if (k) {
    if (su2 > 0) {
      level = res.reduce((a, b) => a + b, 0) / (k + se2 / su2);
      varLevel = 1 / (k / se2 + 1 / su2);
    } else varLevel = 0;
  }
  const sigma = Math.sqrt(varFit + varLevel + jitter2);
  const position = Math.round(atX + level);
  // a check that failed tonight, with no sweep recorded after it
  const rec = focusRecord(device);
  const lastFail = rec?.checks.filter((c) => c.night === input.night && c.result === 'fail').at(-1);
  const lastSweep = rec?.points.filter((p) => p.night === input.night && p.accepted).at(-1);
  const failedCheck = !!lastFail && (!lastSweep || lastSweep.at < lastFail.at);
  const confident = !failedCheck && sigma <= fit.limit;
  const how = v ? `${signed(fit.slope!)} per °C of the ${v === 'scope' ? "scope's" : 'air'} temperature (${r1(x!)} °C now)` : fit.variable ? `the ${fit.variable} temperature is not known now: the level alone` : 'a constant (no temperature slope earned)';
  const line2 = [
    `predicted ${position} ±${r1(sigma)} through ${filter}`,
    `${how}; ${fit.n} sweeps over ${fit.nights} nights${k ? `, anchored by ${k} tonight` : ', none tonight yet'}`,
    `limit ±${fit.limit} (depth of focus ±${fit.tolerance} ${fit.toleranceFrom === 'curves' ? 'from the curves' : '(default)'}, sweep repeatability ±${fit.sweepNoise} ${fit.sweepNoiseFrom === 'pairs' ? 'measured' : '(default)'})`,
    failedCheck ? 'a check failed tonight since the last sweep: sweep' : confident ? 'confident: no sweep needed' : 'not confident enough: sweep',
  ].join('; ');
  return { ...base, position, sigma: r1(sigma), limit: fit.limit, confident, anchors: k, failedCheck, variable: v, valueC: fin(x) ? r1(x) : null, line: line2 };
}

/** How far the model says the best focus has moved between two moments of one night (null: it cannot tell). */
export function predictedShift(device: string, filter: string, from: PredictInput, to: PredictInput, defaults: DriverDefaults): { shift: number; variable: Variable; limit: number } | null {
  const fit = focusFit(device, filter, defaults, to.now);
  if (!fit || !fit.variable || fit.slope === null) return null;
  const a = varOf(from, fit.variable);
  const b = varOf(to, fit.variable);
  if (!fin(a) || !fin(b)) return null;
  return { shift: r1(fit.slope * (b - a)), variable: fit.variable, limit: fit.limit };
}

const signed = (x: number) => `${x >= 0 ? '+' : ''}${x}`;
