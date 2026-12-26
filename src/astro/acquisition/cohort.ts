/**
 * One cohort of raw light subs (the same filter, gain and sub length) analysed the way sub_length
 * does it, for the sub_length tool and the collection quality engine (quality.ts) alike:
 *
 * - the reference: the frames given, else the scope's dark (or bias) frames of the sub's settings,
 *   else the sub's own BIAS card, else the measured black level, else the spec's;
 * - Deep Sky Detail's analysis of each sub (sublength.ts) against it, the median one standing for
 *   the cohort, and the planner's calibration (the measured sky noise over the model's at that
 *   pointing and time);
 * - what a sub shows of the limits: its background as a share of the range, the share clipped,
 *   and the stars' count, FWHM and roundness (trailing, focus and cloud all show there).
 */
import path from 'node:path';
import { errMsg } from '../../log.js';
import * as sky from '../sky.js';
import { analyze, decode } from '../../media/images.js';
import { median } from '../../util/stats.js';
import { electronRate } from './advise.js';
import { rigFilter, type Rig } from './devices.js';
import { zenithSky, type DarkFrameRef } from './index.js';
import { clippedSd, frameStats, onSensorScale, readRaw, shifted, type RawFrame } from './measure.js';
import { moonToward, skyBrightness, type MoonGeometry } from './skyglow.js';
import { analyzeSubLength, channelSample, referenceNoise, type Channel, type ReferenceNoise, type SubLengthResult } from './sublength.js';
import type { SubLengthSample } from './store.js';
import { recordSensor, sensorProfile } from './store.js';
import { targetSignal } from './target-signal.js';

/** reference frames fetched from the scope at most */
export const MAX_REFERENCE = 2;

/** Two darks are a pair when the sensor was this close in temperature for both, °C: the dark current doubles every ~6. */
const PAIR_SPAN_C = 4;

/**
 * The reference frames on the scope for a sub: darks of its exposure and gain — two single frames
 * when it has them, taken at one temperature (their pair difference is the read noise), else the master nearest in sensor
 * temperature — or, failing a dark of that length, a bias of its gain.
 */
export function pickReference(all: DarkFrameRef[], want: { exposureS: number; gain?: number; tempC?: number }): DarkFrameRef[] {
  const gainOk = (d: DarkFrameRef) => want.gain === undefined || d.gain === undefined || d.gain === want.gain;
  const byTemp = (a: DarkFrameRef, b: DarkFrameRef) => Math.abs((a.tempC ?? 0) - (want.tempC ?? a.tempC ?? 0)) - Math.abs((b.tempC ?? 0) - (want.tempC ?? b.tempC ?? 0));
  const sameExp = all.filter((d) => d.kind === 'dark' && gainOk(d) && d.exposureS !== undefined && Math.abs(d.exposureS - want.exposureS) <= 0.01 * want.exposureS);
  const singles = sameExp.filter((d) => d.stackCount === 1).sort(byTemp);
  const pair = singles.filter((d) => Math.abs((d.tempC ?? 0) - (singles[0]!.tempC ?? d.tempC ?? 0)) <= PAIR_SPAN_C);
  if (pair.length >= 2) return pair.slice(0, MAX_REFERENCE);
  const masters = sameExp.filter((d) => d.stackCount !== 1).sort(byTemp);
  if (masters.length) return [masters[0]];
  if (singles.length) return [singles[0]!];
  const bias = all.filter((d) => d.kind === 'bias' && gainOk(d) && (d.gain !== undefined || want.gain === undefined)).sort(byTemp);
  return bias.slice(0, MAX_REFERENCE);
}

/** single darks read for a gain's read noise at most */
const MAX_QUIET = 3;
const DARK_DOUBLES_C = 6;

/** A gain's single darks, the one with the least dark current in it first. */
export function quietDarks(all: DarkFrameRef[], gain: number | undefined): DarkFrameRef[] {
  if (gain === undefined) return [];
  const load = (d: DarkFrameRef) => d.exposureS! * 2 ** (d.tempC! / DARK_DOUBLES_C);
  return all
    .filter((d) => d.gain === gain && d.stackCount === 1 && d.exposureS !== undefined && (d.kind === 'bias' || d.tempC !== undefined))
    .sort((a, b) => (a.kind === 'bias' ? 0 : load(a)) - (b.kind === 'bias' ? 0 : load(b)))
    .slice(0, MAX_QUIET);
}

