/**
 * Astronomy: plate-solve calibration, GoTo (on a calibration, or one-click), pointing recovery
 * after a failed routine, Sun/Moon tracking, polar alignment, astro service recovery, and the
 * daytime tracker and sentry mode.
 */
import * as sky from '../../../astro/sky.js';
import { config } from '../../../config.js';
import { errMsg, logger } from '../../../log.js';
import * as http from '../http.js';
import { isLinkFailure } from '../link.js';
import { Cmd, SOLAR_SYSTEM_INDEX, errorText } from '../protocol.js';
import type { CameraName } from '../stacking.js';
import type { CameraControl } from './camera.js';
import { isTracking, request, sendConfirmed, sendStop, trackingSince, type Core } from './core.js';
import { AstroServiceHungError, GotoNotSolvedError, MiniFirstSolveFailedError, RefusedError, STOPPED_BY_REQUEST, type RoutineCtx, type Routines } from './follow.js';
import { TurnStoppedError, type Motors } from './motors.js';
import type { SystemControl } from './system.js';
import { dwarfModel } from './model.js';
import { lastSolve, logReaches, parseBaseLog, takenUpAt } from './base-log.js';
import { altitudeOfPose, pitchForDec, rotationForPointing } from './rotation-odometer.js';
import { astroState, camId, opState, sleep } from './util.js';

const log = logger('dwarf');

/** how long a GoTo waits for a stack being stopped to end, and for its "stopped" to become idle */
const STACK_END_MS = 45_000;
const STACK_STOPPED_MS = 12_000;
/** after idle the firmware still leaves the stacking mode (2.1 s on the D3, 2026-12-26 04:51) */
const STACK_SETTLE_MS = 2500;

/**
 * Plate solving needs stars: with the Sun up a calibration, a one-click GoTo or a polar alignment
 * runs its whole routine and fails (-11504 on 2026-10-12, minutes of motion for nothing). The
 * refusal names when the sky is next dark enough; null when the Sun is down.
 */
export function daylightRefusal(what: string, site: sky.Site, when: Date, tz: string): string | null {
  const sunAlt = sky.bodyAlt(site, 'Sun', when);
  if (!(sunAlt > 0)) return null;
  const dusk = sky.fmtTime(sky.nightWindow(site, when).civilDusk, tz);
  return `${what} plate-solves the stars, and the Sun is up (altitude ${sunAlt.toFixed(1)}°): it cannot succeed until after sunset${dusk ? ` (civil dusk ${dusk})` : ''}. Nothing was moved.`;
}

const STOP_MS = 5000;
const RECOVERY_STOP_MS = 3000;
/** the speed of the move back to the pointing before a failed routine */
const RECOVERY_SPEED_DEG_S = 15;
/** Sun/Moon tracking starts with a slew: its reply (or tracking) can take minutes */
const SPECIAL_TRACK_REPLY_MS = 180_000;
const SPECIAL_TRACK_CONFIRM_MS = 30_000;
/** the astro recovery: each step's reply, and the pauses after the stops and after going live */
const RECOVERY_STEP_MS = 5000;
const RECOVERY_PAUSE_MS = 2000;
const ENTER_CAMERA_MS = 8000;
/** the daytime tracker reports a lock within this, or never */
const TRACK_LOCK_MS = 8000;
const TRACK_START_MS = 3000;
/** track_object boxes are in the cameras' 1920×1080 frame */
const TRACK_FRAME_W = 1920;
const TRACK_FRAME_H = 1080;
/** how long a sentry start may go without any sentry state before the telescope is taken not to have the mode */
const SENTRY_ANSWER_MS = 30_000;

/**
 * The scene mode the official app starts sentry from: its shutter button sends CMD_SENTRY_MODE_START
 * only while the shooting mode is ShootingModeType.AUTO_TRACKING (6), and its mode list shows that
 * mode only when the telescope lists it (/shootingMode/getSupportedShootingModes).
 */
export const AUTO_TRACKING_MODE_ID = 6;

/**
 * The app's SentryObjectType values. 0 is UNKNOWN, which the app never sends (its default is BIRD).
 * Before 2026-11-28 this driver sent 0 by default.
 */
export const SENTRY_OBJECT_TYPES: Readonly<Record<number, string>> = Object.freeze({ 1: 'UFO', 2: 'bird', 3: 'person', 4: 'animal', 5: 'vehicle', 6: 'flying object', 7: 'boat' });
export const DEFAULT_SENTRY_OBJECT_TYPE = 2;
/** sentryState values (state.ts SENTRY_STATES) while sentry is on */
const SENTRY_ON_STATES: ReadonlySet<string> = new Set(['init', 'detect', 'track', 'track_finish']);

/**
 * Daytime subject tracking (box/tap tracking and sentry) is not offered on the Dwarf mini: the app's
 * CameraFeatureGate.isNormalTrackSupported returns false for DWARF_MINI, and the mini (fw 1.1.4.19 and
 * 1.1.5.19) lists no Auto Tracking mode. Verified 2026-11-28 on fw 1.1.5.19: TRACK_START_TRACK and
 * SENTRY_MODE_START (every object type, with either packet device id) get no reply and no state at all.
 */
function miniHasNoTracking(what: string, firmware: string | undefined): RefusedError {
  return new RefusedError(
    `${what} is not available on the Dwarf mini (firmware ${firmware ?? '?'}): its firmware has no daytime subject tracker (the official DWARFLAB app does not offer tracking or sentry on the mini either, and the firmware ignores the commands). Nothing was sent. Use the Dwarf 3 for this, or follow the subject by hand with nudge/move_motors.`,
  );
}
/** pitch 90° is the horizon */
const HORIZON_PITCH_DEG = 90;
/** pitch within this of where it was before a stopped GoTo: the firmware had not started to move the scope */
const MINI_UNMOVED_PITCH_DEG = 0.2;
/** and its base within this, by the telescope's log (tracking until the stop included) */
const MINI_UNMOVED_ROTATION_DEG = 1;
/** a one-click GoTo solves where the scope points first: below this altitude it sees the ground or haze */
const MIN_SOLVE_ALT_DEG = 15;
const FACE_SKY_SPEED_DEG_S = 15;
/** the log is read back to this long before a GoTo was sent */
const LOG_MARGIN_MS = 5000;

