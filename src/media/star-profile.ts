/**
 * Star widths by fitting each star's profile, on raw frames.
 *
 * The aperture HFR (analyze.ts) barely saw a focus that drifted by a quarter to a third: through
 * 2026-12-04 the fitted width of an S50 Pro's stars grew from 1.2 to 1.6 px while the HFR never rose
 * more than 7 %. Two thirds of the 200 stars it read were saturated, and it counts negative noise as
 * nothing, so faint wings read as light. A fit has neither fault: the background is a parameter, noise
 * stays signed, saturated stars are left out (their clipped cores fit half again too wide), and a
 * width does not depend on how bright a star is, so it does not matter which stars pass from one
 * frame to the next.
 *
 * Each star is a Moffat profile (β fixed, elliptical) fitted by Levenberg–Marquardt on one colour. The
 * stars are taken evenly over the frame, so the centre and the edges can be told apart: focus and
 * tilt show at the edges first.
 */
import { median } from '../util/stats.js';

export interface FittedStar {
  x: number;
  y: number;
  /** the profile's peak above its background, and its light (both in the plane's units) */
  peak: number;
  flux: number;
  /** full width at half maximum, px: along the long and the short axis */
  major: number;
  minor: number;
  /** direction of the long axis, radians, 0 along x */
  angle: number;
}

export interface StarProfile {
  stars: FittedStar[];
  /** medians, px of the plane */
  fwhmPx: number;
  centreFwhmPx?: number;
  edgeFwhmPx?: number;
  /** short over long axis, 1 = round */
  roundness: number;
  /** the elongations point one way (1) or every way (0): trailing against noise and coma */
  aligned: number;
  /** stars left out because their core is clipped */
  saturated: number;
}

const BETA = 2.5;
/** a Moffat's FWHM over its core radius */
const FWHM_OF_CORE = 2 * Math.sqrt(2 ** (1 / BETA) - 1);
/** stars this far above the noise are fitted */
const FIT_SIGMA = 12;
/** the frame's cells the stars are taken from, and how many of each */
const CELLS_X = 6;
const CELLS_Y = 6;
const PER_CELL = 6;
/** half the fitted window, px; widened once for stars that fill it */
const WINDOW = 6;
const WINDOW_WIDE = 14;
const WIDE_FROM_FWHM = 5;
/** fewer good fits than this say nothing of a frame */
const MIN_STARS = 8;
/** cores pile up within this share of the maximum where they clip (a flat spreads the clip level that much); above CLIP_SAFE of it a star is left out */
const CLIP_BAND = 0.15;
const CLIP_SAFE = 0.7;
/** as many pixels in the band make it clipping, not a hot pixel or two */
const CLIP_PIXELS = 12;
/** half the box a star's light is ranked by, px */
const RANK_BOX = 3;
/** a neighbour this close (in windows) and this bright spoils a fit */
const NEIGHBOUR_SHARE = 0.25;
/** the fit's residual scatter, as a share of the star's peak */
const MAX_RESIDUAL = 0.12;
const MAX_ITER = 25;
/** stars fainter than this share of the frame's usual bright one add noise, not information */
const FAINT_SHARE = 0.1;
/** the frame's middle and its corners, as a share of the half diagonal */
const CENTRE_R = 0.4;
const EDGE_R = 0.7;
const MIN_ZONE = 4;

interface Peak {
  x: number;
  y: number;
  v: number;
  /** light in the ranking box */
  f: number;
}

/** Solve A·x = b in place (symmetric, small); false when it is singular. */
function solve(a: Float64Array, b: Float64Array, n: number): boolean {
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(a[r * n + i]) > Math.abs(a[p * n + i])) p = r;
    if (Math.abs(a[p * n + i]) < 1e-14) return false;
    if (p !== i) {
      for (let c = 0; c < n; c++) [a[i * n + c], a[p * n + c]] = [a[p * n + c], a[i * n + c]];
      [b[i], b[p]] = [b[p], b[i]];
    }
    for (let r = i + 1; r < n; r++) {
      const f = a[r * n + i] / a[i * n + i];
      if (!f) continue;
      for (let c = i; c < n; c++) a[r * n + c] -= f * a[i * n + c];
      b[r] -= f * b[i];
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let c = i + 1; c < n; c++) s -= a[i * n + c] * b[c];
    b[i] = s / a[i * n + i];
  }
  return true;
}

const N = 7;

