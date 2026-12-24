/** The measurements read off the subs themselves: calibrated subs, fitted stars, matched stars, drift, effective time, depth. */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { trailCap } from '../astro/acquisition/advise.js';
import { analyzeCohort } from '../astro/acquisition/cohort.js';
import { measureDepth } from '../astro/acquisition/depth.js';
import { resolveRig } from '../astro/acquisition/devices.js';
import { onSensorScale, readRaw } from '../astro/acquisition/measure.js';
import { driftBetween, nightDrift, nightWorth, noteSubs, polarErrorAtLeast, readSub, resetReadings, type SubReading } from '../astro/acquisition/readings.js';
import { recordSeeing, resetStoreCache, siteSeeing } from '../astro/acquisition/store.js';
import { targetSignal } from '../astro/acquisition/target-signal.js';
import { analyze, decode, profileOf } from '../media/images.js';
import { calibrationGains, rawChannels } from '../media/raw-scale.js';
import { matchStars } from '../media/star-match.js';
import { collected, towardGoal } from '../night/progress.js';

const SITE = { lat: 31.5, lon: -99.4, elev: 450 };

function fits(w: number, h: number, adu: ArrayLike<number>, cards: Record<string, string | number> = {}): Buffer {
  const all: Record<string, string | number | boolean> = { SIMPLE: true, BITPIX: 16, NAXIS: 2, NAXIS1: w, NAXIS2: h, BZERO: 32768, BSCALE: 1, ...cards };
  const lines = Object.entries(all).map(([k, v]) => `${k.padEnd(8)}= ${typeof v === 'string' ? `'${v.padEnd(8)}'` : (typeof v === 'boolean' ? 'T' : String(v)).padStart(20)}`.padEnd(80));
  lines.push('END'.padEnd(80));
  const data = Buffer.alloc(Math.ceil((w * h * 2) / 2880) * 2880);
  for (let i = 0; i < w * h; i++) data.writeInt16BE(Math.max(0, Math.min(65535, Math.round(adu[i]))) - 32768, i * 2);
  return Buffer.concat([Buffer.from(lines.join('').padEnd(Math.ceil(lines.length / 36) * 2880), 'latin1'), data]);
}

function rng(seed: number): { u: () => number; n: () => number } {
  let s = seed >>> 0;
  const u = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) + 1) / 4294967297;
  return { u, n: () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u()) };
}

const W = 1200;
const H = 800;
const BIAS = 2000;
/** e⁻ per ADU, the codes' spacing, the read noise in ADU */
const K = 0.03;
const GRID = 16;
const RN = 40;

interface SkyOptions {
  seed: number;
  /** where the field sits, px of the full frame, and its turn */
  dx?: number;
  dy?: number;
  fwhm?: number;
  /** a smear along x during the sub, px */
  smear?: number;
  light?: number;
  sky?: number;
  /** what the scope multiplies each colour by; absent: raw, its dark left in */
  calibrated?: { R: number; G: number; B: number };
  pattern?: Float32Array;
  stars?: number;
}

/** A GRBG sub: sky, stars, shot and read noise, the ADC's grid; or the same after a scope's own calibration. */
function sub(o: SkyOptions): Float32Array {
  const place = rng(7);
  const noise = rng(o.seed);
  const sky = o.sky ?? 1500;
  const f = new Float32Array(W * H).fill(sky);
  const s2 = (o.fwhm ?? 4.4) ** 2 / 5.545;
  const steps = o.smear ? 9 : 1;
  for (let k = 0; k < (o.stars ?? 260); k++) {
    const x = 20 + place.u() * (W - 40) + (o.dx ?? 0);
    const y = 20 + place.u() * (H - 40) + (o.dy ?? 0);
    const amp = 2500 * 10 ** (place.u() * 0.9) * (o.light ?? 1);
    for (let st = 0; st < steps; st++) {
      const cx = x + (steps > 1 ? (st / (steps - 1) - 0.5) * o.smear! : 0);
      for (let j = Math.max(0, Math.floor(y - 14)); j < Math.min(H, y + 15); j++) for (let i = Math.max(0, Math.floor(cx - 14)); i < Math.min(W, cx + 15); i++) f[j * W + i] += (amp / steps) * Math.exp(-((i - cx) ** 2 + (j - y) ** 2) / (2 * s2));
    }
  }
  const tint = { G: 1, R: 0.85, B: 0.8 };
  const dark = 60;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const c = ('GRBG'[(j % 2) * 2 + (i % 2)] as 'G' | 'R' | 'B');
    const e = f[j * W + i] * tint[c];
    let v = BIAS + dark + e + (o.pattern?.[j * W + i] ?? 0) + noise.n() * Math.sqrt(e / K + RN ** 2);
    v = Math.round(v / GRID) * GRID;
    // the calibration: the master dark off (a little different in every pixel), then the flat
    if (o.calibrated) v = BIAS + (v - BIAS - dark - (((i * 7 + j * 13) % 11) - 5)) * o.calibrated[c] * (1 + 0.002 * (((i * 31 + j * 17) % 23) - 11));
    f[j * W + i] = v;
  }
  return f;
}