/** A pose for the replies; the Dwarf mini's rotation is left out when it has no exact count. */
const poseText = (p: { rotationDeg?: number; pitchDeg?: number }): string => `${p.rotationDeg !== undefined ? `rotation ${p.rotationDeg}°, ` : ''}pitch ${p.pitchDeg}°`;

export interface PolarError {
  azimuthErrorDeg: number;
  altitudeErrorDeg: number;
}

export class AstroControl {
  /**
   * A failed polar alignment leaves the motors with a reference the next one cannot use: its first
   * move then aims at the ground or the low horizon. Set when a failure could not be followed by
   * homing (stopped by request, link down, hung service, homing failed); the next polar alignment
   * homes first.
   */
  private polarNeedsHome = false;
  /** Where the mini was turned before the one-click GoTo running now: what a failure returns to. */
  private facing: { rotationDeg: number; pitchDeg: number } | null = null;

  constructor(
    private readonly core: Core,
    private readonly routines: Routines,
    private readonly camera: CameraControl,
    private readonly motors: Motors,
    private readonly system: SystemControl,
  ) {}

  private get state() {
    return this.core.store.state;
  }

  private get timing() {
    return this.routines.astroTiming;
  }

  /**
   * Everything that slews the mount (calibration, GoTo, Sun/Moon tracking): refused with the ND
   * filter fitted, under a running or starting stack (it smears every following sub), and while
   * another caller's operation runs.
   */
  private assertDark(what: string, site: sky.Site, hint = ''): void {
    const refusal = daylightRefusal(what, site, this.timing.now(), config.observer.timezone);
    if (refusal) throw new RefusedError(refusal + hint);
  }

  private assertMayMove(what: string): void {
    const { guards } = this.core;
    guards.assertNoOperation(what);
    guards.assertNoStackForMotion();
  }

  /**
   * Plate-solve calibration. Followed through the telescope's notifications: a calibrationResult
   * is success; the calibration state ending without one is failure; an error reply fails at once.
   */
  async calibrate(): Promise<string> {
    this.assertMayMove('plate-solve calibration');
    const loc = this.core.requireLocation();
    this.assertDark('calibration', loc);
    await this.camera.ensureMode('DSO');
    const t = this.timing;
    let ran = false;
    const solves = () => this.state.calibration.plateSolvingTimes ?? '?';
    const resultSince = (t0: number) => (this.state.calibration.at ?? 0) >= t0;
    const out = await this.routines.follow({
      what: 'calibration',
      cmd: Cmd.ASTRO_START_CALIBRATION,
      params: { lon: loc.lon, lat: loc.lat },
      totalMs: t.calibrationMs,
      stopCmds: [Cmd.ASTRO_STOP_CALIBRATION],
      // a success reply may be only the start's acknowledgement: the notifications decide
      onReply: (_r, c) => {
        if (resultSince(c.t0)) c.finish(null);
      },
      onNotify: (n, c) => {
        if (n.name === 'calibrationResult') c.finish(null);
        else if (n.name === 'calibrationState') {
          const st = astroState(n.data.state);
          if (st === 'running' || st === 'plate_solving') ran = true;
          // the result can trail the state change by a moment
          else if (ran && (st === 'stopped' || st === 'idle')) {
            c.ended(t.calibrationEndGraceMs, () => (resultSince(c.t0) ? null : new Error(`calibration ended without a result after ${solves()} plate solve(s); plate-solving did not succeed at this pointing`)));
          }
        }
      },
      atDeadline: (c) =>
        resultSince(c.t0) ? null : new Error(`calibration did not finish within ${Math.round(t.calibrationMs / 60000)} min (state ${this.state.calibration.state}, ${this.state.calibration.plateSolvingTimes ?? 0} plate solve(s))`),
      done: (s) => {
        const r = this.state.calibration.result;
        return `calibration complete in ${s} s${r ? ` (azimuth ${r.azimuth.toFixed(2)}°, altitude ${r.altitude.toFixed(2)}°)` : ''}; plate solves: ${solves()}`;
      },
    });
    // the Dwarf mini: its result is the polar axis, not the pointing, so it says nothing about the rotation (the count is read back from the telescope's log when it is needed, Motors.miniRecount)
    return out;
  }

  /** The firmware's own tele mosaic on the target it is tracking (EQ mode only). Scales are the protocol's integers; forceStart keeps it from asking. */
  async startMosaic(o: { horizontalScale: number; verticalScale: number; rotation?: number; irIndex?: number }): Promise<void> {
    this.assertMayMove('mosaic');
    await request(this.core, Cmd.ASTRO_START_TELE_MOSAIC, { horizontalScale: o.horizontalScale, verticalScale: o.verticalScale, rotation: o.rotation ?? 0, irIndex: o.irIndex ?? 0, forceStart: true });
  }

  /**
   * Wait for a stack that is being stopped to have ended. The firmware finishes the frame under way
   * (14 s on the D3, 2026-12-26 02:30) and refuses a GoTo with ASTRO_FUNCTION_BUSY until then, which
   * cost an astro service recovery at every move. Bounded: the GoTo is tried anyway afterwards.
   * stop_goto, a power-off or a dropped link ends the wait with its error.
   */
  private async stackEnded(): Promise<void> {
    // "stopped" comes 4.2 s before idle on the D3; one that is old is a scope that never says idle
    const ending = () =>
      [this.state.stacking.tele, this.state.stacking.wide].some((c) => c.state === 'stopping' || (c.state === 'stopped' && Date.now() - (c.stoppedAt ?? 0) < STACK_STOPPED_MS));
    if (!ending()) return;
    log.info(`GoTo: waiting for the stack to end (tele ${this.state.stacking.tele.state}, wide ${this.state.stacking.wide.state})`);
    let failed: Error | null = null;
    const off = this.routines.abortable((e) => (failed ??= e));
    try {
      const t0 = Date.now();
      while (!failed && ending() && Date.now() - t0 < STACK_END_MS) await sleep(100);
      const idleAt = Date.now();
      while (!failed && Date.now() - idleAt < STACK_SETTLE_MS) await sleep(100);
    } finally {
      off();
    }
    if (failed) throw failed;
    this.assertMayMove('GoTo');
  }

