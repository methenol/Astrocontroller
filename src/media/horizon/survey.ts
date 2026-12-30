/**
 * The obstruction survey: the scope looks all round itself with the wide camera and the site's
 * horizon mask is built from what it saw, in true azimuth and altitude, for the planner.
 *
 * Where each still looks comes from the telescope's own plate solving, not from a level or a
 * compass: a few GoTos to sky positions ("anchors") end with the scope exactly on a known azimuth
 * and altitude; re-referencing the motors there (no park: each reset drives back to where it
 * started) gives the motor angles of that direction, and a fit of the mount to the anchors turns
 * any motor pose into a true direction (geometry.ts) — on the alt-az head and on the EQ wedge alike.
 * The anchors' stills are also the sky reference: plate-solved, so certainly sky.
 *
 * Then a sweep: two rings of stills (≈10° and ≈32° altitude, each frame ±13°) all round the
 * mechanical travel, and a ring higher up wherever an obstruction ran off the top. Every still is
 * reduced to its cell statistics at once (mask.ts) and kept on disk (captures/horizon/<id>/, so the
 * survey can be solved again later); the solve (solve.ts, shared with the Seestar) judges each cell
 * against the sky at its altitude, builds the panorama, finds the skyline, and the mask is saved for
 * this site. Night only (plate solving needs stars); ~15–20 min.
 *
 * Every still of the sweep is also checked against the bright stars in it (stars.ts) and placed by
 * them when it shows enough. On the Dwarf mini this carries the survey: its rotation has no sensor,
 * only a count of the turns made (rotation-odometer.ts), and a turn can be counted and not made
 * (2026-12-28: 6°). A one-click GoTo sets the count at the anchor; when a later still's stars say the
 * base is elsewhere, the count is put right and the starless stills since the last good one are
 * taken again, because nothing says on which side of the slip they were. The survey ends with a
 * still of the anchor's sky, so the last ones are checked too.
 */
import { config } from '../../config.js';
import { errMsg, logger } from '../../log.js';
import type { Dwarf, HorizonSurvey } from '../../drivers/dwarf/device.js';
import { MINI_PITCH_RANGE, PITCH_RANGE, ROTATION_RANGE } from '../../drivers/dwarf/controller/motors.js';
import { dwarfModel } from '../../drivers/dwarf/controller/model.js';
import { daylightRefusal } from '../../drivers/dwarf/controller/astro.js';
import * as sky from '../../astro/sky.js';
import { compass, describeMask, newMaskId, saveMask, unknownSectors, type HorizonMask } from '../../astro/horizon.js';
import { isLinkFailure } from '../../drivers/dwarf/link.js';
import { wideStillGain } from '../focus/gain-floor.js';
import { loadImage, type FloatImage } from '../images.js';
import type { StreamHub } from '../streams.js';
import { cameraGeom, fitMount, fromAltAz, poseBasis, poseFor, type Anchor, type CameraGeom, type MountModel } from './geometry.js';
import { frameStats, skyLevelOf, skyTexture, thumbOf, type CellStats, type Thumb } from './mask.js';
import { FrameKeeper, keepSolved, skyNotes, solveShots, type SurveyShot } from './solve.js';
import { starFix, type StarFix } from './stars.js';

const log = logger('horizon');

/** Night settings for the stills (sky_check's, the gain per model: wideStillGain): silhouettes black, sky glow well above them. */
const EXPOSURE_S = 2.5;
/**
 * The anchor's sky level (darkest channel, 0..1): outside this band the exposure is rescaled once,
 * toward the target on that side. Up to ~155/255 obstructions, lit ones too, and stars still read
 * well (the mini at gain 240 under the Moon, 2026-12-29); a shorter exposure only loses stars.
 */
