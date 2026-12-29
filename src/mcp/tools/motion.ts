/** Mount motion and focus. */
import { observeSweep, type FocusModelDriver } from '../../astro/focus-model/index.js';
import { z } from 'zod';
import { FOCUS_MAX } from '../../drivers/dwarf/device.js';
import { Cmd } from '../../drivers/dwarf/protocol.js';
import type { StarSharpness } from '../../media/focus/sharpness.js';
import { filterOf, isNarrowband, measureTele, starFocusSweep } from '../../media/focus.js';
import { config } from '../../config.js';
import type { Site } from '../../astro/sky.js';
import { findObject } from '../../astro/catalog.js';
import { horizonFor } from '../../astro/horizon.js';
import { clearsAt, raisedBy } from '../../astro/sightings.js';
import { altAz, fmtTime, nightWindow } from '../../astro/sky.js';
import { capturedLine, cropArg, displayJpeg, saveCapture, text, withImage, type ToolContext, type ToolFn } from './common.js';

const MAX_RELATIVE_DEG = 60;
/** tele_visibility: a sky frame at infinity focus shows at least this many measurable stars, no softer than this (sharp here is ~2 px; a roof at infinity focus measured 20 px). */
const VISIBLE_MIN_STARS = 20;
const VISIBLE_MAX_HFR_PX = 6;
/**
 * The visibility still is a verdict on the sky, not a focus reading: the focus measurement's
 * 0.5–1 s frames come back black through the Astro filter and call a clear sky blocked. A
 * deep-sky sub's worth of light (the mount is tracking after a GoTo) shows the stars that are there.
 */
const VISIBLE_EXPOSURE_S = 10;
const VISIBLE_EXPOSURE_NARROWBAND_S = 30;
const VISIBLE_GAIN = 80;
/** within this many focuser units of the stored infinity the stars are sharp enough to see a target by */
const NEAR_INFINITY = 12;
/**
 * Stars this elongated are trails, drawn while the tracking settles after a GoTo: wide, and still proof
 * of a clear view. What hides a target blurs its stars round (2026-12-25, Dwarf 3: trailed looks 0.32-0.50,
 * frames far out of focus 0.9).
 */
const TRAIL_ROUNDNESS = 0.6;

/** Whether a look's still shows the sky: stars enough, and either small or trailed. */
export const showsSky = (s: Pick<StarSharpness, 'ok' | 'starsUsed' | 'hfrPx' | 'roundness'>): boolean =>
  s.ok && s.starsUsed >= VISIBLE_MIN_STARS && (s.hfrPx <= VISIBLE_MAX_HFR_PX || s.roundness < TRAIL_ROUNDNESS);

/** What a BLOCKED tele_visibility tells the agent to do: the frame alone cannot say cloud from a wall, and only a wall belongs in the horizon. */
export const NOT_VISIBLE_NEXT =
  'look at the image first: if it shows stars, the target is in view (continue: autofocus, then star focus). If it shows none: do not focus or stack here; find the cause (the image, a wide still, the forecast), then night_plan action=obscured with the cause: cause=cloud (held, tried again later; the horizon is not touched) or cause=obstruction (a tree, a roof, a building: held until its path takes it clear)';
/**
 * The patch of sky a target was found blocked in, now, and when it comes clear of it as the sky
 * turns. Nothing is recorded (the site's obstructions are its obstruction map's). Without a
 * resolvable target there is no position.
 */
export function blockedAt(site: Site, target: string | undefined): { blockedAt: Record<string, unknown> | string; clearsAt: string | null } {
  const o = target ? findObject(target) : undefined;
  if (!o) return { blockedAt: `unknown: ${target ? `"${target}" is not in the catalog` : 'no GoTo target known'}, so its position is unknown (pass target=)`, clearsAt: null };
  const tz = config.observer.timezone;
  const now = new Date();
  const { azimuth, altitude } = altAz(site, o.raHours, o.decDeg, now);
  const seen = { target: o.id, azimuth, altitude };
  const w = nightWindow(site, now);
  const until = w.astroDawn && w.astroDawn > now ? w.astroDawn : new Date(now.getTime() + 12 * 3600e3);
  const clear = clearsAt(site, o.raHours, o.decDeg, config.observer.minAltitudeDeg, raisedBy(horizonFor(site), [seen]), now, until);
  return {
    blockedAt: { target: o.id, time: fmtTime(now, tz), azimuth: Math.round(azimuth), altitude: Math.round(altitude) },
    clearsAt: fmtTime(clear, tz),
  };
}