  /**
   * Before a one-click GoTo on the mini: its calibration plate-solves where the scope points, and
   * fails facing the ground. When a failed routine lost the rotation count, or the scope points below
   * the sky, the base is counted again from the telescope's log and turned to the target first (to the
   * zenith for the Sun, Moon and planets, or a target still low). Not to the pole: it can be
   * obstructed, and where the GoTo ends must be clear anyway. Returns what it did; when it cannot, the
   * GoTo runs from where the scope is.
   */
  private async faceSky(site: sky.Site, target: { raHours: number; decDeg: number; name: string } | null): Promise<string> {
    if ((await this.motors.model()) !== 'mini') return '';
    let stopped: Error | null = null;
    const off = this.routines.abortable((e) => {
      stopped ??= e;
      void this.motors.stopMotion().catch(() => undefined);
    });
    const checkStop = () => {
      if (stopped) throw stopped;
    };
    try {
      const { pitchDeg } = await this.motors.readPositions();
      const lost = this.motors.rotation.get()?.tracked === false;
      if (pitchDeg === undefined) return '';
      const rotationDeg = await this.motors.miniReadRotation();
      checkStop();
      if (rotationDeg === undefined) return '';
      const alt = altitudeOfPose(site, rotationDeg, pitchDeg);
      if (!lost && alt >= MIN_SOLVE_ALT_DEG) return '';
      const now = this.timing.now();
      const up = target && sky.altAz(site, target.raHours, target.decDeg, now).altitude >= MIN_SOLVE_ALT_DEG;
      const to = up ? { rotationDeg: rotationForPointing(site, target.raHours, target.decDeg, false, now), pitchDeg: pitchForDec(target.decDeg) } : { rotationDeg: 0, pitchDeg: pitchForDec(site.lat) };
      const where = up ? target.name : 'the zenith';
      log.info(`one-click GoTo: the scope is at ${poseText({ rotationDeg: Math.round(rotationDeg * 100) / 100, pitchDeg })} (altitude ${alt.toFixed(0)}°${lost ? ', count lost' : ''}); turning it to ${where} first`);
      await this.motors.moveTo({ rotationDeg: to.rotationDeg }, FACE_SKY_SPEED_DEG_S);
      checkStop();
      await this.motors.moveTo({ pitchDeg: to.pitchDeg }, FACE_SKY_SPEED_DEG_S);
      checkStop();
      this.facing = to;
      return ` Before it, the scope was turned to ${where} for the first plate solve (it was at altitude ${alt.toFixed(0)}°${lost ? "; its rotation was read back from the telescope's log" : ''}).`;
    } catch (e) {
      if (stopped) throw stopped;
      // a motion stop ends the GoTo too: it must not set off after it
      if (e instanceof TurnStoppedError) throw new Error(STOPPED_BY_REQUEST);
      if (isLinkFailure(e)) throw e;
      log.warn(`one-click GoTo: the scope was not turned to the sky first: ${errMsg(e)}`);
      return '';
    } finally {
      off();
    }
  }

  /**
   * The mini reports a plain GoTo as arrived and tracking even when the plate solve at the target
   * failed, with nothing on the link to tell it from a good one (2026-12-28 21:25: tracking the
   * ground). Its log has the solver's verdict: a failure there stops the tracking and fails the GoTo.
   * Without a verdict (the log not readable) the telescope's report stands.
   */
  private async assertSolved(cmd: number, sentAt: number, name: string): Promise<void> {
    if ((await this.motors.model()) !== 'mini') return;
    let solved: boolean | undefined;
    try {
      const tail = await http.readDeviceLogTail((text, ahead) => logReaches(text, sentAt + ahead - LOG_MARGIN_MS));
      const base = parseBaseLog(tail.text);
      const from = takenUpAt(base, sentAt + tail.clockAheadMs, cmd);
      if (from !== null) solved = lastSolve(base, from);
    } catch (e) {
      log.warn(`GoTo ${name}: its plate solve was not checked in the telescope's log: ${errMsg(e)}`);
    }
    if (solved !== false) return;
    log.warn(`GoTo ${name}: reported as tracking, but the plate solve at the target failed; stopping it`);
    await sendStop(this.core, Cmd.ASTRO_STOP_GOTO, STOP_MS);
    throw new GotoNotSolvedError(
      `GoTo ${name} did not find its target: the telescope reported it as tracking, but its own log says the plate solve there failed (cloud, an obstruction, dew, or a pointing far off the calibration), so tracking was stopped. A one-click GoTo (one_click=true) calibrates afresh`,
    );
  }

  /** GoTo a deep-sky position (RA hours, Dec degrees). Requires a prior calibration unless oneClick. */
  async gotoRaDec(raHours: number, decDeg: number, name: string, oneClick: boolean): Promise<string> {
    this.assertMayMove('GoTo');
    this.facing = null;
    this.core.store.publish({ pointing: { target: name, raHours, decDeg, at: Date.now() } });
    // a missing location refuses before the mode switch
    const loc = oneClick ? this.core.requireLocation() : null;
    if (loc) this.assertDark(`the one-click GoTo to ${name}`, loc);
    await this.stackEnded();
    await this.camera.ensureMode('DSO');
    const reached = async (r: string) => {
      await this.motors.miniPointedAt(raHours, decDeg, name).catch((e) => log.warn(`rotation after the GoTo: ${errMsg(e)}`));
      return r;
    };
    if (loc) {
      const dso = await http.resolveShootingMode('DSO');
      const mini = (await this.motors.model()) === 'mini';
      const turned = await this.faceSky(loc, { raHours, decDeg, name });
      return reached(`${await this.runOneClick(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO, { ra: raHours, dec: decDeg, targetName: name, lon: loc.lon, lat: loc.lat, shootingMode: dso.id, gotoOnly: false }, name, mini)}${turned && `.${turned}`}`);
    }
    // RA in hours, as in the one-click request (the app hands both the same number). Sent in degrees until
    // 2026-12-28: the mini took M 37's 88.08 for 16.07 h and swung the base 153° round, to the ground
    return reached(await this.runGoto(Cmd.ASTRO_START_GOTO_DSO, { ra: raHours, dec: decDeg, targetName: name, gotoOnly: false }, name));
  }

