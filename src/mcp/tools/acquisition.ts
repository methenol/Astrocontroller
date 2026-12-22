/**
 * The acquisition planner as tools, the same for every driver:
 *
 * - acquisition_plan: the filter, gain, sub length, frame count and integration a target wants on
 *   this rig through tonight's sky (its night-plan block, or the window asked for), with the
 *   overexposure margins and the reasons; the device in use and every known model.
 * - acquisition_measure: this rig's own numbers from its raw frames — the sensor (darks), the sky,
 *   the conversion gain and the stars (lights), a running session checked against what the plan
 *   expects — kept in <data>/acquisition.json, which the plan then uses instead of the spec.
 * - sub_length: Deep Sky Detail's sub-length analysis of one light sub against a reference (a dark
 *   master of its settings fetched from the telescope, a bias the owner took, or the stored read
 *   noise): the swamp factor the sub reaches, the sub efficiency, the minimum sub for the factor
 *   wanted — stored, and from then on part of acquisition_plan's own calculation.
 * - acquisition_quality: the collection quality engine — per target, test cohorts shot after focus
 *   without a dataset, from which the filter, gain and sub to collect with are solved.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { config } from '../../config.js';
import { errMsg } from '../../log.js';
import * as sky from '../../astro/sky.js';
import * as weather from '../../astro/weather.js';
import { targetKey } from '../../astro/rest.js';
import { adviseFor, targetInfo, zenithSky, type DarkFrameRef, type FactsSource } from '../../astro/acquisition/index.js';
import { analyzeCohort, MAX_REFERENCE } from '../../astro/acquisition/cohort.js';
import { qualityFor, type QualityResult } from '../../astro/acquisition/index.js';
import { backgroundGap, cancelQualityJob, qualityJob, startQualityJob, type ProbeDriver } from '../../astro/acquisition/probe.js';
import { FRAMES_PER_POINT, INITIAL_POINTS_MAX, RESTART, SINGLE_FRAME_FROM_S, VALID_DAYS, framesFor, pointsDurationS, moonIllum } from '../../astro/acquisition/quality.js';
import { forgetQuality, qualitySamples, recordQuality, type QualitySample } from '../../astro/acquisition/store.js';
import { findProgramTarget, loadSettings } from '../../night/program.js';
import { BG_MAX_FRAC, magForRate } from '../../astro/acquisition/advise.js';
import { efficiencyOf, efficiencyVerdict, DEFAULT_SWAMP, type Channel } from '../../astro/acquisition/sublength.js';
import { loadDevices, resolveRig, rigFilter, sameFilter, userDevicesDir, type Rig } from '../../astro/acquisition/devices.js';
import { cadence, clipLevel, frameStats, measureLights, measureSensor, readRaw, stampOfName, type RawFrame } from '../../astro/acquisition/measure.js';
import { moonToward, zenithFromMeasured } from '../../astro/acquisition/skyglow.js';
import { deviceKey, forget, latestSubLength, recordSeeing, recordSensor, recordSky, recordSubLength, sensorProfile, siteSeeing, siteSky, storeView, subLengthSamples } from '../../astro/acquisition/store.js';
import { deviceLibrary } from '../../library/device-library.js';
import { isTransferred, parseSessionFolder, sessionLocalDir } from '../../library/sessions.js';
import { analyze, decode } from '../../media/images.js';
import { resolveLocalPath } from '../../media/image/load.js';
import { collected } from '../../night/progress.js';
import type { NightServices } from '../../night/index.js';
import { median } from '../../util/stats.js';
import { timeArg } from './night.js';
import { text, type ToolFn } from './common.js';

const DEVICE_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** frames read per measurement: each raw frame is 8–33 MB in memory */
const MAX_LIGHTS = 6;
const MAX_DARKS = 8;
/** a sky cohort stands for the site only in astronomical dark, with the Moon down and the target this high */
const TRUSTED_SUN_ALT = -18;
const TRUSTED_MOON_ALT = -3;
const TRUSTED_ALT = 35;
/** check: stars rounder than this are not trailing; larger than this × the expected FWHM are out of focus */
const ROUND_MIN = 0.7;
const SOFT_FACTOR = 1.6;
/** check: a share of clipped pixels beyond the stars' (percent of the frame's green pixels) */
const CLIPPED_PCT = 0.5;
/** check: read noise counts as paid once the sky's electrons per sub reach this many × RN² */
const SKY_LIMITED_K = 5;
/** sub_length: lights analysed at most, and reference frames fetched from the scope at most */
const MAX_SUBLENGTH_LIGHTS = 3;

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

const r2 = (n: number) => Math.round(n * 100) / 100;

const isLightName = (n: string) => /\.fits?$/i.test(n) && !/^failed_|stack|master|dark|flat|bias/i.test(n);

const bytesOf = (p: string): Promise<Buffer> => (p.startsWith('device:') ? deviceLibrary().album.fetch(p.slice('device:'.length), DEVICE_FILE_MAX_BYTES) : fs.promises.readFile(resolveLocalPath(p)));