/** tele_visibility's measurement: the still at infinity focus, its stars, and the verdict on them. */
export async function teleVisibility({ dwarf, hub }: Pick<ToolContext, 'dwarf' | 'hub'>, a: { target?: string; exposureS?: number } = {}) {
  const exposureS = a.exposureS ?? (isNarrowband(await filterOf(dwarf)) ? VISIBLE_EXPOSURE_NARROWBAND_S : VISIBLE_EXPOSURE_S);
  const inf = await dwarf.infinityFocusPosition();
  // a focuser already near infinity shows the stars where it is, and stays there: moved, a focus found before
  // the look was gone and the stack that followed was taken 5 units off it (2026-12-25)
  const cur = await dwarf.settledFocusPosition().catch(() => null);
  const at = cur !== null && Math.abs(cur - inf) <= NEAR_INFINITY ? cur : await dwarf.focusTo(inf);
  const { img, sharp } = await measureTele({ dwarf, hub }, { exposureS, gain: VISIBLE_GAIN });
  const jpeg = await displayJpeg(img, 1024);
  const saved = saveCapture(jpeg, 'tele_visibility');
  const visible = showsSky(sharp);
  const why = !sharp.ok
    ? sharp.blocking
    : sharp.starsUsed < VISIBLE_MIN_STARS
      ? `only ${sharp.starsUsed} measurable stars`
      : `median HFR ${sharp.hfrPx.toFixed(1)} px at the focuser's ${at} (over ${VISIBLE_MAX_HFR_PX}): blur from near structure, cloud or dew — or soft stars, if the image shows stars`;
  // cloud, dew and a wall all read BLOCKED here: only what blocks it says whether the site's horizon learns anything
  const report = {
    verdict: visible ? 'VISIBLE' : 'BLOCKED',
    target: a.target ?? dwarf.state.goto.target ?? dwarf.state.tracking.target ?? null,
    next: visible ? 'continue on this target (autofocus, then star focus)' : NOT_VISIBLE_NEXT,
    reason: visible ? `${sharp.starsUsed} stars, median HFR ${sharp.hfrPx.toFixed(1)} px` : why,
    exposure: `${exposureS} s, gain ${VISIBLE_GAIN}`,
    focusPosition: at,
    captured: capturedLine(img) || undefined,
    image: `captures/${saved}`,
  };
  return { visible, img, sharp, jpeg, image: saved, report };
}

const NUDGE_ANGLES: Record<string, number> = { up: 0, 'up-right': 45, right: 90, 'down-right': 135, down: 180, 'down-left': 225, left: 270, 'up-left': 315 };

