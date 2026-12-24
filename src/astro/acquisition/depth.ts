/**
 * How deep a session's subs stack, and what keeps them from stacking deeper: a sensor's fixed pattern.
 *
 * Noise that is new in every sub falls with √N. A pattern that sits still on the sensor does not: it
 * adds up wherever the field sat on the same pixels, and shows as blotches and streaks some pixels
 * wide long before it shows between neighbouring ones. So the noise is measured on the stack itself,
 * at several scales, from the difference of two half stacks (the sky and the target cancel). The halves
 * are the two ends of the field's travel over the sensor: places a pixel or two apart share the
 * pattern's blotches, which would cancel too. It is set against what the same subs would leave if all
 * their noise were new, which the difference of two subs in a row shows (the pattern cancels there). The pattern learned from the session's own subs, each cleaned with the
 * others', says how much of the excess it is, and the excess how many places a session needs.
 *
 * Pure arithmetic on frames: it runs in a worker (depth-worker.ts), off the app's own thread.
 */
import { readFits, superpixel } from '../../media/fits.js';
import { profileOf, type FloatImage } from '../../media/images.js';
import { calibrationGains, rawChannels } from '../../media/raw-scale.js';
import { matchStars, type StarPoint } from '../../media/star-match.js';
import { median } from '../../util/stats.js';

/** the middle of the green plane the noise is measured on, px */
const CROP = 768;
/** the sky under the noise is taken off in cells of this many px, so structure up to a third of it stays */
const FLAT_CELL = 48;
export const DEPTH_SCALES = [1, 4, 8] as const;
/** a field that moved this far since a place was opened is on other blotches of the pattern */
const NEW_PLACE_PX = 4;
/** the two halves' middles have to be this far apart, px, or the pattern cancels between them */
const MIN_TRAVEL_PX = 8;
/** a pixel this many σ from the sky is a star or a hot pixel, not the pattern's usual */
const MASK_SIGMA = 4;
const MIN_SUBS = 6;
const MAD_SIGMA = 1.4826;
/** the pattern's variance may add this share of the new noise's before more places are asked for */
const PATTERN_SHARE = 0.1;

export interface DepthResult {
  subs: number;
  /** subs that could not be laid on the others (cloud, few stars) */
  leftOut: string[];
  exposureS: number;
  /** different places of the field on the sensor among them */
  places: number;
  /** how far apart the two halves' middles sat, px of the half-size plane */
  travelPx: number;
  /** noise of one sub, e⁻ per pixel of the sensor's green */
  subNoiseE: number;
  /** at each scale (px of the half-size green plane): the stack's noise², over what the subs' own noise would leave; and with the learned pattern taken out */
  scales: Array<{ px: number; excess: number; withoutPattern: number }>;
  /** the stack's noise in e⁻/s per sensor pixel, averaged over each scale's square */
  stackNoiseEPerS: number[];
  /** places the pattern needs to stay under PATTERN_SHARE of the new noise at the middle scale, and the dither that gives them; null: it already does */
  placesNeeded: number | null;
  ditherEverySubs: number | null;
}

const robust = (xs: Float32Array | number[]): number => {
  const v = Float32Array.from(xs).sort();
  const m = v[v.length >> 1];
  for (let i = 0; i < v.length; i++) v[i] = Math.abs(v[i] - m);
  v.sort();
  return v[v.length >> 1] * MAD_SIGMA;
};

/** The plane with its own sky taken off: the medians of FLAT_CELL cells, bilinear between them. */
function flat(d: Float32Array, n: number): Float32Array {
  const c = Math.floor(n / FLAT_CELL);
  const grid = new Float32Array(c * c);
  const cell = new Float32Array(FLAT_CELL * FLAT_CELL);
  for (let j = 0; j < c; j++) for (let i = 0; i < c; i++) {
    let k = 0;
    for (let y = 0; y < FLAT_CELL; y++) for (let x = 0; x < FLAT_CELL; x++) cell[k++] = d[(j * FLAT_CELL + y) * n + i * FLAT_CELL + x];
    cell.sort();
    grid[j * c + i] = cell[cell.length >> 1];
  }
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const gy = Math.min(c - 1, Math.max(0, y / FLAT_CELL - 0.5));
    const j = Math.min(c - 2, Math.floor(gy));
    const fy = gy - j;
    for (let x = 0; x < n; x++) {
      const gx = Math.min(c - 1, Math.max(0, x / FLAT_CELL - 0.5));
      const i = Math.min(c - 2, Math.floor(gx));
      const fx = gx - i;
      const a = grid[j * c + i] * (1 - fx) + grid[j * c + i + 1] * fx;
      const b = grid[(j + 1) * c + i] * (1 - fx) + grid[(j + 1) * c + i + 1] * fx;
      out[y * n + x] = d[y * n + x] - (a * (1 - fy) + b * fy);
    }
  }
  return out;
}