const cards = (at: number, more: Record<string, string | number> = {}) => ({ BAYERPAT: 'GRBG', BIAS, EXPTIME: 60, GAIN: 200, FILTER: 'IRCUT', 'DATE-OBS': new Date(at).toISOString().slice(0, 23), ...more });
const T0 = Date.UTC(2026, 11, 4, 3, 0, 0);
const nameAt = (at: number) => `Light_T_60.0s_IRCUT_${new Date(at).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.fit`;
const rig = { plateScale: 2, widthPx: W, gains: [200], sensorAt: () => ({ ePerAdu: K, readNoiseE: RN * K }) } as unknown as Parameters<typeof readSub>[2];
const reading = async (at: number, o: SkyOptions): Promise<SubReading> => readSub(await decode(fits(W, H, sub(o), cards(at)), nameAt(at)), nameAt(at), rig)!;

beforeEach(() => {
  fs.rmSync(path.join(config.paths.data, 'sub-readings.json'), { force: true });
  fs.rmSync(path.join(config.paths.data, 'acquisition.json'), { force: true });
  resetReadings();
  resetStoreCache();
});

describe('a sub the scope calibrated before saving it', () => {
  // the flat is normalised over a cell: mean(1/g) = 1
  const g = { R: 1.45, G: 0.8, B: 1.453 };

  test('is told from a raw one by its values, and put back on the sensor scale', () => {
    const raw = readRaw(fits(W, H, sub({ seed: 1 }), cards(T0)), 'raw.fit');
    const cal = readRaw(fits(W, H, sub({ seed: 2, calibrated: g }), cards(T0)), 'cal.fit');
    assert.equal(calibrationGains(rawChannels(raw), RN), null);
    assert.equal(onSensorScale(raw, RN), raw, 'a raw sub is left alone');
    const found = calibrationGains(rawChannels(cal), RN)!;
    for (const c of ['R', 'G', 'B'] as const) assert.ok(Math.abs(found[c] / g[c] - 1) < 0.08, `${c} ${found[c]}`);
    const back = onSensorScale(cal, RN);
    assert.ok(back.calibrated);
    assert.equal(onSensorScale(back, RN), back, 'undone once');
  });

  test('without a BIAS card or a Bayer pattern nothing is concluded', () => {
    assert.equal(rawChannels({ width: W, height: H, data: sub({ seed: 1 }), bayer: 'GRBG', header: {} }), null);
    assert.equal(rawChannels({ width: W, height: H, data: sub({ seed: 1 }), header: { BIAS } }), null);
  });

  test('measures the same sky in a cohort as the raw sub before it', async () => {
    const r = resolveRig({ driver: 'seestar', model: 'Seestar S50 Pro' } as Parameters<typeof resolveRig>[0]);
    const src = { site: SITE, rig: { ...r, sensorAt: (n: number) => ({ ...r.sensorAt(n), ePerAdu: K, readNoiseE: RN * K, darkCurrentEPerS: (60 / 60) * K }) }, devKey: 't', fetchDevice: async () => Buffer.alloc(0) };
    const at = async (o: SkyOptions) => (await analyzeCohort(src, [readRaw(fits(W, H, sub(o), cards(T0)), 'x.fit')], [], { swamp: 10 }));
    const raw = await at({ seed: 3 });
    const cal = await at({ seed: 4, calibrated: g });
    assert.equal(raw.calibrated, 0);
    assert.equal(cal.calibrated, 1);
    assert.ok(Math.abs(cal.skyEPerS / raw.skyEPerS - 1) < 0.08, `${cal.skyEPerS} against ${raw.skyEPerS}`);
    assert.ok(Math.abs(cal.sample.skyNoiseAdu / raw.sample.skyNoiseAdu - 1) < 0.08);
  });
});

