/**
 * Light subs measured and judged: what acquisition_measure (sky, check) and acquisition_quality
 * (measure) do, for the agent's tools and the autopilot alike.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { config } from '../../config.js';
import { errMsg, logger } from '../../log.js';
import * as sky from '../sky.js';
import * as weather from '../weather.js';
import { targetKey } from '../rest.js';
import { targetInfo, zenithSky, type DarkFrameRef, type FactsSource } from './index.js';
import { analyzeCohort, calibratedClip } from './cohort.js';
import { qualityFor, type QualityResult } from './index.js';
import { startQualityJob, type ProbeDriver } from './probe.js';
import { RESTART } from './quality.js';
import { findProgramTarget, loadSettings } from '../../night/program.js';
import { BG_MAX_FRAC, magForRate } from './advise.js';
import type { DepthResult } from './depth.js';
import { efficiencyOf, efficiencyVerdict } from './sublength.js';
import { resolveRig, rigFilter, sameFilter, type Rig } from './devices.js';
import { cadence, clipLevel, frameStats, measureLights, onSensorScale, readRaw, stampOfName, type RawFrame } from './measure.js';
import { moonToward, zenithFromMeasured } from './skyglow.js';
import { noteSubs, polarErrorAtLeast, readSub, type SubReading, type SubsNote } from './readings.js';
import { deviceKey, latestSubLength, recordSeeing, recordSensor, recordSky, sensorProfile, siteSeeing } from './store.js';
import { deviceLibrary } from '../../library/device-library.js';
import { isTransferred, parseSessionFolder, sessionLocalDir } from '../../library/sessions.js';
import { analyze, brightStarFlux, decode, profileOf, roundMin, type FloatImage } from '../../media/images.js';
import { resolveLocalPath } from '../../media/image/load.js';
import type { NightServices } from '../../night/index.js';
import { isSho, shoPlan } from '../../night/sho.js';
import { frameTime, recordReading } from '../../telemetry/collection.js';
import { median } from '../../util/stats.js';
import { timeArg } from '../../mcp/tools/night.js';

const log = logger('acquisition');

export const DEVICE_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** frames read per measurement: each raw frame is 8–33 MB in memory */
export const MAX_LIGHTS = 6;
export const MAX_DARKS = 8;
/** a sky cohort stands for the site only in astronomical dark, with the Moon down and the target this high */
const TRUSTED_SUN_ALT = -18;
const TRUSTED_MOON_ALT = -3;
const TRUSTED_ALT = 35;
/** check: stars larger than this × the expected FWHM are out of focus */
const SOFT_FACTOR = 1.6;
/** check: a share of clipped pixels beyond the stars' (percent of the frame's green pixels) */
const CLIPPED_PCT = 0.5;
/** check: read noise counts as paid once the sky's electrons per sub reach this many × RN² */
const SKY_LIMITED_K = 5;
/** sub_length: lights analysed at most, and reference frames fetched from the scope at most */
export const MAX_SUBLENGTH_LIGHTS = 3;

export interface AcquisitionContext {
  site(): sky.Site;
  facts: FactsSource;
  night?: NightServices | null;
  /** a session on the scope's storage as fetchable device paths, oldest first (the Seestar's) */
  sessionSubs?(folder: string): Promise<string[]>;
  /** the dark and bias frames on the scope's storage (the Dwarf's CALI_FRAME, the Seestar's darklibrary) */
  darkFrames?(): Promise<DarkFrameRef[]>;
  /** how this driver shoots the quality engine's test cohorts without a dataset (acquisition_quality) */
  probe?: ProbeDriver;
}

export const r2 = (n: number) => Math.round(n * 100) / 100;

const isLightName = (n: string) => /\.fits?$/i.test(n) && !/^failed_|stack|master|dark|flat|bias/i.test(n);

export const bytesOf = (p: string): Promise<Buffer> => (p.startsWith('device:') ? deviceLibrary().album.fetch(p.slice('device:'.length), DEVICE_FILE_MAX_BYTES) : fs.promises.readFile(resolveLocalPath(p)));

/** Raw frames' paths, oldest first: library paths, device paths (device:…), a library folder, or a session (local when transferred, else on the scope). */
async function subPaths(ctx: AcquisitionContext, o: { files?: string[]; session?: string }): Promise<string[]> {
  let list: string[] = [];
  if (o.files?.length) {
    for (const f of o.files) {
      if (!f.startsWith('device:')) {
        const local = resolveLocalPath(f);
        if (fs.statSync(local).isDirectory()) {
          list.push(...fs.readdirSync(local).filter(isLightName).sort().map((n) => path.join(local, n)));
          continue;
        }
      }
      list.push(f);
    }
  } else if (o.session) {
    const s = await deviceLibrary().resolveSession(o.session).catch(() => null);
    const local = s ? parseSessionFolder(s.folder) : parseSessionFolder(o.session);
    if (local && isTransferred(local)) {
      const dir = sessionLocalDir(local);
      list = fs.readdirSync(dir).filter(isLightName).sort().map((n) => path.join(dir, n));
    } else if (s && ctx.sessionSubs) {
      list = (await ctx.sessionSubs(s.folder)).map((p) => `device:${p.startsWith('/') ? p : `/SEESTAR/${p}`}`);
    } else {
      throw new Error(`session ${o.session} is not in the library: transfer it first (transfer_session), or give files`);
    }
  } else {
    throw new Error('give files (library paths, a library folder, or device:… paths) or session');
  }
  if (!list.length) throw new Error('no raw FITS frames found');
  return list;
}

