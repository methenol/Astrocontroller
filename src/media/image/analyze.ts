/** A quantitative look at an image: exposure, focus, star quality, tracking. */
import { luminance, percentile, sampleSorted } from './ops.js';
import { median as middle } from '../../util/stats.js';
import { starProfile, type StarProfile } from '../star-profile.js';
import { imagePlateScale, type FloatImage } from './types.js';

export interface Analysis {
  source: string;
  size: string;
  channels: number;
  linearData: boolean;
  plateScaleArcsecPerPx?: number;
  stats: Record<string, number>;
  colorMeans?: { r: number; g: number; b: number };
  saturatedPercent: number;
  clippedBlackPercent: number;
  sharpness: number;
  stars: {
    count: number;
    medianHfrPx?: number;
    medianFwhmArcsec?: number;
    medianRoundness?: number;
    /** how the size was measured: a profile fit on raw frames, else the aperture; the two are not comparable */
    meter?: 'fit' | 'aperture';
    /** the fit's FWHM in the middle of the frame and in its corners, px: focus and tilt show in the corners first */
    centreFwhmPx?: number;
    edgeFwhmPx?: number;
    brightest?: Array<{ x: number; y: number; hfr: number; peak: number }>;
  };
  assessment: string[];
}

/** Pixels sampled for the background statistics. */
const STATS_SAMPLES = 400_000;
/** The Laplacian (sharpness) runs on a decimation at most this wide. */
const LAPLACIAN_WIDTH = 1000;
/** At most this many stars are measured (the brightest). */
const MAX_STARS = 4000;
/** Pixels sampled for the per-channel means. */
const COLOR_SAMPLES = 200_000;
/** A pixel at or above this is saturated; at or below CLIPPED_BLACK it is clipped. */
const SATURATED = 0.985;
const CLIPPED_BLACK = 0.002;
/** MAD → σ for Gaussian noise. */
const MAD_TO_SIGMA = 1.4826;
/** A star peaks this many σ above the background. */
const STAR_SIGMA = 6;
/** Radius (px) a star is measured in; peaks are local maxima within ±LOCAL_MAX_PX. */
const STAR_RADIUS = 6;
const LOCAL_MAX_PX = 2;
/** Below this HFR a peak is a hot pixel; a disc with more saturated pixels is not measurable. */
const MIN_HFR = 0.5;
const MAX_SATURATED_PX = 30;
/** The medians use the brightest stars only. */
const MEDIAN_STARS = 200;
const BRIGHTEST_LISTED = 8;
/** Fewer stars than this are not enough to judge focus or tracking. */
const MIN_STARS_TO_JUDGE = 5;
/** Median HFR above this means soft stars; roundness below ROUND_MIN means elongated. */
const SOFT_HFR_PX = 3.5;
/**
 * by meter: the aperture's axis ratio hardly leaves 0.8 however long the trail (over 77 subs of four
 * scopes it read 0.81 on one the scope itself had rejected, where the fit read 0.30); the fit reads the
 * true ratio, and stars nearly twice as long as wide are trailed
 */
export const ROUND_MIN = { fit: 0.55, aperture: 0.7 } as const;
/** The least round stars may be, as this meter reads them. */
export const roundMin = (meter?: 'fit' | 'aperture'): number => ROUND_MIN[meter ?? 'aperture'];
const SATURATED_WARN_PCT = 2;
/**
 * A detection is a star only if its aperture flux stands this far above the aperture noise measured on
 * the frame; fewer than MIN_STARS_TO_JUDGE such stars and the rest are noise too. A JPEG's noise comes
 * in blotches, so a single pixel at 6σ is common: the S30 Pro's tele preview under a closed roof
 * (2026-12-16) had 31 such peaks and was called "stars look focused". Over 177 captures of both
 * Seestars and the Dwarf mini, no Seestar noise frame had a detection above SNR 2.6, and every frame
 * with stars visible had at least 7 at SNR ≥ 3.
 */