/** One star fitted: amplitude, centre, background and the profile's quadratic form. Null when the fit is no star. */
function fitStar(d: Float32Array, W: number, H: number, s: Peak, R: number, sky: number): FittedStar | null {
  if (s.x < R || s.y < R || s.x >= W - R || s.y >= H - R) return null;
  // scaled to the peak, so one set of tolerances serves every star
  const amp = s.v - sky;
  const size = 2 * R + 1;
  const px = new Float64Array(size * size);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) px[j * size + i] = (d[(s.y + j - R) * W + s.x + i - R] - sky) / amp;
  // A, x0, y0, B, p, q, r: I = B + A (1 + p dx² + q dy² + 2 r dx dy)^−β
  let v = Float64Array.from([1.1, 0, 0, 0, 0.35, 0.35, 0]);
  const cost = (u: Float64Array): number => {
    if (!(u[0] > 0) || !(u[4] > 0) || !(u[5] > 0) || u[4] * u[5] <= u[6] ** 2) return Infinity;
    let c = 0;
    for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      const dx = i - R - u[1];
      const dy = j - R - u[2];
      const e = px[j * size + i] - u[3] - u[0] * (1 + u[4] * dx * dx + u[5] * dy * dy + 2 * u[6] * dx * dy) ** -BETA;
      c += e * e;
    }
    return c;
  };
  let c0 = cost(v);
  let lambda = 1e-2;
  const jtj = new Float64Array(N * N);
  const jte = new Float64Array(N);
  const g = new Float64Array(N);
  for (let it = 0; it < MAX_ITER; it++) {
    jtj.fill(0);
    jte.fill(0);
    for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      const dx = i - R - v[1];
      const dy = j - R - v[2];
      const q = 1 + v[4] * dx * dx + v[5] * dy * dy + 2 * v[6] * dx * dy;
      const m = q ** -BETA;
      const k = (-BETA * v[0] * m) / q;
      g[0] = m;
      g[1] = -2 * k * (v[4] * dx + v[6] * dy);
      g[2] = -2 * k * (v[5] * dy + v[6] * dx);
      g[3] = 1;
      g[4] = k * dx * dx;
      g[5] = k * dy * dy;
      g[6] = 2 * k * dx * dy;
      const e = px[j * size + i] - v[3] - v[0] * m;
      for (let a = 0; a < N; a++) {
        jte[a] += g[a] * e;
        for (let b = a; b < N; b++) jtj[a * N + b] += g[a] * g[b];
      }
    }
    for (let a = 0; a < N; a++) for (let b = 0; b < a; b++) jtj[a * N + b] = jtj[b * N + a];
    let better = false;
    for (let tries = 0; tries < 6 && !better; tries++) {
      const A = Float64Array.from(jtj);
      const b = Float64Array.from(jte);
      for (let a = 0; a < N; a++) A[a * N + a] *= 1 + lambda;
      if (solve(A, b, N)) {
        const u = v.map((x, a) => x + b[a]);
        const c = cost(u);
        if (c < c0) {
          better = true;
          const done = c0 - c < 1e-5 * c0;
          v = u;
          c0 = c;
          lambda = Math.max(1e-7, lambda / 8);
          if (done) it = MAX_ITER;
          break;
        }
      }
      lambda *= 6;
    }
    if (!better) break;
  }
  if (!Number.isFinite(c0) || Math.hypot(v[1], v[2]) > 1.5) return null;
  if (Math.sqrt(c0 / (size * size)) > MAX_RESIDUAL * v[0]) return null;
  const mid = (v[4] + v[5]) / 2;
  const off = Math.hypot((v[4] - v[5]) / 2, v[6]);
  if (!(mid - off > 0)) return null;
  const major = FWHM_OF_CORE / Math.sqrt(mid - off);
  const minor = FWHM_OF_CORE / Math.sqrt(mid + off);
  // a hot pixel is narrower than any star; one wider than its window was not contained
  if (minor < 0.7 || major > 1.6 * R) return null;
  // the long axis is where the quadratic form is smallest
  const angle = 0.5 * Math.atan2(2 * v[6], v[4] - v[5]) + Math.PI / 2;
  const flux = (v[0] * amp * Math.PI) / ((BETA - 1) * Math.sqrt(v[4] * v[5] - v[6] ** 2));
  return { x: s.x + v[1], y: s.y + v[2], peak: v[0] * amp, flux, major, minor, angle };
}

/**
 * The level above which a core may be clipped: stars thin out toward the maximum, so more pixels in
 * the top band than in the one under it are cores held at the limit. Infinity when nothing clips.
 */
function safePeak(d: Float32Array, sky: number): number {
  let max = -Infinity;
  for (let i = 0; i < d.length; i++) if (d[i] > max) max = d[i];
  const span = max - sky;
  let top = 0;
  let under = 0;
  for (let i = 0; i < d.length; i++) {
    const v = (d[i] - sky) / span;
    if (v >= 1 - CLIP_BAND) top++;
    else if (v >= 1 - 2 * CLIP_BAND) under++;
  }
  return top >= CLIP_PIXELS && top > under ? sky + CLIP_SAFE * span : Infinity;
}