/** Those frames read: the newest `count`, or the oldest. */
export async function loadFrames(ctx: AcquisitionContext, o: { files?: string[]; session?: string; count: number; newest: boolean }): Promise<{ frames: RawFrame[]; bytes: Buffer[]; names: string[] }> {
  const list = await subPaths(ctx, o);
  const pick = o.newest ? list.slice(-o.count) : list.slice(0, o.count);
  const frames: RawFrame[] = [];
  const bytes: Buffer[] = [];
  for (const p of pick) {
    bytes.push(await bytesOf(p));
    frames.push(readRaw(bytes[bytes.length - 1], path.basename(p.replace(/^device:/, ''))));
  }
  // every sub's name, for the session's cadence (their stamps), not only the ones read
  return { frames, bytes, names: list.map((p) => path.basename(p.replace(/^device:/, ''))) };
}

/** subs a depth measurement reads, spread over the session */
const DEPTH_SUBS = 24;
const DEPTH_TIMEOUT_MS = 10 * 60_000;

/** How deep a session in the library stacks and what a fixed sensor pattern costs it (depth.ts), worked out on its own thread. */
export async function sessionDepth(ctx: AcquisitionContext, o: { files?: string[]; session?: string }) {
  const all = await subPaths(ctx, o);
  if (all.some((p) => p.startsWith('device:'))) throw new Error('the session is still on the scope: transfer it first (transfer_session), its depth takes two dozen of its subs');
  // in the order they were taken: a Dwarf names its subs by target and temperature first
  const list = all.map((p) => resolveLocalPath(p)).sort((a, b) => (stampOfName(path.basename(a)) ?? 0) - (stampOfName(path.basename(b)) ?? 0));
  const n = Math.min(DEPTH_SUBS, list.length);
  const files = Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]);
  const rig = resolveRig(await ctx.facts());
  const head = readRaw(await fs.promises.readFile(files[0]), path.basename(files[0]));
  const sensor = rig.sensorAt(head.gain ?? rig.gains[0]);
  const r = await new Promise<DepthResult>((resolve, reject) => {
    const w = new Worker(new URL('./depth-worker.js', import.meta.url), { workerData: { files, sensor: { ePerAdu: sensor.ePerAdu, readNoiseAdu: sensor.readNoiseE / sensor.ePerAdu } } });
    const timer = setTimeout(() => {
      reject(new Error('the depth measurement took too long and was stopped'));
      void w.terminate();
    }, DEPTH_TIMEOUT_MS);
    w.once('message', (m: { result?: DepthResult; error?: string }) => (m.result ? resolve(m.result) : reject(new Error(m.error ?? 'the depth measurement failed'))));
    w.once('error', reject);
    w.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the depth measurement ended without an answer (${code})`));
    });
  });
  const filter = rigFilter(rig, head.filter);
  const mid = r.scales[1];
  const costPct = Math.round((1 - 1 / Math.max(1, mid.excess)) * 100);
  return {
    device: deviceKey(rig.spec.id, rig.serial),
    subsInSession: list.length,
    filter: filter.name,
    ...r,
    leftOut: r.leftOut.length,
    /** the mean surface brightness that stands 3σ over a middle-scale square of the measured subs */
    depth3SigmaMag: r2(magForRate(rig, 3 * r.stackNoiseEPerS[1], filter.skyFraction)),
    verdict:
      r.placesNeeded === null
        ? 'CLEAN: these subs stack as deep as their own noise allows; no fixed pattern worth more dithering'
        : `PATTERN: at ${mid.px} px the stack holds ${mid.excess}× the noise power its subs' own noise leaves (${mid.withoutPattern}× with the sensor's pattern taken out), so ${costPct}% of the integration is lost there. ${r.ditherEverySubs === 1 ? 'Dither after every sub, as far as this scope allows' : `Dither at least every ${r.ditherEverySubs} subs`}, and let the processing subtract darks or a pattern learned from the subs themselves`,
    note: `excess: noise² of the stack over what the subs' own new noise would leave, 1 = every sub counts in full. Measured on ${r.subs} subs spread over the session; with more subs the new noise shrinks and a pattern weighs more`,
  };
}

/** The rig's numbers at one gain, in the terms an owner reads. */
export function sensorLine(rig: Rig, gain: number) {
  const s = rig.sensorAt(gain);
  return {
    gain,
    ePerAdu: Math.round(s.ePerAdu * 10000) / 10000,
    readNoiseE: r2(s.readNoiseE),
    blackAdu: Math.round(s.blackAdu),
    clipAdu: Math.round(s.saturationAdu),
    fullWellE: Math.round(s.fullWellE),
    darkEPerS: r2(s.darkCurrentEPerS),
    from: s.source,
  };
}