  async gotoSolarSystem(body: string, oneClick: boolean): Promise<string> {
    this.assertMayMove('GoTo');
    this.facing = null;
    const key = body.trim().toLowerCase();
    if (!Object.hasOwn(SOLAR_SYSTEM_INDEX, key)) throw new Error(`unknown solar system body "${body}" (${Object.keys(SOLAR_SYSTEM_INDEX).join(', ')})`);
    const index = SOLAR_SYSTEM_INDEX[key];
    const loc = this.core.requireLocation();
    const pretty = key[0].toUpperCase() + key.slice(1);
    this.core.store.publish({ pointing: { target: pretty, body: key, at: Date.now() } });
    const reached = async (r: string) => {
      const { raHours, decDeg } = sky.bodyRaDec(loc, pretty as sky.BodyName);
      await this.motors.miniPointedAt(raHours, decDeg, pretty).catch((e) => log.warn(`rotation after the GoTo: ${errMsg(e)}`));
      return r;
    };
    if (oneClick) {
      this.assertDark(`the one-click GoTo to ${pretty}`, loc, pretty === 'Moon' ? ' For the Moon in daylight use track_sun_moon.' : '');
      await this.stackEnded();
      const mode = await http.resolveShootingMode(pretty === 'Moon' ? 'Moon' : pretty === 'Sun' ? 'Sun' : 'Planet');
      await this.camera.ensureMode(mode.name);
      const mini = (await this.motors.model()) === 'mini';
      const turned = await this.faceSky(loc, null);
      return reached(`${await this.runOneClick(Cmd.ASTRO_START_ONE_CLICK_GOTO_SOLAR_SYSTEM, { index, lon: loc.lon, lat: loc.lat, targetName: pretty, shootingMode: mode.id, forceStart: false }, pretty, mini)}${turned && `.${turned}`}`);
    }
    return reached(await this.runGoto(Cmd.ASTRO_START_GOTO_SOLAR_SYSTEM, { index, lon: loc.lon, lat: loc.lat, targetName: pretty, forceStart: false }, pretty));
  }

  /**
   * GoTo on an existing calibration. Complete = tracking reported after the start; failed = an
   * error reply, the GoTo state ending without tracking, or silence.
   */
  private async runGoto(cmd: number, params: Record<string, unknown>, name: string): Promise<string> {
    const t = this.timing;
    const sentAt = Date.now();
    let ran = false;
    const out = await this.routines.follow({
      what: `GoTo ${name}`,
      cmd,
      params,
      totalMs: t.gotoMs,
      stopCmds: [Cmd.ASTRO_STOP_GOTO],
      onReply: (_r, c) => {
        if (trackingSince(this.state, c.t0)) c.finish(null);
      },
      onNotify: (n, c) => {
        if (n.name === 'trackingState' && astroState(n.data.state) === 'running') c.finish(null);
        else if (n.name === 'gotoState') {
          const st = astroState(n.data.state);
          if (st === 'running') ran = true;
          else if (ran && (st === 'stopped' || st === 'idle')) {
            c.ended(t.gotoEndGraceMs, () => (trackingSince(this.state, c.t0) ? null : new Error(`GoTo ${name} ended without tracking (GoTo state ${st})`)));
          }
        }
      },
      atDeadline: (c) => (trackingSince(this.state, c.t0) ? null : new Error(`GoTo ${name} did not reach tracking within ${Math.round(t.gotoMs / 60000)} min (GoTo state ${this.state.goto.state})`)),
      done: (s) => `GoTo ${name} complete in ${s} s; now tracking ${name}`,
    });
    await this.assertSolved(cmd, sentAt, name);
    return out;
  }

  /**
   * One-click GoTo: calibrate (plate-solve), slew, refine, track. Verified 2026-10-04 on fw 1.5.3:
   * the telescope reports its progress as oneClickGotoState notifications and reached tracking
   * (M 31, 04:23) without ever sending an allEnd reply. Complete = tracking (or allEnd).
   */
  private runOneClick(cmd: number, params: Record<string, unknown>, name: string, mini = false): Promise<string> {
    const steps: string[] = [];
    let lastStage = '';
    // the mini: a calibration back to "running" after a plate solve is a solve that failed (one that
    // works stays in plate solving through its three solves); stop it before the fallback search moves the scope
    let solving = false;
    const { gotoMs, gotoEndGraceMs } = this.timing;
    // Entering the shooting mode, the firmware reports the previous target's tracking as running once
    // more, a second after the start and before it stops it (both Dwarfs, 2026-12-17 to 26: "complete
    // in 1 s" while the mini was still plate-solving, and the look at the target was taken mid-solve).
    // Tracking is this GoTo's when it names this target and follows one of the GoTo's own stages.
    const target = typeof params.targetName === 'string' ? params.targetName : name;
    let staged = false;
    const ours = (named: unknown) => !named || named === target;
    const tracking = (named: unknown, c: RoutineCtx) => {
      if (!ours(named)) return;
      if (staged) return c.finish(null);
      // no stage reported: an arrival only if it still tracks once the old tracking would have been stopped
      setTimeout(() => {
        if (!staged && ours(this.state.tracking.target) && trackingSince(this.state, c.t0)) c.finish(null);
      }, gotoEndGraceMs).unref();
    };
    return this.routines.follow({
      what: `one-click GoTo ${name}`,
      cmd,
      params,
      totalMs: gotoMs,
      stopCmds: [Cmd.ASTRO_STOP_ONE_CLICK_GOTO],
      onReply: (r, c) => {
        steps.push(`step ${r.step ?? '?'}`);
        log.info(`one-click GoTo ${name}: reply step ${r.step ?? '?'}${r.allEnd ? ' (all end)' : ''}`);
        if (r.allEnd) c.finish(null);
      },
      onNotify: (n, c) => {
        if (n.name === 'calibrationState') {
          const st = astroState(n.data.state);
          if (st === 'running' || st === 'plate_solving') staged = true;
          if (!mini) return;
          if (st === 'plate_solving') solving = true;
          else if (st === 'running' && solving) {
            void sendStop(this.core, Cmd.ASTRO_STOP_ONE_CLICK_GOTO, STOP_MS);
            void sendStop(this.core, Cmd.ASTRO_STOP_CALIBRATION, STOP_MS);
            log.info(`one-click GoTo ${name}: the calibration's plate solve failed; stopped before the fallback search moves the scope (${Math.round((Date.now() - c.t0) / 1000)} s)`);
            return c.finish(
              new MiniFirstSolveFailedError(
                `one-click GoTo ${name} stopped: the calibration's plate solve failed where the scope points (cloud, an obstruction, dew or the ground in view), so the GoTo was stopped before the firmware's fallback search could move the scope`,
              ),
            );
          }
          return;
        }
        if (n.name === 'oneClickGotoState') {
          const d = n.data as Record<string, any>;
          const key = ['astroTrackingState', 'astroAutoFocusState', 'astroGotoState', 'astroCalibrationState'].find((k) => d[k]);
          if (!key) return;
          const stage = `${key.replace(/^astro|State$/g, '')} ${astroState(d[key].state)}`;
          if (stage !== lastStage) {
            lastStage = stage;
            steps.push(stage);
            log.info(`one-click GoTo ${name}: ${stage} (${Math.round((Date.now() - c.t0) / 1000)} s)`);
          }
          if (key !== 'astroTrackingState') staged = true;
          else if (astroState(d[key].state) === 'running') tracking(d[key].targetName, c);
        } else if (n.name === 'trackingState' && astroState(n.data.state) === 'running') {
          tracking(n.data.targetName, c);
        }
      },
      atDeadline: (c) =>
        ours(this.state.tracking.target) && trackingSince(this.state, c.t0) ? null : new Error(`one-click GoTo ${name} timed out after ${Math.round(gotoMs / 60000)} min without reaching tracking (last stage: ${lastStage || 'none reported'})`),
      done: (s) => `one-click GoTo ${name} complete in ${s} s (${steps.join(' → ')}); now tracking ${name}`,
    });
  }