describe('fitted stars', () => {
  test('the width follows the focus and not the brightness', async () => {
    const width = async (o: SkyOptions) => profileOf(await decode(fits(W, H, sub(o), cards(T0)), 'a.fit')).profile!.fwhmPx;
    const sharp = await width({ seed: 5, fwhm: 4 });
    const faint = await width({ seed: 6, fwhm: 4, light: 0.5 });
    const soft = await width({ seed: 7, fwhm: 5.2 });
    assert.ok(Math.abs(faint / sharp - 1) < 0.05, `${faint} against ${sharp}`);
    assert.ok(soft / sharp > 1.2 && soft / sharp < 1.4, `${soft / sharp}`);
  });

  test('clipped cores are left out, or they would read wide', async () => {
    const o = { seed: 8, fwhm: 4 };
    const plain = profileOf(await decode(fits(W, H, sub(o), cards(T0)), 'a.fit')).profile!;
    const clipped = profileOf(await decode(fits(W, H, sub(o).map((v) => Math.min(v, 9000)), cards(T0)), 'a.fit')).profile!;
    assert.ok(clipped.saturated > 20);
    assert.ok(Math.abs(clipped.fwhmPx / plain.fwhmPx - 1) < 0.06);
  });

  test('a trailed sub is out of round', async () => {
    const img = await decode(fits(W, H, sub({ seed: 9, fwhm: 4, smear: 8 }), cards(T0)), 'a.fit');
    const a = analyze(img, 'tele', 4);
    assert.equal(a.stars.meter, 'fit');
    assert.ok(a.stars.medianRoundness! < 0.55);
    assert.ok(profileOf(img).profile!.aligned > 0.8);
  });

  test('widths of the two meters are never mixed in the site figure', () => {
    const add = (fwhmArcsec: number, meter?: 'fit' | 'aperture') => recordSeeing({ at: T0, device: 'd', fwhmArcsec, meter });
    for (const x of [8, 8.2, 8.4]) add(x);
    add(5, 'fit');
    add(5.1, 'fit');
    assert.equal(siteSeeing('d')!.fwhmArcsec, 8.2, 'the old samples until there are enough new ones');
    assert.equal(siteSeeing('d', 'fit'), null);
    add(5.2, 'fit');
    assert.equal(siteSeeing('d')!.fwhmArcsec, 5.1);
  });
});

describe('the same stars in two subs', () => {
  const r = rng(3);
  const a = Array.from({ length: 80 }, () => ({ x: r.u() * 900, y: r.u() * 600, flux: 100 * 10 ** (r.u() * 1.5) }));

  test('shift, turn and light are found, with stars lost and gained between them', () => {
    const rot = 0.02;
    const b = a.slice(12).map((p) => ({ x: Math.cos(rot) * (p.x - 450) - Math.sin(rot) * (p.y - 300) + 450 + 31, y: Math.sin(rot) * (p.x - 450) + Math.cos(rot) * (p.y - 300) + 300 - 17, flux: p.flux * 0.6 }));
    for (let i = 0; i < 12; i++) b.push({ x: r.u() * 900, y: r.u() * 600, flux: 3000 });
    const m = matchStars(a, b, 900, 600)!;
    assert.ok(Math.abs(m.dx - 31) < 0.1 && Math.abs(m.dy + 17) < 0.1);
    assert.ok(Math.abs(m.rot - rot) < 1e-3);
    assert.ok(Math.abs(m.ratio - 0.6) < 0.01);
  });

  test('another field does not match', () => {
    assert.equal(matchStars(a, Array.from({ length: 80 }, () => ({ x: r.u() * 900, y: r.u() * 600, flux: 100 * r.u() })), 900, 600), null);
  });
});