/** The window to plan: the target's next block tonight, else what was asked, else the rest of tonight's darkness. */
export async function windowFor(ctx: AcquisitionContext, name: string, from?: string, until?: string): Promise<{ from: Date; to: Date; usableMin?: number; why: string; filter?: string }> {
  const site = ctx.site();
  const now = new Date();
  const w = sky.nightWindow(site, now);
  // the plan's night (the coming one by day), which the asked times are read on
  const nightKey = sky.localDate(w.sunset ?? w.darkStart ?? now, config.observer.timezone);
  if (from || until) {
    const f = timeArg(from, nightKey) ?? Math.max(now.getTime(), w.darkStart?.getTime() ?? now.getTime());
    const t = timeArg(until, nightKey) ?? w.darkEnd?.getTime() ?? f + 4 * 3600e3;
    if (t <= f) throw new Error('until must be after from');
    return { from: new Date(f), to: new Date(t), why: 'the window asked for' };
  }
  const plan = await ctx.night?.plan.plan().catch(() => null);
  const key = targetKey(name);
  const block = plan?.blocks.find((b) => b.kind === 'target' && !b.past && b.target?.key === key && b.end > now.getTime());
  if (block) {
    const start = Math.max(block.start, now.getTime());
    return { from: new Date(start), to: new Date(block.end), usableMin: Math.max(0, (block.end - start) / 60e3 - (start === block.start ? block.overheadMin : 0)), why: `its night-plan block`, filter: block.target?.filter };
  }
  const start = Math.max(now.getTime(), w.darkStart?.getTime() ?? now.getTime());
  const end = w.darkEnd?.getTime() ?? start + 8 * 3600e3;
  return { from: new Date(start), to: new Date(end), why: "the rest of tonight's darkness (it has no block in the night plan)" };
}

/**
 * Decoded subs of the running stack read and kept (readings.ts): light, effective time and drift, the
 * same for the agent's check and the autopilot's samples, whichever scope took them.
 */
export async function readSubs(ctx: AcquisitionContext, subs: SubReading[], target?: string): Promise<SubsNote | null> {
  if (!subs.length) return null;
  try {
    const rig = resolveRig(await ctx.facts());
    return noteSubs({ device: deviceKey(rig.spec.id, rig.serial), target: target ? targetKey(target) : undefined, filter: rigFilter(rig, subs[subs.length - 1].filter).name, plateScale: rig.plateScale }, subs);
  } catch (err) {
    log.debug(`subs not read: ${errMsg(err)}`);
    return null;
  }
}

/** The autopilot's look at the newest subs as a driver decodes them, one after another; the frames themselves are not kept. */
export async function subReader(ctx: AcquisitionContext) {
  const rig = await ctx.facts().then(resolveRig).catch(() => null);
  const readings: SubReading[] = [];
  const headers: Array<{ name: string; header?: Record<string, unknown> }> = [];
  const rank: number[] = [];
  let hfrMeter: string | undefined;
  let newestAt = 0;
  return {
    see: (name: string, img: FloatImage): void => {
      headers.push({ name, header: img.header });
      newestAt = Math.max(newestAt, frameTime(img));
      const fit = img.linear && profileOf(img).profile !== null;
      hfrMeter = fit ? 'fit' : 'aperture';
      const r = rig ? readSub(img, name, rig) : null;
      if (r) readings.push(r);
      const f = brightStarFlux(img);
      // the rank is read off the green too: a sub the scope calibrated has it scaled
      if (f !== null) rank.push(f / (r?.green ?? 1));
    },
    done: async (): Promise<{ flux: number | null; light?: number | null; field?: string | null; hfrMeter?: string; effectivePct?: number | null; driftPx?: number | null }> => {
      const note = await readSubs(ctx, readings, await targetOfSubs(ctx, headers));
      if (newestAt && note) recordReading({ at: newestAt, source: 'look', effectivePct: note.effectivePct, driftPx: note.driftPx });
      return { flux: rank.length ? rank.reduce((a, b) => a + b, 0) / rank.length : null, light: note?.light, field: note?.field, hfrMeter, effectivePct: note?.effectivePct, driftPx: note?.driftPx };
    },
  };
}

/** The target a cohort of subs was shot on: the header's OBJECT, else the Seestar's file name (Light_<target>_<s>s_…), else the night plan's block now. */
export async function targetOfSubs(ctx: AcquisitionContext, frames: Array<{ name: string; header?: Record<string, unknown> }>): Promise<string | undefined> {
  const last = frames[frames.length - 1];
  const obj = last?.header?.OBJECT;
  if (typeof obj === 'string' && obj.trim()) return obj.trim();
  const m = last?.name.match(/^Light_(.+?)_\d+(?:\.\d+)?s_/);
  if (m) return m[1];
  const v = await ctx.night?.plan.nowView().catch(() => null);
  return v?.block?.target?.name;
}

/**
 * What the quality engine is solved from for a target: its window, conditions and program filter. An
 * SHO target is measured through one of its two filters at a time: `through`, else its block's.
 */
export async function qualityInputs(ctx: AcquisitionContext, facts: Awaited<ReturnType<FactsSource>>, name: string, through?: string) {
  const info = targetInfo(name);
  const program = findProgramTarget(name);
  const win = await windowFor(ctx, name);
  const filterMode = isSho(program?.filter) ? (through ?? win.filter ?? shoPlan()?.narrowband) : program?.filter;
  const site = ctx.site();
  const conditions = await weather.conditionsAt(site, config.observer.timezone);
  const solve = (): QualityResult =>
    qualityFor({ facts, site, target: info, from: win.from, to: win.to, usableMin: win.usableMin, conditions, filterMode, journal: ctx.night?.journal, cloudFloor: loadSettings().weatherMinScore });
  return { info, program, filterMode, win, site, conditions, solve };
}

interface MeasuredOnTarget {
  target: string;
  status: QualityResult['answer']['status'];
  settings: { filter: string; gain: number; subS: number };
  /** the best few settings with their SNR per hour relative to the best */
  top: Array<{ filter: string; gain: number; subS: number; relative: number; tested: boolean }>;
}