const STAR_APERTURE_SNR = 3;
/** The background a star's aperture flux is measured against: an annulus this far out (px). */
const ANNULUS_IN = STAR_RADIUS + 2;
const ANNULUS_OUT = STAR_RADIUS + 5;
/** Aperture-noise grid: this many columns × rows of fixed positions, mostly empty sky. */
const NOISE_GRID_X = 12;
const NOISE_GRID_Y = 20;

/** Sky tiles (px) of a raw frame: far larger than a star, far smaller than a moonlight gradient. */
const SKY_TILE_PX = 64;

/**
 * A raw frame with its smooth sky taken out (tile medians, interpolated) and its median put back. A
 * moonlit gradient otherwise passes for noise: the S50's Abell 7 subs of 2026-12-23, with ~700 sharp
 * stars on them, were called blank.
 */
function flattenSky(lum: Float32Array, W: number, H: number, median: number): Float32Array {
  const cols = Math.floor(W / SKY_TILE_PX);
  const rows = Math.floor(H / SKY_TILE_PX);
  if (cols < 3 || rows < 3) return lum;
  const sky = new Float32Array(cols * rows);
  const buf = new Float32Array(Math.ceil((W / cols) / 3 + 1) * Math.ceil((H / rows) / 3 + 1));
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    let n = 0;
    for (let y = Math.floor((j * H) / rows); y < Math.floor(((j + 1) * H) / rows); y += 3) for (let x = Math.floor((i * W) / cols); x < Math.floor(((i + 1) * W) / cols); x += 3) buf[n++] = lum[y * W + x];
    sky[j * cols + i] = buf.subarray(0, n).sort()[n >> 1];
  }
  const out = new Float32Array(lum.length);
  for (let y = 0; y < H; y++) {
    const v = Math.min(rows - 1, Math.max(0, ((y + 0.5) * rows) / H - 0.5));
    const j = Math.min(rows - 2, Math.floor(v));
    for (let x = 0; x < W; x++) {
      const u = Math.min(cols - 1, Math.max(0, ((x + 0.5) * cols) / W - 0.5));
      const i = Math.min(cols - 2, Math.floor(u));
      const k = j * cols + i;
      const top = sky[k] + (sky[k + 1] - sky[k]) * (u - i);
      const bottom = sky[k + cols] + (sky[k + cols + 1] - sky[k + cols]) * (u - i);
      out[y * W + x] = lum[y * W + x] - (top + (bottom - top) * (v - j)) + median;
    }
  }
  return out;
}

type Star = { x: number; y: number; hfr: number; peak: number; round: number };

/** Strict local maxima above `thresh`, brightest first; ties are broken by scan order so flat (saturated) cores count once. */
function findPeaks(lum: Float32Array, W: number, H: number, thresh: number, margin: number): Array<{ x: number; y: number; v: number }> {
  const peaks: Array<{ x: number; y: number; v: number }> = [];
  for (let y = margin; y < H - margin; y++) {
    for (let x = margin; x < W - margin; x++) {
      const v = lum[y * W + x];
      if (v < thresh) continue;
      let isMax = true;
      for (let dy = -LOCAL_MAX_PX; dy <= LOCAL_MAX_PX && isMax; dy++) {
        for (let dx = -LOCAL_MAX_PX; dx <= LOCAL_MAX_PX; dx++) {
          if (!dx && !dy) continue;
          const nb = lum[(y + dy) * W + x + dx];
          if (nb > v || (nb === v && (dy < 0 || (dy === 0 && dx < 0)))) { isMax = false; break; }
        }
      }
      if (isMax) peaks.push({ x, y, v });
    }
  }
  return peaks.sort((p, q) => q.v - p.v);
}

