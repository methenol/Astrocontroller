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
import path from 'node:path';
import { z } from 'zod';
import { config } from '../../config.js';
import * as sky from '../../astro/sky.js';
import * as weather from '../../astro/weather.js';
import { targetKey } from '../../astro/rest.js';
import { adviseFor, targetInfo, zenithSky } from '../../astro/acquisition/index.js';
import { analyzeCohort, MAX_REFERENCE } from '../../astro/acquisition/cohort.js';
import { type QualityResult } from '../../astro/acquisition/index.js';
import { backgroundGap, cancelQualityJob, qualityJob } from '../../astro/acquisition/probe.js';
import { FRAMES_PER_POINT, INITIAL_POINTS_MAX, SINGLE_FRAME_FROM_S, VALID_DAYS, framesFor, pointsDurationS, moonIllum } from '../../astro/acquisition/quality.js';
import { forgetQuality, qualitySamples, recordQuality, type QualitySample } from '../../astro/acquisition/store.js';
import { magForRate } from '../../astro/acquisition/advise.js';
import { efficiencyOf, efficiencyVerdict, DEFAULT_SWAMP, type Channel } from '../../astro/acquisition/sublength.js';
import { loadDevices, resolveRig, userDevicesDir } from '../../astro/acquisition/devices.js';
import { measureSensor, readRaw } from '../../astro/acquisition/measure.js';
import { deviceKey, forget, latestSubLength, recordSensor, recordSubLength, sensorProfile, siteSeeing, siteSky, storeView, subLengthSamples } from '../../astro/acquisition/store.js';
import { collected } from '../../night/progress.js';
import { text, type ToolFn } from './common.js';
import { beginQuality, bytesOf, loadFrames, MAX_DARKS, MAX_LIGHTS, MAX_SUBLENGTH_LIGHTS, measuredCall, measuredOnTarget, measureSubs, qualityInputs, r2, sensorLine, sessionDepth, targetOfSubs, windowFor, type AcquisitionContext } from '../../astro/acquisition/check.js';

export { measuredCall, type AcquisitionContext } from '../../astro/acquisition/check.js';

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
    "Measure THIS telescope and site from its own raw frames, so acquisition_plan stops relying on spec-sheet guesses. Deterministic statistics on one green phase of the Bayer mosaic with star-robust estimators; results are stored and used from then on. sensor: dark frames of ONE gain with the light path closed (≥2 single frames of the same short exposure give the read noise; a second exposure length or the camera's BIAS card separates offset from dark current; masters give levels only). sky: clear-sky light subs of a session (newest `count`): the sky background (ADU/s → e⁻/s → mag/arcsec² where the scope pointed, and the zenith moonless sky it implies; a cohort with the Moon down, the target above 35° in astronomical dark counts toward the site's sky), the conversion gain e⁻/ADU by photon transfer, the clip level, the stars' FWHM and roundness, and the session's sub cadence and dither cost. check: the same on the newest subs of a RUNNING session, plus a verdict against the overexposure and trailing limits: keep, shorten (background over the limit, clipping, trailing), lengthen (read-noise limited with headroom) or refocus; and, once the subs show it, what a second of them adds to the stack against the best this field gave (effectivePct), the field's drift per sub and how far off the polar axis must be at least. depth: a finished session in the library: its subs stacked at three scales against what their own noise should leave (excess 1 = every sub counts in full), how much of the excess is a fixed sensor pattern, and the dither that would average it away. show: what is stored. forget: drop a measurement (device id [+ gain], or sky / seeing).",
    {
      action: z.enum(['sensor', 'sky', 'check', 'depth', 'show', 'forget']),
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

      if (a.action === 'depth') return text(await sessionDepth(ctx, { files: a.files, session: a.session }));
      const { report } = await measureSubs(ctx, a.action, { files: a.files, session: a.session, count: a.count });
      return text(report);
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
      const onTarget = await measuredOnTarget(ctx, facts, await targetOfSubs(ctx, frames), filter.name);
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

      const { info, filterMode, win, site, conditions, solve } = await qualityInputs(ctx, facts, name);
      const summary = (q: QualityResult) => ({
        target: info.displayName ?? info.name,
        window: `${hm(win.from)}–${hm(win.to)} (${win.why})`,
        filterMode: filterMode ?? 'auto (not in the program)',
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
          meter: c.stars?.meter,
          signal: c.signal ?? undefined,
          roundness: c.stars?.roundness,
          skyMag: r2(magForRate(rig, eSky, c.filter.skyFraction)),
          modelSkyMag: c.model?.sqm ?? null,
          modelMoonlessMag: null,
          cond: { altDeg: c.pos ? r2(c.pos.altitude) : 45, azDeg: c.pos ? r2(c.pos.azimuth) : 180, moonAltDeg: c.moon ? r2(c.moon.altDeg) : null, moonSepDeg: c.moon ? r2(c.moon.sepDeg) : null, moonIllum: c.moon ? moonIllum(c.moon) : null, sunAltDeg: c.sunAltDeg, mount: rig.mount, transparencyIdx: h?.transparencyIdx, observability: h?.observability, windKmh: h?.windKmh },
          notes: c.notes.slice(0, 6),
        };
        if (!c.pos) throw new Error('the subs carry no pointing (RA/DEC): the engine cannot rescale them to the block');
        recordQuality(s);
        return text({ submitted: { filter: s.filter, gain: s.gain, subS: s.subS, skyMag: s.skyMag, swamp: s.swamp, stars: s.stars, fwhmArcsec: s.fwhmArcsec, targetSignalEPerS: s.signal, valid: s.valid }, ...summary(solve()) });
      }

      // measure
      const q = solve();
      if (ctx.probe && q.answer.status === 'established' && !a.refresh) return text({ note: 'established: nothing the engine needs — refresh=true re-measures around the answer (the sky or the altitude changed, a doubt)', ...summary(q) });
      const { job, points } = await beginQuality(ctx, name, { refresh: a.refresh, force: a.force });
      return text({ started: job, points, aboutMin: Math.ceil(pointsDurationS(rig, points) / 60), next: 'acquisition_quality action=status until done, then stack with the settings it gives (not the model\'s)' });
    },
  );
}