  /** Stop any GoTo, and end the wait of a running calibration/GoTo at once. */
  /** E-Stop: every astro routine and tracking the firmware can stop, together. Never throws. */
  async haltAll(): Promise<void> {
    const cmds = [
      Cmd.ASTRO_STOP_ONE_CLICK_GOTO,
      Cmd.ASTRO_STOP_GOTO,
      Cmd.ASTRO_STOP_CALIBRATION,
      Cmd.ASTRO_STOP_TRACK_SPECIAL_TARGET,
      Cmd.ASTRO_STOP_SKY_TARGET_FINDER,
      Cmd.ASTRO_STOP_EQ_SOLVING,
      Cmd.ASTRO_STOP_CAPTURE_CALI_FRAME,
      Cmd.ASTRO_STOP_RESTACKED,
      Cmd.ASTRO_STOP_MAKE_FITS_THUMB,
      Cmd.TRACK_STOP_TRACK,
      Cmd.SENTRY_MODE_STOP,
      Cmd.FOCUS_STOP_ASTRO_AUTO_FOCUS,
    ];
    await Promise.all(cmds.map((c) => sendStop(this.core, c, STOP_MS)));
    this.routines.failAll(new Error(STOPPED_BY_REQUEST));
  }

  async stopGoto(): Promise<void> {
    await sendStop(this.core, Cmd.ASTRO_STOP_GOTO, STOP_MS);
    await sendStop(this.core, Cmd.ASTRO_STOP_ONE_CLICK_GOTO, STOP_MS);
    this.routines.failAll(new Error(STOPPED_BY_REQUEST));
  }

  /**
   * Run an astro routine as the one operation, recovering the pointing if it fails with the scope
   * moved or the motors un-homed (a failed calibration resets pitch and leaves the axes in "need
   * reset", -14520): re-home if needed, return to the pointing before, rethrow with what was done.
   */
  async withPointingRecovery<T>(label: string, fn: () => Promise<T>): Promise<T> {
    return this.core.guards.exclusive(label, () => this.withPointingRecoveryNow(label, fn));
  }

  private async withPointingRecoveryNow<T>(label: string, fn: () => Promise<T>): Promise<T> {
    this.facing = null;
    const before = await this.motors.readPositions().catch(() => null);
    try {
      return await fn();
    } catch (err) {
      throw await this.recoverPointing(label, err, this.startPose() ?? before);
    } finally {
      await this.camera.restoreWideLiveView();
    }
  }

  /** Where the running one-click GoTo had turned the mini before it started. */
  private startPose(): { rotationDeg: number; pitchDeg: number; homed: boolean } | null {
    return this.facing && { ...this.facing, homed: true };
  }