const SKY_LOW = 12 / 255;
const SKY_LOW_TARGET = 40 / 255;
const SKY_HIGH = 170 / 255;
const SKY_HIGH_TARGET = 90 / 255;
const EXPOSURE_RANGE = [0.3, 15] as const;
/** Anchors: sky positions this high, tried in this order of azimuth; two at least, a third when the fit is loose. */
const ANCHOR_ALT = 65;
const ANCHOR_AZ = [45, 135, 225, 315, 0, 90, 180, 270];
const MIN_ANCHORS = 2;
const MAX_ANCHORS = 3;
/** Fit residual (RMS, degrees): at or below GOOD no third anchor is needed; above MAX the survey stops. */
const GOOD_FIT_DEG = 1.5;
const MAX_FIT_DEG = 3;
/** Calibrations the survey may run when a GoTo needs one (the motor resets can lose it). */
const MAX_CALIBRATIONS = 3;
/** Sweep rings (frame centre altitude): the wide frame spans ±13°, so these cover −3…45°. Then higher where capped. */
const RINGS = [10, 32];
const HIGH_RINGS = [54, 76];
/** Alt-az: rotation stops (inside the 0–315° travel; the 45° frame covers the rest of the circle). */
const ALTAZ_ROTATIONS = [2, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 313];
/** EQ (and the high rings): frame centres this far apart in azimuth. */
const AZ_STEP = 25;
const MOVE_SPEED_DEG_S = 15;
/** The profile is raised this much above the measured skyline. */
const MARGIN_DEG = 1;
/** The whole survey ends within this (under the agent's 30 min call limit); a sweep cut short keeps what it saw. */
const DEADLINE_MS = 27 * 60_000;
/** Of the time left, keep this for building and saving after the last still. */
const BUILD_RESERVE_MS = 60_000;
const STOPPED = 'the obstruction survey was stopped by request; the scope was left where it stopped';
const HFOV_FALLBACK = 45.06;
/** The mini reports 42.65°, but its stills are 45.1° across (2026-12-29: 12 stills of three nights fitted to the stars, all within 0.3°). */
const MINI_WIDE_HFOV_DEG = 45.1;
/** The mini's sweep stays within half a turn of the meridian either way (its count from the anchor; the cable wraps). */
const MINI_SWEEP_ROTATION = [-180, 180] as const;
/** The stars put a still this far on the sky from where the count says: the base slipped, or a turn was not made. */
const SLIP_DEG = 1.5;
/** Moves in a row that fail before the survey gives up (one alone only costs its still). */
const MAX_MISSED = 3;
/** A sweep takes stills again after a slip this many times at most. */
const MAX_RETAKES = 2;

export interface SurveyDeps {
  dwarf: Dwarf;
  hub: StreamHub;
}

export interface SurveyOptions {
  /** plate-solve calibrate first, at the current pointing (otherwise only when a GoTo needs it) */
  calibrate?: boolean;
  exposureS?: number;
  gain?: number;
  marginDeg?: number;
}

export interface SurveyResult {
  mask: HorizonMask;
  summary: string;
  notes: string[];
  panoramaJpeg: Buffer;
}

interface Shot {
  stats: CellStats;
  file: string | null;
  thumb: Thumb;
  cam: CameraGeom;
  rotationDeg: number;
  pitchDeg: number;
  /** the mount as fitted when it was taken, where the count's zero moves with every anchor (the mini) */
  model?: MountModel;
  /** what its stars say of its pointing */
  fix?: StarFix | null;
}

let stopRequested = false;

export const surveyRunning = (dwarf: Dwarf) => !!dwarf.state.horizonSurvey?.running;

/** Stop a running survey: the GoTo or calibration it waits on ends at once, the rest at the next step. */
export async function stopSurvey(dwarf: Dwarf): Promise<boolean> {
  if (!surveyRunning(dwarf)) return false;
  stopRequested = true;
  await dwarf.stopGoto().catch((e) => log.warn(`stopping the survey's GoTo: ${errMsg(e)}`));
  await dwarf.stopMotion().catch((e) => log.warn(`stopping the survey's motion: ${errMsg(e)}`));
  return true;
}

/** The wide camera's geometry for a frame of this size: its field from the telescope, the pointing at the tele boresight. */
function wideCamera(dwarf: Dwarf, img: FloatImage): CameraGeom {
  const st = dwarf.state;
  const hfov = dwarfModel(st.device) === 'mini' ? MINI_WIDE_HFOV_DEG : st.fov?.wide?.h && st.fov.wide.h > 10 ? st.fov.wide.h : HFOV_FALLBACK;
  // the tele's field inside the wide frame (1920×1080 units): the mount's pointing, ~0.5° off centre
  const t = st.teleInWide;
  const bore = t && t.width > 0 && t.height > 0 ? { x: (t.x + t.width / 2) / 1920, y: (t.y + t.height / 2) / 1080 } : { x: 0.5, y: 0.5 };
  return cameraGeom(img.width, img.height, hfov, bore);
}