/** HFR and roundness (from second moments) of the star at a peak, or null for a hot pixel, an extended blob or a saturated disc. */
function measureStar(lum: Float32Array, W: number, x: number, y: number, v: number, background: number): Star | null {
  const R = STAR_RADIUS;
  let flux = 0, rf = 0, mx = 0, my = 0, mxx = 0, myy = 0, mxy = 0, satPx = 0;
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      const r = Math.hypot(dx, dy);
      if (r > R) continue;
      const p = lum[(y + dy) * W + x + dx];
      if (p >= SATURATED) satPx++;
      const f = Math.max(0, p - background);
      flux += f;
      rf += r * f;
      mx += dx * f;
      my += dy * f;
    }
  }
  if (flux <= 0) return null;
  mx /= flux;
  my /= flux;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    if (Math.hypot(dx, dy) > R) continue;
    const f = Math.max(0, lum[(y + dy) * W + x + dx] - background);
    mxx += (dx - mx) ** 2 * f;
    myy += (dy - my) ** 2 * f;
    mxy += (dx - mx) * (dy - my) * f;
  }
  mxx /= flux; myy /= flux; mxy /= flux;
  const tr = mxx + myy;
  const det = Math.sqrt(Math.max(0, (mxx - myy) ** 2 + 4 * mxy * mxy));
  const a = Math.sqrt(Math.max(1e-6, (tr + det) / 2));
  const b = Math.sqrt(Math.max(1e-6, (tr - det) / 2));
  const hfr = rf / flux;
  if (hfr < MIN_HFR || hfr > R - MIN_HFR || satPx > MAX_SATURATED_PX) return null;
  return { x, y, hfr, peak: v, round: b / a };
}

/**
 * Stars over the whole frame, brightest first (the first MAX_STARS in scan order would measure
 * only the top of a dense field). A peak within STAR_RADIUS of a star already measured is a
 * secondary peak of that star.
 */
function findStars(lum: Float32Array, W: number, H: number, thresh: number, background: number): Star[] {
  const R = STAR_RADIUS;
  const cols = Math.ceil(W / R) + 2;
  const cellOf = (x: number, y: number) => (Math.floor(y / R) + 1) * cols + Math.floor(x / R) + 1;
  const grid = new Map<number, Array<{ x: number; y: number }>>();
  const insideStar = (x: number, y: number) => {
    const c = cellOf(x, y);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (grid.get(c + dy * cols + dx)?.some((s) => Math.abs(s.x - x) <= R && Math.abs(s.y - y) <= R)) return true;
    }
    return false;
  };
  const found: Star[] = [];
  for (const { x, y, v } of findPeaks(lum, W, H, thresh, R)) {
    if (found.length >= MAX_STARS) break;
    if (insideStar(x, y)) continue;
    const star = measureStar(lum, W, x, y, v, background);
    if (!star) continue;
    found.push(star);
    const c = cellOf(x, y);
    const list = grid.get(c);
    if (list) list.push({ x, y });
    else grid.set(c, [{ x, y }]);
  }
  return found;
}

/** Signed flux in the star aperture at (x, y) above its annulus's median (pixels off the frame are skipped). */
function apertureFlux(lum: Float32Array, W: number, H: number, x: number, y: number): number {
  const ring: number[] = [];
  for (let dy = -ANNULUS_OUT; dy <= ANNULUS_OUT; dy++) {
    for (let dx = -ANNULUS_OUT; dx <= ANNULUS_OUT; dx++) {
      const r = Math.hypot(dx, dy);
      const xx = x + dx;
      const yy = y + dy;
      if (r >= ANNULUS_IN && r <= ANNULUS_OUT && xx >= 0 && yy >= 0 && xx < W && yy < H) ring.push(lum[yy * W + xx]);
    }
  }
  const bg = ring.length ? middle(ring) : 0;
  let f = 0;
  for (let dy = -STAR_RADIUS; dy <= STAR_RADIUS; dy++) {
    for (let dx = -STAR_RADIUS; dx <= STAR_RADIUS; dx++) {
      const xx = x + dx;
      const yy = y + dy;
      if (dx * dx + dy * dy <= STAR_RADIUS * STAR_RADIUS && xx >= 0 && yy >= 0 && xx < W && yy < H) f += lum[yy * W + xx] - bg;
    }
  }
  return f;
}

/**
 * The noise of an aperture's flux, measured on this frame: the spread of the same sum over a grid of
 * fixed positions. σ·√(πR²) assumes independent pixels, which a JPEG's blotchy noise is not. The spread
 * is the MAD's or, when wider, the median-to-84th-percentile one (a sky clipped to black is one-sided).
 */