  private async recoverPointing(label: string, err: unknown, before: Awaited<ReturnType<Motors['readPositions']>> | null): Promise<unknown> {
    const msg = errMsg(err);
    // the operator stopped it: leave the scope where it stopped
    if (msg.includes(STOPPED_BY_REQUEST)) return err;
    // refused before anything was sent: nothing moved, nothing to recover
    if (err instanceof RefusedError) return err;
    // a hung astro service executes no recovery either, and moves could land once it wakes up
    if (err instanceof AstroServiceHungError) return err;
    // unreachable or hung: every recovery command would fail too, and moving a scope we cannot
    // see could undo a GoTo the telescope is still carrying out
    if (isLinkFailure(err) || !this.core.link.usable) {
      return new Error(`${msg}. No pointing recovery was attempted (the telescope is not executing commands); once it answers again, check telescope_status before deciding what happened.`);
    }
    // A GoTo that ends up tracking reached its target: leave the scope exactly where it is
    // (tracking also makes the motors report "not homed", which is not a failure).
    if (isTracking(this.state) && !(err instanceof GotoNotSolvedError)) {
      await this.camera.restoreWideLiveView();
      return new Error(`${msg}. The telescope is tracking now, so the pointing was left as is; check the frame (view_camera source=tele, exposure_s=2) before deciding it failed.`);
    }
    await this.camera.restoreWideLiveView();
    // the failed routine must let go of the motors before they are touched
    await sendStop(this.core, Cmd.ASTRO_STOP_ONE_CLICK_GOTO, RECOVERY_STOP_MS);
    await sendStop(this.core, Cmd.ASTRO_STOP_CALIBRATION, RECOVERY_STOP_MS);
    await sleep(this.timing.recoveryReleaseMs);
    let after = await this.motors.readPositions().catch(() => null);
    const mini = (await this.motors.model()) === 'mini';
    // how far the failed routine turned the mini's base is in the telescope's log (undefined: not readable)
    const rotationNow = mini ? await this.motors.miniRecount() : undefined;
    if (after && rotationNow !== undefined) after = { ...after, rotationDeg: Math.round(rotationNow * 100) / 100 };
    const baseTurned = rotationNow !== undefined && before?.rotationDeg !== undefined && Math.abs(rotationNow - before.rotationDeg) > MINI_UNMOVED_ROTATION_DEG;
    // the mini's GoTo stopped at its first failed plate solve: as a rule nothing moved, so the count from before is still where the base is
    if (mini && err instanceof MiniFirstSolveFailedError && before?.pitchDeg !== undefined && after?.pitchDeg !== undefined) {
      if (Math.abs(after.pitchDeg - before.pitchDeg) <= MINI_UNMOVED_PITCH_DEG && !baseTurned) {
        if (rotationNow === undefined && before.rotationDeg !== undefined) this.motors.miniRestoreRotation(before.rotationDeg, `the GoTo stopped at its failed plate solve`);
        after = await this.motors.readPositions().catch(() => after);
        return new Error(`${msg}. The scope did not move: it is where it was (${poseText(after ?? before)}${(after ?? before).rotationDeg === undefined ? '; its rotation was not counted before either' : ''}).`);
      }
      // it had started to move after all: as any other failure below
    }
    // the Dwarf mini: its base goes back only when both ends of the turn are known
    const baseBack = !mini || rotationNow !== undefined;
    const back = before?.homed && before.pitchDeg !== undefined && (mini || before.rotationDeg !== undefined) ? { pitchDeg: before.pitchDeg, ...(baseBack && before.rotationDeg !== undefined ? { rotationDeg: before.rotationDeg } : {}) } : null;
    let recovery = '';
    if (after && !after.homed) {
      try {
        await this.motors.home();
        if (back) {
          await this.motors.moveTo(back, RECOVERY_SPEED_DEG_S);
          recovery = ` The failed ${label} left the motors un-homed; I re-homed them and returned to the previous pointing (${poseText(back)}).`;
        } else {
          recovery = ` The failed ${label} left the motors un-homed; I re-homed them (now pointing down — raise with move_motors).`;
        }
      } catch (e) {
        recovery = ` The failed ${label} left the motors un-homed and automatic re-homing failed (${errMsg(e)}); run motors_home.`;
      }
    } else if (after?.pitchDeg !== undefined && back) {
      // the firmware's plate-solve sequence leaves the scope wherever it gave up (often pointing at the ground)
      try {
        await this.motors.moveTo(back, RECOVERY_SPEED_DEG_S);
        recovery = ` The failed ${label} had left the scope at ${poseText(after)}; I returned it to the previous pointing (${poseText(back)}).`;
      } catch (e) {
        recovery = ` Scope is at ${poseText(after)} (altitude ≈ ${Math.round(after.pitchDeg - HORIZON_PITCH_DEG)}°); returning to the previous pointing failed (${errMsg(e)}).`;
      }
    }
    if (mini && rotationNow === undefined) recovery += ` Its rotation is not known: the firmware turned the base during the failed ${label} without reporting how far, so the base was not turned.`;
    return new Error(`${msg}.${recovery}`);
  }

  async trackSunMoon(body: 'sun' | 'moon', action: 'start' | 'stop'): Promise<void> {
    if (action === 'stop') {
      await sendConfirmed(this.core, Cmd.ASTRO_STOP_TRACK_SPECIAL_TARGET, {}, `stop ${body} tracking`, { confirm: () => !isTracking(this.state) });
      return;
    }
    this.assertMayMove('Sun/Moon tracking');
    const loc = this.core.requireLocation();
    // the reply may come only once it tracks (or never): tracking in the state also confirms
    await sendConfirmed(this.core, Cmd.ASTRO_START_TRACK_SPECIAL_TARGET, { index: body === 'sun' ? 0 : 1, lon: loc.lon, lat: loc.lat }, `${body} tracking`, {
      timeout: SPECIAL_TRACK_REPLY_MS,
      confirmMs: SPECIAL_TRACK_CONFIRM_MS,
      confirm: () => isTracking(this.state),
    });
  }

  /** EQ-mode polar alignment measurement: the polar axis error. */
  async measurePolarAlignment(): Promise<PolarError> {
    const loc = this.core.location();
    if (loc) this.assertDark('polar alignment', loc);
    return this.core.guards.exclusive('polar alignment', () => this.measurePolarAlignmentNow());
  }

  private async measurePolarAlignmentNow(): Promise<PolarError> {
    // the solve rotates the mount between its plate solves
    this.core.guards.assertNoStackForMotion();
    const loc = this.core.requireLocation();
    if (this.polarNeedsHome) {
      log.info('polar alignment: the previous one failed without re-homing; homing first');
      await this.motors.homeNow();
      this.polarNeedsHome = false;
    }
    try {
      return await this.runPolarAlignment(loc);
    } catch (err) {
      throw await this.rehomeAfterPolarFailure(err);
    }
  }

  private async runPolarAlignment(loc: sky.Site): Promise<PolarError> {
    const t = this.timing;
    let res: PolarError | undefined;
    let ran = false;
    try {
      await this.routines.follow({
        what: 'polar alignment',
        cmd: Cmd.ASTRO_START_EQ_SOLVING,
        params: { lon: loc.lon, lat: loc.lat },
        totalMs: t.eqSolvingMs,
        stopCmds: [Cmd.ASTRO_STOP_EQ_SOLVING],
        activity: new Set(['eqSolvingState']),
        // the result comes in the reply, when the solve has finished; a reply without the errors is only
        // the start's acknowledgement (proto3 omits a 0, so one of the two is enough)
        onReply: (r, c) => {
          if (r.aziErr === undefined && r.altErr === undefined) return;
          const azimuthErrorDeg = Number(r.aziErr ?? 0);
          const altitudeErrorDeg = Number(r.altErr ?? 0);
          if (!Number.isFinite(azimuthErrorDeg) || !Number.isFinite(altitudeErrorDeg)) return c.finish(new Error(`polar alignment replied with an unreadable result (${JSON.stringify(r)})`));
          res = { azimuthErrorDeg, altitudeErrorDeg };
          c.finish(null);
        },
        onNotify: (n, c) => {
          if (n.name !== 'eqSolvingState') return;
          const st = opState(n.data.state);
          if (st === 'running') ran = true;
          else if (ran && (st === 'stopped' || st === 'idle')) {
            c.ended(t.gotoEndGraceMs, () => (res ? null : new Error(`polar alignment ended (state ${st}) without a result: the plate solves did not succeed (stars in the tele view? clouds?)`)));
          }
        },
        atDeadline: () => new Error(`polar alignment gave no result within ${Math.round(t.eqSolvingMs / 60000)} min`),
        done: () => '',
      });
    } finally {
      // a solve, finished or failed, leaves the wide camera off live video
      await this.camera.restoreWideLiveView();
    }
    if (!res) throw new Error('polar alignment ended without a result');
    this.core.store.publish({ eqSolving: { state: 'idle', result: { ...res, at: Date.now() } } });
    return res;
  }