/** Raw frames from library paths, device paths (device:…), a library folder, or a session (local when transferred, else on the scope). */
async function loadFrames(ctx: AcquisitionContext, o: { files?: string[]; session?: string; count: number; newest: boolean }): Promise<{ frames: RawFrame[]; bytes: Buffer[]; names: string[] }> {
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

/** The rig's numbers at one gain, in the terms an owner reads. */
function sensorLine(rig: Rig, gain: number) {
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
async function windowFor(ctx: AcquisitionContext, name: string, from?: string, until?: string): Promise<{ from: Date; to: Date; usableMin?: number; why: string }> {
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
    return { from: new Date(start), to: new Date(block.end), usableMin: Math.max(0, (block.end - start) / 60e3 - (start === block.start ? block.overheadMin : 0)), why: `its night-plan block` };
  }
  const start = Math.max(now.getTime(), w.darkStart?.getTime() ?? now.getTime());
  const end = w.darkEnd?.getTime() ?? start + 8 * 3600e3;
  return { from: new Date(start), to: new Date(end), why: "the rest of tonight's darkness (it has no block in the night plan)" };
}

/** The target a cohort of subs was shot on: the header's OBJECT, else the Seestar's file name (Light_<target>_<s>s_…), else the night plan's block now. */
async function targetOfSubs(ctx: AcquisitionContext, frames: RawFrame[]): Promise<string | undefined> {
  const last = frames[frames.length - 1];
  const obj = last?.header?.OBJECT;
  if (typeof obj === 'string' && obj.trim()) return obj.trim();
  const m = last?.name.match(/^Light_(.+?)_\d+(?:\.\d+)?s_/);
  if (m) return m[1];
  const v = await ctx.night?.plan.nowView().catch(() => null);
  return v?.block?.target?.name;
}

/** What the quality engine is solved from for a target: its window, conditions and program filter. */
async function qualityInputs(ctx: AcquisitionContext, facts: Awaited<ReturnType<FactsSource>>, name: string) {
  const info = targetInfo(name);
  const program = findProgramTarget(name);
  const win = await windowFor(ctx, name);
  const site = ctx.site();
  const conditions = await weather.conditionsAt(site, config.observer.timezone);
  const solve = (): QualityResult =>
    qualityFor({ facts, site, target: info, from: win.from, to: win.to, usableMin: win.usableMin, conditions, filterMode: program?.filter, journal: ctx.night?.journal, cloudFloor: loadSettings().weatherMinScore });
  return { info, program, win, site, conditions, solve };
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
async function measuredOnTarget(ctx: AcquisitionContext, facts: Awaited<ReturnType<FactsSource>>, name: string | undefined): Promise<MeasuredOnTarget | null> {
  if (!name) return null;
  try {
    const { info, solve } = await qualityInputs(ctx, facts, name);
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

export function registerAcquisitionTools(tool: ToolFn, ctx: AcquisitionContext): void {
  const tz = config.observer.timezone;
  const hm = (d: Date) => sky.fmtTime(d, tz);

  tool(
    'acquisition_plan',
    "Capture settings worked out for a target on THIS telescope under tonight's sky, like SkyTools' exposure calculator: the filter, gain, sub length and frame count that collect the most signal-to-noise per hour of the night without overexposing (the sky background, the target's bright core), the dither interval, and how much integration the target needs (hours to a detection, a clean and a deep picture, and what tonight adds). It weighs the target's surface brightness and emission lines, the Moon's sky glow along the window, airmass and the forecast's transparency, seeing and wind, the mount's trailing limit (alt-az field rotation from the actual pointing, unguided EQ drift), what sub lengths and gains the device offers, and this unit's measured sensor and sky (acquisition_measure). The window is the target's block in the night plan, else from/until, else the rest of tonight. Owner-given settings: pass them (filter, gain, sub_s) and the answer predicts those instead of choosing. advise: for a target. device: the model in use, its sensor at each gain and where every number comes from, and what measurements are missing. devices: every model known (and how to add one).",
    {
      action: z.enum(['advise', 'device', 'devices']),
      target: z.string().optional().describe('advise: catalog name, or any name with ra_hours/dec_deg'),
      ra_hours: z.number().min(0).lt(24).optional(),
      dec_deg: z.number().min(-90).max(90).optional(),
      emission: z.enum(['broadband', 'Ha_dominant', 'OIII_dominant']).optional().describe('advise, custom position: what carries its light'),
      from: z.string().optional().describe('local HH:MM tonight or a date-time'),
      until: z.string().optional(),
      filter: z.string().optional().describe("hold this filter (the owner's); omit to let the plan choose"),
      gain: z.number().optional().describe('hold this gain'),
      sub_s: z.number().positive().optional().describe('hold this sub length'),
    },
    async (a) => {
      const facts = await ctx.facts();
      if (a.action === 'devices') {
        const { specs, errors } = loadDevices(true);
        const picked = (() => {
          try {
            return resolveRig(facts).spec.id;
          } catch {
            return null;
          }
        })();
        return text({
          inUse: picked,
          devices: specs.map((s) => ({ id: s.id, name: s.name, driver: s.driver, aperture: `${s.optics.apertureMm} mm`, focalLength: `${s.optics.focalLengthMm} mm`, sensor: `${s.sensor.name} ${s.sensor.widthPx}×${s.sensor.heightPx} ${s.sensor.pixelUm} µm`, filters: s.filters.map((f) => f.name), file: s.file, ownersFile: s.user })),
          invalidFiles: errors.length ? errors : undefined,
          addOne: `copy a file from ${config.paths.devices} into ${userDevicesDir()}, give it a new "id" and the model's numbers (a file there with a shipped id replaces that model); PLAN_DEVICE=<id> forces one`,
        });
      }
      const rig = resolveRig(facts);
      if (a.action === 'device') {
        const p = sensorProfile(rig.spec.id, rig.serial);
        const seeing = siteSeeing(deviceKey(rig.spec.id, rig.serial));
        return text({
          device: `${rig.spec.name} (${rig.spec.id})`,
          picked: rig.why,
          serial: rig.serial,
          file: (rig.spec as { file?: string }).file,
          optics: `${rig.apertureMm} mm aperture, ${rig.focalLengthMm} mm, f/${r2(rig.focalLengthMm / rig.apertureMm)}, ${r2(rig.plateScale)}″/px, field ${r2(rig.fovDeg.w)}°×${r2(rig.fovDeg.h)}°`,
          mount: `${rig.mount}${rig.guided ? ', guided' : ''}`,
          subsS: rig.subsS,
          gains: rig.gains,
          gainSettable: rig.gainSettable,
          filters: rig.filters.map((f) => ({ name: f.name, band: f.band, skyFraction: f.skyFraction, passband: f.passband })),
          sensor: rig.gains.map((g) => sensorLine(rig, g)),
          sources: rig.sources,
          siteSky: { ...zenithSky(), measured: siteSky() },
          siteSeeing: seeing,
          measured: p ?? null,
          missing: rig.missing,
          specSources: rig.spec.sources,
          notes: rig.spec.notes,
        });
      }
      if (!a.target) throw new Error('advise needs target');
      const target = targetInfo(a.target, a.ra_hours !== undefined && a.dec_deg !== undefined ? { raHours: a.ra_hours, decDeg: a.dec_deg, emission: a.emission } : undefined);
      const win = await windowFor(ctx, a.target, a.from, a.until);
      const site = ctx.site();
      // with a filter held, what was collected through it (an Astro night does not shorten a Duo-Band goal)
      const got = ctx.night ? collected(ctx.night.journal, { filterOf: () => a.filter }).get(targetKey(a.target))?.totalMin : undefined;
      const { rec } = adviseFor({
        facts,
        site,
        target,
        from: win.from,
        to: win.to,
        usableMin: win.usableMin,
        conditions: await weather.conditionsAt(site, tz),
        fixed: { filter: a.filter, gain: a.gain, subS: a.sub_s },
        collectedMin: got ? Math.round(got) : 0,
        journal: ctx.night?.journal,
      });
      return text({ window: `${hm(win.from)}–${hm(win.to)} (${win.why})`, ...rec });
    },
  );

  tool(
    'acquisition_measure',
    "Measure THIS telescope and site from its own raw frames, so acquisition_plan stops relying on spec-sheet guesses. Deterministic statistics on one green phase of the Bayer mosaic with star-robust estimators; results are stored and used from then on. sensor: dark frames of ONE gain with the light path closed (≥2 single frames of the same short exposure give the read noise; a second exposure length or the camera's BIAS card separates offset from dark current; masters give levels only). sky: clear-sky light subs of a session (newest `count`): the sky background (ADU/s → e⁻/s → mag/arcsec² where the scope pointed, and the zenith moonless sky it implies; a cohort with the Moon down, the target above 35° in astronomical dark counts toward the site's sky), the conversion gain e⁻/ADU by photon transfer, the clip level, the stars' FWHM and roundness, and the session's sub cadence and dither cost. check: the same on the newest subs of a RUNNING session, plus a verdict against the overexposure and trailing limits: keep, shorten (background over the limit, clipping, trailing), lengthen (read-noise limited with headroom) or refocus. show: what is stored. forget: drop a measurement (device id [+ gain], or sky / seeing).",
    {
      action: z.enum(['sensor', 'sky', 'check', 'show', 'forget']),
      session: z.string().optional().describe("a session folder (SEESTAR_RAW_…/DWARF_RAW_…) or 'latest': the library copy when transferred, else on the scope (Seestar)"),
      files: z.array(z.string()).optional().describe('library paths, a library folder, or device:/… paths of raw FITS'),
      count: z.number().int().min(1).max(MAX_DARKS).optional().describe(`frames to read (newest; default ${MAX_LIGHTS - 2} lights, all darks up to ${MAX_DARKS})`),
      forget: z.enum(['gain', 'device', 'sky', 'seeing']).optional(),
      gain: z.number().optional().describe('forget=gain: which gain'),
    },
    async (a) => {
      const facts = await ctx.facts();
      const rig = resolveRig(facts);
      const devKey = deviceKey(rig.spec.id, rig.serial);
      if (a.action === 'show') {
        const s = storeView();
        return text({ device: devKey, sensors: s.sensors, siteSky: siteSky(), lastSky: s.sky.slice(-10), seeing: siteSeeing(devKey), lastSeeing: s.seeing.slice(-10) });
      }
      if (a.action === 'forget') {
        if (!a.forget) throw new Error('forget needs forget=gain|device|sky|seeing');
        const done = forget({ device: a.forget === 'gain' || a.forget === 'device' ? devKey : undefined, gain: a.forget === 'gain' ? a.gain : undefined, sky: a.forget === 'sky', seeing: a.forget === 'seeing' });
        return text({ forgot: done });
      }

      if (a.action === 'sensor') {
        const { frames } = await loadFrames(ctx, { files: a.files, session: a.session, count: a.count ?? MAX_DARKS, newest: false });
        const r = measureSensor(frames);
        const gain = Number.isFinite(r.gain) ? r.gain : (a.gain ?? rig.gains[0]);
        const k = rig.sensorAt(gain).ePerAdu;
        recordSensor(rig.spec.id, rig.serial, {
          gain,
          readNoiseAdu: r.readNoiseAdu ?? undefined,
          blackAdu: r.biasAdu,
          blackAtS: r.biasAtS,
          darkEPerS: r.darkAduPerS !== null ? r.darkAduPerS * k : undefined,
          at: Date.now(),
          frames: r.frames,
          how: r.how.join('; '),
        }, { blackAdu: r.biasAdu });
        const after = resolveRig(facts);
        return text({ device: devKey, measured: { ...r, readNoiseE: r.readNoiseAdu !== null ? r2(r.readNoiseAdu * k) : null, darkEPerS: r.darkAduPerS !== null ? r2(r.darkAduPerS * k) : null }, nowUsed: sensorLine(after, gain) });
      }

      // sky / check: light subs
      const { frames, bytes, names } = await loadFrames(ctx, { files: a.files, session: a.session, count: Math.min(a.count ?? MAX_LIGHTS - 2, MAX_LIGHTS), newest: true });
      const gains = new Set(frames.map((f) => f.gain));
      if (gains.size > 1) throw new Error(`the subs are of several gains (${[...gains].join(', ')}): measure one cohort at a time`);
      const gain = frames[0].gain ?? rig.gains[0];
      const sensor = rig.sensorAt(gain);
      const rnAdu = sensor.readNoiseE / sensor.ePerAdu;
      const stats = frames.map((f) => frameStats(f));
      const clip = clipLevel(stats);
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
      const ks = lights.map((l) => l.ePerAdu).filter((k): k is number => k !== null);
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
      const cond = (await weather.conditionsAt(site, tz))?.(at);
      // the zenith moonless sky only from a moonless cohort: the moonlight model is not good enough to subtract
      const moonDown = (moon?.altDeg ?? -90) < TRUSTED_MOON_ALT;
      const zenith = pos && moonDown ? zenithFromMeasured({ sqmThere, altDeg: pos.altitude, moon }) : null;
      const trusted = !!pos && zenith !== null && sunAlt < TRUSTED_SUN_ALT && moonDown && pos.altitude >= TRUSTED_ALT;

      // the stars of the newest sub, on its own pixel scale (a debayered frame may be half size)
      let stars: { fwhmArcsec?: number; roundness?: number; count: number; error?: string } = { count: 0 };
      try {
        const img = await decode(bytes[lastIdx], last.name);
        const scale = rig.plateScale * (Math.max(last.width, last.height) / Math.max(img.width, img.height));
        const an = analyze(img, 'tele', scale);
        stars = { fwhmArcsec: an.stars.medianFwhmArcsec, roundness: an.stars.medianRoundness, count: an.stars.count };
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
      if (stars.fwhmArcsec && stars.count >= 10) recordSeeing({ at: at.getTime(), device: devKey, fwhmArcsec: stars.fwhmArcsec, roundness: stars.roundness, seeingIdx: cond?.seeingIdx, altDeg: pos ? Math.round(pos.altitude) : undefined });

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
        ePerAduNote: kNew !== null ? 'stored' : !blackKnown ? 'not stored: the black level is the spec\'s guess (no BIAS card, nothing measured): run action=sensor on darks first' : ks.length < 2 ? 'not stored: the sky is too faint against the read noise for photon transfer (longer subs or a brighter sky)' : undefined,
        leftOut: all.filter((l) => l.outlier).map((l) => `${l.name} (sky ${Math.round(l.skyAdu)} ADU: clouded or shut)`),
        skyThere: `${r2(sqmThere)} mag/arcsec² at ${pos ? `${Math.round(pos.altitude)}° alt` : 'an unknown pointing (no RA/DEC in the header)'}`,
        zenithMoonless: zenith !== null ? r2(zenith) : moonDown ? null : 'the Moon is up: not converted (only moonless cohorts measure the site)',
        countsForSite: trusted && skyKept.recorded,
        moon: moon ? `${Math.round(moon.altDeg)}° alt, ${Math.round(moon.sepDeg)}° away` : null,
        stars,
        cadence: cadence(names.map((n) => ({ at: stampOfName(n), exposureS: subS }))),
        subLength,
      };
      if (a.action === 'sky') return text({ device: devKey, measured, siteSky: zenithSky(), nowUsed: sensorLine(resolveRig(facts), gain) });

      // check: against the limits, for the sub length running now
      const verdict: string[] = [];
      // soft stars are judged against what this rig usually gets here (measured), never a model
      const baseline = siteSeeing(devKey);
      const offer = rig.subsS;
      const lower = offer.filter((s) => s < subS).pop();
      const higher = offer.filter((s) => s > subS)[0];
      if (bgFrac > BG_MAX_FRAC) {
        const fit = offer.filter((s) => (bgFrac * s) / subS <= BG_MAX_FRAC).pop();
        verdict.push(`SHORTEN: the sky fills ${Math.round(bgFrac * 100)}% of the range (limit ${BG_MAX_FRAC * 100}%)${fit ? `; ${fit}s keeps it to ${Math.round((bgFrac * fit * 100) / subS)}%` : ''}${filter.band === 'broadband' && rig.filters.some((f) => f.band !== 'broadband') ? ', or the line filter for an emission target' : ''}`);
      }
      if (median(stats.map((s) => s.saturatedPct)) > CLIPPED_PCT) verdict.push(`SHORTEN: ${r2(median(stats.map((s) => s.saturatedPct)))}% of the frame is clipped — more than stars: the target's core or the sky${lower ? `; try ${lower}s` : ''}`);
      if (stars.roundness !== undefined && stars.count >= 10 && stars.roundness < ROUND_MIN) verdict.push(`SHORTEN or check tracking: stars are elongated (roundness ${r2(stars.roundness)}) — ${rig.mount === 'alt-az' ? 'field rotation or wind' : 'drift, balance or wind'}${lower ? `; ${lower}s` : ''}`);
      if (baseline && stars.fwhmArcsec !== undefined && stars.count >= 10 && stars.fwhmArcsec > SOFT_FACTOR * baseline.fwhmArcsec) verdict.push(`REFOCUS: stars are ${r2(stars.fwhmArcsec)}″ against ${r2(baseline.fwhmArcsec)}″ usual for this rig (${baseline.samples} samples)`);
      // the sub length on a measured target is the quality engine's (SNR per hour with the stars,
      // overhead and drops counted); the swamp rule below sees the read noise alone and only
      // speaks for a target nothing was measured on
      const onTarget = await measuredOnTarget(ctx, facts, await targetOfSubs(ctx, frames));
      const m = onTarget?.settings;
      const call = measuredCall(m, { filter: filter.name, gain, subS }, rig.gainSettable, onTarget?.top);
      const engineLine = onTarget ? `the quality engine measured ${onTarget.target} (${onTarget.status}, near-ties to the shorter sub): ${onTarget.top.slice(0, 4).map((t) => `${t.filter}/${t.subS}s ${t.relative}`).join(', ')}` : '';
      const isBest = m && sameFilter(m.filter, filter.name) && (!rig.gainSettable || m.gain === gain) && Math.abs(m.subS - subS) <= 1e-6;
      const mine = runningRow({ filter: filter.name, gain, subS }, rig.gainSettable, onTarget?.top ?? []);
      const mineScore = mine ? `${subS}s scores ${mine.relative}, under the restart margin ${RESTART}` : `${subS}s was not tested here`;
      if (!verdict.length && m && call === 'sub') {
        verdict.push(`CHANGE to ${m.subS}s (${mineScore}) — ${engineLine}. The measured SNR per hour decides the sub here (swamp ${r2(swamp)}× of ${swampWanted} is the read-noise side alone)`);
      } else if (!verdict.length && m && call === 'setting') {
        verdict.push(`CHANGE to ${m.filter}${rig.gainSettable ? ` gain ${m.gain}` : ''} ${m.subS}s (${filter.name} ${mineScore}) — ${engineLine}; these subs are ${filter.name}${rig.gainSettable ? ` gain ${gain}` : ''} ${subS}s`);
      } else if (!verdict.length && call === null && higher && skyE < SKY_LIMITED_K * sensor.readNoiseE ** 2 && (bgFrac * higher) / subS <= BG_MAX_FRAC) {
        verdict.push(`LENGTHEN to ${higher}s if the mount holds it (model: nothing measured on this target yet — acquisition_quality action=measure settles it, and its answer outranks this): the sky gives ${r2(skyE)} e⁻ per sub, under ${SKY_LIMITED_K}×RN² = ${r2(SKY_LIMITED_K * sensor.readNoiseE ** 2)} — read noise still costs SNR (swamp ${r2(swamp)}× of ${swampWanted} wanted, sub efficiency ${subLength.efficiencyPct}%), and the background would be ${Math.round((bgFrac * higher * 100) / subS)}%`);
      }
      if (!verdict.length) verdict.push(m ? `KEEP: ${filter.name} ${subS}s ${isBest ? 'is the measured best' : `scores ${mine?.relative} of the measured best (${m.filter} ${m.subS}s); a restart is worth it only under ${RESTART}, and the pick between near-ties drifts with the window and forecast: stay on ${subS}s for the rest of this target`} — ${engineLine}. Background ${Math.round(bgFrac * 100)}% of the range, nothing clipping beyond stars, stars round and sharp; the swamp factor (${r2(swamp)}× of ${swampWanted}) is information, not a reason to lengthen` : `KEEP: background ${Math.round(bgFrac * 100)}% of the range, nothing clipping beyond stars, stars round and sharp`);
      return text({ device: devKey, verdict, measuredOnTarget: onTarget ?? undefined, measured, rules: `background ≤ ${BG_MAX_FRAC * 100}% of the range; clipped ≤ ${CLIPPED_PCT}% of the frame; roundness ≥ ${ROUND_MIN}; FWHM ≤ ${SOFT_FACTOR}× this rig's usual${baseline ? '' : ' (no baseline yet: three sky/check cohorts make one)'}` });
    },
  );

  tool(
    'sub_length',
    "Deep Sky Detail's Sub Length Calculator (the method of its Shiny app, Windows build and Siril script) run on THIS telescope's own raw sub, deterministically: fits the sub's sky background with an exponentially modified Gaussian (sigma = the sky's noise, tau = the skew of nebulosity and gradients), reads the read noise and offset off a reference frame, and reports the swamp factor the sub reaches (sky noise² / read noise²; 10 is DSD's recommendation, PLAN_SWAMP_FACTOR is what the plan wants), the sub efficiency (sky noise / total noise; ≥ 95% is excellent) and the extra integration a lower one costs, the minimum sub for the wanted factor and the device's offered sub that reaches it, plus the sky's electrons per second and the Poisson cross-check through e⁻/ADU. analyze: the newest sub of a session (or given files). The reference: `reference` files (bias frames, or ≥2 single darks of the sub's own length — their scatter is the read noise), else the matching dark master fetched FROM THE SCOPE (the Dwarf's CALI_FRAME, the Seestar's darklibrary: its level is the offset; the read noise is then this rig's measured one, else the spec's — said so), else the sub's own BIAS card. The result is stored per filter and gain, and acquisition_plan from then on scales its sky-noise term by it and quotes the swamp factor of its recommendation. show: the stored analyses. forget: drop them for this device.",
    {
      action: z.enum(['analyze', 'show', 'forget']),
      session: z.string().optional().describe("a session folder or 'latest': the library copy when transferred, else on the scope"),
      files: z.array(z.string()).optional().describe('light subs: library paths, a library folder, or device:/… paths'),
      count: z.number().int().min(1).max(MAX_SUBLENGTH_LIGHTS).optional().describe('newest subs to analyse (default 1; the median of several is stored)'),
      reference: z.array(z.string()).optional().describe('bias or dark frames to read the offset and read noise from (library or device:/… paths); omit to fetch the matching dark from the scope'),
      swamp: z.number().min(1).max(100).optional().describe(`swamp factor wanted (default PLAN_SWAMP_FACTOR ${config.plan.swampFactor}; DSD's slider runs 2–10)`),
      channel: z.enum(['auto', 'L', 'R', 'G', 'B']).optional().describe('the colour channel analysed: auto = a green phase of the mosaic (default), L = every pixel, R/G/B by the Bayer pattern'),
      narrowband: z.boolean().optional().describe("DSD's narrowband mode (the background is the nebula, so the skew counts as signal): default true through a line/duo-band filter"),
      duration_s: z.number().positive().optional().describe("the sub's exposure when its header lacks EXPTIME"),
    },
    async (a) => {
      const facts = await ctx.facts();
      const rig = resolveRig(facts);
      const devKey = deviceKey(rig.spec.id, rig.serial);
      if (a.action === 'show') return text({ device: devKey, wanted: config.plan.swampFactor, analyses: subLengthSamples(devKey).slice(0, 20), inPlan: rig.filters.map((f) => rig.gains.map((g) => ({ filter: f.name, gain: g, sample: latestSubLength(devKey, f.name, g) ?? null }))).flat().filter((x) => x.sample) });
      if (a.action === 'forget') return text({ forgot: forget({ device: devKey, subLength: true }) });

      const wanted = a.swamp ?? config.plan.swampFactor ?? DEFAULT_SWAMP;
      const channel: Channel = a.channel ?? 'auto';
      const { frames } = await loadFrames(ctx, { files: a.files, session: a.session, count: a.count ?? 1, newest: true });
      const reference = a.reference?.length ? await Promise.all(a.reference.slice(0, MAX_REFERENCE + 2).map(async (p) => readRaw(await bytesOf(p), path.basename(p.replace(/^device:/, ''))))) : undefined;
      const c = await analyzeCohort(
        { site: ctx.site(), rig, devKey, darkFrames: ctx.darkFrames, fetchDevice: (p) => bytesOf(`device:${p}`) },
        frames,
        [],
        { reference, swamp: wanted, channel, narrowband: a.narrowband, durationS: a.duration_s },
      );
      const { res, ref, refFrom, levelAdu, levelSource, readNoiseAdu, readNoiseSource, skyNoiseScale, model, pos, filter, gain, subS, narrowband, sensor, results, notes } = c;
      recordSubLength(c.sample);
      // a bias frame's scatter is the read noise itself: the sensor profile learns it
      if (ref?.readNoiseHow === 'bias frame (DSD rule)' && Number.isFinite(ref.readNoiseAdu!)) recordSensor(rig.spec.id, rig.serial, { gain, readNoiseAdu: r2(ref.readNoiseAdu!), at: Date.now(), frames: ref.frames.length, how: `sub_length: ${ref.frames.length} bias frame(s), DSD rule (${ref.how})` });

      const offered = res.minSubS !== null ? (rig.subsS.find((t) => t >= res.minSubS! - 1e-9) ?? null) : null;
      const longest = rig.subsS[rig.subsS.length - 1];
      const fmtS = (x: number | null) => (x === null ? null : x > 1e6 ? 'never' : Math.round(x));
      const recommendation =
        res.minSubS === null
          ? 'the sky adds no measurable noise at this sub: longer subs, or check that the reference is this gain\'s'
          : res.minSubS <= subS
            ? `${subS}s already reaches a swamp factor of ${wanted}: longer subs gain little beyond fewer frames`
            : offered !== null
              ? `${offered}s is the shortest offered sub that reaches ${wanted} (~${Math.round(res.minSubS)}s): acquisition_plan weighs it against trailing and the background`
              : `no offered sub reaches ${wanted} (~${Math.round(res.minSubS)}s needed, ${longest}s the longest): take the longest the mount holds and accept ×${r2(efficiencyOf(Math.sqrt(res.swamp * (longest / subS)), 1).extraIntegration)} integration`;
      // on a target the quality engine measured, its sub is the one to collect with: this swamp
      // figure is the read-noise side alone (no trailing, overhead or drops)
      const onTarget = await measuredOnTarget(ctx, facts, await targetOfSubs(ctx, frames));
      const m = onTarget?.settings;
      const call = measuredCall(m, { filter: filter.name, gain, subS }, rig.gainSettable, onTarget?.top);
      // sub_length never decides the running stack's sub: check's KEEP/CHANGE does (2026-11-30: its
      // "collect with 20s" on a stale 20 s frame nearly reverted the 30 s stack check had set)
      const measuredLine = m
        ? `the quality engine measured ${onTarget!.target} (${onTarget!.status}: ${onTarget!.top.slice(0, 4).map((t) => `${t.filter}/${t.subS}s ${t.relative}`).join(', ')} SNR/hour with the stars, overhead and drops counted): ${call === 'keep' ? `${filter.name} ${subS}s holds` : `its pick is ${m.filter}${rig.gainSettable ? ` gain ${m.gain}` : ''} ${m.subS}s`}. acquisition_measure check's KEEP/CHANGE settles the running stack's sub, not this tool; these swamp figures are the read-noise side alone and change nothing`
        : null;
      return text({
        device: devKey,
        method: 'Deep Sky Detail Sub Length Calculator v1.2.0 (ex-Gaussian MLE of the background, E1/E2 sky noise)',
        frames: frames.map((f) => f.name),
        settings: { filter: filter.name, gain, subS, narrowband, channel: res.channel, swampWanted: wanted },
        reference: {
          frames: ref?.frames ?? [],
          from: refFrom || null,
          levelAdu: r2(levelAdu),
          levelFrom: levelSource,
          scatterAdu: ref ? r2(ref.scatterAdu) : null,
          stackCount: ref?.stackCount ?? null,
          readNoiseAdu: r2(readNoiseAdu),
          readNoiseE: r2(readNoiseAdu * sensor.ePerAdu),
          readNoiseFrom: readNoiseSource,
        },
        background: {
          levelAdu: r2(res.background.levelAdu),
          aboveReferenceAdu: r2(res.background.aboveReferenceAdu),
          aduPerS: Math.round(res.background.aduPerS * 1000) / 1000,
          ePerS: Math.round(res.background.ePerS * 1000) / 1000,
          pixels: res.background.pixels,
          fit: { mu: r2(res.fit.mu), sigma: r2(res.fit.sigma), tau: r2(res.fit.tau), totalSd: r2(res.fit.totalSd), converged: res.fit.converged, iterations: res.fit.iterations, fallback: res.fit.fallback },
        },
        skyNoise: { e1Adu: r2(res.skyNoiseAdu), e1OtherReadingAdu: r2(res.skyNoiseOtherReadingAdu), e2PoissonAdu: r2(res.skyNoisePoissonAdu), note: 'E1 from the fitted scatter (gain-independent); E2 the Poisson noise the level implies through e⁻/ADU — far apart means the gain, the reference or the fit is off' },
        swamp: { measured: r2(res.swamp), byLevel: r2(res.swampPoisson), wanted, minSubS: fmtS(res.minSubS), minSubByLevelS: fmtS(res.minSubPoissonS), offeredSubS: offered },
        efficiency: { pct: Math.round(res.efficiency * 1000) / 10, extraIntegration: r2(res.extraIntegration), verdict: efficiencyVerdict(res.efficiency), gapFactor: r2(res.gapFactor) },
        perFrame: results.length > 1 ? results.map((r) => ({ frame: r.frame, swamp: r2(r.swamp), efficiencyPct: Math.round(r.efficiency * 1000) / 10, skyNoiseAdu: r2(r.skyNoiseAdu) })) : undefined,
        recommendation: measuredLine ?? recommendation,
        swampAlone: measuredLine ? recommendation : undefined,
        measuredOnTarget: onTarget ?? undefined,
        plan: {
          stored: `the plan scales its sky-noise term for ${filter.name} at gain ${gain}${skyNoiseScale !== null ? ` by ×${r2(skyNoiseScale)}` : ''} and quotes the swamp factor of its recommendation`,
          skyNoiseScale: skyNoiseScale !== null ? r2(skyNoiseScale) : null,
          modelSkyThere: model ? `${model.sqm} mag/arcsec² (${model.ePerS} e⁻/s with dark current) at ${Math.round(pos!.altitude)}° alt` : null,
          readNoiseLearned: ref?.readNoiseHow === 'bias frame (DSD rule)' ? `read noise ${r2(readNoiseAdu)} ADU stored for gain ${gain}` : null,
        },
        notes,
      });
    },
  );

  tool(
    'acquisition_quality',
    `The collection quality engine: settings measured on THIS target with THIS rig instead of guessed. After the target is centred and focused, and before the stack, it shoots a few short test cohorts (one sub each from ${SINGLE_FRAME_FROM_S}s, ${FRAMES_PER_POINT} below, at chosen filter / gain / sub length; ${INITIAL_POINTS_MAX} at most at first) WITHOUT making a dataset — a Seestar takes single raw subs off its live view, a Dwarf a tiny stack that is copied off and deleted from the card; the temp files are removed after and the journal ignores them — and analyses each like sub_length (the sky's level and noise through the filter, the read noise, the background against the range, clipping, the stars' FWHM and roundness). The planner and the engine say when a target needs measuring (the plan's instruction carries the step) and pick the cohorts; the agent may also re-measure any time (refresh=true) and submit more data. From them it solves the filter (both when the program says auto), the gain (where settable) and the sub that collect the most SNR per hour, rescaled to the block's Moon and weather. The filter is the target's, not the night's: compared under a moonless sky from all its cohorts, it does not change with the Moon or when measurements age, only when moonless cohorts through both filters clearly say so; only the gain and sub follow the block. It asks for a few more cohorts only when the best is at the edge of what was tested or a cloud spoiled a point. Per target; measurements go stale after ${VALID_DAYS} days. plan: what the target's status is (established / needed / more / refresh), the settings to collect with, and the points it would shoot. measure: shoot the engine's points (a background job of minutes: poll status; it needs the scope on the target, focused, not stacking). status: the job's progress and, when done, the settings and how to apply them. cancel. submit: add a cohort of subs you already have (a session or files) as a measurement of the target, e.g. later in the night when the sky or the altitude changed. show: the target's stored cohorts. forget: drop them.`,
    {
      action: z.enum(['plan', 'measure', 'status', 'cancel', 'submit', 'show', 'forget']),
      target: z.string().optional().describe("catalog name; default: the night plan's current block"),
      refresh: z.boolean().optional().describe('measure: re-measure even when the settings are established (the engine shoots its points around the current answer) — whenever the sky, the altitude or anything else gives reason'),
      force: z.boolean().optional().describe('measure: shoot without a focus recorded on this target since its GoTo'),
      session: z.string().optional().describe("submit: a session folder or 'latest'"),
      files: z.array(z.string()).optional().describe('submit: library paths, a library folder, or device:/… paths of raw subs of ONE filter, gain and sub'),
      count: z.number().int().min(1).max(MAX_SUBLENGTH_LIGHTS).optional().describe('submit: newest subs to analyse (default 2)'),
    },
    async (a) => {
      if (a.action === 'cancel') return text({ cancelled: cancelQualityJob(), job: qualityJob() });
      const facts = await ctx.facts();
      const rig = resolveRig(facts);
      const devKey = deviceKey(rig.spec.id, rig.serial);
      // the target: the one asked for, else the plan's block now
      let name = a.target;
      if (!name && ctx.night) {
        const v = await ctx.night.plan.nowView().catch(() => null);
        name = v?.block?.target?.name;
      }
      if (a.action === 'status') {
        const j = qualityJob(name ? targetKey(name) : undefined) ?? qualityJob();
        return text(j ? { job: j, next: j.status === 'running' ? `poll again in a minute or two: the answer so far is provisional (point ${j.done + 1} of ${j.planned} is still shooting and sets its own filter, gain and sub); set nothing and start no stack until the status is done. A stack or a setting started anyway cancels the measurement first` : j.status === 'done' ? `collect with these settings: ${j.apply ?? JSON.stringify(j.answer?.settings)}` : 'see error; the model\'s settings stand meanwhile' } : { job: null, note: 'no quality measurement has run since the server started' });
      }
      if (!name) throw new Error('give target (no night-plan block now)');
      const key = targetKey(name);
      if (a.action === 'show') return text({ device: devKey, target: key, staleAfterDays: VALID_DAYS, samples: qualitySamples(devKey, key).slice(-40) });
      if (a.action === 'forget') return text({ forgot: forgetQuality(devKey, key) });

      const { info, program, win, site, conditions, solve } = await qualityInputs(ctx, facts, name);
      const summary = (q: QualityResult) => ({
        target: info.displayName ?? info.name,
        window: `${hm(win.from)}–${hm(win.to)} (${win.why})`,
        filterMode: program?.filter ?? 'auto (not in the program)',
        status: q.answer.status,
        settings: q.answer.settings ? { ...q.answer.settings, source: 'measured on this target', apply: q.measured?.apply } : { ...q.model.settings, source: 'model (not measured yet)', apply: q.model.apply },
        why: q.answer.why,
        points: q.answer.points.length ? { points: q.answer.points.map((p) => ({ ...p, frames: framesFor(p.subS) })), aboutMin: Math.ceil(pointsDurationS(rig, q.answer.points) / 60) } : undefined,
        moon: q.answer.moon ?? undefined,
        set: q.answer.set ?? undefined,
        table: q.answer.table.length ? q.answer.table : undefined,
        integration: (q.measured ?? q.model).integration,
        staleAfterDays: VALID_DAYS,
      });
      if (a.action === 'plan') return text(summary(solve()));

      const cohortSrc = { site, rig, devKey, darkFrames: ctx.darkFrames, fetchDevice: (p: string) => bytesOf(`device:${p}`) };
      if (a.action === 'submit') {
        const { frames, bytes } = await loadFrames(ctx, { files: a.files, session: a.session, count: a.count ?? 2, newest: true });
        const c = await analyzeCohort(cohortSrc, frames, bytes, { swamp: config.plan.swampFactor, stars: true });
        recordSubLength(c.sample);
        const eSky = Math.max(1e-9, c.skyEPerS);
        const h = conditions?.(c.at);
        const s: QualitySample = {
          id: `qs-${Date.now().toString(36)}`,
          at: c.at.getTime(),
          device: devKey,
          target: key,
          targetName: info.displayName ?? info.name,
          filter: c.filter.name,
          gain: c.gain,
          subS: c.subS,
          frames: c.frames,
          source: 'submitted',
          valid: !backgroundGap(c),
          invalidWhy: backgroundGap(c) ?? undefined,
          skyAduPerS: c.sample.skyAduPerS,
          skyVarAduPerS: c.sample.skyVarAduPerS,
          readNoiseAdu: c.sample.readNoiseAdu,
          ePerAdu: c.sensor.ePerAdu,
          swamp: c.sample.swamp,
          efficiency: c.sample.efficiency,
          backgroundPct: c.backgroundPct,
          clippedPct: c.clippedPct,
          stars: c.stars?.count ?? 0,
          fwhmArcsec: c.stars?.fwhmArcsec,
          roundness: c.stars?.roundness,
          skyMag: r2(magForRate(rig, eSky, c.filter.skyFraction)),
          modelSkyMag: c.model?.sqm ?? null,
          modelMoonlessMag: null,
          cond: { altDeg: c.pos ? r2(c.pos.altitude) : 45, azDeg: c.pos ? r2(c.pos.azimuth) : 180, moonAltDeg: c.moon ? r2(c.moon.altDeg) : null, moonSepDeg: c.moon ? r2(c.moon.sepDeg) : null, moonIllum: c.moon ? moonIllum(c.moon) : null, sunAltDeg: c.sunAltDeg, mount: rig.mount, transparencyIdx: h?.transparencyIdx, observability: h?.observability, windKmh: h?.windKmh },
          notes: c.notes.slice(0, 6),
        };
        if (!c.pos) throw new Error('the subs carry no pointing (RA/DEC): the engine cannot rescale them to the block');
        recordQuality(s);
        return text({ submitted: { filter: s.filter, gain: s.gain, subS: s.subS, skyMag: s.skyMag, swamp: s.swamp, stars: s.stars, fwhmArcsec: s.fwhmArcsec, valid: s.valid }, ...summary(solve()) });
      }

      // measure
      if (!ctx.probe) throw new Error('this driver cannot shoot test cohorts');
      const q = solve();
      if (q.answer.status === 'established' && !a.refresh) return text({ note: 'established: nothing the engine needs — refresh=true re-measures around the answer (the sky or the altitude changed, a doubt)', ...summary(q) });
      if (q.answer.status === 'unsolvable' && !q.answer.points.length) throw new Error(q.answer.why.join('; '));
      if (!a.force) {
        const act = ctx.night?.recorder.active();
        const marks = act?.session.marks ?? [];
        const gotoAt = [...marks].reverse().find((m) => m.kind === 'goto-done')?.at ?? 0;
        const focused = marks.some((m) => (m.kind === 'focus-done' || m.kind === 'finefocus-done') && m.at >= gotoAt);
        if (!act || targetKey(act.session.target) !== key || !focused) throw new Error(`focus on ${info.displayName ?? info.name} first: the test cohorts are only ground truth at the best focus (the journal shows ${act ? `no focus on ${act.session.target} since its GoTo` : 'no session on this target'}; force=true if you know it is focused)`);
      }
      // the engine's points; a re-measurement asked for (refresh=true) shoots its points around the current answer
      const points = q.answer.points.length ? q.answer.points : a.refresh ? (q.answer.refreshPoints ?? []) : [];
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
      return text({ started: job, points, aboutMin: Math.ceil(pointsDurationS(rig, points) / 60), next: 'acquisition_quality action=status until done, then stack with the settings it gives (not the model\'s)' });
    },
  );
}