/** The noise of a plane from neighbouring pixels: nothing wider than a pixel in it. */
function neighbour(d: Float32Array, n: number): number {
  const out: number[] = [];
  for (let y = 1; y < n - 1; y += 3) for (let x = 1; x < n - 1; x += 3) out.push(d[y * n + x] - (d[y * n + x - 1] + d[y * n + x + 1] + d[(y - 1) * n + x] + d[(y + 1) * n + x]) / 4);
  return robust(out) / Math.sqrt(1.25);
}

interface Sub {
  name: string;
  sky: Float32Array;
  sigma: number;
  stars: StarPoint[];
  dx: number;
  dy: number;
  rot: number;
  place: number;
  half: 0 | 1;
}

/** The noise of the subs' two half stacks' difference at each scale, as the whole stack's (ADU). */
function stackNoise(subs: Sub[], n: number, clean: ((k: number) => Float32Array) | null): number[] {
  const half = [new Float32Array(n * n), new Float32Array(n * n)];
  const count = [new Uint16Array(n * n), new Uint16Array(n * n)];
  subs.forEach((s, k) => {
    const h = s.half;
    const d = clean ? clean(k) : s.sky;
    const lim = MASK_SIGMA * s.sigma;
    // the field's turn too: a polar axis that is off turns it by a degree in a night
    const c = Math.cos(s.rot);
    const sn = Math.sin(s.rot);
    const mid = n / 2;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const px = Math.round(c * (x - mid) - sn * (y - mid) + mid + s.dx);
      const py = Math.round(sn * (x - mid) + c * (y - mid) + mid + s.dy);
      if (px < 0 || py < 0 || px >= n || py >= n) continue;
      const v = d[py * n + px];
      if (Math.abs(v) > lim) continue;
      half[h][y * n + x] += v;
      count[h][y * n + x]++;
    }
  });
  const nA = subs.filter((s) => s.half === 0).length;
  const nB = subs.length - nA;
  return DEPTH_SCALES.map((b) => {
    const m = Math.floor(n / b);
    const out: number[] = [];
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) {
      let sum = 0;
      let seen = 0;
      for (let y = j * b; y < (j + 1) * b; y++) for (let x = i * b; x < (i + 1) * b; x++) {
        const p = y * n + x;
        // a pixel most subs left out is a star, or off one half's frame
        if (count[0][p] < 0.6 * nA || count[1][p] < 0.6 * nB) continue;
        sum += half[0][p] / count[0][p] - half[1][p] / count[1][p];
        seen++;
      }
      // a square with holes averages less noise away: its sum is put on a full one's footing
      if (seen >= 0.7 * b * b) out.push(sum / Math.sqrt(seen) / b);
    }
    // var(A − B) = σ²(1/nA + 1/nB); the whole stack's is σ²/(nA + nB)
    return robust(out) * Math.sqrt((nA * nB) / (nA + nB) ** 2);
  });
}