function apertureNoise(lum: Float32Array, W: number, H: number): number {
  const m = ANNULUS_OUT;
  if (W <= 2 * m || H <= 2 * m) return 0;
  const sums: number[] = [];
  for (let j = 0; j < NOISE_GRID_Y; j++) {
    for (let i = 0; i < NOISE_GRID_X; i++) {
      sums.push(apertureFlux(lum, W, H, Math.round(m + ((i + 0.5) / NOISE_GRID_X) * (W - 2 * m - 1)), Math.round(m + ((j + 0.5) / NOISE_GRID_Y) * (H - 2 * m - 1))));
    }
  }
  const med = middle(sums);
  const sorted = sums.map((v) => v - med).sort((a, b) => a - b);
  return Math.max(middle(sorted.map(Math.abs)) * MAD_TO_SIGMA, sorted[Math.floor(0.8413 * (sorted.length - 1))]);
}

/** The detections that stand clear of the frame's aperture noise: all of them once MIN_STARS_TO_JUDGE do, else only those that do. */
function significantStars(stars: Star[], lum: Float32Array, W: number, H: number): Star[] {
  if (!stars.length) return stars;
  const noise = apertureNoise(lum, W, H);
  if (!(noise > 0)) return stars;
  const clear: Star[] = [];
  for (const s of stars) {
    if (apertureFlux(lum, W, H, s.x, s.y) < STAR_APERTURE_SNR * noise) continue;
    clear.push(s);
    if (clear.length >= MIN_STARS_TO_JUDGE) return stars;
  }
  return clear;
}

/** the ranks (brightest first) whose median is the frame's star brightness: past the few that saturate, well above the noise */
const FLUX_RANKS = [5, 35] as const;

/**
 * How bright the brighter stars are on a raw frame, for the sky's transparency between frames of one
 * target at one setting. A median over ranks needs no star matching, so dithering and field rotation
 * do not matter. Null on a tone-mapped image (its brightness is the camera's choice) or too few stars.
 */
export function brightStarFlux(img: FloatImage): number | null {
  if (!img.linear) return null;
  const lum = luminance(img);
  const sorted = sampleSorted(lum, Math.max(1, Math.floor(lum.length / STATS_SAMPLES)));
  const median = percentile(sorted, 0.5);
  const devs = sorted.map((v) => Math.abs(v - median)).sort();
  const sigma = Math.max(1e-6, percentile(devs, 0.5) * MAD_TO_SIGMA);
  const flux = findStars(lum, img.width, img.height, median + STAR_SIGMA * sigma, median)
    .map((s) => apertureFlux(lum, img.width, img.height, s.x, s.y))
    .sort((a, b) => b - a)
    .slice(...FLUX_RANKS);
  return flux.length >= FLUX_RANKS[1] - FLUX_RANKS[0] ? middle(flux) : null;
}

/** One colour of an image as its own plane: green for a colour frame, which no change of the others' scale can move. */
export function greenPlane(img: FloatImage): Float32Array {
  if (img.channels === 1) return img.data;
  const out = new Float32Array(img.width * img.height);
  for (let i = 0; i < out.length; i++) out[i] = img.data[i * 3 + 1];
  return out;
}

const profiles = new WeakMap<FloatImage, { profile: StarProfile | null; sky: number; sigma: number }>();

/** The fitted stars of a raw frame's green plane, its sky and its noise (the image's 0..1 units). Fitted once per image. */
export function profileOf(img: FloatImage): { profile: StarProfile | null; sky: number; sigma: number } {
  const seen = profiles.get(img);
  if (seen) return seen;
  const g = greenPlane(img);
  const step = Math.max(1, Math.floor(g.length / STATS_SAMPLES));
  const sky = percentile(sampleSorted(g, step), 0.5);
  const flat = flattenSky(g, img.width, img.height, sky);
  const devs = sampleSorted(flat, step).map((v) => Math.abs(v - sky)).sort();
  const sigma = Math.max(1e-6, percentile(devs, 0.5) * MAD_TO_SIGMA);
  const out = { profile: starProfile(flat, img.width, img.height, sky, sigma), sky, sigma };
  profiles.set(img, out);
  return out;
}

