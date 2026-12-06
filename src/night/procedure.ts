/**
 * The night plan's instructions in the words of the driver this process runs: the Dwarf's target
 * procedure is its system prompt's P2 (live_stacking, tele_visibility, star_sharpness), the
 * Seestar's is P3 (start_stacking / stop_stacking). One text for both had the Dwarf told to call
 * Seestar tools and skip its own steps.
 */
import { config } from '../config.js';
import { darkStep } from '../astro/acquisition/advise.js';

/** What the block says to collect with, and whether the target's settings still need measuring. */
export interface TargetSettings {
  filter?: string;
  gain?: number;
  subS?: number;
  /** the gain is the firmware's (a Seestar): not set */
  gainFixed?: boolean;
  /** the collection quality engine's say: measure after focusing, before the stack */
  measure?: 'needed' | 'more' | 'refresh';
  /** the target's catalog name, for acquisition_quality */
  name?: string;
  /** a dark master the settings still need, which the scope shoots itself (the Dwarf Mini) */
  dark?: { exposureS: number; gain: number; frames: number; minutes: number };
}

/**
 * The dark capture before the stack, when the block's settings have no master yet. Not when the
 * settings are still to be measured: the measurement's own apply line says whether a dark is needed.
 */
const darkFirst = (o: TargetSettings | undefined): string => (o?.dark && !o.measure ? `${darkStep(o.dark)}, ` : '');

/** The quality step between the focus and the stack. */
export const measureStep = (o: TargetSettings | undefined): string =>
  o?.measure
    ? `acquisition_quality action=measure target=${o.name ?? '<its name>'}${o.measure === 'refresh' ? ' refresh=true' : ''} (the target's settings are ${o.measure === 'needed' ? 'not measured yet' : o.measure === 'more' ? 'not settled' : 'measured under another sky'}: it shoots a few test cohorts without a dataset; poll action=status until done and collect with the settings it returns, not the ones below — run its apply line as given, a dark capture first when it has one), `
    : '';

export interface DriverSteps {
  /** the target procedure for a goto name, with the block's settings */
  target: (gotoName: string, o?: TargetSettings) => string;
  /** stop the running stack */
  stop: string;
  /** refocus while stacking: stop, focus again, collect again */
  refocus: string;
  /** what tells the agent a target is blocked */
  blockedBy: string;
  /** the duty's end */
  end: string;
  /** the focus-calibration block's procedure on its field */
  calibrate: (field: string) => string;
}

/** What every calibration ends with, for both drivers. */
const CAL_TAIL = (field: string) =>
  `focus_offsets action=calibrate field=${field} (bracketed sweeps through every filter, in the background); poll focus_offsets action=status until done — no stack, GoTo or focus meanwhile; the plan then moves on by itself. Clouded or blocked: focus_offsets action=skip reason=<why> (collection goes on without it; the planner tries another night)`;

/**
 * The focus step: the focus model's prediction, checked on one frame (focus_model action=apply), and
 * a sweep only when it says SWEEP — the calls it gives, centred for it. A sweep a target is a ~8 min
 * of Wi-Fi stills on the Dwarf and 21 full-resolution frames over the Seestar's tunnel, and under
 * passing cloud it is retried into the same cloud; the model takes one frame.
 */
const DWARF_FOCUS = 'focus_model action=apply (FOCUSED: go straight on; SWEEP: run exactly the calls it gives — autofocus mode=astro only when it names it, star_focus centred where it says, range=10 step=1, then star_sharpness)';
const SEESTAR_FOCUS = 'focus_model action=apply (FOCUSED: go straight on; SWEEP: run exactly the calls it gives — autofocus only when it names it, star_focus centred where it says, range=10 step=1)';

const DWARF: DriverSteps = {
  target: (n, o) => `run P2 on it: goto_target name=${n} one_click=true, the wide look (view_camera source=wide exposure_s=2: look at it yourself — cloud or something on the ground over the centre goes to P3 with that cause, nothing else run on it), tele_visibility, ${DWARF_FOCUS}, ${measureStep(o)}${darkFirst(o)}live_stacking action=start${o?.subS ? ` exposure=${o.subS}` : ''}${o?.gain !== undefined && !o.gainFixed ? ` gain=${o.gain}` : ''}${o?.filter ? ` filter=${o.filter}` : ''} (every step, in order)`,
  stop: 'live_stacking action=stop',
  refocus: `live_stacking action=stop, ${DWARF_FOCUS}, live_stacking action=start`,
  blockedBy: 'the wide look shows cloud or something on the ground over the centre, the tele_visibility frame shows no stars (looked at yourself, not the verdict alone), or the owner says so',
  end: 'live_stacking action=stop, park (move_motors pitch_deg=2.5), and transfer the night\'s sessions that are not in the library yet',
  calibrate: (f) => `live_stacking action=stop if a stack runs, then goto_target name=${f} one_click=true, the wide look (view_camera source=wide exposure_s=2, looked at yourself), tele_visibility, autofocus mode=astro, star_focus, then ${CAL_TAIL(f)}`,
};