describe('drift and the worth of a sub', () => {
  test('drift between subs in a row; a dither is none', async () => {
    const a = await reading(T0, { seed: 11, fwhm: 4, smear: 6 });
    const b = await reading(T0 + 62_000, { seed: 12, fwhm: 4, smear: 6, dx: 6.2 });
    const d = driftBetween(a, b)!;
    // 6.2 px of 2″ in 62 s
    assert.ok(Math.abs(d - 0.2) < 0.02, `${d}`);
    const round = await reading(T0, { seed: 13, fwhm: 4 });
    const dithered = await reading(T0 + 62_000, { seed: 14, fwhm: 4, dx: 20, dy: 9 });
    assert.equal(driftBetween(round, dithered), null);
    assert.equal(driftBetween(a, { ...b, stamp: b.stamp! + 3600e3 }), null, 'not in a row');
  });

  test('the drift of a night comes from three readings, and limits the sub on any mount', () => {
    const base = { exposureS: 60, width: 600, height: 400, scale: 4, noiseRate: 1, green: 1, stretch2: 5 };
    const r = rng(5);
    const stars = Array.from({ length: 60 }, () => ({ x: r.u() * 600, y: r.u() * 400, flux: 100 * r.u() + 10 }));
    const at = (k: number): SubReading => ({ ...base, name: `s${k}`, stamp: T0 + k * 62_000, at: T0 + k * 62_000, stars: stars.map((s) => ({ ...s, x: s.x + k * 2 })) });
    noteSubs({ device: 'd', target: 't', filter: 'IRCUT', plateScale: 2 }, [at(0), at(1)]);
    noteSubs({ device: 'd', target: 't', filter: 'IRCUT', plateScale: 2 }, [at(0), at(1)]);
    noteSubs({ device: 'd', target: 't', filter: 'IRCUT', plateScale: 2 }, [at(1), at(2)]);
    assert.equal(nightDrift('d', T0), null, 'the same pair read twice counts once');
    const n = noteSubs({ device: 'd', target: 't', filter: 'IRCUT', plateScale: 2 }, [at(3), at(4)]);
    const d = nightDrift('d', T0)!;
    assert.equal(d.samples, 3);
    assert.ok(Math.abs(d.arcsecPerS - 8 / 62) < 1e-3);
    assert.ok(Math.abs(n.driftPx! - 3.9) < 0.11);
    assert.equal(nightDrift('d', T0 + 20 * 3600e3), null, 'another night is another setup');
    assert.ok(Math.abs(polarErrorAtLeast(d.arcsecPerS) - 0.49) < 0.02);
    for (const mount of ['eq', 'alt-az'] as const) {
      const optics = { mount, guided: false, focalLengthMm: 100, widthPx: 3840, heightPx: 2160 };
      const s = { altDeg: 40, azDeg: 90 };
      const cap = trailCap(optics, 30, s, 2, { arcsecPerS: d.arcsecPerS, plateScale: 2 })!;
      assert.equal(cap.kind, 'measured drift');
      assert.ok(Math.abs(cap.capS - 69.2) < 1.5);
      assert.notEqual(trailCap(optics, 30, s, 2)?.kind, 'measured drift', 'no reading, no change');
    }
  });

  test('a minute at half the light is worth a quarter of one', async () => {
    const o = { device: 'd', target: 't', filter: 'IRCUT', plateScale: 2 };
    for (let k = 0; k < 3; k++) noteSubs(o, [await reading(T0 + k * 600e3, { seed: 20 + k })]);
    const n = noteSubs(o, [await reading(T0 + 26 * 3600e3, { seed: 30, light: 0.5 })]);
    assert.ok(Math.abs(n.light! - 0.5) < 0.04, `light ${n.light}`);
    assert.ok(Math.abs(n.effectivePct! - 25) < 5, `effective ${n.effectivePct}`);
    const w = nightWorth('d', 't', (at) => (at < T0 + 12 * 3600e3 ? 'one' : 'two'));
    assert.ok(w.one > 0.9 && Math.abs(w.two - 0.25) < 0.05);
    assert.deepEqual(nightWorth('d', 't', () => 'one', (f) => f === 'LP'), {}, 'another filter is another stack');
  });

  test('a calibrated sub does not look like fading stars', async () => {
    const o = { device: 'd', target: 't', filter: 'IRCUT', plateScale: 2 };
    noteSubs(o, [await reading(T0, { seed: 40 })]);
    const n = noteSubs(o, [await reading(T0 + 3600e3, { seed: 41, calibrated: { R: 1.45, G: 0.8, B: 1.453 } })]);
    assert.ok(Math.abs(n.light! - 1) < 0.08, `light ${n.light}`);
  });

  test('an SNR goal counts what the minutes were worth, a time goal the minutes', () => {
    const journal = { recentSessions: () => [{ night: 'n', target: 'M 31', marks: [], stats: { integrationS: 3600 } }] } as unknown as Parameters<typeof collected>[0];
    const c = [...collected(journal, { tonight: 'n', device: null, worthOf: () => ({ n: 0.25 }) }).values()].find((x) => x.journalOnlyMin === 60)!;
    assert.equal(towardGoal({ goalMode: 'time' }, c), 60);
    assert.equal(towardGoal({ goalMode: 'snr' }, c), 15);
    assert.equal([...collected(journal, { tonight: 'n', device: null }).values()].find((x) => x.journalOnlyMin === 60)!.effectiveMin, 60);
  });
});