export function registerMotionTools(tool: ToolFn, { dwarf, hub }: ToolContext, focusModel?: FocusModelDriver): void {
  tool(
    'motors_home',
    "Home (reset) both motor axes against their reference switches. Needed after power-on (error -14520 means \"no reference\"); move_motors also does it by itself when needed. Returns when the telescope reports both axes homed (usually under a minute; from a far starting position it continues past the firmware's own time limit, up to several minutes). The scope ends pointing down.",
    {},
    async () => text(await dwarf.homeMotors()),
  );

  tool('motor_position', 'Read the rotation (azimuth axis) and pitch (altitude axis) motor angles. Dwarf mini: after a firmware routine turned its base, the rotation is read back from the telescope\'s own log (some seconds).', {}, async () => text(await dwarf.readMotorPositionsFull()));

  tool(
    'move_motors',
    'Move the motors. Returns when the telescope reports the move finished. If the motors have no reference (after power-on, while tracking after a GoTo, or after a failed astro routine), it stops tracking and homes them first by itself. Absolute: pitch ~2.5 parked/down, ~90 level (Alt-Az: altitude ≈ pitch − 90, so 135 ≈ 45° up); rotation ~159 after homing is the centre of travel. relative=true moves BY the given degrees instead. Directions (verified): rotation DEcreasing pans the view RIGHT; pitch increasing tilts UP. To centre a subject at pixel offset (dx right, dy down) from frame centre: rotation_deg = −dx·scale, pitch_deg = −dy·scale, with scale ≈ 0.0235°/px (wide) or 0.0015°/px (tele) for a 1920-px-wide frame (scale by 1920/width for smaller frames). speed 0.1-30 °/s (default 10). Waits until the motion completes. Dwarf mini: rotation is degrees from its power-on position (−360…360, counted by the driver; motors_home returns it to 0), read back from the telescope\'s own log after a firmware routine turned the base).',
    { rotation_deg: z.number().optional(), pitch_deg: z.number().optional(), relative: z.boolean().optional(), speed: z.number().min(0.1).max(30).optional() },
    async ({ rotation_deg, pitch_deg, relative, speed }) => {
      if (rotation_deg === undefined && pitch_deg === undefined) throw new Error('give rotation_deg and/or pitch_deg. Nothing was moved.');
      if (!relative) return text(await dwarf.moveTo({ rotationDeg: rotation_deg, pitchDeg: pitch_deg }, speed));
      for (const [axis, d] of [['rotation_deg', rotation_deg], ['pitch_deg', pitch_deg]] as const) {
        if (d !== undefined && Math.abs(d) > MAX_RELATIVE_DEG) {
          throw new Error(`relative ${axis}=${d}° is too large for a relative nudge (max ±${MAX_RELATIVE_DEG}°). Did you mean an absolute move? Call again without relative. Nothing was moved.`);
        }
      }
      const p = rotation_deg !== undefined ? await dwarf.readMotorPositionsFull() : await dwarf.readMotorPositions();
      // only the axes being moved need a position (the Dwarf mini's rotation has none when a routine turned it uncounted and its log cannot be read)
      if (p.homed && rotation_deg !== undefined && p.rotationDeg === undefined && dwarf.state.motors.rotationUnknown) {
        throw new Error(`a relative rotation cannot be computed: ${dwarf.state.motors.rotationUnknown}. Turn it with nudge instead. Nothing was moved.`);
      }
      if (!p.homed || (rotation_deg !== undefined && p.rotationDeg === undefined) || (pitch_deg !== undefined && p.pitchDeg === undefined)) {
        throw new Error(
          'the motors report no position (no reference: while tracking, after power-on or a failed astro routine), so a relative move cannot be computed. Give an absolute move instead (it homes first by itself), or call motors_home. Nothing was moved.',
        );
      }
      const res = await dwarf.moveTo(
        { rotationDeg: rotation_deg !== undefined ? p.rotationDeg! + rotation_deg : undefined, pitchDeg: pitch_deg !== undefined ? p.pitchDeg! + pitch_deg : undefined },
        speed,
      );
      return text(`relative move (Δrotation ${rotation_deg ?? 0}°, Δpitch ${pitch_deg ?? 0}°): ${res}`);
    },
  );

  tool(
    'nudge',
    'Joystick-style slew for framing/following (daytime targets, centring). direction: up/down/left/right/up-left/… or angle_deg (0 = up, 90 = right). speed 0.01-1 (fraction of max). seconds 0.1-30.',
    {
      direction: z.enum(['up', 'down', 'left', 'right', 'up-left', 'up-right', 'down-left', 'down-right']).optional(),
      angle_deg: z.number().optional(),
      speed: z.number().min(0.01).max(1).optional(),
      seconds: z.number().min(0.1).max(30),
    },
    async ({ direction, angle_deg, speed, seconds }) => {
      const angle = angle_deg ?? (direction ? NUDGE_ANGLES[direction] : undefined);
      if (angle === undefined) throw new Error('give direction or angle_deg');
      await dwarf.nudge(angle, speed ?? 0.5, seconds * 1000);
      const p = await dwarf.readMotorPositions().catch(() => null);
      return text(`nudged ${direction ?? `${angle}°`} for ${seconds}s${p ? `; now ${p.rotationDeg !== undefined ? `rotation ${p.rotationDeg}°, ` : ''}pitch ${p.pitchDeg}°` : ''}`);
    },
  );

  tool('stop_motion', 'Immediately stop all motor motion.', {}, async () => {
    await dwarf.stopMotion();
    return text('motion stopped');
  });

  // ---- focus ---------------------------------------------------------------

  tool(
    'autofocus',
    "Run the telescope's own autofocus. normal = contrast AF for daytime/Moon/planets at a point (x,y in 1920×1080 tele frame, default centre). astro = star-based AF for deep sky (needs stars in view, takes ~1-3 min). Returns when the telescope reports AF finished, with the focus position before → after. An astro AF that leaves the focuser where it was is not a failure: it found no sharper position — usual when the focus is already right, also what it gives with too few stars — so check it with star_sharpness. It is an ERROR when it never reports its end (it is then stopped). This is the FINDER: it searches the whole range and gets you close. At night it is the first step only when focus_model action=apply names it (no model yet, or the stars far off); then tune what it found with star_focus and check the number with star_sharpness.",
    { mode: z.enum(['normal', 'astro']), x: z.number().min(0).max(1920).optional(), y: z.number().min(0).max(1080).optional() },
    async ({ mode, x, y }) => text(await dwarf.autofocus(mode, x, y)),
  );

  tool(
    'star_sharpness',
    "Measure how sharp the stars are in one tele frame and get the focus number: median star half-flux radius (HFR) in px and arcsec, and `score` = 1000 ÷ HFR(arcsec), higher = sharper (on this scope ~250-450 is sharp, <120 is soft). Every part of it is flux-weighted per star against that star's own local sky, so it does not move with exposure, gain, cloud thickness, sky glow or the camera's tone curve — two scores from minutes apart are comparable, which is what makes it usable as a trend. It only measures; it does not focus. Order of work: autofocus (the finder) → star_focus (a fine sweep that also moves the focuser) → star_sharpness to confirm; or focus_step + this to nudge by hand. Run it after autofocus, between focus_step moves, and once per target as the night's baseline. It takes the reading from a full tele still exactly like a star_focus sample: by default at the same exposure and gain as the last star_focus sweep (through the same filter), so its score confirms the sweep number for number; with no sweep yet, at the exposure star_focus would choose for the filter (0.5 s VIS, 1 s Astro, 4 s Duo-Band: through a narrowband filter a short frame shows too few stars and the reading is noise). The settings are put back afterwards. Raise gain if the stars are too faint to measure.",
    {
      exposure_s: z.number().min(0.05).max(60).optional().describe('take the still at this exposure instead of the last sweep’s (or the filter default); the camera setting is restored afterwards either way'),
      gain: z.number().min(0).max(240).optional().describe('gain for that still instead of the last sweep’s; restored afterwards'),
      crop: cropArg.describe('measure one region (fractions 0..1); give every frame you compare the same region'),
    },
    async ({ exposure_s, gain, crop }) => {
      const { img, sharp, settings } = await measureTele({ dwarf, hub }, { exposureS: exposure_s, gain, crop });
      const jpeg = await displayJpeg(img, 1024);
      const saved = saveCapture(jpeg, 'star_sharpness');
      const report = { focusPosition: dwarf.state.focusPosition, settings, captured: capturedLine(img) || undefined, ...sharp, image: `captures/${saved}` };
      return withImage(jpeg, JSON.stringify(report, null, 1));
    },
  );

  tool(
    'tele_visibility',
    `Is the target in view of the tele after a GoTo? Drives the focuser to the stored infinity position (one already within ${NEAR_INFINITY} units of it stays where it is: a found focus is kept), takes one tele still at a deep-sky exposure (${VISIBLE_EXPOSURE_S} s, ${VISIBLE_EXPOSURE_NARROWBAND_S} s through a narrowband filter, gain ${VISIBLE_GAIN}; the gain is restored after) and measures its stars. At infinity focus anything near the scope (a roof, a dock, a pole, branches) is a large blur while stars are points, so: VISIBLE = at least ${VISIBLE_MIN_STARS} measurable stars with a median HFR at most ${VISIBLE_MAX_HFR_PX} px; anything else is BLOCKED (obstruction, cloud or dew). The verdict is a measurement and can be wrong: the still comes back with it, LOOK AT IT. Stars across the frame (even soft ones: that is focus, fixed by autofocus) = the target is in view, whatever the verdict; no stars, or a blur, haze or shape over the frame = blocked. A blocked frame is not filed as a blocked view: find the cause (the frame, a wide still, the forecast) and report it with night_plan action=obscured — cause=cloud holds the target and tries it again later, cause=obstruction (a tree, a roof, a building) holds it until its path takes it clear. Refuses while the tele camera is stacking. Leaves the focuser at infinity (the starting point for autofocus).`,
    {
      target: z.string().optional().describe('the target the scope is pointing at; default the last GoTo target'),
      exposure_s: z.number().min(1).max(60).optional().describe(`override the still's exposure (default ${VISIBLE_EXPOSURE_S} s, ${VISIBLE_EXPOSURE_NARROWBAND_S} s through a narrowband filter)`),
    },
    async (a) => {
      const { jpeg, report } = await teleVisibility({ dwarf, hub }, { target: a.target, exposureS: a.exposure_s });
      return withImage(jpeg, JSON.stringify(report, null, 1));
    },
  );

  tool(
    'mark_blocked',
    "The owner says the tele's view is blocked here (a tree, a roof, the house): returns the patch of sky the target is in right now (azimuth, altitude) and when this target clears it as the sky turns (null = not tonight). Nothing is recorded: the site's obstructions are its obstruction map's. On the night plan use night_plan action=obscured cause=obstruction instead, which holds the target until then.",
    { target: z.string().optional().describe('the target the scope is pointing at; default the last GoTo target') },
    async (a) => text(blockedAt(dwarf.requireLocation(), a.target ?? dwarf.state.goto.target ?? dwarf.state.tracking.target)),
  );

  tool(
    'star_focus',
    'Fine-tune the tele focus on the stars. Sweeps the focuser up and down around its current position, takes a tele still at every position, scores its stars (the star_sharpness measurement) and leaves the focuser on the sharpest position, refined by fitting the curve through the samples around the best one. Run autofocus (mode=astro) FIRST to get close — autofocus is the whole-range finder, this is the narrow-range tuner; with no stars in view at all start from focus_position action=infinity instead. Run it when focus_model action=apply answers SWEEP, as its next gives it (centre included); every sweep is judged and, when its curve is a real focus curve, recorded into the focus model (the focus model line of the answer says which). Camera exposure/gain are restored afterwards. Each frame is a full tele still downloaded over Wi-Fi: ~20-25 s a frame, so positions × repeats × ~22 s (default ±10 at step 1: 21 positions ≈ 8 min); a sweep is capped at 30 min and then drops the outermost positions — keep repeats at 1 unless the sky is unsteady. Refuses while live stacking, a GoTo or calibration runs.',
    {
      center: z.number().int().min(0).max(FOCUS_MAX).optional().describe("focus units to centre the search on; default the focuser's current position"),
      range: z.number().int().min(5).max(400).optional().describe('focus units to cover on each side of the centre (default 10)'),
      step: z.number().int().min(1).max(50).optional().describe('focus units between samples (default 1)'),
      exposure_s: z.number().min(0.05).max(15).optional().describe("exposure of the measurement stills; leave it out: the default suits the filter (0.5 s VIS, 1 s Astro, 4 s Duo-Band — a narrowband filter at 0.5 s shows too few stars and the reading is noise)"),
      gain: z.number().min(0).max(240).optional().describe('gain for the measurement stills, restored afterwards'),
      crop: cropArg.describe('score only this region of every frame; the same region for all samples'),
      repeats: z.number().int().min(1).max(3).optional().describe('frames averaged per position when the sky is unsteady (default 1)'),
      apply: z.boolean().optional().describe('false = measure only: the focuser goes back to the centre of the range it searched (where the sweep started); default leaves it on the sharpest position'),
    },
    async ({ center, range, step, exposure_s, gain, crop, repeats, apply }) => {
      const r = await starFocusSweep({ dwarf, hub }, { center, range, step, exposureS: exposure_s, gain, crop, repeats, apply });
      const model = focusModel ? await observeSweep(focusModel, r) : null;
      const hfr = (s: { hfrArcsec?: number; hfrPx?: number }) => `${s.hfrArcsec ?? s.hfrPx}${s.hfrArcsec ? '″' : 'px'}`;
      const table = r.samples
        .map((s) =>
          `${String(s.position).padStart(4)}  ${s.error ? `FAILED: ${s.error}` : `score ${String(s.score).padStart(4)}  HFR ${hfr(s).padStart(6)} ±${s.hfrUncertaintyPx}  ${String(s.stars).padStart(3)} stars  ${s.seconds}s`}`,
        )
        .join('\n');
      const lines = [
        r.verdict,
        ...r.notes.map((x) => `note: ${x}`),
        ...(model ? [model] : []),
        '',
        `settings: ${r.settings}`,
        r.final ? `final position ${r.finalPosition}: HFR ${hfr(r.final)}, score ${r.final.score}` : '',
        `samples (${r.elapsedS} s):`,
        table,
      ];
      const cautions = [...new Set([r.best, r.final].flatMap((s) => s?.cautions ?? []))];
      if (cautions.length) lines.push('', `cautions: ${cautions.join(' | ')}`);
      let jpeg: Buffer | undefined;
      if (r.finalImage) {
        jpeg = await displayJpeg(r.finalImage, 1024);
        lines.push(`final frame: captures/${saveCapture(jpeg, `star_focus_${r.finalPosition}`)}`);
      }
      return withImage(jpeg, lines.join('\n'));
    },
  );

  tool(
    'focus_step',
    'Move the tele focuser manually. direction near (closer objects) or far (towards infinity); steps 1-200. Check the effect with star_sharpness (the star focus number) between moves — for stars that is the right meter, not analyze_image sharpness. For a whole search in one call use star_focus instead.',
    { direction: z.enum(['near', 'far']), steps: z.number().int().min(1).max(200) },
    async ({ direction, steps }) => text(await dwarf.focusStep(direction, steps)),
  );

  tool(
    'focus_position',
    'Absolute focuser control. action get: current and stored infinity positions. action infinity: drive to the stored infinity position (instant starting point for sky work without stars; temperature drift means astro autofocus still refines it). action goto: drive to `position`. action save_infinity: store the current position as the new infinity reference (only after a verified-good astro focus). Note: in Normal mode realtime AF may move focus again; use DSO/Moon/Planet modes for sky work.',
    { action: z.enum(['get', 'infinity', 'goto', 'save_infinity']), position: z.number().int().min(0).max(FOCUS_MAX).optional() },
    async ({ action, position }) => {
      if (action === 'goto') {
        if (position === undefined) throw new Error('position required for goto');
        return text(`focuser at ${await dwarf.focusTo(position)} (target ${position})`);
      }
      const inf = await dwarf.infinityFocusPosition();
      if (action === 'get') return text({ current: await dwarf.settledFocusPosition(), infinity: inf, note: 'higher = farther; 0 = near limit' });
      if (action === 'infinity') return text(`focuser at ${await dwarf.focusTo(inf)} (target ${inf}, stored infinity)`);
      dwarf.assertNoOperation('saving the infinity focus position');
      const cur = await dwarf.settledFocusPosition();
      await dwarf.request(Cmd.FOCUS_SET_USER_INFINITY_POS, { pos: cur }, { timeout: 5000 });
      return text(`saved ${cur} as the infinity position (was ${inf})`);
    },
  );
}