  /**
   * After a failed polar alignment, home the motors so the next one starts from a known reference
   * (otherwise it aims at the ground or the low horizon). Where homing cannot or should not happen
   * now, the next polar alignment homes first. Returns the error to throw, with what was done.
   */
  private async rehomeAfterPolarFailure(err: unknown): Promise<unknown> {
    const msg = errMsg(err);
    // refused before anything was sent: nothing moved
    if (err instanceof RefusedError) return err;
    this.polarNeedsHome = true;
    // the operator stopped it: leave the scope where it stopped
    if (msg.includes(STOPPED_BY_REQUEST)) return new Error(`${msg}. The next polar alignment will home the motors first.`);
    // a hung astro service or an unreachable telescope executes no moves (and they could land later)
    if (err instanceof AstroServiceHungError) return err;
    if (isLinkFailure(err) || !this.core.link.usable) return new Error(`${msg}. The motors were not re-homed (the telescope is not executing commands); the next polar alignment will home them first.`);
    // the failed solve must let go of the motors before they are touched
    await sendStop(this.core, Cmd.ASTRO_STOP_EQ_SOLVING, RECOVERY_STOP_MS);
    await sleep(this.timing.recoveryReleaseMs);
    try {
      await this.motors.homeNow();
      this.polarNeedsHome = false;
      return new Error(`${msg}. I re-homed the motors so the next polar alignment starts from a known reference.`);
    } catch (e) {
      return new Error(`${msg}. Re-homing the motors afterwards failed (${errMsg(e)}); the next polar alignment will home them first.`);
    }
  }

  async stopPolarAlignment(): Promise<void> {
    await sendStop(this.core, Cmd.ASTRO_STOP_EQ_SOLVING, STOP_MS);
  }

  /**
   * Release an astro service that refuses everything with -11501 ASTRO_FUNCTION_BUSY although
   * nothing is running (2026-10-11 00:13: after the firmware's own limit stop and failed re-GoTo,
   * GoTo, mode switches and photos all failed until a power cycle). Every astro stop the firmware
   * knows, then "go live" (what the DWARF app sends to leave a finished stack's view), the camera
   * re-entered, and the motors re-homed if they lost their reference. None of these are verified
   * to clear that state: the caller judges by retrying what was refused. Power cycling stays the
   * last resort.
   */
  async recoverAstroService(o: { rehome?: boolean } = {}): Promise<{ steps: string[] }> {
    return this.core.guards.exclusive('recovering the astro service', () => this.recoverAstroServiceNow(o));
  }

  private async recoverAstroServiceNow(o: { rehome?: boolean }): Promise<{ steps: string[] }> {
    const { link, stacks } = this.core;
    if (stacks.owns('tele') || stacks.owns('wide')) {
      throw new Error('refused: live stacking is running or starting; stop it first (live_stacking action=stop) — the recovery stops every astro function');
    }
    if (this.state.darkCapture?.state === 'running') {
      throw new Error('refused: a dark capture is running; the recovery re-enters the camera and would spoil the master. Wait for it or stop it first (dark_frames action=stop).');
    }
    // a telescope that executes nothing would let every step time out (about a minute) and change nothing
    if (!link.usable) {
      const ls = link.health().state;
      throw new Error(
        `refused: the telescope is not executing commands (link ${ls}), so no recovery step could reach it. ${ls === 'unresponsive' ? 'Its command service has hung: it needs a physical power cycle.' : 'Wait for the connection to come back.'}`,
      );
    }
    const steps: string[] = [];
    const send = async (cmd: number, label: string) => {
      try {
        const r = await request(this.core, cmd, {}, { bestEffort: true, allowError: true, timeout: RECOVERY_STEP_MS });
        const code = Number(r?.code ?? 0);
        steps.push(`${label}: ${!r ? 'no reply' : code < 0 ? errorText(code) : 'ok'}`);
      } catch (e) {
        steps.push(`${label}: ${errMsg(e)}`);
      }
    };
    await send(Cmd.ASTRO_FAST_STOP_CAPTURE_RAW_LIVE_STACKING, 'fast stop tele stacking');
    await send(Cmd.ASTRO_FAST_STOP_WIDE_CAPTURE_LIVE_STACKING, 'fast stop wide stacking');
    await send(Cmd.ASTRO_STOP_RESTACKED, 'stop restack');
    await send(Cmd.ASTRO_STOP_MAKE_FITS_THUMB, 'stop FITS thumbnails');
    await send(Cmd.ASTRO_STOP_ONE_CLICK_GOTO, 'stop one-click GoTo');
    await send(Cmd.ASTRO_STOP_GOTO, 'stop GoTo');
    await send(Cmd.ASTRO_STOP_CALIBRATION, 'stop calibration');
    await send(Cmd.ASTRO_STOP_TRACK_SPECIAL_TARGET, 'stop special tracking');
    await send(Cmd.ASTRO_STOP_SKY_TARGET_FINDER, 'stop sky target finder');
    await send(Cmd.ASTRO_STOP_EQ_SOLVING, 'stop EQ solving');
    await sleep(RECOVERY_PAUSE_MS);
    await send(Cmd.ASTRO_GO_LIVE, 'tele go live');
    await send(Cmd.ASTRO_WIDE_GO_LIVE, 'wide go live');
    await sleep(RECOVERY_PAUSE_MS);
    const r = await request(this.core, Cmd.TASK_MANAGER_ENTER_CAMERA, { clientParam: { encodeType: 1 } }, { timeout: ENTER_CAMERA_MS, allowError: true, bestEffort: true }).catch(() => null);
    steps.push(`enter camera: ${r ? 'ok' : 'no reply'}`);
    this.camera.noteLiveViewWoken();
    await this.system.refreshState().catch(() => {});
    const m = await this.motors.readPositions().catch(() => null);
    if (m && (!m.homed || o.rehome)) {
      try {
        steps.push(await this.motors.homeNow());
      } catch (e) {
        steps.push(`homing failed: ${errMsg(e)}`);
      }
    }
    // not verified here: the caller retries what was refused and records the outcome
    this.core.store.publish({ astroRecovery: { at: Date.now(), ok: undefined, steps } });
    log.info(`astro service recovery: ${steps.join('; ')}`);
    return { steps };
  }