/** The colours of a dark agree within half a percent (150 masters of three scopes); past this share of its level it saw light. */
const LIT_SPREAD = 0.03;

/**
 * Whether a dark frame was exposed to light: with none, every colour of the mosaic reads the same.
 * The Dwarf 3 has no dark filter, and two masters shot under the open sky (302 and 347 ADU, the
 * sensor's black at 190) made every sub measured against them read darker than black (2026-12-17).
 */
export function sawLight(f: Pick<RawFrame, 'width' | 'height' | 'data'>): boolean {
  const levels = [0, 1, 2, 3].map((k) => {
    const v: number[] = [];
    for (let y = k >> 1; y < f.height; y += 16) for (let x = k & 1; x < f.width; x += 16) v.push(f.data[y * f.width + x]!);
    return median(v);
  });
  const top = Math.max(...levels);
  return top > 0 && (top - Math.min(...levels)) / top > LIT_SPREAD;
}

const litNote = (name: string) => `the scope's ${name} saw light (its colours differ, a dark's do not): not used; delete it and take it again with the lens covered`;

export interface CohortSource {
  site: sky.Site;
  rig: Rig;
  devKey: string;
  /** the scope's dark and bias frames (the reference when none is given) */
  darkFrames?: () => Promise<DarkFrameRef[]>;
  /** a device path's bytes */
  fetchDevice: (devicePath: string) => Promise<Buffer>;
  /** reference frames already read, by device path (a quality run reads each dark once) */
  refCache?: Map<string, RawFrame>;
}

export interface CohortOptions {
  /** the owner's reference frames (bias, or darks of the sub's length) */
  reference?: RawFrame[];
  referenceFrom?: string;
  swamp: number;
  channel?: Channel;
  narrowband?: boolean;
  durationS?: number;
  /** read the stars of the median sub (FWHM, roundness, count): a decode of the frame */
  stars?: boolean;
}

export interface CohortStars {
  count: number;
  fwhmArcsec?: number;
  roundness?: number;
  meter?: 'fit' | 'aperture';
  error?: string;
}