/**
 * The settings the quality engine measured on a target (its test cohorts: SNR per hour with this
 * rig's stars, overhead and drops counted), or null when it has measured nothing there. The swamp
 * rules of check and sub_length see the read noise only; on a measured target this outranks them
 * (2026-11-29, S30 Pro on NGC 1499: check said LENGTHEN all night against 20 s measured best).
 */
export async function measuredOnTarget(ctx: AcquisitionContext, facts: Awaited<ReturnType<FactsSource>>, name: string | undefined, through?: string): Promise<MeasuredOnTarget | null> {
  if (!name) return null;
  try {
    const { info, solve } = await qualityInputs(ctx, facts, name, through);
    const q = solve();
    if (!q.answer.settings) return null;
    return {
      target: info.displayName ?? info.name,
      status: q.answer.status,
      settings: q.answer.settings,
      top: q.answer.table.slice(0, 8).map((t) => ({ filter: t.filter, gain: t.gain, subS: t.subS, relative: t.relative, tested: t.tested })),
    };
  } catch {
    return null;
  }
}

/** The running setting's row in the measured table, when it was tested. */
function runningRow(
  running: { filter: string; gain: number; subS: number },
  gainSettable: boolean,
  table: Array<{ filter: string; gain: number; subS: number; relative: number; tested: boolean }>,
) {
  return table.find((t) => t.tested && sameFilter(t.filter, running.filter) && (!gainSettable || t.gain === running.gain) && Math.abs(t.subS - running.subS) <= 1e-6);
}

/**
 * What the measured settings say of the subs running: 'keep' (they are the measured ones, or the
 * running setting was tested and scores at least RESTART of the best: between that and the tie the
 * engine's pick drifts with the window and forecast, and a restart buys nothing; never through
 * another filter, whose subs do not stack with the target's), 'sub' (the filter
 * and gain are right, the sub length measurably is not), 'setting' (another filter or gain), or
 * null (nothing measured: the swamp model may speak). check's LENGTHEN comes only on null.
 */
export function measuredCall(
  m: { filter: string; gain: number; subS: number } | null | undefined,
  running: { filter: string; gain: number; subS: number },
  gainSettable: boolean,
  table: Array<{ filter: string; gain: number; subS: number; relative: number; tested: boolean }> = [],
): 'keep' | 'sub' | 'setting' | null {
  if (!m) return null;
  const sameSetting = sameFilter(m.filter, running.filter) && (!gainSettable || m.gain === running.gain);
  if (sameSetting && Math.abs(m.subS - running.subS) <= 1e-6) return 'keep';
  const mine = runningRow(running, gainSettable, table);
  // another gain of the same filter within the margin stacks on; another filter never does
  if (sameFilter(m.filter, running.filter) && mine && mine.relative >= RESTART) return 'keep';
  return sameSetting ? 'sub' : 'setting';
}

/** One thing check says to do, typed: the autopilot acts on it, the agent reads its verdict line. */
export interface CheckCall {
  call: 'KEEP' | 'SHORTEN' | 'LENGTHEN' | 'CHANGE' | 'REFOCUS' | 'TRACKING';
  /** the next shorter sub this rig offers: for a caller who knows of trails the kept subs do not show */
  shorter?: number;
  subS?: number;
  filter?: string;
  gain?: number;
}

/**
 * Light subs measured against this rig and site (acquisition_measure action=sky), and for a
 * running session judged against the limits (action=check): the report the tool answers with and
 * the same verdict typed.
 */