  // ---- daytime -------------------------------------------------------------

  async trackObject(camera: CameraName, box: { x: number; y: number; w: number; h: number }): Promise<void> {
    if (dwarfModel(this.state.device) === 'mini') throw miniHasNoTracking('Object tracking', this.state.device?.firmware);
    this.core.guards.assertNoOperation('object tracking');
    this.core.guards.assertNoStackForMotion();
    // while sentry is on the firmware hands a box to sentry (ufoAutoHandMode, sentryState) and never
    // starts the tracker (2026-11-28, fw 1.5.3.9): sentry goes off first
    if (this.sentryOn) await this.stopSentry();
    // a lock is a track result with a box on the frame; (-100,-100) is the tracker reporting it has lost it
    const locked = (d: Record<string, unknown>) => Number(d.x) >= 0 && Number(d.y) >= 0;
    const started = this.core.link.waitFor((n) => /trackResult$/i.test(n.name) && locked(n.data), TRACK_LOCK_MS).catch(() => null);
    // fw 1.5.3.9 answers 14800 only when the tracker gives up (2026-10-12: a lock, then lost,
    // then -14901 TRACKER_FAILED within a second); while it keeps the lock there is no reply
    // the app sends the box twice: in frame pixels and normalised to the frame (WsStartTargetTrackReq)
    const px = { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) };
    const normRect = { x: px.x / TRACK_FRAME_W, y: px.y / TRACK_FRAME_H, width: px.w / TRACK_FRAME_W, height: px.h / TRACK_FRAME_H };
    const reply = await request(this.core, Cmd.TRACK_START_TRACK, { ...px, camId: camId(camera), normRect }, { bestEffort: true, timeout: TRACK_START_MS });
    const code = Number(reply?.code ?? 0);
    if (code < 0) throw new Error(`the tracker could not hold the subject (${errorText(code)}): give it a box tightly around one distinct subject with contrast against its background`);
    if (!(await started)) throw new Error(`tracker did not report a lock within ${TRACK_LOCK_MS / 1000} s — check the box covers the subject`);
  }

  async stopTracking(): Promise<void> {
    // fw 1.5.3.9 never answers 14801; the tracker reports itself stopped within a few tens of ms
    const stopped = () => !this.state.objectTracking || ['idle', 'stopped'].includes(this.state.objectTracking.state);
    await sendConfirmed(this.core, Cmd.TRACK_STOP_TRACK, {}, 'stop tracking', { timeout: STOP_MS, confirm: stopped, confirmEarly: true });
  }

  /** Sentry is on: watching, following a subject, or between subjects. */
  private get sentryOn(): boolean {
    return !!this.state.sentry && SENTRY_ON_STATES.has(this.state.sentry.state);
  }

  private async stopSentry(): Promise<void> {
    await sendConfirmed(this.core, Cmd.SENTRY_MODE_STOP, {}, 'stop sentry mode', { confirm: () => !this.state.sentry || this.state.sentry.state === 'idle', confirmEarly: true });
  }

  async sentry(action: 'start' | 'stop', type = DEFAULT_SENTRY_OBJECT_TYPE): Promise<string> {
    const fw = this.state.device?.firmware;
    if (dwarfModel(this.state.device) === 'mini') throw miniHasNoTracking('Sentry mode', fw);
    if (action === 'stop') {
      await this.stopSentry();
      return 'sentry mode stopped';
    }
    if (!SENTRY_OBJECT_TYPES[type]) {
      throw new RefusedError(`unknown sentry object type ${type}: use ${Object.entries(SENTRY_OBJECT_TYPES).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    }
    // a second start restarts it (2026-11-28: stopping, then detect again), dropping a subject it follows
    if (this.sentryOn && this.state.sentry?.objectType === type) return `sentry mode is already on, watching for ${SENTRY_OBJECT_TYPES[type]} (${this.state.sentry?.state}); nothing was sent`;
    this.core.guards.assertNoOperation('sentry mode');
    this.core.guards.assertNoStackForMotion();
    // the app starts sentry only in the Auto Tracking scene mode, which it offers only when the telescope lists it
    const modes = await http.getShootingModes();
    if (!modes.some((m) => m.id === AUTO_TRACKING_MODE_ID)) {
      throw new RefusedError(`sentry mode is not available on this telescope (firmware ${fw ?? '?'}): it lists no Auto Tracking mode (it has ${modes.map((m) => m.name).join(', ')}), and the official app starts sentry only from that mode. Nothing was sent. Use track_object to follow one subject instead.`);
    }
    await this.camera.ensureMode(String(AUTO_TRACKING_MODE_ID));
    const answered = this.core.link.waitFor((n) => n.name === 'sentryState', SENTRY_ANSWER_MS).then(() => true, () => false);
    try {
      // fw 1.5.3.9 never answers the start: it reports detect (2) within ~0.1 s (2026-11-28), and
      // nothing at all for type 0 (UNKNOWN)
      await sendConfirmed(this.core, Cmd.SENTRY_MODE_START, { type }, 'start sentry mode', { confirm: () => this.sentryOn && this.state.sentry?.objectType === type, confirmEarly: true });
      return `sentry mode started: watching for ${SENTRY_OBJECT_TYPES[type]} in Auto Tracking mode; it follows and films each one it finds, until sentry_mode action=stop`;
    } catch (err) {
      if (!(await answered) && !this.state.sentry) {
        throw new Error(`sentry mode did not start (firmware ${fw ?? '?'}): in Auto Tracking mode the telescope neither answered the start (${SENTRY_OBJECT_TYPES[type]}) nor reported a sentry state. Use track_object to follow one subject instead.`);
      }
      throw err;
    }
  }
}