export interface CohortAnalysis {
  frames: string[];
  filter: Rig['filters'][number];
  gain: number;
  subS: number;
  narrowband: boolean;
  channel: Channel;
  sensor: ReturnType<Rig['sensorAt']>;
  ref: ReferenceNoise | null;
  refFrom: string;
  levelAdu: number;
  levelSource: string;
  readNoiseAdu: number;
  readNoiseSource: string;
  results: SubLengthResult[];
  /** the median sub's analysis, and that sub */
  res: SubLengthResult;
  pick: RawFrame;
  at: Date;
  pos: { altitude: number; azimuth: number } | null;
  moon: MoonGeometry | null;
  sunAltDeg: number | null;
  skyNoiseScale: number | null;
  model: { sqm: number; ePerS: number } | null;
  /** the background above the offset in the median sub, % of the range above black */
  backgroundPct: number;
  /** pixels at the clip level beyond the stars', % of the frame (median of the cohort) */
  clippedPct: number;
  stars: CohortStars | null;
  /** the target's own light in the median sub */
  signal: ReturnType<typeof targetSignal>;
  notes: string[];
  /** subs the scope had already calibrated, read on the sensor's own scale */
  calibrated: number;
  /** ready for store.recordSubLength */
  sample: SubLengthSample;
  /** the sky's electrons per pixel per second: the background above the level, the dark current taken off only when the level is a bias's */
  skyEPerS: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** share of the sensor's clip level where a flat-fielded sub's cores may already be clipped */
const CALIBRATED_CLIP = 0.85;
/** The level a sub's pixels count as clipped at: its own maximum (undefined), or for a calibrated sub the least a flat leaves of the sensor's. */
export const calibratedClip = (f: RawFrame, saturationAdu: number): number | undefined => (f.calibrated ? CALIBRATED_CLIP * saturationAdu : undefined);

/** Analyse a cohort of light subs (same filter, gain and length) against their reference. */
export async function analyzeCohort(src: CohortSource, subs: RawFrame[], bytes: Array<Buffer | undefined>, o: CohortOptions): Promise<CohortAnalysis> {
  if (!subs.length) throw new Error('no frames to analyse');
  const { rig } = src;
  const light = subs[subs.length - 1];
  const gains = new Set(subs.map((f) => f.gain));
  if (gains.size > 1) throw new Error(`the subs are of several gains (${[...gains].join(', ')}): analyse one cohort at a time`);
  const gain = light.gain ?? rig.gains[0];
  const sensor = rig.sensorAt(gain);
  const filter = rigFilter(rig, light.filter);
  const subS = o.durationS ?? light.exposureS;
  if (!subS) throw new Error(`${light.name} has no EXPTIME: give duration_s`);
  const narrowband = o.narrowband ?? filter.band !== 'broadband';
  const channel: Channel = o.channel ?? 'auto';
  const notes: string[] = [];

  // the reference: the owner's frames, else the scope's matching dark, else the sub's own offset card
  let refFrames: RawFrame[] = o.reference ?? [];
  let refFrom = o.reference?.length ? (o.referenceFrom ?? 'the reference files given') : '';
  /** the read noise at this gain, from its quietest dark: one value for every sub length compared */
  let quiet: { adu: number; how: string } | null = null;
  /** the offset at this sub's length from the scope's darks of other lengths (no dark of its own length) */
  let pedestal: { levelAdu: number; how: string } | null = null;
  if (!refFrames.length && src.darkFrames) {
    const listed = await src.darkFrames().catch((err) => {
      notes.push(`the scope's dark frames could not be listed: ${errMsg(err)}`);
      return [] as DarkFrameRef[];
    });
    // the scope keeps masters of both bins (a master is made at the bin its stack ran at): one of
    // another size is no reference for this sub, so the best of the sub's own size is taken
    const fetchRef = async (d: DarkFrameRef) => {
      const hit = src.refCache?.get(d.path);
      if (hit) return hit;
      const fr = readRaw(await src.fetchDevice(d.path), path.basename(d.path));
      src.refCache?.set(d.path, fr);
      return fr;
    };
    // read noise does not know how long the sub was, and warmth and fixed pattern only add to a dark's
    // scatter: the lowest is nearest the truth. 2026-12-26, Dwarf mini at 14 °C: 60 s had it from darks of
    // 21 and 31 °C (4.19 ADU), 90 s from 18 and 33 °C (6.29), and 45 s won over a 90 s sub that was better;
    // its quietest darks say 2.90 at gain 50 and 3.41 at gain 60
    for (const d of quietDarks(listed, light.gain)) {
      const fr = await fetchRef(d).catch(() => null);
      if (!fr || fr.width !== light.width || fr.height !== light.height || sawLight(fr)) continue;
      const adu = clippedSd(channelSample(fr, channel));
      if (adu > 0 && (!quiet || adu < quiet.adu)) quiet = { adu, how: `scatter of the quietest dark at gain ${light.gain} (${path.basename(d.path)})` };
    }
    // kept in ADU: a read noise in electrons passes through e⁻/ADU, and a wrong one of those then made the
    // read noise too high for any sub to correct it (the mini's 0.136 e⁻/ADU stood for weeks; its subs say 1.25)
    if (quiet && gain === light.gain) recordSensor(rig.spec.id, rig.serial, { gain, readNoiseAdu: Math.round(quiet.adu * 100) / 100, at: Date.now(), frames: 1, how: quiet.how });
    let candidates = listed;
    const otherSize: string[] = [];
    const lit: string[] = [];
    for (;;) {
      const picked = pickReference(candidates, { exposureS: subS, gain: light.gain, tempC: light.tempC });
      if (!picked.length) {
        if (lit.length) notes.push('no dark of this length that saw no light is left on the scope');
        else if (otherSize.length) notes.push(`the scope's ${otherSize.join(', ')} ${otherSize.length > 1 ? 'are' : 'is'} not ${light.width}×${light.height} (another bin): no reference of this sub's size`);
        else if (listed.length) notes.push(`the scope holds ${listed.length} dark/bias frames but none of ${subS}s${light.gain !== undefined ? ` at gain ${light.gain}` : ''}`);
        break;
      }
      const frames = await Promise.all(picked.map(fetchRef));
      const seen = picked.filter((_d, i) => sawLight(frames[i]!));
      if (seen.length) {
        for (const d of seen) notes.push(litNote(path.basename(d.path)));
        lit.push(...seen.map((d) => d.path));
        candidates = candidates.filter((d) => !seen.includes(d));
        continue;
      }
      const wrong = picked.filter((_d, i) => frames[i]!.width !== light.width || frames[i]!.height !== light.height);
      if (!wrong.length) {
        refFrames = frames;
        refFrom = `fetched from the scope: ${picked.map((d) => path.basename(d.path)).join(', ')}`;
        break;
      }
      otherSize.push(...wrong.map((d) => path.basename(d.path)));
      candidates = candidates.filter((d) => !wrong.includes(d));
    }
    if (!refFrames.length) pedestal = await pedestalFromDarks(listed.filter((d) => !otherSize.includes(path.basename(d.path)) && !lit.includes(d.path)), light, subS, channel, fetchRef).catch((err) => {
      notes.push(`the scope's darks of other lengths could not be read: ${errMsg(err)}`);
      return null;
    });
  }
  for (const r of refFrames) if (r.width !== light.width || r.height !== light.height) throw new Error(`${r.name} is ${r.width}×${r.height}, the sub ${light.width}×${light.height}: not a reference for it`);
  const ref = refFrames.length ? referenceNoise(refFrames, channel) : null;
  if (ref) notes.push(...ref.warnings);
  if (ref?.gain !== undefined && light.gain !== undefined && ref.gain !== light.gain) notes.push(`the reference is gain ${ref.gain}, the sub gain ${light.gain}: its level is not this sub's offset`);

  // the offset: the reference's level (a dark of the sub's length holds its dark current too), else the sub's card, else what is measured, else the spec
  const darkAduPerS = sensor.darkCurrentEPerS / sensor.ePerAdu;
  const profile = sensorProfile(rig.spec.id, rig.serial);
  const measuredBias = profile?.gains[String(gain)]?.blackAdu ?? profile?.blackAdu;
  const measuredAtS = profile?.gains[String(gain)]?.blackAtS ?? 0;
  let levelAdu: number;
  let levelSource: string;
  // whether the level already holds the dark current over the sub: every source but a bias (no
  // exposure) does, and the sky above it must not lose the dark current a second time (2026-11-29:
  // the S30 Pro's LP sky read 0 e⁻ because 0.05 e⁻/s was taken off a dark-subtracted background)
  let levelHoldsDark = true;
  if (ref) {
    levelAdu = ref.levelAdu;
    levelHoldsDark = (ref.exposureS ?? 0) > 0;
    levelSource = `${ref.frames.length > 1 ? 'the reference frames' : 'the reference frame'} (${refFrom})${ref.exposureS !== undefined && ref.exposureS > 0 && Math.abs(ref.exposureS - subS) > 0.01 * subS ? `, a ${ref.exposureS}s dark: its dark current differs from the sub's` : ''}`;
  } else if (pedestal) {
    // the sensor's real offset at this gain and size, measured: the spec's black level was ~240 ADU
    // above the S50 Pro's and ~1000 above the S30 Pro's, so every 20 s point (the scope keeps darks
    // of its stack lengths only) read the sky low or "not above the offset" (2026-11-29)
    levelAdu = pedestal.levelAdu;
    levelSource = pedestal.how;
  } else if (light.biasAdu !== undefined) {
    levelAdu = light.biasAdu + darkAduPerS * subS;
    levelSource = `the sub's BIAS card (${light.biasAdu}) plus ${r2(darkAduPerS * subS)} ADU of dark current from the spec`;
  } else if (measuredBias !== undefined) {
    levelAdu = measuredBias + darkAduPerS * Math.max(0, subS - measuredAtS);
    levelSource = 'the measured black level (acquisition_measure sensor) plus the dark current over the sub';
  } else {
    levelAdu = sensor.blackAdu;
    levelSource = `the spec's black level (${sensor.source.black}): take a dark of this length first`;
  }
  // the read noise: the reference's when it can vouch for one, else the rig's measured, else the spec's
  let readNoiseAdu: number;
  let readNoiseSource: string;
  if (quiet && !(ref?.readNoiseAdu && ref.readNoiseAdu < quiet.adu)) {
    readNoiseAdu = quiet.adu;
    readNoiseSource = quiet.how;
  } else if (ref?.readNoiseAdu !== null && ref?.readNoiseAdu !== undefined) {
    readNoiseAdu = ref.readNoiseAdu;
    readNoiseSource = ref.readNoiseHow!;
  } else {
    readNoiseAdu = sensor.readNoiseE / sensor.ePerAdu;
    readNoiseSource = sensor.source.readNoise === 'measured' ? 'measured on this rig (acquisition_measure sensor)' : `${sensor.source.readNoise} (${r2(sensor.readNoiseE)} e⁻ through ${Math.round(sensor.ePerAdu * 10000) / 10000} e⁻/ADU)`;
  }

  // a sub the scope calibrated has no dark left in it: put back on the sensor's scale and set on the
  // same black as the others, so one level serves the cohort whichever way its subs were saved
  const frames: RawFrame[] = [];
  for (const f of subs) {
    const s = onSensorScale(f, sensor.readNoiseE / sensor.ePerAdu);
    frames.push(s.calibrated ? shifted(s, levelAdu - s.biasAdu! + (levelHoldsDark ? 0 : darkAduPerS * subS)) : s);
    // a quarter of a second of arithmetic a frame: the rest of the app gets its turn between them
    await new Promise((r) => setImmediate(r));
  }
  const calibrated = frames.filter((f) => f.calibrated).length;
  if (calibrated) notes.push(`${calibrated} of ${frames.length} subs were saved already calibrated by the scope (dark-subtracted, colours scaled): read on the sensor's own scale`);

  const results: SubLengthResult[] = frames.map((f) => analyzeSubLength({ light: f, readNoiseAdu, levelAdu, ePerAdu: sensor.ePerAdu, swamp: o.swamp, durationS: subS, channel, narrowband }));
  // the frame of the median swamp stands for the cohort
  const bySwamp = [...results].sort((x, y) => x.swamp - y.swamp);
  const res = bySwamp[bySwamp.length >> 1];
  const pickIdx = results.indexOf(res);
  const pick = frames[pickIdx];
  notes.push(...res.notes);

  // the planner's calibration: the measured sky variance rate against its model sky at this pointing and time
  const at = pick.at !== undefined ? new Date(pick.at) : new Date();
  const pos = pick.raHours !== undefined && pick.decDeg !== undefined ? sky.altAz(src.site, pick.raHours, pick.decDeg, at) : null;
  const moon = pos ? moonToward(src.site, pick.raHours!, pick.decDeg!, at) : null;
  let skyNoiseScale: number | null = null;
  let model: { sqm: number; ePerS: number } | null = null;
  if (pos && pos.altitude > 0) {
    const sb = skyBrightness({ zenithSqm: zenithSky().sqm, altDeg: pos.altitude, moon });
    const eSkyModel = electronRate(rig, sb.sqm, filter.skyFraction) + sensor.darkCurrentEPerS;
    const measuredVarE = (res.skyNoiseAdu * sensor.ePerAdu) ** 2 / subS;
    skyNoiseScale = eSkyModel > 0 ? measuredVarE / eSkyModel : null;
    model = { sqm: r2(sb.sqm), ePerS: r2(eSkyModel) };
  } else notes.push('no pointing in the header (RA/DEC): the plan gets the swamp numbers but not the sky-noise scale');
  let sunAltDeg: number | null = null;
  try {
    sunAltDeg = sky.bodyAlt(src.site, 'Sun', at);
  } catch {
    sunAltDeg = null;
  }

  // the limits as the subs show them
  const range = Math.max(1, sensor.saturationAdu - levelAdu);
  const backgroundPct = Math.round((Math.max(0, res.background.aboveReferenceAdu) / range) * 1000) / 10;
  // a flat spreads the clip level across the field: a calibrated sub's clipped pixels start lower
  const clippedPct = r2(median(frames.map((f) => frameStats(f, { clipAdu: calibratedClip(f, sensor.saturationAdu) }).saturatedPct)));
  let stars: CohortStars | null = null;
  if (o.stars) {
    const buf = bytes[pickIdx];
    if (!buf) stars = { count: 0, error: 'the frame bytes were not kept' };
    else {
      try {
        const img = await decode(buf, pick.name);
        const scale = rig.plateScale * (Math.max(pick.width, pick.height) / Math.max(img.width, img.height));
        const an = analyze(img, 'tele', scale);
        stars = { count: an.stars.count, fwhmArcsec: an.stars.medianFwhmArcsec, roundness: an.stars.medianRoundness, meter: an.stars.meter };
      } catch (err) {
        stars = { count: 0, error: errMsg(err) };
      }
    }
  }

  const sample: SubLengthSample = {
    at: at.getTime(),
    device: src.devKey,
    filter: filter.name,
    gain,
    subS,
    frame: pick.name,
    narrowband,
    readNoiseAdu: r2(readNoiseAdu),
    readNoiseSource,
    skyNoiseAdu: r2(res.skyNoiseAdu),
    skyVarAduPerS: Math.round((res.skyNoiseAdu ** 2 / subS) * 10000) / 10000,
    skyAduPerS: Math.round(res.background.aduPerS * 10000) / 10000,
    swamp: r2(res.swamp),
    efficiency: Math.round(res.efficiency * 10000) / 10000,
    skyNoiseScale: skyNoiseScale !== null && Number.isFinite(skyNoiseScale) ? r2(skyNoiseScale) : null,
  };

  return {
    frames: frames.map((f) => f.name),
    filter,
    gain,
    subS,
    narrowband,
    channel: res.channel,
    sensor,
    ref,
    refFrom,
    levelAdu,
    levelSource,
    readNoiseAdu,
    readNoiseSource,
    results,
    res,
    pick,
    at,
    pos,
    moon,
    sunAltDeg,
    skyNoiseScale,
    model,
    backgroundPct,
    clippedPct,
    stars,
    signal: targetSignal(pick, sensor.ePerAdu),
    notes,
    calibrated,
    sample,
    skyEPerS: Math.max(0, res.background.ePerS - (levelHoldsDark ? 0 : sensor.darkCurrentEPerS)),
  };
}

/**
 * The offset at a sub's length from the darks of other lengths (same gain, same size): two lengths
 * give the level's line through time (offset + dark current), one gives its level carried along
 * the slope the sub's BIAS card implies (else the spec's dark current). Null when there are none.
 */
async function pedestalFromDarks(
  listed: DarkFrameRef[],
  light: RawFrame,
  subS: number,
  channel: Channel,
  fetchRef: (d: DarkFrameRef) => Promise<RawFrame>,
): Promise<{ levelAdu: number; how: string } | null> {
  const gainOk = (d: DarkFrameRef) => light.gain === undefined || d.gain === undefined || d.gain === light.gain;
  const darks = listed.filter((d) => d.kind === 'dark' && gainOk(d) && d.exposureS !== undefined && d.exposureS > 0);
  if (!darks.length) return null;
  // the nearest lengths, one dark each (the master nearest in temperature)
  const byTemp = (a: DarkFrameRef, b: DarkFrameRef) => Math.abs((a.tempC ?? 0) - (light.tempC ?? a.tempC ?? 0)) - Math.abs((b.tempC ?? 0) - (light.tempC ?? b.tempC ?? 0));
  const lengths = [...new Set(darks.map((d) => d.exposureS!))].sort((a, b) => Math.abs(a - subS) - Math.abs(b - subS));
  const points: Array<{ t: number; level: number; name: string }> = [];
  for (const t of lengths) {
    if (points.length >= 2) break;
    const d = darks.filter((x) => x.exposureS === t).sort(byTemp)[0]!;
    const fr = await fetchRef(d);
    if (sawLight(fr)) continue;
    if (fr.width !== light.width || fr.height !== light.height) continue;
    points.push({ t, level: referenceNoise([fr], channel).levelAdu, name: path.basename(d.path) });
  }
  if (!points.length) return null;
  const names = points.map((p) => `${p.name} (${p.t}s: ${Math.round(p.level)} ADU)`).join(', ');
  if (points.length === 2) {
    const [a, b] = points as [(typeof points)[0], (typeof points)[0]];
    // dark current never runs backwards: a noisy pair is read as a flat offset
    const slope = Math.max(0, (b.level - a.level) / (b.t - a.t));
    const levelAdu = a.level + slope * (subS - a.t);
    return { levelAdu, how: `the scope's darks of other lengths, ${names}: ${Math.round(levelAdu)} ADU at ${subS}s along their line` };
  }
  const p = points[0]!;
  const slope = light.biasAdu !== undefined ? Math.max(0, (p.level - light.biasAdu) / p.t) : null;
  if (slope !== null) {
    const levelAdu = light.biasAdu! + slope * subS;
    return { levelAdu, how: `the scope's dark ${names} and the sub's BIAS card (${light.biasAdu}): ${Math.round(levelAdu)} ADU at ${subS}s` };
  }
  return { levelAdu: p.level, how: `the scope's dark ${names}, its level taken as this ${subS}s sub's (its dark current differs by the length)` };
}