/**
 * The stars of a sky-flattened plane, fitted. `sky` is its level and `sigma` its noise. Null with too
 * few unsaturated stars to speak for the frame.
 */
export function starProfile(d: Float32Array, W: number, H: number, sky: number, sigma: number): StarProfile | null {
  const thresh = sky + FIT_SIGMA * sigma;
  const clip = safePeak(d, sky);
  const cells: Peak[][] = Array.from({ length: CELLS_X * CELLS_Y }, () => []);
  const all: Peak[] = [];
  let saturated = 0;
  for (let y = RANK_BOX; y < H - RANK_BOX; y++) for (let x = RANK_BOX; x < W - RANK_BOX; x++) {
    const v = d[y * W + x];
    if (v < thresh) continue;
    let top = true;
    for (let dy = -2; dy <= 2 && top; dy++) for (let dx = -2; dx <= 2; dx++) {
      const nb = d[(y + dy) * W + x + dx];
      if (nb > v || (nb === v && (dy < 0 || (dy === 0 && dx < 0)))) {
        top = false;
        break;
      }
    }
    if (!top) continue;
    // ranked by light, not by peak: a peak prefers the sharpest stars and hot pixels, the very thing measured
    let f = 0;
    for (let dy = -RANK_BOX; dy <= RANK_BOX; dy++) for (let dx = -RANK_BOX; dx <= RANK_BOX; dx++) f += d[(y + dy) * W + x + dx] - sky;
    const p = { x, y, v, f };
    all.push(p);
    if (v >= clip) saturated++;
    else cells[Math.min(CELLS_Y - 1, Math.floor((y * CELLS_Y) / H)) * CELLS_X + Math.min(CELLS_X - 1, Math.floor((x * CELLS_X) / W))].push(p);
  }
  // neighbours by coarse cell, for the crowding test
  const bin = WINDOW_WIDE * 2;
  const near = new Map<number, Peak[]>();
  const key = (x: number, y: number) => Math.floor(y / bin) * 100_000 + Math.floor(x / bin);
  for (const p of all) {
    const k = key(p.x, p.y);
    const l = near.get(k);
    if (l) l.push(p);
    else near.set(k, [p]);
  }
  const crowded = (p: Peak, R: number): boolean => {
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      for (const q of near.get(key(p.x + i * bin, p.y + j * bin)) ?? []) if (q !== p && Math.max(Math.abs(q.x - p.x), Math.abs(q.y - p.y)) <= R + 2 && q.v - sky > NEIGHBOUR_SHARE * (p.v - sky)) return true;
    }
    return false;
  };
  for (const c of cells) c.sort((a, b) => b.f - a.f);
  const tops = cells.filter((c) => c.length).map((c) => c[0].f);
  const faintest = FAINT_SHARE * (tops.length ? median(tops) : 0);
  const run = (R: number): FittedStar[] => {
    const out: FittedStar[] = [];
    for (const c of cells) {
      let n = 0;
      let tried = 0;
      for (const p of c) {
        if (n >= PER_CELL || tried >= PER_CELL * 4 || p.f < faintest) break;
        tried++;
        if (crowded(p, R)) continue;
        const f = fitStar(d, W, H, p, R, sky);
        if (f) {
          out.push(f);
          n++;
        }
      }
    }
    return out;
  };
  const width = (s: FittedStar) => Math.sqrt(s.major * s.minor);
  let stars = run(WINDOW);
  if (stars.length < MIN_STARS || median(stars.map(width)) > WIDE_FROM_FWHM) {
    const wide = run(WINDOW_WIDE);
    if (wide.length >= Math.max(MIN_STARS, stars.length / 2)) stars = wide;
  }
  if (stars.length < MIN_STARS) return null;
  const half = Math.hypot(W, H) / 2;
  const r = (s: FittedStar) => Math.hypot(s.x - W / 2, s.y - H / 2) / half;
  const zone = (xs: FittedStar[]) => (xs.length >= MIN_ZONE ? median(xs.map(width)) : undefined);
  let cx = 0;
  let cy = 0;
  for (const s of stars) {
    cx += Math.cos(2 * s.angle);
    cy += Math.sin(2 * s.angle);
  }
  return {
    stars,
    fwhmPx: median(stars.map(width)),
    centreFwhmPx: zone(stars.filter((s) => r(s) < CENTRE_R)),
    edgeFwhmPx: zone(stars.filter((s) => r(s) > EDGE_R)),
    roundness: median(stars.map((s) => s.minor / s.major)),
    aligned: Math.hypot(cx, cy) / stars.length,
    saturated,
  };
}