test('the target signal does not follow the sky', () => {
  const nebula = (sky: number, seed: number) => {
    const n = rng(seed);
    const d = new Float32Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const falloff = 1 - 0.15 * (((i - W / 2) / W) ** 2 + ((j - H / 2) / H) ** 2) * 2;
      const red = 'GRBG'[(j % 2) * 2 + (i % 2)] === 'R';
      const s = sky * falloff + (red ? 300 * Math.exp(-((i - 420) ** 2 + (j - 380) ** 2) / (2 * 90 ** 2)) : 0);
      d[j * W + i] = BIAS + s + n.n() * Math.sqrt(s / K);
    }
    return targetSignal(readRaw(fits(W, H, d, cards(T0)), 'n.fit'), 1)!;
  };
  const dark = nebula(900, 1);
  const moonlit = nebula(3600, 2);
  assert.ok(dark.R > 1.5 && Math.abs(moonlit.R / dark.R - 1) < 0.2, `${dark.R} ${moonlit.R}`);
  assert.ok(dark.G < 0.25 * dark.R);
});

describe('the depth of a session', () => {
  const run = (pattern: Float32Array | undefined, step: number) => {
    const files = new Map(Array.from({ length: 10 }, (_, k) => [`s${k}`, fits(W, H, sub({ seed: 100 + k, dx: k * step, dy: k * step * 0.5, pattern, stars: 90 }), cards(T0 + k * 62_000))]));
    return measureDepth([...files.keys()], async (n) => files.get(n)!, { ePerAdu: K, readNoiseAdu: RN });
  };

  test('noise that is new in every sub stacks away in full', async () => {
    const r = await run(undefined, 8);
    assert.equal(r.leftOut.length, 0);
    for (const s of r.scales) assert.ok(s.excess > 0.75 && s.excess < 1.3, JSON.stringify(r.scales));
    assert.equal(r.placesNeeded, null);
  });

  test('a pattern fixed on the sensor is found, and learned from the subs', async () => {
    const n = rng(77);
    const p = new Float32Array(W * H);
    // blotches 8 px of the mosaic wide
    const cell = Float32Array.from({ length: (W / 8) * (H / 8) }, () => n.n() * 120);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) p[j * W + i] = cell[Math.floor(j / 8) * (W / 8) + Math.floor(i / 8)];
    const r = await run(p, 8);
    assert.ok(r.scales[1].excess > 2, JSON.stringify(r.scales));
    assert.ok(r.scales[1].withoutPattern < 0.6 * r.scales[1].excess, JSON.stringify(r.scales));
    assert.ok(r.placesNeeded! > r.places);
  });

  test('a field that never moved cannot say', async () => {
    await assert.rejects(run(undefined, 0), /cannot be told from the sky/);
  });
});
