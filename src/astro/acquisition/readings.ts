/**
 * What the newest subs say of the collection itself, on any scope, for the agent's checks and the
 * autopilot's samples alike (<data>/sub-readings.json):
 *
 * - light: how much of the target's light arrives, from the same unsaturated stars found again in
 *   every sub of a field (star-match.ts), against that field's first good sub;
 * - effective time: a sub under thin cloud, haze or a bright sky adds less than its seconds. Its
 *   weight is what decides the SNR of a stack, light² over noise², against the best the same field
 *   has given this rig: a minute at half the light and the same noise is worth fifteen seconds;
 * - drift: how fast the field moves between consecutive subs, and so how far it smears in one. It
 *   comes from the mount's polar alignment and tracking, is the same all night, and was a fixed
 *   guess of the sub length a focal length holds until now.
 *
 * Nothing here knows which scope it is on: a number appears when the frames show it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { errMsg, logger } from '../../log.js';
import { profileOf, type FloatImage } from '../../media/images.js';
import { calibrationGains } from '../../media/raw-scale.js';
import { matchStars, type StarPoint } from '../../media/star-match.js';
import { writeFileAtomic } from '../../util/fs.js';
import { median } from '../../util/stats.js';
import type { Rig } from './devices.js';
import { stampOfName } from './measure.js';

const log = logger('readings');

/** One sub, reduced to what the readings need (a few kB: the frame itself can go). */
export interface SubReading {
  name: string;
  /** when it was taken, by the clock its name is stamped with: only differences count */
  stamp?: number;
  at: number;
  exposureS: number;
  gain?: number;
  filter?: string;
  width: number;
  height: number;
  /** arcsec per pixel of the measured plane */
  scale: number;
  /** unsaturated stars, their light in e⁻/s */
  stars: StarPoint[];
  /** one pixel's noise², e⁻² per second of exposure */
  noiseRate: number;
  /** what the scope multiplied the green by before saving (1: a raw sub); already undone in the light and the noise */
  green: number;
  /** the stars' long axis² less their short one², px²: what a smear leaves */
  stretch2: number;
}

/** stars kept of a sub */
const STARS_KEPT = 150;
const MAD_SIGMA = 1.4826;
const NOISE_SAMPLES = 60_000;

/** One pixel's noise in a plane, against its four neighbours (var × 1.25): nebula and gradients cancel. */
function neighbourNoise(img: FloatImage): number {
  const { width: w, height: h, channels: c, data: d } = img;
  const g = c === 3 ? 1 : 0;
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / NOISE_SAMPLES)));
  const out: number[] = [];
  for (let y = 1; y < h - 1; y += step) for (let x = 1; x < w - 1; x += step) {
    const i = (y * w + x) * c + g;
    out.push(d[i] - (d[i - c] + d[i + c] + d[i - w * c] + d[i + w * c]) / 4);
  }
  const m = median(out);
  return (median(out.map((v) => Math.abs(v - m))) * MAD_SIGMA) / Math.sqrt(1.25);
}

/** A raw sub's reading, or null for a frame that gives none (a preview, too few stars). */
export function readSub(img: FloatImage, name: string, rig: Pick<Rig, 'plateScale' | 'widthPx' | 'gains' | 'sensorAt'>): SubReading | null {
  if (!img.linear || !img.aduScale) return null;
  const num = (v: unknown) => (v === undefined || v === null || v === '' ? NaN : Number(v));
  const exposureS = Number.isFinite(num(img.header?.EXPTIME)) ? num(img.header?.EXPTIME) : num(img.header?.EXPOSURE);
  if (!(exposureS > 0)) return null;
  const { profile } = profileOf(img);
  if (!profile) return null;
  const gain = Number.isFinite(num(img.header?.GAIN)) ? num(img.header?.GAIN) : undefined;
  const sensor = rig.sensorAt(gain ?? rig.gains[0]);
  // a sub the scope calibrated has its green multiplied: undone, or its stars would seem to fade when it starts
  const green = calibrationGains(img.raw, sensor.readNoiseE / sensor.ePerAdu)?.G ?? 1;
  const e = (img.aduScale * sensor.ePerAdu) / green;
  const date = typeof img.header?.['DATE-OBS'] === 'string' ? Date.parse(`${String(img.header['DATE-OBS']).replace(/[zZ]$/, '')}Z`) : NaN;
  return {
    name,
    stamp: stampOfName(name) ?? (Number.isFinite(date) ? date : undefined),
    at: Number.isFinite(date) ? date : (img.capturedAt ?? Date.now()),
    exposureS,
    gain,
    filter: typeof img.header?.FILTER === 'string' ? img.header.FILTER.trim() : undefined,
    width: img.width,
    height: img.height,
    scale: (rig.plateScale * rig.widthPx) / img.width,
    stars: [...profile.stars].sort((a, b) => b.flux - a.flux).slice(0, STARS_KEPT).map((s) => ({ x: Math.round(s.x * 100) / 100, y: Math.round(s.y * 100) / 100, flux: (s.flux * e) / exposureS })),
    noiseRate: (neighbourNoise(img) * e) ** 2 / exposureS,
    green,
    stretch2: median(profile.stars.map((s) => s.major ** 2 - s.minor ** 2)),
  };
}