/** The head the scope stands on; the mini is always on its wedge (its rotation count is an hour angle). */
const surveyMode = (dwarf: Dwarf): 'eq' | 'altaz' => (dwarf.state.bodyMode === 'eq' || dwarfModel(dwarf.state.device) === 'mini' ? 'eq' : 'altaz');

/** The axis the mount turns about: the zenith on the alt-az head; on the wedge the polar axis the calibration measured. */
function mountPole(dwarf: Dwarf, lat: number, notes: string[]): { az: number; alt: number } {
  const r = dwarf.state.calibration.result;
  if (surveyMode(dwarf) === 'eq') {
    if (r && Math.abs(r.altitude - lat) < 15) return { az: r.azimuth, alt: r.altitude };
    const note = r ? `the calibration's polar axis (az ${r.azimuth.toFixed(1)}°, alt ${r.altitude.toFixed(1)}°) is far from the pole, so the true pole was used` : 'no polar axis from the calibration, so the true pole was used';
    if (!notes.includes(note)) notes.push(note);
    return { az: lat >= 0 ? 0 : 180, alt: Math.abs(lat) };
  }
  return r && r.altitude > 80 ? { az: r.azimuth, alt: r.altitude } : { az: 0, alt: 90 };
}

/** Sweep poses for a ring: alt-az by rotation stops, EQ (and partial rings) through the fitted mount. */
export function ringPoses(model: MountModel, mode: 'eq' | 'altaz', alt: number, azimuths?: number[], mini = false): Array<{ rotationDeg: number; pitchDeg: number }> {
  const ranges = mini ? { rotation: MINI_SWEEP_ROTATION, pitch: MINI_PITCH_RANGE } : { rotation: ROTATION_RANGE, pitch: PITCH_RANGE };
  const out: Array<{ rotationDeg: number; pitchDeg: number }> = [];
  if (mode === 'altaz' && !azimuths) {
    const pitch = alt + 90 - model.pitchOffset;
    if (pitch >= PITCH_RANGE[0] && pitch <= PITCH_RANGE[1]) for (const r of ALTAZ_ROTATIONS) out.push({ rotationDeg: r, pitchDeg: Math.round(pitch * 10) / 10 });
    return out;
  }
  const azs = azimuths ?? Array.from({ length: Math.ceil(360 / AZ_STEP) }, (_, i) => i * AZ_STEP);
  for (const az of azs) {
    const p = poseFor(model, fromAltAz(az, alt), ranges);
    if (p) out.push(p);
  }
  return out.sort((a, b) => a.rotationDeg - b.rotationDeg);
}

/** How far the view moves per degree of rotation: 1 on the mount's equator, 0 at its pole. */
const rotationReach = (model: MountModel, pitchDeg: number) => Math.abs(Math.sin(((pitchDeg + model.pitchOffset) * Math.PI) / 180));

/** How far on the sky the stars put a still from where the motor angles do. */
const skyShift = (model: MountModel, s: Pick<Shot, 'pitchDeg' | 'fix'>) => (s.fix ? Math.hypot(s.fix.rotationDeg * rotationReach(model, s.pitchDeg), s.fix.pitchDeg) : 0);

/** Frame centres covering the capped bins: each centre takes the capped bins within AZ_STEP/2 of it. */
export function cappedAzimuths(capped: number[]): number[] {
  const out: number[] = [];
  const near = (k: number) => out.some((c) => Math.abs(((k + 0.5 - c + 540) % 360) - 180) <= AZ_STEP / 2);
  for (const k of [...capped].sort((a, b) => a - b)) if (!near(k)) out.push((k + 0.5 + AZ_STEP / 2) % 360);
  return out;
}