/**
 * Quantitative look at an image: exposure, focus, star quality, tracking.
 *
 * `plateScaleArcsecPerPx` is the scale of this image's pixels when the caller knows it (a Seestar's
 * optics); without it the lens table of FOV_DEG (the Dwarf's lenses) stands in.
 */
export function analyze(img: FloatImage, cameraHint?: 'tele' | 'wide', plateScaleArcsecPerPx?: number): Analysis {
  const lum = luminance(img);
  const n = lum.length;
  const step = Math.max(1, Math.floor(n / STATS_SAMPLES));
  const sorted = sampleSorted(lum, step);
  const median = percentile(sorted, 0.5);
  // the noise and the stars are read on a raw frame's flattened sky
  const flatLum = img.linear ? flattenSky(lum, img.width, img.height, median) : lum;
  const skySorted = flatLum === lum ? sorted : sampleSorted(flatLum, step);
  const devs = new Float32Array(skySorted.length);
  for (let i = 0; i < skySorted.length; i++) devs[i] = Math.abs(skySorted[i] - median);
  devs.sort();
  // 8-bit sources can't resolve noise below one grey level; without this floor a flat
  // frame (σ≈0) turns every quantisation bump into a "star".
  const sigma = Math.max(img.linear ? 1e-6 : 1.5 / 255, percentile(devs, 0.5) * MAD_TO_SIGMA);
  // Blank: nothing stands out. Linear data (raw subs, stacks) is judged against its own noise,
  // since a faint narrowband sub is legitimately low-contrast; display images by a fixed range.
  const range = percentile(skySorted, 0.999) - percentile(skySorted, 0.01);
  const lowContrast = img.linear ? range < 10 * sigma : range < 0.025;
  let sum = 0;
  let sat = 0;
  let black = 0;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = lum[i];
    sum += v;
    if (v > max) max = v;
    if (v >= SATURATED) sat++;
    if (v <= CLIPPED_BLACK) black++;
  }
  const mean = sum / n;

  // Sharpness: variance of the Laplacian (on a ≤1000px-wide decimation).
  const dec = Math.max(1, Math.floor(img.width / LAPLACIAN_WIDTH));
  let lapSum = 0;
  let lapSq = 0;
  let lapN = 0;
  for (let y = dec; y < img.height - dec; y += dec) {
    for (let x = dec; x < img.width - dec; x += dec) {
      const c = lum[y * img.width + x];
      const l = lum[y * img.width + x - dec] + lum[y * img.width + x + dec] + lum[(y - dec) * img.width + x] + lum[(y + dec) * img.width + x] - 4 * c;
      lapSum += l;
      lapSq += l * l;
      lapN++;
    }
  }
  const sharpness = lapN ? (lapSq / lapN - (lapSum / lapN) ** 2) * 1e4 : 0;

  // Stars: local maxima above background + 6σ, measured with HFR and moments (none on a blank frame).
  // a raw frame is searched all the same: a sparse field under moonlight has as little contrast as a blank one
  const detected = lowContrast && !img.linear ? [] : findStars(flatLum, img.width, img.height, median + STAR_SIGMA * sigma, median);
  const significant = significantStars(detected, flatLum, img.width, img.height);
  const flat = lowContrast && significant.length < MIN_STARS_TO_JUDGE;
  const found = flat ? [] : significant;
  const noiseOnly = detected.length >= MIN_STARS_TO_JUDGE && found.length < MIN_STARS_TO_JUDGE;
  const med = (arr: number[]) => (arr.length ? middle(arr) : undefined);
  const camera = cameraHint ?? img.camera;
  const plate = plateScaleArcsecPerPx ?? (camera ? imagePlateScale(img, camera) : undefined);
  // a raw frame's stars are fitted (star-profile.ts); the aperture stands in where too few can be
  const fit = img.linear && found.length >= MIN_STARS_TO_JUDGE ? profileOf(img).profile : null;
  // half the FWHM is a Gaussian's HFR
  const medHfr = fit ? fit.fwhmPx / 2 : med(found.slice(0, MEDIAN_STARS).map((s) => s.hfr));
  const medRound = fit ? fit.roundness : med(found.slice(0, MEDIAN_STARS).map((s) => s.round));

  const colorMeans = img.channels === 3 ? (() => {
    let r = 0, g = 0, b = 0;
    const st = Math.max(1, Math.floor(n / COLOR_SAMPLES));
    let k = 0;
    for (let i = 0; i < n; i += st, k++) { r += img.data[i * 3]; g += img.data[i * 3 + 1]; b += img.data[i * 3 + 2]; }
    return { r: +(r / k).toFixed(4), g: +(g / k).toFixed(4), b: +(b / k).toFixed(4) };
  })() : undefined;

  const assessment: string[] = [];
  if (flat) {
    assessment.push('FLAT/BLANK FRAME: almost no tonal variation — a camera placeholder frame, a covered lens, or a featureless view. This is NOT a valid sky/cloud reading; take a still (take_photo or exposure_s) and analyse that instead.');
  }
  const satPct = (sat / n) * 100;
  if (satPct > SATURATED_WARN_PCT) assessment.push(`${satPct.toFixed(1)}% of pixels are saturated — reduce exposure or gain`);
  if (!img.linear && median < 0.03 && satPct < 0.1) assessment.push('image is very dark — increase exposure/gain if this is a daytime or lunar shot');
  if (!img.linear && median > 0.6) assessment.push('background is bright — possible overexposure, twilight, or light pollution');
  if (found.length >= MIN_STARS_TO_JUDGE && medHfr !== undefined) {
    if (medHfr > SOFT_HFR_PX) assessment.push(`stars are soft (median HFR ${medHfr.toFixed(2)} px) — refocus (astro autofocus)`);
    else assessment.push(`stars look focused (median HFR ${medHfr.toFixed(2)} px)`);
    if (medRound !== undefined && medRound < roundMin(fit ? 'fit' : 'aperture')) assessment.push(`stars are elongated (roundness ${medRound.toFixed(2)}) — tracking error, wind, or field rotation; shorten exposure`);
  } else if (noiseOnly) {
    assessment.push(`no stars stand out from the noise (${detected.length} noise peaks, ${found.length} star-like) — a closed roof or cap, clouds, dew, or an exposure too short to judge focus or tracking`);
  } else if (found.length < MIN_STARS_TO_JUDGE && img.linear) {
    assessment.push('few or no stars detected — clouds, dew, obstruction, wrong pointing, or very short exposure');
  }
  return {
    source: img.source,
    size: `${img.width}×${img.height}`,
    channels: img.channels,
    linearData: img.linear,
    plateScaleArcsecPerPx: plate ? +plate.toFixed(2) : undefined,
    stats: {
      mean: +mean.toFixed(5),
      median: +median.toFixed(5),
      noiseSigma: +sigma.toFixed(6),
      p01: +percentile(sorted, 0.01).toFixed(5),
      p99: +percentile(sorted, 0.99).toFixed(5),
      p999: +percentile(sorted, 0.999).toFixed(5),
      max: +max.toFixed(5),
      snrBackground: +(median / sigma).toFixed(2),
    },
    colorMeans,
    saturatedPercent: +satPct.toFixed(3),
    clippedBlackPercent: +((black / n) * 100).toFixed(3),
    sharpness: +sharpness.toFixed(3),
    stars: {
      count: found.length,
      medianHfrPx: medHfr !== undefined ? +medHfr.toFixed(2) : undefined,
      medianFwhmArcsec: medHfr !== undefined && plate ? +(medHfr * 2 * plate).toFixed(1) : undefined,
      medianRoundness: medRound !== undefined ? +medRound.toFixed(2) : undefined,
      meter: medHfr !== undefined ? (fit ? 'fit' : 'aperture') : undefined,
      centreFwhmPx: fit?.centreFwhmPx !== undefined ? +fit.centreFwhmPx.toFixed(2) : undefined,
      edgeFwhmPx: fit?.edgeFwhmPx !== undefined ? +fit.edgeFwhmPx.toFixed(2) : undefined,
      brightest: found.slice(0, BRIGHTEST_LISTED).map((s) => ({ x: s.x, y: s.y, hfr: +s.hfr.toFixed(2), peak: +s.peak.toFixed(3) })),
    },
    assessment,
  };
}