const SEESTAR: DriverSteps = {
  target: (n, o) => {
    const f = o?.filter;
    return `run P3 on it: the settings${o?.subS ? ` (set_camera_setting setting=exposure value=${o.subS}${f ? `, filter ${f}` : ''})` : f ? ` (filter ${f})` : ''}, goto_target name=${n}${f ? ` lp_filter=${/^lp/i.test(f) ? 'true' : 'false'}` : ''}, the wide look (view_image source=wide stretch=true: look at it yourself — cloud or something on the ground over the centre goes to P2b with that cause, nothing else run on it), ${SEESTAR_FOCUS}, ${measureStep(o)}start_stacking (every step, in order)`;
  },
  stop: 'stop_stacking',
  refocus: `stop_stacking, ${SEESTAR_FOCUS}, start_stacking (the same stack continues)`,
  blockedBy: 'the wide look or a sub shows cloud or something on the ground, the tele_visibility frame shows no stars (looked at yourself, not the verdict alone), or the owner says so',
  end: "stop_stacking, park, and transfer the night's sessions that are not in the library yet",
  calibrate: (f) => `stop_stacking if a stack runs, then goto_target name=${f} lp_filter=false, the wide look (view_image source=wide stretch=true, looked at yourself), autofocus, star_focus, then ${CAL_TAIL(f)}`,
};

export const driverSteps = (driver: string = config.telescope.driver): DriverSteps => (driver === 'seestar' ? SEESTAR : DWARF);

/** The duty objective of a night-plan run, for this process's driver. */
export function planObjective(driver: string = config.telescope.driver): string {
  const d = driverSteps(driver);
  return [
    "Carry out tonight's night plan (the Plan tab) until its end, maximising collection quality and integration time on the owner's program targets. A target that is not centred, is not at the absolute best focus, or is collected with incorrect settings (exposure, gain, filter) is unusable and a complete waste of collection. The target procedure is how quality is collected: run every step of it on every target; time spent on its steps is never lost time.",
    `1. Every sample shows the plan's current block. Be on that target: ${d.target('<its goto name>')}. A mosaic block is worked panel by panel as its sample line says; autofocus at the block's start, not at each panel. Nothing is stacked before the plan starts; before that, get ready (connect, open the arm).`,
    `2. When the plan moves to the next block, ${d.stop} and move to its target the same way. Follow the plan rather than choosing targets yourself; night_plan action=now says what to do at any time. The target you are working is locked to the end of its block: forecast updates and re-solves plan around it.`,
    `3. If the target is blocked (${d.blockedBy}) or clouded, tell the plan: night_plan action=obscured target=<name> cause=obstruction|cloud, then go to the target it gives. night_plan action=alternates lists other parts of the sky; a cloud bank in one direction: night_plan action=sky_hold quadrant=N|E|S|W (held 15 min; still there after: file it again).`,
    "4. Collection quality is the planner's to drive: it decides, per target, whether the settings must be measured (never measured, not settled, stale after a few weeks, or measured under a very different sky) and which test cohorts to shoot, and puts the measure step into the target procedure above when it is due. Run it where it stands — after the focus, before the stack — wait for it (acquisition_quality action=status), and collect with the settings it returns. When the procedure has no measure step, the block's settings are already the measured ones (or the planner's stand-in). You may also re-measure a target yourself (acquisition_quality action=measure refresh=true) or submit more data (action=submit session=latest) whenever the sky, the Moon, the altitude or the subs give a reason: the engine re-solves from all of it.",
    "3b. Focus is the focus model's: focus_model action=apply on every target (and on a refocus) puts the focuser on the predicted best focus for the filter and the temperature and checks one frame there. FOCUSED: go straight on — no autofocus, no star_focus. SWEEP: run exactly the calls it gives (centred for you); the sweep is recorded and anchors the rest of the night. A star_focus answer says whether its sweep was recorded or set aside (cloud, a frame artefact): set aside with a confident model, use focus_model action=apply rather than sweeping again into the same sky.",
    "4b. A focus-calibration block (the planner schedules one in the night's first clear, steady stretch until this telescope's filter focus offsets are settled): its sample line gives the field near the zenith and the steps — run them; nothing is stacked in it. Once the offsets are known, every filter change moves the focuser by them on its own (the tool's answer says so), so a focus found through one filter stays the best through another.",
    '5. Record what matters for the owner in the journal (journal action=note): why a target was left, focus or tracking trouble, a change of settings and the measurement behind it.',
    `6. At the end of the duty: ${d.end}.`,
  ].join('\n');
}