/** The survey's refusals, checked before anything is sent (a caller starting it in the background answers with them). Returns the site. */
export function assertSurveyAllowed(dwarf: Dwarf) {
  if (surveyRunning(dwarf)) throw new Error('an obstruction survey is already running');
  dwarf.assertNoOperation('the obstruction survey');
  dwarf.assertCameraFree('wide', 'the obstruction survey');
  const loc = dwarf.requireLocation();
  const refusal = daylightRefusal('the obstruction survey (its pointing comes from plate solving)', loc, new Date(), config.observer.timezone);
  if (refusal) throw new Error(refusal);
  return loc;
}

/**
 * Run the survey. One exclusive operation; refused under the ND filter, during another operation,
 * while a stack owns the wide camera, and in daylight. The camera's gain and exposure are put back.
 */
export async function surveyObstructions({ dwarf, hub }: SurveyDeps, o: SurveyOptions = {}): Promise<SurveyResult> {
  const loc = assertSurveyAllowed(dwarf);

  const startedAt = Date.now();
  const deadline = startedAt + DEADLINE_MS;
  const mode = surveyMode(dwarf);
  /** its rotation is counted, not measured */
  const mini = dwarfModel(dwarf.state.device) === 'mini';
  const margin = o.marginDeg ?? MARGIN_DEG;
  const gain = o.gain ?? wideStillGain(dwarfModel(dwarf.state.device));
  let exposure = o.exposureS ?? EXPOSURE_S;
  const notes: string[] = [];
  let phase = 'starting';
  const progress = (patch: Partial<HorizonSurvey> = {}) => dwarf.publishState({ horizonSurvey: { running: true, phase, startedAt, ...patch } });
  const checkStop = () => {
    if (stopRequested) throw new Error(STOPPED);
  };
  stopRequested = false;
  progress({ message: 'starting' });
  const id = newMaskId();
  const keeper = new FrameKeeper(id);

  try {
    const result = await dwarf.exclusive('mapping site obstructions', async () => {
      // camera: night settings for the run, the previous ones back afterwards (as sky_check)
      const settings = await dwarf.cameraSettings('wide');
      const prevGain = (settings.settings.gain as { current?: unknown } | undefined)?.current;
      const restoreErrors: string[] = [];
      await dwarf.setSetting('wide', 'gain', gain);
      try {
        const shoot = async () => {
          checkStop();
          const { img } = await loadImage('wide', hub, { exposureS: exposure });
          return img;
        };
        const shots: Shot[] = [];
        let texture: number | undefined;
        /** Keeps a still; with the mount fitted, its stars are asked where it really looks. */
        const keep = async (img: FloatImage, level: number, pos: { rotationDeg: number; pitchDeg: number }, at?: { model: MountModel; when: Date }): Promise<Shot> => {
          const stats = frameStats(img);
          // the sky's own texture, from the first anchor (certainly sky)
          if (texture === undefined) texture = skyTexture(stats, level);
          const cam = wideCamera(dwarf, img);
          const fix = at && starFix(stats, cam, at.model, pos, loc, at.when);
          const shot: Shot = { stats, file: await keeper.keep(img), thumb: thumbOf(img), cam, ...pos, fix, ...(mini && at ? { model: at.model } : {}) };
          shots.push(shot);
          return shot;
        };

        // ---- anchors
        let calibrations = 0;
        const calibrate = async (why: string) => {
          if (calibrations >= MAX_CALIBRATIONS) throw new Error(`a GoTo needs a calibration and the survey has already run ${MAX_CALIBRATIONS} (${why})`);
          calibrations++;
          phase = 'calibrating';
          progress({ message: `plate-solve calibration (${why})` });
          await dwarf.calibrate();
        };
        // the mini's one-click GoTo calibrates by itself; the firmware's calibration alone may swing the base about, searching
        if (o.calibrate && !mini) await calibrate('asked for');
        /** the mini: the anchor's own still shows its stars where the count puts them, so one anchor is enough */
        let starsAgree = false;
        const gotoAnchor = (t: { raHours: number; decDeg: number }, label: string) =>
          // the mini's failed GoTo leaves its pitch without a reference: the recovery gives it one and turns the scope back
          mini ? dwarf.withPointingRecovery(`GoTo ${label}`, () => dwarf.gotoRaDec(t.raHours, t.decDeg, label, true)) : dwarf.gotoRaDec(t.raHours, t.decDeg, label, oneClick);
        const anchors: Anchor[] = [];
        let skyLevel: number | null = null;
        let fit: ReturnType<typeof fitMount> | null = null;
        // (the mini's is measured by its anchor's GoTo)
        let pole = mini ? { az: 0, alt: 90 } : mountPole(dwarf, loc.lat, notes);
        // EQ: one-click GoTos, which plate-solve and refine at the anchor. A plain GoTo on the wedge can end
        // far off (2026-10-21: SE and SW at 65° read rotation 131.3° and 300.5°, one-click 141.6° and 176.9°,
        // the 35° their hour angles differ by).
        const oneClick = mode === 'eq';
        for (const az of ANCHOR_AZ) {
          if (starsAgree || anchors.length >= MAX_ANCHORS || (!mini && anchors.length >= MIN_ANCHORS && fit && fit.residualDeg <= GOOD_FIT_DEG)) break;
          checkStop();
          if (Date.now() > deadline - 15 * 60_000) {
            notes.push('the anchors took too long to try more of them');
            break;
          }
          phase = 'anchor';
          progress({ index: anchors.length + 1, total: mini ? 1 : MIN_ANCHORS, message: `GoTo the ${compass(az)} sky at ${ANCHOR_ALT}° to fix the pointing` });
          const label = `survey anchor ${compass(az)}`;
          let target = sky.raDecFromAltAz(loc, az, ANCHOR_ALT);
          try {
            try {
              await gotoAnchor(target, label);
            } catch (e) {
              if (stopRequested || isLinkFailure(e)) throw e;
              if (mini) {
                // its first plate solve often fails and works a moment later (2026-12-29: three failed, the next try of each worked)
                log.info(`survey anchor ${compass(az)}: trying again after: ${errMsg(e)}`);
              } else {
                // no calibration yet, or lost with the last anchor's motor resets: calibrate where the scope looks (the last anchor's sky)
                await calibrate(`the GoTo said: ${errMsg(e)}`);
                pole = mountPole(dwarf, loc.lat, notes);
              }
              phase = 'anchor';
              target = sky.raDecFromAltAz(loc, az, ANCHOR_ALT);
              await gotoAnchor(target, label);
            }
          } catch (e) {
            if (stopRequested) throw new Error(STOPPED);
            if (isLinkFailure(e)) throw e;
            notes.push(`anchor ${compass(az)} failed: ${errMsg(e)}`);
            log.warn(`survey anchor ${compass(az)} failed: ${errMsg(e)}`);
            continue;
          }
          checkStop();
          // the scope tracks the target until the reset stops it (or, EQ, the read): that instant is where it points
          let stopAt = new Date();
          let pos;
          if (mode === 'eq') {
            // On the wedge the motors keep their reference through the GoTo and its tracking (2026-10-21:
            // read at once after it, the pose agreeing with the Moon's to ~1°), while a reset does not
            // reliably drive back to where it started (the same sky read rotation 256.9° then 1.6°) and
            // moves the reference from under the telescope's own EQ alignment. So: read, no reset.
            pos = await dwarf.readMotorPositions();
          } else try {
            progress({ message: `re-referencing the motors at the ${compass(az)} anchor` });
            pos = await dwarf.rereferenceMotors();
          } catch (e) {
            if (stopRequested || !/stopped at its reference switch/.test(errMsg(e))) throw e;
            // the pose is lost: GoTo the anchor again and re-reference once more
            notes.push(`anchor ${compass(az)}: ${errMsg(e)}; went to it again`);
            log.warn(`survey anchor ${compass(az)}: ${errMsg(e)}; going to it again`);
            try {
              target = sky.raDecFromAltAz(loc, az, ANCHOR_ALT);
              await dwarf.gotoRaDec(target.raHours, target.decDeg, label, false);
              checkStop();
              stopAt = new Date();
              pos = await dwarf.rereferenceMotors();
            } catch (e2) {
              if (stopRequested) throw new Error(STOPPED);
              notes.push(`anchor ${compass(az)} failed again: ${errMsg(e2)}`);
              log.warn(`survey anchor ${compass(az)} failed again: ${errMsg(e2)}`);
              continue;
            }
          }
          if (pos.rotationDeg === undefined || pos.pitchDeg === undefined) {
            notes.push(`anchor ${compass(az)}: no motor position after the reset`);
            continue;
          }
          const where = sky.altAz(loc, target.raHours, target.decDeg, stopAt);
          anchors.push({ rotationDeg: pos.rotationDeg, pitchDeg: pos.pitchDeg, az: where.azimuth, alt: where.altitude });
          log.info(`survey anchor ${compass(az)}: rotation ${pos.rotationDeg}°, pitch ${pos.pitchDeg}° = az ${where.azimuth.toFixed(2)}°, alt ${where.altitude.toFixed(2)}°`);
          // the sky reference, from the first anchor; one exposure correction when it is far off
          let img = await shoot();
          if (skyLevel === null) {
            let level = skyLevelOf(img);
            if (level < SKY_LOW || level > SKY_HIGH) {
              const before = exposure;
              exposure = Math.round(Math.max(EXPOSURE_RANGE[0], Math.min(EXPOSURE_RANGE[1], (exposure * (level < SKY_LOW ? SKY_LOW_TARGET : SKY_HIGH_TARGET)) / Math.max(level, 1 / 255))) * 10) / 10;
              if (exposure !== before) {
                notes.push(`the sky read ${Math.round(level * 255)}/255 at ${before}s, so the stills were taken at ${exposure}s`);
                img = await shoot();
                level = skyLevelOf(img);
              }
            }
            skyLevel = level;
          }
          if (!mini) {
            await keep(img, skyLevel, pos as { rotationDeg: number; pitchDeg: number });
            fit = fitMount(pole, anchors);
            continue;
          }
          // each GoTo sets the mini's count afresh, so its mount is fitted to the latest anchor alone, on the
          // polar axis that GoTo's calibration has just measured
          pole = mountPole(dwarf, loc.lat, notes);
          fit = fitMount(pole, anchors.slice(-1));
          const seen = await keep(img, skyLevel, pos as { rotationDeg: number; pitchDeg: number }, { model: fit.model, when: new Date() });
          starsAgree = !!seen.fix && skyShift(fit.model, seen) <= SLIP_DEG;
          log.info(`survey anchor ${compass(az)}: ${seen.fix ? `${seen.fix.matched} of ${seen.fix.expected} bright stars found, ${skyShift(fit.model, seen).toFixed(2)}° from where they should be` : 'its still shows too few stars to check the pointing'}`);
          if (seen.fix && !starsAgree) notes.push(`anchor ${compass(az)}: the stars in its still are ${skyShift(fit.model, seen).toFixed(1)}° from where the GoTo should have ended`);
        }
        if (!anchors.length || !fit || skyLevel === null) {
          throw new Error(`no anchor worked, so the survey has no true pointing and nothing was swept. ${notes.join('; ')}. Point the scope at clear sky (sky_check), calibrate, and run it again.`);
        }
        if (fit.residualDeg > MAX_FIT_DEG) {
          throw new Error(
            `the anchors disagree by ${fit.residualDeg.toFixed(1)}° (the mount is not level, or a motor reset did not return to where it started), so a mask would be misplaced; nothing was swept. Anchors: ${anchors.map((a) => `rot ${a.rotationDeg} pitch ${a.pitchDeg} → az ${a.az.toFixed(1)} alt ${a.alt.toFixed(1)}`).join('; ')}`,
          );
        }
        if (mini && !starsAgree) notes.push('no anchor still showed enough stars to check the pointing against them: it rests on the GoTo\'s own plate solve');
        if (!mini && anchors.length === 1) notes.push('only one anchor worked: the pointing is fitted but not cross-checked');
        const model = fit.model;
        log.info(`survey mount fit: λ0 ${model.lambda0.toFixed(2)}°, sense ${model.sense}, pitch offset ${model.pitchOffset.toFixed(2)}°, residual ${fit.residualDeg.toFixed(2)}° over ${anchors.length} anchor(s)`);

        // ---- sweep
        type Pose = { rotationDeg: number; pitchDeg: number };
        const home: Pose = mini ? anchors[anchors.length - 1] : anchors[0];
        /** the mini: starless stills since the stars last confirmed its count, and poses to take again after a slip */
        let unchecked: Shot[] = [];
        let retake: Pose[] = [];
        /** The stars of a still against the mini's count: puts the count right after a slip. */
        const checkCount = (shot: Shot) => {
          if (!shot.fix) {
            unchecked.push(shot);
            return;
          }
          const slip = shot.fix.rotationDeg * rotationReach(model, shot.pitchDeg);
          // near the pole a turn hardly moves the view, so such a still says nothing about the count
          if (Math.abs(slip) <= SLIP_DEG) {
            if (rotationReach(model, shot.pitchDeg) > 0.5) unchecked = [];
            return;
          }
          const was = shot.rotationDeg;
          shot.rotationDeg = was + shot.fix.rotationDeg;
          shot.fix = { ...shot.fix, rotationDeg: 0 };
          dwarf.correctRotation(shot.rotationDeg, `the survey's stars show the base ${(shot.rotationDeg - was).toFixed(1)}° from its count (${shot.fix.matched} stars)`);
          notes.push(`the base was ${(shot.rotationDeg - was).toFixed(1)}° from its count (a turn it did not make): the stars showed it, the count was put right${unchecked.length ? ` and ${unchecked.length} starless stills before it are taken again` : ''}`);
          retake.push({ rotationDeg: was, pitchDeg: shot.pitchDeg }, ...unchecked.map((u) => ({ rotationDeg: u.rotationDeg, pitchDeg: u.pitchDeg })));
          for (const u of unchecked) shots.splice(shots.indexOf(u), 1);
          unchecked = [];
        };
        let missed = 0;
        /** Move there, twice if need be; false when it cannot be reached (its still is skipped). */
        const reach = async (pose: Pose): Promise<boolean> => {
          for (let attempt = 1; ; attempt++) {
            try {
              await dwarf.moveTo(pose, MOVE_SPEED_DEG_S);
              missed = 0;
              return true;
            } catch (e) {
              checkStop();
              if (isLinkFailure(e)) throw e;
              log.warn(`survey: move to rotation ${pose.rotationDeg}°, pitch ${pose.pitchDeg}° failed: ${errMsg(e)}`);
              if (attempt < 2) continue;
              if (++missed >= MAX_MISSED) throw e;
              notes.push(`a still was skipped: ${errMsg(e)}`);
              return false;
            }
          }
        };
        const sweep = async (poses: Pose[], what: string) => {
          for (let i = 0; i < poses.length; i++) {
            checkStop();
            if (Date.now() > deadline - BUILD_RESERVE_MS) {
              notes.push(`time limit: ${what} stopped after ${i} of ${poses.length} stills`);
              return false;
            }
            phase = 'sweep';
            progress({ index: i + 1, total: poses.length, message: `${what}: still ${i + 1} of ${poses.length}` });
            if (!(await reach(poses[i]))) continue;
            const pos = await dwarf.readMotorPositions();
            const at = pos.rotationDeg !== undefined && pos.pitchDeg !== undefined ? { rotationDeg: pos.rotationDeg, pitchDeg: pos.pitchDeg } : poses[i];
            const when = new Date();
            const shot = await keep(await shoot(), skyLevel!, at, { model, when });
            if (mini) checkCount(shot);
          }
          return true;
        };
        /** The mini: a still of the anchor's sky checks the last ones; what a slip spoiled is taken again. */
        const settleCount = async () => {
          for (let round = 0; round <= MAX_RETAKES && (unchecked.length || retake.length); round++) {
            const again = retake;
            retake = [];
            if (!(await sweep([...again, home], again.length ? 'taking stills again' : 'checking the pointing'))) break;
          }
          if (unchecked.length || retake.length) notes.push(`${unchecked.length + retake.length} stills could not be checked against the stars: if the base slipped during them, they are misplaced or missing`);
        };
        // one pass per ring, alternating direction so the rotation does not unwind between rings
        let finished = true;
        for (const [k, alt] of RINGS.entries()) {
          const poses = ringPoses(model, mode, alt, undefined, mini);
          if (k % 2) poses.reverse();
          if (!(finished = await sweep(poses, `ring at ${alt}°`))) break;
        }
        const surveyShots = (): SurveyShot[] => shots.map((s) => ({ stats: s.stats, thumb: s.thumb, cam: s.cam, basis: poseBasis(s.model ?? model, s.rotationDeg + (s.fix?.rotationDeg ?? 0), s.pitchDeg + (s.fix?.pitchDeg ?? 0)) }));
        const build = () => solveShots(surveyShots(), { skyLevel: skyLevel!, skyTexture: texture, marginDeg: margin });
        let built = build();
        // higher where an obstruction ran off the top of what was photographed
        for (const alt of HIGH_RINGS) {
          if (!finished || !built.prof.capped.length) break;
          const poses = ringPoses(model, mode, alt, cappedAzimuths(built.prof.capped), mini);
          if (!poses.length) break;
          phase = 'build';
          progress({ message: `obstructions reach the top of the frames in ${built.prof.capped.length} directions: looking higher` });
          finished = await sweep(poses, `higher ring at ${alt}°`);
          built = build();
        }

        if (mini && (unchecked.length || retake.length)) {
          await settleCount();
          built = build();
        }

        // ---- the mask
        const placed = shots.filter((s) => s.fix);
        if (placed.length) notes.push(`${placed.length} of ${shots.length} stills were placed by the stars in them`);
        // the mini's one anchor cannot disagree with itself: how far the stars were from the count says how good the pointing was
        const residualDeg = mini && placed.length ? Math.sqrt(placed.reduce((a, s) => a + skyShift(s.model ?? model, s) ** 2, 0) / placed.length) : fit.residualDeg;
        phase = 'build';
        progress({ message: 'building the horizon mask' });
        notes.push(...skyNotes(built.sky, skyLevel));
        const { panorama: rel, panoramaJpeg } = await keepSolved(
          keeper,
          { id, driver: 'dwarf', site: { lat: loc.lat, lon: loc.lon }, createdAt: new Date().toISOString(), mode, skyLevel, skyTexture: texture, marginDeg: margin, pointingResidualDeg: Math.round(residualDeg * 100) / 100, notes },
          surveyShots(),
          shots.map((s) => s.file),
          built,
        );
        if (built.prof.capped.length) notes.push(`${built.prof.capped.length} directions are blocked to at least the top of what was photographed (marked "capped"): taller than the mask says there`);
        const mask: HorizonMask = {
          id,
          site: { lat: loc.lat, lon: loc.lon },
          createdAt: new Date().toISOString(),
          source: 'survey',
          profile: built.prof.profile,
          capped: built.prof.capped,
          survey: { mode, frames: shots.length, pointingResidualDeg: Math.round(residualDeg * 100) / 100, marginDeg: margin, panorama: rel, notes },
        };
        const unknown = unknownSectors(mask);
        if (unknown.length) notes.push(`not observed (no limit applied there): ${unknown.join(', ')}`);
        saveMask(mask);

        // back up to the first anchor's sky
        phase = 'returning';
        progress({ message: 'returning to the first anchor' });
        await dwarf.moveTo({ rotationDeg: home.rotationDeg, pitchDeg: home.pitchDeg }, MOVE_SPEED_DEG_S).catch((e) => notes.push(`could not return to the first anchor: ${errMsg(e)}`));
        if (mode === 'altaz') notes.push('the motor resets may have cleared the plate-solve calibration: use a one-click GoTo (or calibrate) for the next target');
        return { mask, summary: describeMask(mask), notes, panoramaJpeg };
      } finally {
        if (typeof prevGain === 'number') await dwarf.setSetting('wide', 'gain', prevGain).catch((e) => restoreErrors.push(`gain: ${errMsg(e)}`));
        if (restoreErrors.length) notes.push(`the wide gain was NOT restored (${restoreErrors.join('; ')}): set it back to ${String(prevGain)}`);
      }
    });
    dwarf.publishState({ horizonSurvey: { running: false, phase: 'done', startedAt, finishedAt: Date.now(), message: result.summary, maskId: result.mask.id } });
    return result;
  } catch (err) {
    const msg = errMsg(err);
    dwarf.publishState({ horizonSurvey: { running: false, phase, startedAt, finishedAt: Date.now(), error: msg } });
    throw err;
  } finally {
    stopRequested = false;
  }
}