/** The depth of raw subs of one session, read one after another from `read`. */
export async function measureDepth(names: string[], read: (name: string) => Promise<Buffer>, sensor: { ePerAdu: number; readNoiseAdu: number }): Promise<DepthResult> {
  const subs: Sub[] = [];
  const leftOut: string[] = [];
  let exposureS = 0;
  let n = 0;
  let first: { stars: StarPoint[]; width: number; height: number } | null = null;
  let place = { id: 0, dx: 0, dy: 0 };
  for (const name of names) {
    const f = readFits(await read(name));
    if (!f.bayer || f.rgb) throw new Error(`${name} is not a raw colour sub`);
    const green = calibrationGains(rawChannels(f), sensor.readNoiseAdu)?.G ?? 1;
    const sp = superpixel(f);
    const img: FloatImage = { width: sp.width, height: sp.height, channels: 3, data: sp.rgb.map((v) => v / 65535), linear: true, source: name };
    const stars = (profileOf(img).profile?.stars ?? []).map((s) => ({ x: s.x, y: s.y, flux: s.flux }));
    first ??= stars.length ? { stars, width: sp.width, height: sp.height } : null;
    const m = first && sp.width === first.width ? matchStars(first.stars, stars, first.width, first.height) : null;
    if (!m) {
      leftOut.push(name);
      continue;
    }
    if (!n) n = Math.floor(Math.min(CROP, sp.width, sp.height) / FLAT_CELL) * FLAT_CELL;
    const x0 = (sp.width - n) >> 1;
    const y0 = (sp.height - n) >> 1;
    const d = new Float32Array(n * n);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) d[y * n + x] = sp.rgb[((y0 + y) * sp.width + x0 + x) * 3 + 1] / green;
    const sky = flat(d, n);
    if (!subs.length) place = { id: 0, dx: m.dx, dy: m.dy };
    else if (Math.hypot(m.dx - place.dx, m.dy - place.dy) > NEW_PLACE_PX) place = { id: place.id + 1, dx: m.dx, dy: m.dy };
    subs.push({ name, sky, sigma: neighbour(sky, n), stars, dx: m.dx, dy: m.dy, rot: m.rot, place: place.id, half: 0 });
    exposureS = Number(f.header.EXPTIME ?? f.header.EXPOSURE ?? 0);
  }
  if (subs.length < MIN_SUBS) throw new Error(`only ${subs.length} of ${names.length} subs lie on each other: ${MIN_SUBS} are needed to say how deep they stack`);
  const places = place.id + 1;
  // along the line the field travelled most, one half each side of the middle sub
  const mx = subs.reduce((a, s) => a + s.dx, 0) / subs.length;
  const my = subs.reduce((a, s) => a + s.dy, 0) / subs.length;
  const cxx = subs.reduce((a, s) => a + (s.dx - mx) ** 2, 0);
  const cyy = subs.reduce((a, s) => a + (s.dy - my) ** 2, 0);
  const cxy = subs.reduce((a, s) => a + (s.dx - mx) * (s.dy - my), 0);
  const axis = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const along = (s: Sub) => (s.dx - mx) * Math.cos(axis) + (s.dy - my) * Math.sin(axis);
  [...subs].sort((a, b) => along(a) - along(b)).forEach((s, i) => (s.half = i < subs.length / 2 ? 0 : 1));
  const middle = (h: 0 | 1) => median(subs.filter((s) => s.half === h).map(along));
  const travelPx = middle(1) - middle(0);
  if (travelPx < MIN_TRAVEL_PX) throw new Error(`the field moved only ${travelPx.toFixed(1)} px over the sensor in these subs (no dither, little drift): a fixed pattern cannot be told from the sky`);

  // the pattern: each pixel's mean over the session, stars and passing things masked
  const sum = new Float32Array(n * n);
  const cnt = new Uint16Array(n * n);
  const kept = (s: Sub, v: number) => Math.abs(v) <= MASK_SIGMA * s.sigma;
  for (const s of subs) for (let i = 0; i < sum.length; i++) if (kept(s, s.sky[i])) {
    sum[i] += s.sky[i];
    cnt[i]++;
  }
  // a sub is cleaned with the others' pattern, never its own noise
  const clean = (k: number) => {
    const s = subs[k];
    const out = new Float32Array(n * n);
    for (let i = 0; i < out.length; i++) {
      const own = kept(s, s.sky[i]);
      const c = cnt[i] - (own ? 1 : 0);
      out[i] = s.sky[i] - (c > 0 ? (sum[i] - (own ? s.sky[i] : 0)) / c : 0);
    }
    return out;
  };
  // new noise only: the difference of two subs in a row on the sensor's own pixels
  const sigma = median(subs.slice(1).map((s, i) => neighbour(s.sky.map((v, k) => v - subs[i].sky[k]), n) / Math.SQRT2));
  const white = DEPTH_SCALES.map((b) => sigma / Math.sqrt(subs.length) / b);
  const as = stackNoise(subs, n, null);
  const cleaned = stackNoise(subs, n, clean);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const scales = DEPTH_SCALES.map((px, i) => ({ px, excess: r2((as[i] / white[i]) ** 2), withoutPattern: r2((cleaned[i] / white[i]) ** 2) }));
  // the pattern's own part at the middle scale falls with the places, the new noise with the subs
  const part = Math.max(0, scales[1].excess - scales[1].withoutPattern);
  const placesNeeded = part > PATTERN_SHARE ? Math.ceil((part * places) / PATTERN_SHARE) : null;
  // two green pixels are averaged in each of the plane's
  const e = sensor.ePerAdu;
  return {
    subs: subs.length,
    leftOut,
    exposureS,
    places,
    travelPx: Math.round(travelPx),
    subNoiseE: r2(sigma * e * Math.SQRT2),
    scales,
    stackNoiseEPerS: as.map((s) => (s * e) / Math.max(1e-9, exposureS)),
    placesNeeded,
    ditherEverySubs: placesNeeded ? Math.max(1, Math.floor(subs.length / placesNeeded)) : null,
  };
}