export async function measureSubs(ctx: AcquisitionContext, action: 'sky' | 'check', o: { files?: string[]; session?: string; count?: number }) {
  const facts = await ctx.facts();
  const rig = resolveRig(facts);
  const devKey = deviceKey(rig.spec.id, rig.serial);
  const { frames: loaded, bytes, names } = await loadFrames(ctx, { files: o.files, session: o.session, count: Math.min(o.count ?? MAX_LIGHTS - 2, MAX_LIGHTS), newest: true });
  const gains = new Set(loaded.map((f) => f.gain));
  if (gains.size > 1) throw new Error(`the subs are of several gains (${[...gains].join(', ')}): measure one cohort at a time`);
  const gain = loaded[0].gain ?? rig.gains[0];
  const sensor = rig.sensorAt(gain);
  const rnAdu = sensor.readNoiseE / sensor.ePerAdu;
  const frames: RawFrame[] = [];
  for (const f of loaded) {
    frames.push(onSensorScale(f, rnAdu));
    await new Promise((r) => setImmediate(r));
  }
  const stats = frames.map((f) => frameStats(f, { clipAdu: calibratedClip(f, sensor.saturationAdu) }));
  // the sensor itself is only learned from subs that came off it untouched
  const clip = clipLevel(stats.filter((_, i) => !frames[i].calibrated));
  // the black at a sub's length: an offset (the camera's BIAS card, else a measured one) plus the
  // dark current over the sub; without either, the spec's level, which is a dark's at a typical sub
  const darkAduPerS = sensor.darkCurrentEPerS / sensor.ePerAdu;
  const profile = sensorProfile(rig.spec.id, rig.serial);
  const measuredBias = profile?.gains[String(gain)]?.blackAdu ?? profile?.blackAdu;
  const measuredAtS = profile?.gains[String(gain)]?.blackAtS ?? 0;
  // the black under the sky: the level sub_length and the quality engine read (the scope's dark of
  // this length, else its darks of other lengths), so the three never disagree on the sky. The
  // S30 Pro's BIAS card (1116) plus the spec's modelled dark current sat ~30 ADU above its real
  // 20 s dark (1107): the sky read as 0 e⁻ and check said LENGTHEN (2026-11-29)
  const subS0 = frames[0].exposureS ?? 0;
  const cohortLevel = subS0 > 0
    ? await analyzeCohort({ site: ctx.site(), rig, devKey, darkFrames: ctx.darkFrames, fetchDevice: (p) => bytesOf(`device:${p}`) }, frames, [], { swamp: config.plan.swampFactor })
        .then((c) => (/^the spec's/.test(c.levelSource) ? null : { levelAdu: c.levelAdu, subS: c.subS, how: c.levelSource }))
        .catch(() => null)
    : null;
  const blackAt = (t: number, f: RawFrame) => {
    if (f.calibrated) return f.biasAdu!;
    if (cohortLevel) return cohortLevel.levelAdu + darkAduPerS * (t - cohortLevel.subS);
    if (f.biasAdu !== undefined) return f.biasAdu + darkAduPerS * t;
    // a measured black read at some exposure already holds that much dark current
    return measuredBias !== undefined ? measuredBias + darkAduPerS * Math.max(0, t - measuredAtS) : sensor.blackAdu;
  };
  const all = measureLights(frames, { blackAt, readNoiseAdu: rnAdu, clipAdu: clip });
  const lights = all.filter((l) => !l.outlier);
  if (!lights.length) throw new Error('every sub of the cohort is dark: the light path was shut or clouded');
  // photon transfer is only as good as the black under it: the camera's offset card or a measured one
  const blackKnown = cohortLevel !== null || frames.every((f) => f.biasAdu !== undefined) || measuredBias !== undefined;
  const blackFrom = cohortLevel ? cohortLevel.how : frames.every((f) => f.biasAdu !== undefined) ? "the subs' BIAS card plus the spec's dark current" : measuredBias !== undefined ? 'the measured black level (acquisition_measure sensor) plus the dark current' : `the spec's black level (${sensor.blackAdu} ADU): no dark of this length on the scope, no BIAS card, nothing measured`;
  const calibrated = new Set(frames.filter((f) => f.calibrated).map((f) => f.name));
  const ks = lights.filter((l) => !calibrated.has(l.name)).map((l) => l.ePerAdu).filter((k): k is number => k !== null);
  const kNew = ks.length >= 2 && blackKnown ? median(ks) : null;
  const k = kNew ?? sensor.ePerAdu;
  const subS = frames[0].exposureS ?? 0;
  const skyAdu = median(lights.map((l) => l.skyAdu));
  const rateAdu = skyAdu / Math.max(1e-6, subS);
  const filter = rigFilter(rig, frames[0].filter);
  // the black already holds the dark current over the sub: what is left is sky
  const eSky = Math.max(1e-9, rateAdu * k);
  const sqmThere = magForRate(rig, eSky, filter.skyFraction);
  // the newest sub that saw the sky stands for the pointing and the stars
  const lastIdx = all.map((l, i) => (l.outlier ? -1 : i)).filter((i) => i >= 0).pop()!;
  const last = frames[lastIdx];
  const site = ctx.site();
  const at = last.at !== undefined ? new Date(last.at) : new Date();
  const pos = last.raHours !== undefined && last.decDeg !== undefined ? sky.altAz(site, last.raHours, last.decDeg, at) : null;
  const moon = last.raHours !== undefined && last.decDeg !== undefined ? moonToward(site, last.raHours, last.decDeg, at) : null;
  const sunAlt = sky.bodyAlt(site, 'Sun', at);
  const cond = (await weather.conditionsAt(site, config.observer.timezone))?.(at);
  // the zenith moonless sky only from a moonless cohort: the moonlight model is not good enough to subtract
  const moonDown = (moon?.altDeg ?? -90) < TRUSTED_MOON_ALT;
  const zenith = pos && moonDown ? zenithFromMeasured({ sqmThere, altDeg: pos.altitude, moon }) : null;
  const trusted = !!pos && zenith !== null && sunAlt < TRUSTED_SUN_ALT && moonDown && pos.altitude >= TRUSTED_ALT;

  // the stars of the newest sub, on its own pixel scale (a debayered frame may be half size)
  let stars: { fwhmArcsec?: number; roundness?: number; centreFwhmPx?: number; edgeFwhmPx?: number; meter?: 'fit' | 'aperture'; count: number; error?: string } = { count: 0 };
  const readings: SubReading[] = [];
  try {
    const img = await decode(bytes[lastIdx], last.name);
    const scale = rig.plateScale * (Math.max(last.width, last.height) / Math.max(img.width, img.height));
    const an = analyze(img, 'tele', scale);
    stars = { fwhmArcsec: an.stars.medianFwhmArcsec, roundness: an.stars.medianRoundness, centreFwhmPx: an.stars.centreFwhmPx, edgeFwhmPx: an.stars.edgeFwhmPx, meter: an.stars.meter, count: an.stars.count };
    // the sub before it too: two that follow each other show the drift
    const before = lastIdx > 0 && !all[lastIdx - 1].outlier ? readSub(await decode(bytes[lastIdx - 1], frames[lastIdx - 1].name), frames[lastIdx - 1].name, rig) : null;
    const newest = readSub(img, last.name, rig);
    readings.push(...[before, newest].filter((r): r is SubReading => r !== null));
  } catch (err) {
    stars = { count: 0, error: errMsg(err) };
  }

  // what is learned is kept (a cohort that measures nothing keeps nothing)
  if (kNew !== null || clip !== undefined) recordSensor(rig.spec.id, rig.serial, { gain, ePerAdu: kNew ?? undefined, at: Date.now(), frames: frames.length, how: `photon transfer on ${ks.length} light subs (${subS}s, ${filter.name})` }, { saturationAdu: clip });
  // a sky over a guessed black is no measurement of the site
  const skyKept = !blackKnown
    ? { recorded: false, why: 'the black level is the spec\'s guess: not kept as a sky measurement' }
    : pos && Number.isFinite(sqmThere)
      ? recordSky({ at: at.getTime(), device: devKey, filter: filter.name, gain, subS, rateAduPerS: r2(rateAdu), sqmThere: r2(sqmThere), zenithSqm: zenith !== null ? r2(zenith) : NaN, altDeg: Math.round(pos.altitude), moonAltDeg: Math.round(moon?.altDeg ?? -90), trusted })
      : { recorded: false, why: 'no pointing in the header' };
  if (stars.fwhmArcsec && stars.count >= 10) recordSeeing({ at: at.getTime(), device: devKey, fwhmArcsec: stars.fwhmArcsec, roundness: stars.roundness, seeingIdx: cond?.seeingIdx, altDeg: pos ? Math.round(pos.altitude) : undefined, meter: stars.meter });
  const onto = await targetOfSubs(ctx, frames);
  const read = await readSubs(ctx, readings, onto);

  const range = sensor.saturationAdu - sensor.blackAdu;
  const bgFrac = median(all.map((l, i) => ({ l, i })).filter(({ l }) => !l.outlier).map(({ l, i }) => (stats[i].median - blackAt(l.exposureS, frames[i])) / range));
  const skyE = eSky * subS;
  // the sub against the read noise, from the frames' own scatter (total noise² − RN²): sub_length's swamp factor
  const totalSigmaAdu = median(stats.filter((_, i) => !all[i].outlier).map((s) => s.sigma));
  const skyNoiseAdu = Math.sqrt(Math.max(0, totalSigmaAdu ** 2 - rnAdu ** 2));
  const swamp = rnAdu > 1e-9 ? skyNoiseAdu ** 2 / rnAdu ** 2 : Infinity;
  const swampWanted = config.plan.swampFactor;
  const eff = efficiencyOf(skyNoiseAdu, rnAdu);
  const subLength = {
    swamp: r2(swamp),
    wanted: swampWanted,
    efficiencyPct: Math.round(eff.efficiency * 1000) / 10,
    extraIntegration: r2(eff.extraIntegration),
    minSubForWantedS: swamp > 1e-9 && Number.isFinite(swamp) ? Math.round((swampWanted / swamp) * subS) : null,
    readNoise: `${r2(rnAdu)} ADU (${sensor.source.readNoise})`,
    verdict: efficiencyVerdict(eff.efficiency),
    note: 'from the frames\' own scatter against the stored read noise; sub_length fits the background properly against a reference frame',
    stored: latestSubLength(devKey, filter.name, gain) ? 'a sub_length analysis of this filter and gain is stored and in the plan' : 'no sub_length analysis of this filter and gain yet',
  };
  const running = { filter: filter.name, gain, subS };
  const measured = {
    frames: frames.map((f) => f.name),
    subS,
    gain,
    filter: filter.name,
    skyAduPerSub: Math.round(skyAdu),
    skyElectronsPerSub: r2(skyE),
    blackFrom,
    skyRecorded: skyKept.recorded ? true : skyKept.why,
    backgroundPctOfRange: Math.round(bgFrac * 1000) / 10,
    clippedPctOfFrame: r2(median(stats.map((s) => s.saturatedPct))),
    clipAdu: clip ?? null,
    ePerAdu: kNew !== null ? Math.round(kNew * 10000) / 10000 : null,
    ePerAduPerSub: ks.map((x) => Math.round(x * 10000) / 10000),
    ePerAduNote: kNew !== null ? 'stored' : !blackKnown ? 'not stored: the black level is the spec\'s guess (no BIAS card, nothing measured): run action=sensor on darks first' : calibrated.size && ks.length < 2 ? 'not stored: the scope calibrated these subs before saving them, and the sensor is only learned from untouched ones' : ks.length < 2 ? 'not stored: the sky is too faint against the read noise for photon transfer (longer subs or a brighter sky)' : undefined,
    calibratedByScope: calibrated.size ? `${calibrated.size} of ${frames.length} subs were saved already dark-subtracted and colour-scaled (nothing in the header says so); read on the sensor's own scale` : undefined,
    leftOut: all.filter((l) => l.outlier).map((l) => `${l.name} (sky ${Math.round(l.skyAdu)} ADU: clouded or shut)`),
    skyThere: `${r2(sqmThere)} mag/arcsec² at ${pos ? `${Math.round(pos.altitude)}° alt` : 'an unknown pointing (no RA/DEC in the header)'}`,
    zenithMoonless: zenith !== null ? r2(zenith) : moonDown ? null : 'the Moon is up: not converted (only moonless cohorts measure the site)',
    countsForSite: trusted && skyKept.recorded,
    moon: moon ? `${Math.round(moon.altDeg)}° alt, ${Math.round(moon.sepDeg)}° away` : null,
    stars,
    collection: read
      ? {
          effectivePct: read.effectivePct,
          note: 'what a second of these subs adds to the stack (star light² over noise²) against the best this field gave this rig: thin cloud, haze and moonlight show here before stars go missing',
          driftArcsecPerS: read.driftArcsecS !== null ? Math.round(read.driftArcsecS * 1000) / 1000 : null,
          driftPxPerSub: read.driftPx,
          polarErrorAtLeastDeg: rig.mount === 'eq' && read.driftArcsecS !== null ? r2(polarErrorAtLeast(read.driftArcsecS)) : undefined,
        }
      : undefined,
    cadence: cadence(names.map((n) => ({ at: stampOfName(n), exposureS: subS }))),
    subLength,
  };
  const reading = {
    at: at.getTime(), target: onto, filter: filter.name, gain, subS, stars: stars.error ? undefined : stars.count, fwhmArcsec: stars.fwhmArcsec, meter: stars.meter, roundness: stars.roundness,
    skyMag: skyKept.recorded ? r2(sqmThere) : undefined, backgroundPct: measured.backgroundPctOfRange, clippedPct: measured.clippedPctOfFrame, swamp: subLength.swamp, effectivePct: read?.effectivePct, driftPx: read?.driftPx,
  };
  if (action === 'sky') recordReading({ ...reading, source: 'sky' });
  if (action === 'sky') return { report: { device: devKey, measured, siteSky: zenithSky(), nowUsed: sensorLine(resolveRig(facts), gain) }, calls: [], running, leftOut: all.length - lights.length };

  // check: against the limits, for the sub length running now
  const verdict: string[] = [];
  const calls: CheckCall[] = [];
  // soft stars are judged against what this rig usually gets here (measured), never a model
  const baseline = siteSeeing(devKey, stars.meter ?? 'aperture');
  const offer = rig.subsS;
  const lower = offer.filter((s) => s < subS).pop();
  const higher = offer.filter((s) => s > subS)[0];
  if (bgFrac > BG_MAX_FRAC) {
    const fit = offer.filter((s) => (bgFrac * s) / subS <= BG_MAX_FRAC).pop();
    calls.push({ call: 'SHORTEN', subS: fit ?? lower });
    verdict.push(`SHORTEN: the sky fills ${Math.round(bgFrac * 100)}% of the range (limit ${BG_MAX_FRAC * 100}%)${fit ? `; ${fit}s keeps it to ${Math.round((bgFrac * fit * 100) / subS)}%` : ''}${filter.band === 'broadband' && rig.filters.some((f) => f.band !== 'broadband') ? ', or the line filter for an emission target' : ''}`);
  }
  if (median(stats.map((s) => s.saturatedPct)) > CLIPPED_PCT) {
    calls.push({ call: 'SHORTEN', subS: lower });
    verdict.push(`SHORTEN: ${r2(median(stats.map((s) => s.saturatedPct)))}% of the frame is clipped — more than stars: the target's core or the sky${lower ? `; try ${lower}s` : ''}`);
  }
  if (stars.roundness !== undefined && stars.count >= 10 && stars.roundness < roundMin(stars.meter)) {
    calls.push({ call: 'TRACKING', subS: lower });
    verdict.push(`SHORTEN or check tracking: stars are elongated (roundness ${r2(stars.roundness)}) — ${rig.mount === 'alt-az' ? 'field rotation or wind' : 'drift, balance or wind'}${read?.driftPx ? `; the field drifts ${read.driftPx} px during one of these subs${rig.mount === 'eq' ? ` (polar axis off by ${r2(polarErrorAtLeast(read.driftArcsecS!))}° or more, unless the tracking rate is off)` : ''}` : ''}${lower ? `; ${lower}s` : ''}`);
  }
  if (baseline && stars.fwhmArcsec !== undefined && stars.count >= 10 && stars.fwhmArcsec > SOFT_FACTOR * baseline.fwhmArcsec) {
    calls.push({ call: 'REFOCUS' });
    verdict.push(`REFOCUS: stars are ${r2(stars.fwhmArcsec)}″ against ${r2(baseline.fwhmArcsec)}″ usual for this rig (${baseline.samples} samples)`);
  }
  // the sub length on a measured target is the quality engine's (SNR per hour with the stars,
  // overhead and drops counted); the swamp rule below sees the read noise alone and only
  // speaks for a target nothing was measured on
  const onTarget = await measuredOnTarget(ctx, facts, onto, filter.name);
  const m = onTarget?.settings;
  const call = measuredCall(m, { filter: filter.name, gain, subS }, rig.gainSettable, onTarget?.top);
  const engineLine = onTarget ? `the quality engine measured ${onTarget.target} (${onTarget.status}, near-ties to the shorter sub): ${onTarget.top.slice(0, 4).map((t) => `${t.filter}/${t.subS}s ${t.relative}`).join(', ')}` : '';
  const isBest = m && sameFilter(m.filter, filter.name) && (!rig.gainSettable || m.gain === gain) && Math.abs(m.subS - subS) <= 1e-6;
  const mine = runningRow({ filter: filter.name, gain, subS }, rig.gainSettable, onTarget?.top ?? []);
  const mineScore = mine ? `${subS}s scores ${mine.relative}, under the restart margin ${RESTART}` : `${subS}s was not tested here`;
  if (!verdict.length && m && call === 'sub') {
    calls.push({ call: 'CHANGE', filter: m.filter, gain: m.gain, subS: m.subS });
    verdict.push(`CHANGE to ${m.subS}s (${mineScore}) — ${engineLine}. The measured SNR per hour decides the sub here (swamp ${r2(swamp)}× of ${swampWanted} is the read-noise side alone)`);
  } else if (!verdict.length && m && call === 'setting') {
    calls.push({ call: 'CHANGE', filter: m.filter, gain: m.gain, subS: m.subS });
    verdict.push(`CHANGE to ${m.filter}${rig.gainSettable ? ` gain ${m.gain}` : ''} ${m.subS}s (${filter.name} ${mineScore}) — ${engineLine}; these subs are ${filter.name}${rig.gainSettable ? ` gain ${gain}` : ''} ${subS}s`);
  } else if (!verdict.length && call === null && higher && skyE < SKY_LIMITED_K * sensor.readNoiseE ** 2 && (bgFrac * higher) / subS <= BG_MAX_FRAC) {
    calls.push({ call: 'LENGTHEN', subS: higher });
    verdict.push(`LENGTHEN to ${higher}s if the mount holds it (model: nothing measured on this target yet — acquisition_quality action=measure settles it, and its answer outranks this): the sky gives ${r2(skyE)} e⁻ per sub, under ${SKY_LIMITED_K}×RN² = ${r2(SKY_LIMITED_K * sensor.readNoiseE ** 2)} — read noise still costs SNR (swamp ${r2(swamp)}× of ${swampWanted} wanted, sub efficiency ${subLength.efficiencyPct}%), and the background would be ${Math.round((bgFrac * higher * 100) / subS)}%`);
  }
  if (!calls.length) calls.push({ call: 'KEEP', ...(lower !== undefined ? { shorter: lower } : {}) });
  if (!verdict.length) verdict.push(m ? `KEEP: ${filter.name} ${subS}s ${isBest ? 'is the measured best' : `scores ${mine?.relative} of the measured best (${m.filter} ${m.subS}s); a restart is worth it only under ${RESTART}, and the pick between near-ties drifts with the window and forecast: stay on ${subS}s for the rest of this target`} — ${engineLine}. Background ${Math.round(bgFrac * 100)}% of the range, nothing clipping beyond stars, stars round and sharp; the swamp factor (${r2(swamp)}× of ${swampWanted}) is information, not a reason to lengthen` : `KEEP: background ${Math.round(bgFrac * 100)}% of the range, nothing clipping beyond stars, stars round and sharp`);
  const report = { device: devKey, verdict, measuredOnTarget: onTarget ?? undefined, measured, rules: `background ≤ ${BG_MAX_FRAC * 100}% of the range; clipped ≤ ${CLIPPED_PCT}% of the frame; roundness ≥ ${roundMin(stars.meter)}; FWHM ≤ ${SOFT_FACTOR}× this rig's usual${baseline ? '' : ' (no baseline yet: three sky/check cohorts make one)'}` };
  recordReading({ ...reading, source: 'check', verdict: calls.map((x) => x.call).join(', ') });
  return { report, calls, running, leftOut: all.length - lights.length };
}

/**
 * Shoot the quality engine's test cohorts on a target (acquisition_quality action=measure): a
 * background job, on the target and focused. job null: established, nothing to shoot.
 */
export async function beginQuality(ctx: AcquisitionContext, name: string, o: { refresh?: boolean; force?: boolean } = {}) {
  const facts = await ctx.facts();
  const rig = resolveRig(facts);
  const devKey = deviceKey(rig.spec.id, rig.serial);
  const key = targetKey(name);
  const { info, program, site, conditions, solve } = await qualityInputs(ctx, facts, name);
  const cohortSrc = { site, rig, devKey, darkFrames: ctx.darkFrames, fetchDevice: (p: string) => bytesOf(`device:${p}`) };
  if (!ctx.probe) throw new Error('this driver cannot shoot test cohorts');
  const q = solve();
  if (q.answer.status === 'established' && !o.refresh) return { job: null, points: [] };
  if (q.answer.status === 'unsolvable' && !q.answer.points.length) throw new Error(q.answer.why.join('; '));
  if (!o.force) {
    // a focus that ended a moment ago may still be waiting for the recorder to settle
    ctx.night?.recorder.observe();
    const act = ctx.night?.recorder.active();
    const marks = act?.session.marks ?? [];
    const gotoAt = [...marks].reverse().find((m) => m.kind === 'goto-done')?.at ?? 0;
    const focused = marks.some((m) => (m.kind === 'focus-done' || m.kind === 'finefocus-done') && m.at >= gotoAt);
    if (!act || targetKey(act.session.target) !== key || !focused) throw new Error(`focus on ${info.displayName ?? info.name} first: the test cohorts are only ground truth at the best focus (the journal shows ${act ? `no focus on ${act.session.target} since its GoTo` : 'no session on this target'}; force=true if you know it is focused)`);
  }
  // the engine's points; a re-measurement asked for (refresh=true) shoots its points around the current answer
  const points = q.answer.points.length ? q.answer.points : o.refresh ? (q.answer.refreshPoints ?? []) : [];
  if (!points.length) throw new Error(`no test cohorts to shoot on ${info.displayName ?? info.name} (${q.answer.status}): ${q.answer.why.join('; ')}`);
  const night = ctx.night?.nightOf() ?? null;
  const job = startQualityJob({
    driver: ctx.probe,
    cohort: cohortSrc,
    solve,
    target: { key, name: info.name, displayName: info.displayName ?? info.name, gotoName: program?.gotoName ?? info.displayName ?? info.name },
    conditions,
    note: ctx.night
      ? (t) => {
          if (night) ctx.night!.journal.event(night, 'quality', t, Date.now(), info.name);
          // the block's settings are the measured ones from now on
          ctx.night!.plan.changed(`${info.displayName ?? info.name} was measured`);
        }
      : undefined,
    swamp: config.plan.swampFactor,
    points,
  });
  return { job, points };
}
