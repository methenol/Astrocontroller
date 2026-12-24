/**
 * Whether a "raw" sub still holds the sensor's own numbers, or the scope calibrated it before
 * saving, and what it multiplied each colour by.
 *
 * A sub can come off a scope dark-subtracted and flat-fielded with nothing in its header to say so,
 * and the change can fall between two subs of one session (2026-12-04, 03:30 UT: hot pixels gone, the
 * black on the BIAS card, green ×0.80, red ×1.48, blue ×1.47). Read as raw, such a sub loses its dark
 * level a second time, its conversion gain is off by the factor, and its stars look dimmer under
 * the same sky. Two properties of a sensor tell the two apart, whatever the scope:
 *
 * - the grid: an ADC's codes scaled to 16 bits leave the same spacing between values in every colour.
 *   Dark subtraction and a flat blur it, or leave each colour another spacing;
 * - the gain: one sensor turns electrons to ADU alike under every colour filter, so its noise² over
 *   its level (photon transfer) is the same in all three, unless each colour was multiplied.
 *
 * A frame is only called calibrated when the grid is gone and the colours disagree; one that cannot
 * say (no BIAS card, too little light) is taken as raw.
 */
import { median } from '../util/stats.js';

export type Colour = 'R' | 'G' | 'B';
export type ByColour = Record<Colour, number>;
const COLOURS: Colour[] = ['R', 'G', 'B'];

interface Mosaic {
  width: number;
  height: number;
  data: Float32Array;
  bayer?: string;
  header?: Record<string, unknown>;
}

/** What one frame's colours measure, ADU: enough to judge it once the sensor's gain is known. */
export interface RawChannels {
  /** the camera's own offset, off its BIAS card */
  biasAdu: number;
  /** the median above the offset, and the variance of one pixel */
  level: ByColour;
  variance: ByColour;
  /** the spacing all three colours share (null: none, so the values were rescaled or never had one) */
  gridAdu: number | null;
}

const MAD_SIGMA = 1.4826;
/** var(x − mean of 4 independent neighbours) = 1.25 var(x) */
const NEIGHBOUR_VAR = 1.25;
/** pixels sampled per colour */
const SAMPLES = 60_000;
/** the histogram stretch the spacing is looked for in, values; spacings from 2 to GRID_MAX */
const GRID_SPAN = 1024;
const GRID_MAX = 40;
/** the grid's peak over the median of the periodogram: raw subs measured 50,000 and up, calibrated ones under 500 */
const GRID_POWER = 3000;
/** the colours' spacings agree within this share */
const GRID_AGREE = 0.01;
/** colours whose gains differ by more than this were multiplied (raw subs stay within 1.17) */
const GAIN_APART = 1.2;
/** the sky's shot noise has to be this share of a colour's variance for its gain to mean anything */
const SHOT_SHARE = 0.3;
/** a flat and white balance stay within this; beyond, it is not a calibration that was found */
const GAIN_RANGE: readonly [number, number] = [0.25, 4];

/** Offsets of each colour's (first) pixel in the 2×2 cell. */
function offsets(bayer: string): Record<Colour, [number, number]> | null {
  const p = bayer.trim().toUpperCase();
  if (!/^(RGGB|BGGR|GRBG|GBRG)$/.test(p)) return null;
  const at = (c: string): [number, number] => [p.indexOf(c) % 2, p.indexOf(c) >> 1];
  return { R: at('R'), G: at('G'), B: at('B') };
}

/** The strongest regular spacing in a sample's histogram, from a periodogram of its core. */
function spacing(values: number[], centre: number): { step: number; power: number } | null {
  const lo = Math.round(centre) - GRID_SPAN / 2;
  const hist = new Float64Array(GRID_SPAN);
  for (const v of values) {
    const i = Math.round(v) - lo;
    if (i >= 0 && i < GRID_SPAN) hist[i]++;
  }
  // the histogram's own shape taken out: each bin against its neighbourhood, in counting σ
  const half = 32;
  const cum = new Float64Array(GRID_SPAN + 1);
  for (let i = 0; i < GRID_SPAN; i++) cum[i + 1] = cum[i] + hist[i];
  const z = new Float64Array(GRID_SPAN);
  for (let i = half; i < GRID_SPAN - half; i++) {
    const m = (cum[i + half + 1] - cum[i - half]) / (2 * half + 1);
    z[i] = ((hist[i] - m) / Math.sqrt(m + 1)) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (GRID_SPAN - 1)));
  }
  const n = GRID_SPAN * 4;
  const power: number[] = [];
  let best = 0;
  let bestK = 0;
  for (let k = Math.ceil(n / GRID_MAX); k < n / 2; k++) {
    // Goertzel: one frequency at a time, no table
    const c = 2 * Math.cos((2 * Math.PI * k) / n);
    let a = 0;
    let b = 0;
    for (let i = 0; i < GRID_SPAN; i++) {
      const s = z[i] + c * a - b;
      b = a;
      a = s;
    }
    const p = a * a + b * b - c * a * b;
    power.push(p);
    if (p > best) {
      best = p;
      bestK = k;
    }
  }
  const floor = median(power);
  return bestK && floor > 0 ? { step: n / bestK, power: best / floor } : null;
}