/** a uniform smear of L px widens a star's FWHM² along it by this × L² (variance L²/12, FWHM² = 5.545 σ²) */
const SMEAR_FWHM2 = 5.545 / 12;
/** a shift that would smear the stars more than this, px, has to show in their shape: a dither moves the field between subs, and does not */
const SMEAR_SHOWS_PX = 1.5;
const SMEAR_SHARE = 0.35;
/** subs further apart than this say nothing of a rate: a refocus or a re-centring fell between them */
const DRIFT_MAX_GAP_S = 240;

/** How fast the field moved from one sub to the next, ″/s; null when they do not follow each other, or the scope moved it (a dither). */
export function driftBetween(a: SubReading, b: SubReading): number | null {
  if (a.stamp === undefined || b.stamp === undefined || a.width !== b.width) return null;
  const dt = (b.stamp - a.stamp) / 1000;
  if (!(dt > 0) || dt > Math.min(DRIFT_MAX_GAP_S, 2 * b.exposureS + 60)) return null;
  const m = matchStars(a.stars, b.stars, a.width, a.height);
  if (!m) return null;
  const px = Math.hypot(m.dx, m.dy);
  const smear = (px / dt) * Math.min(a.exposureS, b.exposureS);
  if (smear > SMEAR_SHOWS_PX && Math.min(a.stretch2, b.stretch2) < SMEAR_SHARE * SMEAR_FWHM2 * smear ** 2) return null;
  return (px * a.scale) / dt;
}

interface Field {
  id: string;
  device: string;
  target: string;
  filter: string;
  at: number;
  width: number;
  height: number;
  stars: StarPoint[];
}

interface LightSample {
  at: number;
  field: string;
  /** star light over the field's first good sub */
  light: number;
  noiseRate: number;
  subS: number;
}

interface DriftSample {
  at: number;
  device: string;
  arcsecPerS: number;
}

interface File {
  fields: Field[];
  light: LightSample[];
  drift: DriftSample[];
}

const KEEP_FIELDS = 200;
const KEEP_LIGHT = 4000;
const KEEP_DRIFT = 400;
/** the fields of one target and filter tried before a new one is opened (a mosaic's panels, a turned camera) */
const FIELDS_TRIED = 12;
/** stars a new field is opened on */
const FIELD_MIN_STARS = 30;
const file = () => path.join(config.paths.data, 'sub-readings.json');
let memo: File | null = null;

