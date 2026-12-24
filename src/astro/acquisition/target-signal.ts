/**
 * The target's own light above the sky around it, per colour, from one raw sub: the brightest twentieth
 * of the frame's blocks over its usual one, once the sky's slope and the optics' falloff (a quadratic
 * over the frame) are off. It moves with neither the Moon nor the filter's sky (IC 2177 through
 * IRCUT read 2.0–2.3 ADU/s in red over a sky from 12 to 27), so a frame whose target is missing shows.
 *
 * Kept with each test cohort and shown, not used to choose a filter: that choice is made once for a
 * target, and two filters' figures taken an hour apart differ by the air between them too.
 */
import type { ByColour, Colour } from '../../media/raw-scale.js';
import { median } from '../../util/stats.js';
import type { RawFrame } from './measure.js';

const NX = 24;
const NY = 16;
/** a block's level: under its median, so its stars do not lift it */
const BLOCK_QUANTILE = 0.35;
const SIGNAL_QUANTILE = 0.95;
const BLOCK_SAMPLES = 1500;

/** Least squares for a quadratic surface over the blocks kept. */
function surface(v: number[], use: boolean[], terms: number[][]): number[] {
  const k = terms[0].length;
  const a = Array.from({ length: k }, () => new Array<number>(k + 1).fill(0));
  v.forEach((y, i) => {
    if (!use[i]) return;
    for (let r = 0; r < k; r++) {
      for (let c = 0; c < k; c++) a[r][c] += terms[i][r] * terms[i][c];
      a[r][k] += terms[i][r] * y;
    }
  });
  for (let i = 0; i < k; i++) {
    const p = a.slice(i).reduce((b, row, j) => (Math.abs(row[i]) > Math.abs(a[b][i]) ? i + j : b), i);
    [a[i], a[p]] = [a[p], a[i]];
    if (Math.abs(a[i][i]) < 1e-12) return new Array<number>(k).fill(0);
    for (let r = 0; r < k; r++) if (r !== i) {
      const f = a[r][i] / a[i][i];
      for (let c = i; c <= k; c++) a[r][c] -= f * a[i][c];
    }
  }
  return a.map((row, i) => row[k] / row[i]);
}

/** Per colour, e⁻/s per pixel; null for a frame without a colour mosaic. */
export function targetSignal(f: RawFrame, ePerAdu: number): ByColour | null {
  const p = String(f.bayer ?? '').trim().toUpperCase();
  if (!/^(RGGB|BGGR|GRBG|GBRG)$/.test(p) || !f.exposureS || f.width < 8 * NX || f.height < 8 * NY) return null;
  const bw = Math.floor(f.width / 2 / NX);
  const bh = Math.floor(f.height / 2 / NY);
  const step = Math.max(1, Math.floor(Math.sqrt((bw * bh) / BLOCK_SAMPLES)));
  const terms: number[][] = [];
  for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
    const x = (2 * i) / (NX - 1) - 1;
    const y = (2 * j) / (NY - 1) - 1;
    terms.push([1, x, y, x * x, y * y, x * y]);
  }
  const out = {} as ByColour;
  for (const c of ['R', 'G', 'B'] as Colour[]) {
    const ox = p.indexOf(c) % 2;
    const oy = p.indexOf(c) >> 1;
    const level: number[] = [];
    for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
      const v: number[] = [];
      for (let y = 0; y < bh; y += step) for (let x = 0; x < bw; x += step) v.push(f.data[((j * bh + y) * 2 + oy) * f.width + (i * bw + x) * 2 + ox]);
      v.sort((a, b) => a - b);
      level.push(v[Math.floor(BLOCK_QUANTILE * v.length)]);
    }
    let use = level.map(() => true);
    let rest = level;
    let usual = 0;
    // the surface is the sky's: blocks above it are the target, and leave the fit
    for (let it = 0; it < 6; it++) {
      const k = surface(level, use, terms);
      rest = level.map((v, i) => v - terms[i].reduce((a, t, n) => a + t * k[n], 0));
      const kept = rest.filter((_, i) => use[i]);
      usual = median(kept);
      const s = 1.4826 * median(kept.map((v) => Math.abs(v - usual)));
      use = rest.map((v) => v - usual < 1.5 * s && v - usual > -3 * s);
      if (use.filter(Boolean).length < level.length / 4) break;
    }
    const sorted = [...rest].sort((a, b) => a - b);
    out[c] = Math.round((Math.max(0, sorted[Math.floor(SIGNAL_QUANTILE * sorted.length)] - usual) * ePerAdu * 1000) / f.exposureS) / 1000;
  }
  return out;
}