/** The colours of a raw mosaic measured, or null when it cannot be judged (no Bayer pattern, no BIAS card). */
export function rawChannels(f: Mosaic): RawChannels | null {
  const hit = measured.get(f.data);
  if (hit !== undefined) return hit;
  const out = measure(f);
  measured.set(f.data, out);
  return out;
}

/** a check and the cohort it opens judge the same frame */
const measured = new WeakMap<Float32Array, RawChannels | null>();

function measure(f: Mosaic): RawChannels | null {
  const o = f.bayer ? offsets(f.bayer) : null;
  const biasAdu = Number(f.header?.BIAS ?? NaN);
  if (!o || !Number.isFinite(biasAdu) || f.width < 64 || f.height < 64) return null;
  const { width: w, height: h, data: d } = f;
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 4 / SAMPLES))) * 2;
  const level = {} as ByColour;
  const variance = {} as ByColour;
  const steps: Array<{ step: number; power: number } | null> = [];
  for (const c of COLOURS) {
    const values: number[] = [];
    const resid: number[] = [];
    for (let y = 2 + o[c][1]; y < h - 2; y += step) {
      for (let x = 2 + o[c][0]; x < w - 2; x += step) {
        const i = y * w + x;
        values.push(d[i]);
        resid.push(d[i] - (d[i - 2] + d[i + 2] + d[i - 2 * w] + d[i + 2 * w]) / 4);
      }
    }
    const m = median(values);
    const rm = median(resid);
    level[c] = m - biasAdu;
    variance[c] = (median(resid.map((r) => Math.abs(r - rm))) * MAD_SIGMA) ** 2 / NEIGHBOUR_VAR;
    steps.push(spacing(values, m));
  }
  const s0 = steps[0]?.step ?? 0;
  const shared = steps.every((s) => s && s.power > GRID_POWER && Math.abs(s.step - s0) <= GRID_AGREE * s0);
  return { biasAdu, level, variance, gridAdu: shared ? s0 : null };
}

/**
 * What each colour of a calibrated sub was multiplied by; null for a raw sub, or one that cannot say.
 *
 * A pixel's variance is g·level/K + g²·RN² (K the sensor's e⁻/ADU, RN its read noise in raw ADU). A flat
 * is normalised to its own mean, so the four pixels of a cell divide out to 1: mean(1/g) = 1 settles K
 * from the frame itself, and no stored gain is needed (checked on the subs either side of a switch:
 * 0.97 and 0.98 on two sensors).
 */
export function calibrationGains(c: RawChannels | null | undefined, readNoiseAdu: number): ByColour | null {
  if (!c || c.gridAdu !== null) return null;
  if (COLOURS.some((k) => !(c.level[k] > 0) || !(c.variance[k] > 0))) return null;
  const rn2 = Math.max(0, readNoiseAdu) ** 2;
  const at = (invK: number): ByColour => {
    const g = {} as ByColour;
    for (const k of COLOURS) {
      const shot = c.level[k] * invK;
      g[k] = rn2 > 1e-9 ? (Math.sqrt(shot ** 2 + 4 * rn2 * c.variance[k]) - shot) / (2 * rn2) : c.variance[k] / shot;
    }
    return g;
  };
  const cell = (g: ByColour) => (1 / g.R + 2 / g.G + 1 / g.B) / 4;
  // more electrons per ADU, less shot noise to explain the variance: the gains rise with K
  let lo = 1e-4;
  let hi = 1e6;
  for (let i = 0; i < 80; i++) {
    const mid = Math.sqrt(lo * hi);
    if (cell(at(mid)) > 1) hi = mid;
    else lo = mid;
  }
  const invK = Math.sqrt(lo * hi);
  const g = at(invK);
  for (const k of COLOURS) {
    if (!(g[k] >= GAIN_RANGE[0] && g[k] <= GAIN_RANGE[1])) return null;
    if ((g[k] * c.level[k] * invK) / c.variance[k] < SHOT_SHARE) return null;
  }
  const all = COLOURS.map((k) => g[k]);
  return Math.max(...all) / Math.min(...all) > GAIN_APART ? g : null;
}

/** A calibrated mosaic put back on the sensor's scale: each colour divided by its factor about the BIAS level. */
export function toSensorScale(f: Mosaic, biasAdu: number, g: ByColour): Float32Array {
  const out = Float32Array.from(f.data);
  const p = f.bayer!.trim().toUpperCase();
  const by = [...p].map((c) => 1 / g[c as Colour]);
  for (let y = 0; y < f.height; y++) {
    const a = by[(y % 2) * 2];
    const b = by[(y % 2) * 2 + 1];
    const row = y * f.width;
    for (let x = 0; x < f.width; x++) out[row + x] = biasAdu + (f.data[row + x] - biasAdu) * (x % 2 ? b : a);
  }
  return out;
}