function load(): File {
  if (memo) return memo;
  memo = { fields: [], light: [], drift: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<File>;
    memo = { fields: Array.isArray(raw.fields) ? raw.fields : [], light: Array.isArray(raw.light) ? raw.light : [], drift: Array.isArray(raw.drift) ? raw.drift : [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`sub-readings.json unreadable, starting empty: ${errMsg(e)}`);
  }
  return memo;
}

function save(f: File): void {
  if (f.fields.length > KEEP_FIELDS) {
    f.fields.splice(0, f.fields.length - KEEP_FIELDS);
    const kept = new Set(f.fields.map((x) => x.id));
    f.light = f.light.filter((l) => kept.has(l.field));
  }
  if (f.light.length > KEEP_LIGHT) f.light.splice(0, f.light.length - KEEP_LIGHT);
  if (f.drift.length > KEEP_DRIFT) f.drift.splice(0, f.drift.length - KEEP_DRIFT);
  try {
    writeFileAtomic(file(), JSON.stringify(f));
  } catch (e) {
    log.warn(`sub-readings.json not saved: ${errMsg(e)}`);
  }
}

/** For tests: forget what was read. */
export function resetReadings(): void {
  memo = null;
}

/** what a sub adds to a stack per second of exposure: light² over noise² */
const worth = (l: Pick<LightSample, 'light' | 'noiseRate'>) => l.light ** 2 / Math.max(1e-12, l.noiseRate);
/** the best a field gave: this quantile of its subs, so one lucky reading does not mark every other down */
const BEST_QUANTILE = 0.9;

function bestOf(f: File, field: string): number | null {
  const w = f.light.filter((l) => l.field === field).map(worth).sort((a, b) => a - b);
  return w.length ? w[Math.floor(BEST_QUANTILE * (w.length - 1))] : null;
}

export interface SubsNote {
  /** the light of the newest sub against its field's first good one, and which field that is */
  light: number | null;
  field: string | null;
  /** what a second of these subs adds against the best this field gave here, % */
  effectivePct: number | null;
  /** tonight's drift once it is known, else what these subs show, ″/s */
  driftArcsecS: number | null;
  /** how far that smears one of these subs, px of the sensor */
  driftPx: number | null;
}

/** Consecutive subs of one target read and kept; what they say now. */
export function noteSubs(o: { device: string; target: string | undefined; filter: string; plateScale: number }, subs: SubReading[]): SubsNote {
  const note: SubsNote = { light: null, field: null, effectivePct: null, driftArcsecS: null, driftPx: null };
  if (!subs.length) return note;
  const f = load();
  const seq = [...subs].sort((a, b) => (a.stamp ?? a.at) - (b.stamp ?? b.at));
  let changed = false;
  const shown: number[] = [];
  for (let i = 1; i < seq.length; i++) {
    const d = driftBetween(seq[i - 1], seq[i]);
    if (d === null) continue;
    shown.push(d);
    // the same two subs may be read by a check and a sample
    if (f.drift.some((x) => x.device === o.device && x.at === seq[i].at)) continue;
    f.drift.push({ at: seq[i].at, device: o.device, arcsecPerS: Math.round(d * 10000) / 10000 });
    changed = true;
  }
  if (changed) save(f);
  changed = false;
  const newest = seq[seq.length - 1];
  note.driftArcsecS = nightDrift(o.device, newest.at)?.arcsecPerS ?? (shown.length ? median(shown) : null);
  if (note.driftArcsecS !== null) note.driftPx = Math.round(((note.driftArcsecS * newest.exposureS) / o.plateScale) * 10) / 10;
  if (o.target) {
    const lights: LightSample[] = [];
    for (const s of seq) {
      let hit: { id: string; light: number } | null = null;
      for (const c of f.fields.filter((x) => x.device === o.device && x.target === o.target && x.filter === o.filter && x.width === s.width).slice(-FIELDS_TRIED).reverse()) {
        const m = matchStars(c.stars, s.stars, s.width, s.height);
        if (m) {
          hit = { id: c.id, light: m.ratio };
          break;
        }
      }
      // a frame with few stars left is this field under cloud, not another field
      if (!hit && s.stars.length < FIELD_MIN_STARS) continue;
      if (!hit) {
        const id = `${s.at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        f.fields.push({ id, device: o.device, target: o.target, filter: o.filter, at: s.at, width: s.width, height: s.height, stars: s.stars.map((p) => ({ ...p, flux: Number(p.flux.toPrecision(4)) })) });
        hit = { id, light: 1 };
        changed = true;
      }
      const l: LightSample = { at: s.at, field: hit.id, light: Math.round(hit.light * 1000) / 1000, noiseRate: Number(s.noiseRate.toPrecision(4)), subS: s.exposureS };
      lights.push(l);
      if (!f.light.some((x) => x.field === l.field && x.at === l.at)) {
        f.light.push(l);
        changed = true;
      }
    }
    if (changed) save(f);
    if (!lights.length) return note;
    const last = lights[lights.length - 1];
    const best = bestOf(f, last.field);
    const mine = lights.filter((l) => l.field === last.field);
    note.light = mine.reduce((a, l) => a + l.light, 0) / mine.length;
    note.field = last.field;
    if (best) note.effectivePct = Math.round(Math.min(1, median(mine.map(worth)) / best) * 100);
  }
  return note;
}

/** readings of one night a night's drift is settled from, and how long it stands (a scope may be set up again the next evening) */
const DRIFT_MIN = 3;
const DRIFT_NIGHT_MS = 8 * 3600e3;

const sameDevice = (a: string, b: string) => a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);

/** The drift this mount shows in the last hours, ″/s: the median of its readings, or null with too few. */
export function nightDrift(device: string, now = Date.now()): { arcsecPerS: number; samples: number } | null {
  const xs = load().drift.filter((d) => sameDevice(d.device, device) && Math.abs(now - d.at) < DRIFT_NIGHT_MS).map((d) => d.arcsecPerS);
  return xs.length >= DRIFT_MIN ? { arcsecPerS: median(xs), samples: xs.length } : null;
}

/** The sky's own rate, ″/s: a polar axis off by an angle makes a field drift at most that share of it. */
const SIDEREAL_ARCSEC_S = 15.041;
/** The least the polar axis is off to make this drift, degrees (at the worst pointing; more at any other). */
export const polarErrorAtLeast = (arcsecPerS: number): number => (Math.asin(Math.min(1, arcsecPerS / SIDEREAL_ARCSEC_S)) * 180) / Math.PI;

/**
 * How much a target's minutes of each night were worth, 0–1 against the best its field gave this rig.
 * A night without readings is absent: its minutes count as they are.
 */
export function nightWorth(device: string, target: string, nightOf: (at: number) => string, filter?: (name: string) => boolean): Record<string, number> {
  const f = load();
  const mine = f.fields.filter((x) => sameDevice(x.device, device) && x.target === target && (!filter || filter(x.filter)));
  const best = new Map(mine.map((x) => [x.id, bestOf(f, x.id)]));
  const by = new Map<string, number[]>();
  for (const l of f.light) {
    const b = best.get(l.field);
    if (!b) continue;
    const n = nightOf(l.at);
    by.set(n, [...(by.get(n) ?? []), Math.min(1, worth(l) / b)]);
  }
  return Object.fromEntries([...by].map(([n, w]) => [n, Math.round((w.reduce((a, b) => a + b, 0) / w.length) * 1000) / 1000]));
}
