/**
 * The night's schedule: blocks of time from the plan's start (astronomical dusk) to its end (dawn),
 * each given to the target that makes the most of it.
 *
 * It is a dispatch scheduler, the kind observatories run (ACP Scheduler, N.I.N.A.'s Target
 * Scheduler): the night is cut into 10-minute slots, and every target gets a merit curve over them,
 * 0–1, the product of independent answers:
 *
 * - **altitude** — above the plan's minimum, the target's own, and the site's obstruction map in
 *   its direction; then √sin(alt), the airmass the light comes through;
 * - **field rotation** — an alt-az head loses its zenith (planner.keyholeWeight);
 * - **the Moon** — while it is up, a Lorentzian avoidance: the separation required is
 *   D / (1 + (days from full / W)²), D and W per filter class (wide for broadband, tight for a line
 *   filter), and what is left of a moonlit minute for this target through its glass (detect.ts);
 * - **the sky** — the hourly forecast: an hour below the plan's floor is advisory, not a wall —
 *   it is still scheduled (the forecast is often wrong, and a gap in the cloud is worth taking),
 *   at a fraction of its merit and with its expected yield scaled by the forecast, and the block
 *   says to check the sky (sky_check) and ask for an alternate if its target is clouded; poor
 *   seeing costs a galaxy or a planetary more than an emission nebula, poor transparency costs
 *   broadband more than a line filter.
 *
 * A target with a goal (the program, then the fillers in progress) whose need fits in a stretch of
 * the night is first given the stretch where it stands best, and is not started before it, so its
 * time is collected high in the sky.
 *
 * Walking the slots in order, each target is valued at the current slot as
 *   base × mean merit over the next minimum block × urgency,
 * where base is the owner's priority and how far it is from its goal (catalog fillers: their
 * planner score, scaled down), raised when its season is closing on what it still needs (its
 * usable time over the coming weeks, from how the sky shifts ~3.94 min a night), and urgency
 * rises as its remaining usable time tonight shrinks toward what it still needs (the one about
 * to set goes first). The running target is
 * kept unless another beats it by the hysteresis margin, and never before it has had its minimum
 * block, counted from when the scope went to it, across re-solves. The target being worked is
 * locked to the end of its block (SolveInput.lock): only a hold on it, a pin, its goal or its
 * leaving the sky ends that early. A switch costs the overhead (GoTo, centring, focus, learned from
 * the journal) before any integration counts. A target leaves when its goal is met, it sets, or a
 * hold takes it out.
 *
 * A target collected for SHO (night/sho.ts) is one target here, usable while either of its two filters
 * is: what the schedule gives it is then shared out between them (splitLegs), so that with what it has
 * already the two stand in the wanted ratio at the end of the night, with as few filter changes as that
 * takes and the broadband in the hours without moonlight (the narrowband has the others). Each part is a block of its own.
 *
 * Each block carries alternates in other quadrants of the sky, for when its target is blocked or
 * clouded, and every program target an outlook: planned tonight, collected, still to go, or why
 * it is not on tonight's plan.
 */
import * as sky from '../astro/sky.js';
import { keyholeWeight } from '../astro/planner.js';
import type { Horizon } from '../astro/horizon.js';
import type { HourConditions } from '../astro/weather.js';
import type { Mount } from '../astro/exposure.js';
import type { PlanSettings } from './program.js';
import { hm } from './clock.js';
import type { ShoLeg } from './sho.js';

export const SLOT_MIN = 10;
const SLOT_MS = SLOT_MIN * 60e3;
export const MOON_HORIZON = -0.8333;
const SYNODIC_DAYS = 29.53;
/** below this fraction of the required separation a moonlit slot is lost; at the requirement it is whole */
const MOON_HARD_FRACTION = 0.6;
/** degrees above the limit over which a rising target fades in */
const LIMIT_RAMP_DEG = 4;
const PRIORITY_VALUE: Record<number, number> = { 1: 0.5, 2: 0.75, 3: 1, 4: 1.5, 5: 2.25 };
/** a goal met with keepCollecting: valued at this fraction */
const KEEP_COLLECTING_VALUE = 0.3;
const URGENCY_WEIGHT = 0.6;
/** how much a closing season raises a program target's value (at need ≥ what its season still offers) */
const SEASON_WEIGHT = 0.8;
/** the season is looked at this far ahead, every SEASON_STEP_D nights */
const SEASON_DAYS = 90;
const SEASON_STEP_D = 10;
/** of the nights ahead, the fraction expected clear enough to use, and the share of one a target gets among the others */
export const CLEAR_NIGHTS = 0.45;
export const NIGHT_SHARE = 0.5;
/** the sidereal day is shorter than the solar: the sky at a clock time runs this much ahead each night */
const SIDEREAL_SHIFT_MS = 235.9e3;
/** seeing / transparency: 7Timer indices (1 best … 8 worst), the ramp's good and bad ends, and the most they cost */
const SEEING_GOOD = 4;
const SEEING_BAD = 7;
const TRANS_GOOD = 3;
const TRANS_BAD = 7;
const SEEING_MAX_COST = 0.3;
const TRANS_MAX_COST = 0.3;
/** a gap fill starts a new target only if it yields at least this many minutes after its switch */
const GAP_FILL_MIN_YIELD = 5;
/** a filler gets at most this much of one night */
const FILLER_CAP_MIN = 240;
/** how much a filler's value rises as it nears its goal (at the goal: this much more) */
const FILLER_PROGRESS_WEIGHT = 0.5;
/** a filler being collected keeps at least this much of its value (the capture rest can take its score to nothing) */
const FILLER_STARTED_FLOOR = 0.25;
/** a filler's window stays where it has at least this share of its best merit tonight; so does its claim over new fillers */
const FILLER_PEAK_SHARE = 0.9;
/** an alternate in the block's own quadrant must be this far around the sky to clear a vertical obstruction */
const OWN_QUADRANT_AZ_CLEAR = 15;
/** SHO, in slots: what a 10-min departure from the wanted narrowband time is worth, and a filter change on top of the time it takes */
const SHO_DEVIATION_COST = 2;
const SHO_CHANGE_COST = 1;
/** and a slot given to a filter that cannot be shot in it, or taken from the block being worked */
const SHO_FORBIDDEN = 50;
/** SHO's broadband half is not shot where moonlight leaves less than this of a minute: the narrowband has those hours */
const SHO_BROADBAND_MOON_FLOOR = 0.5;
/** alternates offered per block */
const ALTERNATES = 4;
/** an hour the forecast puts below the floor keeps this share of its merit (advisory: still planned, fillers and all) */
const CLOUDY_MERIT = 0.25;
/** a focus calibration wants seeing no worse than this (7Timer) */
const CAL_SEEING_OK = SEEING_BAD - 1;
/** and a clear sky: every slot of it at or above this observability (the clear window's, astro/weather.ts) */
const CAL_CLEAR_SKY = 60;

export type Quadrant = 'N' | 'E' | 'S' | 'W';
export const quadrantOf = (az: number): Quadrant => {
  const a = ((az % 360) + 360) % 360;
  return a >= 315 || a < 45 ? 'N' : a < 135 ? 'E' : a < 225 ? 'S' : 'W';
};

export interface Candidate {
  key: string;
  name: string;
  displayName: string;
  gotoName: string;
  raHours: number;
  decDeg: number;
  source: 'program' | 'filler';
  programId?: string;
  priority?: number;
  goalMin?: number;
  /** minutes already collected (the library, plus tonight's journal until it is transferred) */
  collectedMin?: number;
  keepCollecting?: boolean;
  minAltitude?: number;
  /** the filter it is planned through, as the planner chose it */
  filter?: string;
  /** a line filter: the narrowband Moon rule */
  narrowband?: boolean;
  /** what is left of a moonlit minute for it tonight (detect.moonlitKeep), 0–1 */
  moonKeep: number;
  /** a filler's planner score (0–100) */
  fillerScore?: number;
  type?: string;
  /** 0–1: how much its result depends on the seeing (detect.seeingSensitivity) */
  seeingSens?: number;
  notes?: string;
  /** shot as a mosaic: the scheduler sees one target; which panel comes next is get_next_mosaic_panel's */
  mosaic?: { projectId: string; panels: number; execution: 'panels' | 'native' };
  /** collected for SHO through two filters: goalMin and collectedMin are both halves', filter and narrowband are not used */
  sho?: { ratio: number } & Record<ShoLeg, LegNeed>;
}

/** One half of an SHO target. */
export interface LegNeed {
  filter: string;
  /** what is left of a moonlit minute through this filter, 0–1 */
  moonKeep: number;
  goalMin: number;
  collectedMin: number;
}

/** What the coming weeks hold for a target: its season, and the nights it should still take. */
export interface Season {
  /** integration minutes it can still expect, all nights ahead (clear fraction and share applied) */
  capacityMin: number;
  /** the last night ahead (YYYY-MM-DD) it is still usable for at least an hour */
  endsAround: string | null;
  /** clear nights it should take to finish, at what it gets on a usable night */
  nightsToGoal: number | null;
  /** 0–1: its need against what its season still offers */
  urgency: number;
}

/** Who asked for a hold. */
export type HoldBy = 'user' | 'agent' | 'autopilot';

export interface Hold {
  id: string;
  /** hold: obscured or unwanted for a while; skip: not tonight; pin: this target in this time; sky: a part of the sky is out */
  kind: 'hold' | 'skip' | 'pin' | 'sky';
  target?: string;
  displayName?: string;
  quadrant?: Quadrant;
  from: number;
  /** null: to the end of the night */
  until: number | null;
  reason: string;
  by: HoldBy;
  createdAt: number;
  cause?: 'obstruction' | 'cloud' | 'other';
  /** how the hold ends, in words ("rising (E): clear of the obstruction about 23:50") */
  note?: string;
  markedAlt?: number;
  markedAz?: number;
}

export interface Alternate {
  key: string;
  displayName: string;
  gotoName: string;
  raHours: number;
  decDeg: number;
  source: Candidate['source'];
  quadrant: Quadrant;
  az: number;
  alt: number;
  /** minutes it is usable from the block's start */
  usableMin: number;
  value: number;
  reason: string;
}

/** What the Tonight tab says of a target, for the hours of its block: can tonight's sky bring it up, does it fit, what subs. */
export interface TargetAdvice {
  framing: string;
  detect: string;
  detectReason: string;
  surfaceBrightness: number | null;
  sub: { subS: number; rangeS: [number, number] | null; subs: number; integrationMin: number; line: string } | null;
  /** the acquisition planner's capture settings for the block (astro/acquisition) */
  acquisition?: {
    device: string;
    filter: string;
    gain: number;
    subS: number;
    frames: number;
    ditherEverySubs: number;
    /** worst sky background over the block, % of the range above black */
    backgroundPct: number;
    coreClips: boolean;
    starSaturationMag: number;
    snrTonight: number;
    hoursToGood: number;
    suggestedGoalMin: number;
    /** sky noise² / read noise² at this sub (sub_length's swamp factor) against the one wanted, and the sub efficiency */
    swamp: number;
    swampWanted: number;
    efficiencyPct: number;
    line: string;
    /** the tool calls that apply the settings on this driver */
    apply: string;
    /** the dark master these settings still need, shot by the scope itself before the stack (the Dwarf Mini) */
    dark?: { exposureS: number; gain: number; frames: number; minutes: number } | null;
    /**
     * The collection quality engine (astro/acquisition/quality.ts): whether these settings were
     * measured on this target or are the model's stand-in until it is, and what to measure.
     */
    quality?: {
      status: 'established' | 'needed' | 'more' | 'refresh' | 'unsolvable';
      source: 'measured' | 'model';
      line: string;
      /** points to shoot after focusing (acquisition_quality action=measure), and roughly how long */
      points: number;
      aboutMin: number;
      measuredAt?: number;
    };
  };
}

export interface BlockTarget {
  key: string;
  name: string;
  displayName: string;
  gotoName: string;
  raHours: number;
  decDeg: number;
  source: Candidate['source'];
  programId?: string;
  filter?: string;
  /** which half of an SHO target the block collects, through `filter` */
  leg?: ShoLeg;
  notes?: string;
  advice?: TargetAdvice;
  mosaic?: Candidate['mosaic'];
}

/** The star field a focus calibration is measured on: rich, bright, near the zenith. */
export interface CalibrationField {
  name: string;
  displayName: string;
  gotoName: string;
  raHours: number;
  decDeg: number;
  /** its altitude at the block's start */
  altDeg: number;
}

/** What the plan's focus-calibration block is for. */
export interface BlockCalibration {
  field: CalibrationField;
  minutes: number;
  /** why it was put here (the first clear, steady stretch; or running now) */
  why: string;
  seeingIdx?: number;
  running?: boolean;
}

export interface Block {
  id: string;
  /** calibration: the filter focus offsets measured on a field near the zenith (no integration) */
  kind: 'target' | 'gap' | 'weather' | 'calibration';
  start: number;
  end: number;
  target?: BlockTarget;
  /** minutes at the block's start spent getting on target (0 when it continues the running one) */
  overheadMin: number;
  /** integration minutes it should yield */
  expectedMin: number;
  alt?: { start: number; end: number; max: number };
  az?: { start: number; end: number };
  quadrant?: Quadrant;
  moon?: { sepDeg: number; upMin: number; illumPct: number };
  /** mean forecast observability over the block, null without a forecast */
  sky: number | null;
  merit: number;
  pinned?: boolean;
  /** an earlier part of the night, kept from the plan in force then */
  past?: boolean;
  /** the forecast has (part of) the block below the plan's floor: advisory, the block is still planned */
  clouds?: { cloudyMin: number; sky: number | null; floor: number; advisory: string };
  reason: string;
  alternates: Alternate[];
  /** a calibration block: the field and why it is here */
  calibration?: BlockCalibration;
}

export interface TargetOutlook {
  key: string;
  programId?: string;
  displayName: string;
  gotoName: string;
  source: Candidate['source'];
  priority?: number;
  goalMin?: number;
  collectedMin: number;
  plannedMin: number;
  remainingMin: number | null;
  /** minutes it is usable tonight (up, clear of the Moon, forecast-clear) */
  usableMin: number;
  status: 'scheduled' | 'complete' | 'not-up' | 'moon' | 'weather' | 'held' | 'outcompeted' | 'disabled' | 'waiting';
  reason: string;
  bestFrom: number | null;
  bestUntil: number | null;
  season?: Season;
  /** an SHO target's two halves, plannedMin tonight */
  legs?: Array<{ leg: ShoLeg; filter: string; goalMin: number; collectedMin: number; plannedMin: number }>;
}

export interface SlotInfo {
  t: number;
  sunAlt: number;
  moonAlt: number;
  /** forecast observability 0–100, null without a forecast */
  sky: number | null;
  /** the forecast has this slot below the plan's floor (advisory) */
  cloudy?: boolean;
  seeingIdx?: number;
  transparencyIdx?: number;
  temperatureC?: number;
}

export interface SolveInput {
  site: sky.Site;
  start: Date;
  end: Date;
  /** schedule from here (now, during the night); the window's start otherwise */
  from?: Date;
  candidates: Candidate[];
  settings: PlanSettings;
  overheadMin: number;
  efficiency: number;
  holds?: Hold[];
  horizon?: Horizon;
  conditions?: (t: Date) => HourConditions | undefined;
  mount?: Mount;
  /** the target the scope is on now, and since when (it is continued without a switch cost) */
  current?: { key: string; since: number; leg?: ShoLeg } | null;
  /** the target being worked stays until this time, whatever else the solve finds (it must be `current`) */
  lock?: { key: string; until: number; leg?: ShoLeg } | null;
  /**
   * The block the plan in force has now, when a routine re-solve comes: with no session running on it (cloud, a
   * closed roof, still centring) it keeps its minimum length all the same, to its planned end at the most.
   */
  planned?: { key: string; start: number; end: number; leg?: ShoLeg } | null;
  /** the next block of the plan in force: on a routine re-solve its target holds it by the hysteresis margin */
  incumbent?: { key: string; start: number; end: number } | null;
  /** program targets that are in the program but not candidates tonight, with why */
  excluded?: Array<Pick<TargetOutlook, 'key' | 'programId' | 'displayName' | 'gotoName' | 'priority' | 'goalMin' | 'collectedMin' | 'status' | 'reason'>>;
  /** blocks before `from` kept from the plan in force then */
  history?: Block[];
  idPrefix?: string;
  /** the observer's zone, for the times in the reasons */
  timezone?: string;
  /**
   * A focus calibration the device still needs (the filter focus offsets): a block of `minutes` in
   * the night's first stretch that is clear and steady, on the field `fieldAt` gives for its start.
   * `running`: it is under way now, placed from `from` for the minutes it has left, whatever the sky.
   */
  calibration?: { minutes: number; running?: boolean; fieldAt: (t: number) => CalibrationField | null } | null;
}

export interface Solved {
  slots: SlotInfo[];
  /** the altitude of each scheduled or program target at every slot, degrees (the Plan tab's chart) */
  tracks: Array<{ key: string; displayName: string; source: Candidate['source']; alt: number[] }>;
  blocks: Block[];
  outlook: TargetOutlook[];
  moon: { illumPct: number; daysFromFull: number };
  notes: string[];
}

interface Curve {
  c: Candidate;
  merit: Float64Array;
  /** merit for placing a goal's window: altitude, rotation and Moon; the forecast only where it is below the floor (hourly steps above it must not outweigh the arc) */
  place: Float64Array;
  alt: Float64Array;
  az: Float64Array;
  moonSep: Float64Array;
  /** up and above every limit, whatever the Moon and sky */
  geom: Uint8Array;
  /** geom and the Moon allows it */
  geomMoon: Uint8Array;
  season: Season | null;
  /** an SHO target's two halves, each through its own filter */
  legs?: Record<ShoLeg, Curve>;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
/** A catalog filler with integration towards its goal, and more still to collect: finished before a new one begins. */
export const fillerInProgress = (c: Candidate): boolean => c.source === 'filler' && (c.collectedMin ?? 0) > 0 && (c.goalMin ?? 0) > (c.collectedMin ?? 0);
const ramp = (idx: number, good: number, bad: number) => clamp01((idx - good) / (bad - good));
const r1 = (x: number) => Math.round(x * 10) / 10;

/** Days from full Moon from its illuminated fraction (0 new … 1 full). */
export function daysFromFull(illum: number): number {
  const phaseDeg = (Math.acos(Math.max(-1, Math.min(1, 1 - 2 * illum))) * 180) / Math.PI; // 0 new … 180 full
  return ((180 - phaseDeg) / 360) * SYNODIC_DAYS;
}

/** The separation the Moon avoidance asks for, degrees. */
export function moonRequiredSep(rule: { distanceDeg: number; widthDays: number }, dFull: number): number {
  return rule.distanceDeg / (1 + (dFull / rule.widthDays) ** 2);
}

/** 0–1: what the Moon leaves of a slot for a target at this separation. */
export function moonFactor(sepDeg: number, requiredDeg: number, keep: number): number {
  const sepQ = sepDeg >= requiredDeg ? 1 : sepDeg <= requiredDeg * MOON_HARD_FRACTION ? 0 : (sepDeg - requiredDeg * MOON_HARD_FRACTION) / (requiredDeg * (1 - MOON_HARD_FRACTION));
  return sepQ * clamp01(keep);
}

/**
 * A target's season from tonight on: on night N the sky at a clock time is tonight's sky
 * N × 3.94 min later, so tonight's window is sampled shifted by that (the window's own length
 * and the Moon are taken as tonight's; the Moon averages out over a month). Each night's usable
 * minutes become integration through the clear-night fraction and a target's share of a night.
 */
export function seasonOf(input: Pick<SolveInput, 'site' | 'start' | 'end' | 'settings' | 'horizon' | 'efficiency' | 'timezone'>, c: Candidate): Season {
  const { site, settings, horizon } = input;
  const step = 20 * 60e3;
  // the night's date where the observer is: west of Greenwich dusk already falls on the next UTC date
  const nightDate = (d: number) => sky.localDate(new Date(input.start.getTime() + d * 86_400e3), input.timezone ?? 'UTC');
  let capacity = 0;
  let endsAround: string | null = null;
  let perUsableNight = 0;
  let usableNights = 0;
  for (let d = 0; d <= SEASON_DAYS; d += SEASON_STEP_D) {
    let min = 0;
    for (let t = input.start.getTime(); t < input.end.getTime(); t += step) {
      const aa = sky.altAz(site, c.raHours, c.decDeg, new Date(t + d * SIDEREAL_SHIFT_MS));
      const lim = Math.max(settings.minAltitude, c.minAltitude ?? 0, settings.useHorizon && horizon ? horizon.limit(aa.azimuth) : 0);
      if (aa.altitude >= lim) min += step / 60e3;
    }
    const yieldMin = Math.min(min, 6 * 60) * input.efficiency * NIGHT_SHARE;
    if (d > 0) capacity += yieldMin * CLEAR_NIGHTS * SEASON_STEP_D;
    if (min >= 60) {
      endsAround = nightDate(d);
      perUsableNight += yieldMin;
      usableNights++;
    }
  }
  const need = Math.max(0, (c.goalMin ?? 0) - (c.collectedMin ?? 0));
  const per = usableNights ? perUsableNight / usableNights : 0;
  return {
    capacityMin: Math.round(capacity),
    endsAround: endsAround && endsAround !== nightDate(SEASON_DAYS) ? endsAround : null,
    nightsToGoal: need <= 0 ? 0 : per > 0 ? Math.ceil(need / per) : null,
    urgency: need <= 0 ? 0 : capacity <= 0 ? 1 : clamp01(need / capacity),
  };
}

const currentKeyOf = (input: SolveInput) => input.current?.key ?? null;

function slotsOf(input: SolveInput): SlotInfo[] {
  const { site, start, end, conditions, settings } = input;
  const out: SlotInfo[] = [];
  for (let t = start.getTime(); t < end.getTime(); t += SLOT_MS) {
    const mid = new Date(Math.min(t + SLOT_MS / 2, end.getTime()));
    const c = settings.useForecast ? conditions?.(mid) : undefined;
    const obs = c && Number.isFinite(c.observability) ? Math.round(c.observability) : null;
    out.push({
      t,
      sunAlt: r1(sky.bodyAlt(site, 'Sun', mid)),
      moonAlt: r1(sky.bodyAlt(site, 'Moon', mid)),
      sky: obs,
      cloudy: obs !== null && obs < settings.weatherMinScore ? true : undefined,
      seeingIdx: c?.seeingIdx,
      transparencyIdx: c?.transparencyIdx,
      temperatureC: c?.temperatureC,
    });
  }
  return out;
}

const fromOf = (input: SolveInput) => Math.max(input.start.getTime(), input.from?.getTime() ?? input.start.getTime());
/** The slot the schedule begins in. */
const firstSlot = (input: SolveInput, slots: SlotInfo[]) => Math.max(0, slots.findIndex((s) => s.t + SLOT_MS > fromOf(input)));

/**
 * The curve of an SHO target from those of its halves. A slot is usable while a half that still needs
 * time can be shot in it, and is worth what they make of it by what each still needs. The hours only
 * one half can use (the Moon is up: the narrowband) count no longer than that half needs them, or a
 * moonlit week would collect nothing but Hα and OIII.
 */
function joinLegs(input: SolveInput, slots: SlotInfo[], c: Candidate, legs: Record<ShoLeg, Curve>): Curve {
  const { narrowband: nb, broadband: bb } = legs;
  const sho = c.sho!;
  const n = slots.length;
  const first = firstSlot(input, slots);
  const left = { narrowband: Math.max(0, sho.narrowband.goalMin - sho.narrowband.collectedMin), broadband: Math.max(0, sho.broadband.goalMin - sho.broadband.collectedMin) };
  const met = !left.narrowband && !left.broadband;
  const slotYield = SLOT_MIN * input.efficiency;
  if (met && c.keepCollecting) {
    // past the goal each half goes on as far as the other can follow
    const tonight = (cv: Curve) => cv.merit.slice(first).filter((m) => m > 0).length * slotYield;
    left.narrowband = Math.max(0, (sho.broadband.collectedMin + tonight(bb)) / sho.ratio - sho.narrowband.collectedMin);
    left.broadband = Math.max(0, (sho.narrowband.collectedMin + tonight(nb)) * sho.ratio - sho.broadband.collectedMin);
  }
  const cv: Curve = { ...nb, c, merit: new Float64Array(n), place: new Float64Array(n), geomMoon: new Uint8Array(n), legs };
  const only: Record<ShoLeg, number[]> = { narrowband: [], broadband: [] };
  for (let i = 0; i < n; i++) {
    const wn = nb.merit[i] > 0 ? left.narrowband : 0;
    const wb = bb.merit[i] > 0 ? left.broadband : 0;
    cv.geomMoon[i] = (left.narrowband > 0 || !left.broadband) && nb.geomMoon[i] ? 1 : (left.broadband > 0 || !left.narrowband) && bb.geomMoon[i] ? 1 : 0;
    if (!(wn + wb > 0)) continue;
    cv.merit[i] = (wn * nb.merit[i] + wb * bb.merit[i]) / (wn + wb);
    cv.place[i] = (wn * nb.place[i] + wb * bb.place[i]) / (wn + wb);
    if (i >= first && !(wn > 0 && wb > 0)) only[wn > 0 ? 'narrowband' : 'broadband'].push(i);
  }
  const minBlock = Math.max(1, Math.round(input.settings.minBlockMin / SLOT_MIN));
  // the scope is on it: the hours it keeps are the next ones
  const onIt = input.current?.key === c.key || input.planned?.key === c.key;
  for (const leg of ['narrowband', 'broadband'] as const) {
    const at = only[leg];
    const keep = Math.max(minBlock, Math.ceil((left[leg] / input.efficiency + input.overheadMin) / SLOT_MIN));
    if (at.length <= keep) continue;
    let best = 0;
    let bestSum = -1;
    for (let s = 0; s + keep <= at.length && !(onIt && s > 0); s++) {
      let sum = 0;
      for (let k = s; k < s + keep; k++) sum += cv.place[at[k]];
      if (sum > bestSum) {
        bestSum = sum;
        best = s;
      }
    }
    at.forEach((i, k) => {
      if (k < best || k >= best + keep) cv.merit[i] = cv.place[i] = 0;
    });
  }
  return cv;
}

function curves(input: SolveInput, slots: SlotInfo[], illum: number): Curve[] {
  const { site, settings, horizon, mount = 'alt-az' } = input;
  const dFull = daysFromFull(illum);
  const moonPos = slots.map((s) => sky.bodyRaDec(site, 'Moon', new Date(s.t + SLOT_MS / 2)));
  const curveOf = (c: Candidate, moonFloor = 0): Curve => {
    const n = slots.length;
    const cv: Curve = { c, merit: new Float64Array(n), place: new Float64Array(n), alt: new Float64Array(n), az: new Float64Array(n), moonSep: new Float64Array(n), geom: new Uint8Array(n), geomMoon: new Uint8Array(n), season: null };
    const rule = c.narrowband ? settings.moonNarrowband : settings.moonBroadband;
    const req = moonRequiredSep(rule, dFull);
    for (let i = 0; i < n; i++) {
      const s = slots[i];
      const when = new Date(s.t + SLOT_MS / 2);
      const aa = sky.altAz(site, c.raHours, c.decDeg, when);
      cv.alt[i] = aa.altitude;
      cv.az[i] = aa.azimuth;
      const lim = Math.max(settings.minAltitude, c.minAltitude ?? 0, settings.useHorizon && horizon ? horizon.limit(aa.azimuth) : 0);
      const sep = sky.separationDeg(c.raHours, c.decDeg, moonPos[i].raHours, moonPos[i].decDeg);
      cv.moonSep[i] = sep;
      if (aa.altitude < lim) continue;
      cv.geom[i] = 1;
      const altQ = clamp01((aa.altitude - lim) / LIMIT_RAMP_DEG + 0.25) * Math.sqrt(Math.max(0, Math.sin((aa.altitude * Math.PI) / 180)));
      const kh = keyholeWeight(aa.altitude, mount);
      const lit = settings.moonAvoidance && s.moonAlt > MOON_HORIZON ? moonFactor(sep, req, c.moonKeep) : 1;
      const moonQ = lit < moonFloor ? 0 : lit;
      if (moonQ > 0) cv.geomMoon[i] = 1;
      // below the floor is advisory: the hour stays plannable, worth a fraction of a clear one
      const wxQ = s.sky === null ? 1 : (0.4 + 0.6 * (s.sky / 100)) * (s.cloudy ? CLOUDY_MERIT : 1);
      const seeQ = s.seeingIdx === undefined ? 1 : 1 - SEEING_MAX_COST * (c.seeingSens ?? 0.4) * ramp(s.seeingIdx, SEEING_GOOD, SEEING_BAD);
      const trQ = s.transparencyIdx === undefined ? 1 : 1 - TRANS_MAX_COST * (c.narrowband ? 0.4 : 1) * ramp(s.transparencyIdx, TRANS_GOOD, TRANS_BAD);
      cv.merit[i] = altQ * kh * moonQ * wxQ * seeQ * trQ;
      cv.place[i] = altQ * kh * moonQ * (s.cloudy ? CLOUDY_MERIT : 1);
    }
    return cv;
  };
  return input.candidates.map((c) => {
    const through = (leg: ShoLeg) => curveOf({ ...c, filter: c.sho![leg].filter, narrowband: leg === 'narrowband', moonKeep: c.sho![leg].moonKeep }, leg === 'broadband' ? SHO_BROADBAND_MOON_FLOOR : 0);
    const cv = c.sho ? joinLegs(input, slots, c, { narrowband: through('narrowband'), broadband: through('broadband') }) : curveOf(c);
    if (c.source === 'program') cv.season = seasonOf(input, c);
    return cv;
  });
}

/** A target's value to the plan before its hours are weighed: the owner's priority and how far it is from its goal (with its season), a filler's planner score scaled down. */
function baseValue(cv: Curve, settings: PlanSettings): number {
  const c = cv.c;
  if (c.source === 'filler') {
    const score = clamp01((c.fillerScore ?? 50) / 100);
    if (!fillerInProgress(c)) return settings.fillerWeight * score;
    const done = clamp01((c.collectedMin ?? 0) / (c.goalMin ?? 1));
    return settings.fillerWeight * Math.min(1, Math.max(FILLER_STARTED_FLOOR, score) * (1 + FILLER_PROGRESS_WEIGHT * done));
  }
  const p = PRIORITY_VALUE[c.priority ?? 3] ?? 1;
  const goal = c.goalMin ?? 0;
  const left = Math.max(0, goal - (c.collectedMin ?? 0));
  if (left <= 0) return c.keepCollecting ? p * KEEP_COLLECTING_VALUE : 0;
  return p * (0.6 + 0.4 * clamp01(goal ? left / goal : 1)) * (1 + SEASON_WEIGHT * (cv.season?.urgency ?? 0));
}

/** What the plan can do with one candidate tonight, by the same scoring the scheduler uses. */
export interface CandidateRank {
  key: string;
  /** minutes it is usable from `from` to the end (up, clear of obstructions and holds, the Moon allowing it; hours the forecast puts below the floor count, at their lower merit) */
  usableMin: number;
  /** its longest usable run */
  bestFrom: number | null;
  bestUntil: number | null;
  /** mean merit (0–1) over its usable slots: altitude, rotation, Moon, sky */
  meanMerit: number;
  /** mean forecast observability over its usable slots, null without a forecast */
  sky: number | null;
  /** base value × mean merit × its usable share of the night: how much the plan wants it tonight */
  value: number;
  /** why it is not usable at all, when it is not */
  why: string | null;
}

/**
 * Every candidate of a solve ranked by what the plan could do with it tonight, from `from`: the
 * merit curves and the base value the scheduler itself uses, so a list built from this agrees with
 * the plan (whatever it scheduled ranks among the best of it).
 */
export function rankCandidates(input: SolveInput): CandidateRank[] {
  const illum = sky.moonState(input.site, new Date((input.start.getTime() + input.end.getTime()) / 2)).illuminationPercent / 100;
  const slots = slotsOf(input);
  const first = firstSlot(input, slots);
  const holds = input.holds ?? [];
  const nightMin = Math.max(SLOT_MIN, (slots.length - first) * SLOT_MIN);
  return curves(input, slots, illum).map((cv) => {
    let n = 0;
    let sum = 0;
    let skySum = 0;
    let skyN = 0;
    let run = 0;
    let runFrom = 0;
    let best = 0;
    let bestFrom: number | null = null;
    let bestUntil: number | null = null;
    for (let i = first; i < slots.length; i++) {
      const ok = cv.merit[i] > 0 && !heldAt(holds, cv, i, slots[i].t);
      if (!ok) {
        run = 0;
        continue;
      }
      n++;
      sum += cv.merit[i];
      if (slots[i].sky !== null) {
        skySum += slots[i].sky!;
        skyN++;
      }
      if (!run) runFrom = slots[i].t;
      run++;
      if (run > best) {
        best = run;
        bestFrom = runFrom;
        bestUntil = Math.min(slots[i].t + SLOT_MS, input.end.getTime());
      }
    }
    const usableMin = n * SLOT_MIN;
    const meanMerit = n ? sum / n : 0;
    const geom = cv.geom.slice(first).some(Boolean);
    const moon = cv.geomMoon.slice(first).some(Boolean);
    const why = n ? null : !geom ? 'not above the limits (minimum altitude, obstructions) in the plan window' : !moon ? 'the Moon is too close whenever it is up' : 'held whenever it is up';
    return {
      key: cv.c.key,
      usableMin,
      bestFrom,
      bestUntil,
      meanMerit: Math.round(meanMerit * 100) / 100,
      sky: skyN ? Math.round(skySum / skyN) : null,
      value: Math.round(baseValue(cv, input.settings) * meanMerit * Math.min(1, usableMin / Math.min(nightMin, Math.max(input.settings.minBlockMin, 1) * 3)) * 1000) / 1000,
      why,
    };
  });
}

/** Whether a hold takes a target (or the patch of sky it is in) out of a slot. */
function heldAt(holds: Hold[], cv: Curve, i: number, t: number): Hold | null {
  for (const h of holds) {
    if (h.kind === 'pin') continue;
    if (t + SLOT_MS <= h.from || (h.until !== null && t >= h.until)) continue;
    if (h.kind === 'sky') {
      if (h.quadrant && quadrantOf(cv.az[i]) === h.quadrant) return h;
      continue;
    }
    if (h.target && h.target === cv.c.key) return h;
  }
  return null;
}

interface Run {
  cv: Curve;
  startIdx: number;
  endIdx: number; // exclusive
  overheadMin: number;
  expectedMin: number;
  pinned: boolean;
  /** slots it has already run before this solve (the running target's), towards its minimum block */
  ranSlots?: number;
  /** a planned block nothing has started yet: its minimum length holds until here at the most */
  keepUntil?: number;
  /** placed by the gap fill: a stretch no minimum block fitted */
  gapFill?: boolean;
  /** the slot from which the gap fill carried it on past where the plan ended it */
  extendedFrom?: number;
  /** an SHO target's run: the half it collects (after splitLegs) */
  leg?: ShoLeg;
}

export function solveNight(input: SolveInput): Solved {
  const { site, settings } = input;
  const notes: string[] = [];
  const mid = new Date((input.start.getTime() + input.end.getTime()) / 2);
  const illum = sky.moonState(site, mid).illuminationPercent / 100;
  const allSlots = slotsOf(input);
  const hhmm = (t: number | null) => (t === null ? '–' : hm(t, input.timezone));
  const from = fromOf(input);
  const firstIdx = firstSlot(input, allSlots);
  const cvs = curves(input, allSlots, illum);
  const holds = input.holds ?? [];
  const n = allSlots.length;
  const minBlockSlots = Math.max(1, Math.round(settings.minBlockMin / SLOT_MIN));
  const maxBlockSlots = settings.maxBlockMin > 0 ? Math.max(minBlockSlots, Math.round(settings.maxBlockMin / SLOT_MIN)) : Infinity;
  const slotYield = SLOT_MIN * input.efficiency;
  /** what a slot yields of a clear one: an hour the forecast puts below the floor is expected to give its observability's share */
  // a slot counts only its minutes inside [from, end): the window's 4-min tail, or a re-solve in the middle of a slot, is not 10 min of sky
  const slotW = allSlots.map((s) => (s.cloudy ? clamp01((s.sky ?? 0) / 100) : 1) * clamp01((Math.min(input.end.getTime(), s.t + SLOT_MS) - Math.max(from, s.t)) / SLOT_MS));

  // what each target still needs tonight, in integration minutes
  const remaining = new Map<Curve, number>();
  for (const cv of cvs) {
    const c = cv.c;
    if (c.source === 'filler') remaining.set(cv, fillerInProgress(c) ? Math.min(FILLER_CAP_MIN, (c.goalMin ?? 0) - (c.collectedMin ?? 0)) : FILLER_CAP_MIN);
    else {
      const left = Math.max(0, (c.goalMin ?? 0) - (c.collectedMin ?? 0));
      // collecting on past the goal: once tonight meets it, it goes on at the kept-collecting value (below)
      remaining.set(cv, left > 0 ? left + (c.keepCollecting ? FILLER_CAP_MIN : 0) : c.keepCollecting ? FILLER_CAP_MIN : 0);
    }
  }
  const remainingAtStart = new Map(remaining);
  /** a program target collecting on past its goal whose goal tonight has met (need: what it still has to go of tonight's cap) */
  const metTonight = (cv: Curve, need: number) => {
    const c = cv.c;
    const left = Math.max(0, (c.goalMin ?? 0) - (c.collectedMin ?? 0));
    return c.source === 'program' && !!c.keepCollecting && left > 0 && (remainingAtStart.get(cv) ?? 0) - need >= left;
  };
  // who still wanted time before the night was handed out: what a gap is explained against
  const wanted = cvs.filter((cv) => (remaining.get(cv) ?? 0) > 0);
  const goalsMet = cvs.filter((cv) => cv.c.source === 'program' && !(remaining.get(cv) ?? 0)).length;
  const usable = (cv: Curve, i: number) => cv.merit[i] > 0 && !heldAt(holds, cv, i, allSlots[i].t);
  /** integration minutes still to be had for a target from slot i to the end */
  const available = (cv: Curve, i: number) => {
    let k = 0;
    for (let j = i; j < n; j++) if (usable(cv, j)) k += slotW[j];
    return k * slotYield;
  };
  const base = (cv: Curve) => baseValue(cv, settings);

  // pinned blocks first: they are the owner's (or the agent's) word
  const pins: Run[] = [];
  for (const h of holds.filter((x) => x.kind === 'pin' && x.target)) {
    const cv = cvs.find((x) => x.c.key === h.target);
    if (!cv) continue;
    // a pin that starts after the window is not tonight's (findIndex's -1 must not become "from now")
    const a0 = allSlots.findIndex((s) => s.t + SLOT_MS > h.from);
    if (a0 < 0) continue;
    const a = Math.max(firstIdx, a0);
    const until = h.until ?? input.end.getTime();
    let b = allSlots.findIndex((s) => s.t >= until);
    if (b < 0) b = n;
    if (a < 0 || b <= a) continue;
    pins.push({ cv, startIdx: a, endIdx: b, overheadMin: 0, expectedMin: 0, pinned: true });
  }
  const pinnedAt = (i: number) => pins.find((p) => i >= p.startIdx && i < p.endIdx) ?? null;

  // the running target goes on from where it is: it is not a new block that has to earn its place
  // (not before the night has started: what the scope is doing while it gets ready is not the plan's)
  const runningCv = from > input.start.getTime() && input.current ? (cvs.find((x) => x.c.key === input.current!.key) ?? null) : null;
  const ranSlots = (since: number) => Math.max(0, Math.floor((from - since) / SLOT_MS));
  const canGoOn = (cv: Curve, since: number) => firstIdx < n && usable(cv, firstIdx) && !pinnedAt(firstIdx) && ((remaining.get(cv) ?? 0) > 0 || ranSlots(since) < minBlockSlots);
  const running = runningCv && canGoOn(runningCv, input.current!.since) ? runningCv : null;
  // nothing is running: the plan's own block of now is still a block, or every forecast would cut it and start another
  const planned = !running && input.planned && from > input.start.getTime() && input.planned.end > from ? input.planned : null;
  const plannedCv = planned ? (cvs.find((x) => x.c.key === planned.key) ?? null) : null;
  const kept = planned && plannedCv && canGoOn(plannedCv, planned.start) ? plannedCv : null;
  const lock = running && input.lock?.key === running.c.key ? input.lock : null;
  const lockedAt = (i: number) => !!lock && allSlots[i].t < lock.until;

  // the focus calibration: the soonest stretch of its length that is clear (not merely above the plan's
  // floor) with seeing that is not bad, outside the pins and the lock. A night with no clear stretch has none.
  const cal = placeCalibration();
  const calAt = (i: number) => !!cal && i >= cal.a && i < cal.b;
  function placeCalibration(): { a: number; b: number; field: CalibrationField; seeingIdx?: number; why: string; running?: boolean } | null {
    const c = input.calibration;
    if (!c || c.minutes <= 0 || firstIdx >= n) return null;
    const len = Math.max(1, Math.ceil(c.minutes / SLOT_MIN));
    const fieldOf = (a: number) => c.fieldAt(Math.max(allSlots[a].t, from));
    if (c.running) {
      const f = fieldOf(firstIdx);
      return f ? { a: firstIdx, b: Math.min(n, firstIdx + len), field: f, running: true, why: 'under way' } : null;
    }
    const seeing = (a: number, b: number) => {
      const xs = allSlots.slice(a, b).map((x) => x.seeingIdx).filter((x): x is number => x !== undefined);
      return xs.length ? Math.max(...xs) : undefined;
    };
    for (let a = firstIdx; a + len <= n; a++) {
      let ok = true;
      for (let j = a; j < a + len && ok; j++) {
        const x = allSlots[j];
        ok = !pinnedAt(j) && !lockedAt(j) && (x.sky === null || x.sky >= CAL_CLEAR_SKY) && (x.seeingIdx === undefined || x.seeingIdx <= CAL_SEEING_OK);
      }
      if (!ok) continue;
      const f = fieldOf(a);
      if (!f) continue;
      const see = seeing(a, a + len);
      const sky = allSlots.slice(a, a + len).map((x) => x.sky).filter((x): x is number => x !== null);
      const why = see === undefined && !sky.length
        ? "no forecast: the night's first slot"
        : `the night's first clear stretch${see !== undefined ? ` (seeing ${see}/8)` : ''}${sky.length ? `, sky ${Math.min(...sky)}/100 or better` : ''}`;
      return { a, b: a + len, field: f, seeingIdx: see, why };
    }
    notes.push('focus calibration due, but no clear stretch of its length tonight: collection goes on without it');
    return null;
  }

  // Where each goal's time belongs: walking the night forward alone would take a target the moment it
  // clears, low in the sky, when what it needs fits in its best hours. The program first, then the
  // fillers in progress, most valued first: each gets the contiguous stretch of its need with the most
  // merit, and until then the sky goes to whatever else stands best. A target that needs more than any
  // stretch it has tonight gets no window: it takes all it can, as it comes.
  const opensAt = new Map<Curve, number>();
  const taken = new Uint8Array(n);
  for (const p of pins) taken.fill(1, p.startIdx, p.endIdx);
  if (cal) taken.fill(1, cal.a, cal.b);
  // what the lock holds is not there for the other targets' windows
  for (let i = firstIdx; running && i < n && lockedAt(i) && usable(running, i) && !pinnedAt(i); i++) taken[i] = 1;
  const programFirst = (cv: Curve) => (cv.c.source === 'program' ? 0 : 1);
  const withGoals = cvs.filter((cv) => (cv.c.source === 'program' || fillerInProgress(cv.c)) && (remaining.get(cv) ?? 0) > 0 && cv.c.key !== currentKeyOf(input) && cv !== kept).sort((a, b) => programFirst(a) - programFirst(b) || base(b) - base(a));
  const peakOf = new Map<Curve, number>();
  for (const cv of cvs) {
    let peak = 0;
    for (let j = firstIdx; j < n; j++) if (usable(cv, j)) peak = Math.max(peak, cv.place[j]);
    peakOf.set(cv, peak);
  }
  const nearPeak = (cv: Curve, i: number) => cv.place[i] > 0 && cv.place[i] >= FILLER_PEAK_SHARE * (peakOf.get(cv) ?? 0);
  for (const cv of withGoals) {
    // the window is for the goal: what a target collecting on past it takes beyond comes after, at the kept-collecting value
    const goalLeft = cv.c.source === 'program' && cv.c.keepCollecting && (cv.c.goalMin ?? 0) > (cv.c.collectedMin ?? 0) ? (cv.c.goalMin ?? 0) - (cv.c.collectedMin ?? 0) : (remaining.get(cv) ?? 0);
    const wallMin = goalLeft / input.efficiency + input.overheadMin;
    let len = Math.min(maxBlockSlots, Math.max(minBlockSlots, Math.ceil(wallMin / SLOT_MIN)));
    const isFiller = cv.c.source === 'filler';
    if (isFiller) {
      // a filler keeps to its own good hours, and takes what is left of them when the program has the rest
      let near = 0;
      for (let j = firstIdx; j < n; j++) if (usable(cv, j) && nearPeak(cv, j)) near++;
      len = Math.min(len, Math.max(minBlockSlots, near));
    }
    let bestStart = -1;
    for (;;) {
      let bestSum = 0;
      for (let s = firstIdx; s + len <= n; s++) {
        let sum = 0;
        let ok = true;
        for (let j = s; j < s + len && ok; j++) {
          ok = !taken[j] && usable(cv, j);
          sum += cv.place[j];
        }
        if (ok && sum > bestSum) {
          bestSum = sum;
          bestStart = s;
        }
      }
      if (bestStart >= 0 || !isFiller || len <= minBlockSlots) break;
      len--;
    }
    if (bestStart < 0) continue;
    taken.fill(1, bestStart, bestStart + len);
    opensAt.set(cv, bestStart);
  }

  const runs: Run[] = [];
  const st: { cur: Run | null } = { cur: running ? { cv: running, startIdx: firstIdx, endIdx: firstIdx, overheadMin: 0, expectedMin: 0, pinned: false, ranSlots: ranSlots(input.current!.since) }
    : kept ? { cv: kept, startIdx: firstIdx, endIdx: firstIdx, overheadMin: input.overheadMin, expectedMin: 0, pinned: false, ranSlots: ranSlots(planned!.start), keepUntil: planned!.end } : null };
  const currentKey = input.current?.key ?? null;
  // only the slots its target is up in yield: a pin can hold a target below the limits (the owner's word), and those minutes are not integration
  const yieldOf = (r: Run, slots: number) => {
    let k = 0;
    for (let j = r.startIdx; j < r.startIdx + slots && j < n; j++) if (r.cv.merit[j] > 0) k += slotW[j];
    return Math.max(0, k * SLOT_MIN - r.overheadMin) * input.efficiency;
  };
  const close = () => {
    if (!st.cur) return;
    // the running target, replaced in the very first slot: it has no block
    if (st.cur.endIdx <= st.cur.startIdx) {
      st.cur = null;
      return;
    }
    st.cur.expectedMin = yieldOf(st.cur, st.cur.endIdx - st.cur.startIdx);
    remaining.set(st.cur.cv, Math.max(0, (remaining.get(st.cur.cv) ?? 0) - st.cur.expectedMin));
    runs.push(st.cur);
    st.cur = null;
  };
  const switchCost = (cv: Curve, i: number) => (i === firstIdx && cv.c.key === currentKey ? 0 : input.overheadMin);

  // the next slot a fixed block (the calibration, a pin) holds, from each slot: the free stretch before it is filled whole,
  // however short of a minimum block it is (nothing else can use it)
  const nextFixed = new Int32Array(n + 1).fill(n);
  for (let i = n - 1; i >= 0; i--) nextFixed[i] = calAt(i) || pinnedAt(i) ? i : nextFixed[i + 1];
  for (let i = firstIdx; i < n; i++) {
    if (calAt(i)) {
      close();
      continue;
    }
    const pin = pinnedAt(i);
    if (pin) {
      if (st.cur !== pin) {
        close();
        const prev = runs[runs.length - 1];
        pin.overheadMin = prev && prev.cv === pin.cv && prev.endIdx === i ? 0 : switchCost(pin.cv, i);
        st.cur = pin;
      }
      if (i === pin.endIdx - 1) close();
      continue;
    }
    if (st.cur && st.cur.pinned) close();
    const live: Run | null = st.cur;
    const curRun = live ? i - live.startIdx : 0;
    const curLen = curRun + (live?.ranSlots ?? 0);
    const curLeft = live ? (remaining.get(live.cv) ?? 0) - yieldOf(live, curRun) : 0;
    const curUsable = !!live && usable(live.cv, i) && curLeft > 0;
    // a block keeps its minimum length unless its target can no longer be shot, even once tonight's need is
    // covered: the GoTo, centring, focus and measurements before stacking are paid for the whole block, and
    // collecting a little past the goal costs nothing more. The locked one keeps its whole block.
    const curUp = !!live && usable(live.cv, i);
    if (live && ((curUp && curLen < minBlockSlots && allSlots[i].t < (live.keepUntil ?? Infinity)) || (curUsable && live.cv === running && lockedAt(i)))) {
      live.endIdx = i + 1;
      continue;
    }
    const open: Array<{ cv: Curve; v: number; waiting: boolean }> = [];
    const toFixed = nextFixed[i] - i;
    const look = Math.min(minBlockSlots, n - i, toFixed);
    for (const cv of cvs) {
      const isCur = !!live && live.cv === cv;
      const need = isCur ? curLeft : (remaining.get(cv) ?? 0);
      if (need <= 0) continue;
      // not before its window; a little early only when nothing is running and no minimum block would fit before it
      const opens = opensAt.get(cv);
      const waiting = !isCur && opens !== undefined && i < opens && (i <= opens - minBlockSlots || !!(live && curUsable));
      // the forecast alone never makes a gap: in an hour below the floor a waiting target may run if nothing else can
      if (waiting && !allSlots[i].cloudy) continue;
      if (isCur ? !curUsable : !usable(cv, i)) continue;
      if (isCur && curLen >= maxBlockSlots) continue;
      // a new block needs its target usable for the whole minimum block, however little it still needs:
      // a shorter run spends most of itself on the GoTo, focus and measurements before stacking. In the
      // night's last minutes (less than a minimum block left) no new target starts; the one shot just
      // before, unbroken, may go on (no switch). A stretch the calibration or a pin cuts short is filled whole.
      const prev = runs[runs.length - 1];
      const goesOn = isCur || (!!prev && prev.cv === cv && prev.endIdx === i);
      const beforeFixed = nextFixed[i] < n && look === toFixed;
      if (!goesOn && look < minBlockSlots && !beforeFixed) continue;
      let sum = 0;
      let ok = true;
      for (let j = i; j < i + look; j++) {
        // the calibration cuts the stretch: a new block that ran into it would pay its switch for a few minutes
        if (!usable(cv, j) || calAt(j)) {
          if (!goesOn) ok = false;
          break;
        }
        sum += cv.merit[j];
      }
      if (!ok) continue;
      const meanMerit = sum / look;
      // a filler has no goal to race the night for: the one about to set is not worth more for it
      const urgency = cv.c.source === 'filler' ? 0 : clamp01(need / Math.max(slotYield, available(cv, i)));
      // past its good hours a filler in progress is one filler among the others: better placed ones may take over
      const value = fillerInProgress(cv.c) && !nearPeak(cv, i)
        ? settings.fillerWeight * clamp01((cv.c.fillerScore ?? 50) / 100)
        : metTonight(cv, need)
          ? (PRIORITY_VALUE[cv.c.priority ?? 3] ?? 1) * KEEP_COLLECTING_VALUE
          : base(cv);
      let v = value * meanMerit * (1 + URGENCY_WEIGHT * urgency);
      if (isCur || (input.incumbent?.key === cv.c.key && allSlots[i].t >= input.incumbent.start && allSlots[i].t < input.incumbent.end)) v *= 1 + settings.switchHysteresis;
      open.push({ cv, v, waiting });
    }
    const ready = open.filter((x) => !x.waiting);
    const choices = ready.length ? ready : open;
    // a filler being collected, in its good hours, goes before starting another; the program still competes on its value
    const anyStarted = choices.some((x) => fillerInProgress(x.cv.c) && nearPeak(x.cv, i));
    let best: { cv: Curve; v: number } | null = null;
    for (const x of choices) {
      if (anyStarted && x.cv.c.source === 'filler' && !fillerInProgress(x.cv.c)) continue;
      if (!best || x.v > best.v) best = x;
    }
    if (!best || best.v <= 0) {
      // the running target reached the longest block and nothing else can take over: it goes on in a new block
      // (no idle slot, no second GoTo) rather than leaving the sky empty
      if (live && !live.pinned && curUsable && curLen >= maxBlockSlots) {
        close();
        st.cur = { cv: live.cv, startIdx: i, endIdx: i + 1, overheadMin: 0, expectedMin: 0, pinned: false };
        continue;
      }
      close();
      continue;
    }
    if (live && live.cv === best.cv) {
      live.endIdx = i + 1;
      continue;
    }
    close();
    const prevRun = runs[runs.length - 1];
    const contiguous = prevRun && prevRun.cv === best.cv && prevRun.endIdx === i;
    st.cur = { cv: best.cv, startIdx: i, endIdx: i + 1, overheadMin: contiguous ? 0 : switchCost(best.cv, i), expectedMin: 0, pinned: false };
  }
  close();
  fillGaps();
  for (const cv of cvs) if (cv.legs) splitLegs(cv);

  /**
   * The minimum block is there to keep the night from being cut into many short sessions, never to
   * leave the sky empty: a stretch nothing could take for a whole minimum block (a temporary hold, the
   * night's last hour, targets crossing the limits) goes to whatever is usable in it, however short,
   * whatever its goal or window. The target just shot goes on when it can (no switch); otherwise the
   * one that covers the most of the stretch at the best value. Only a stretch where no candidate at
   * all clears the limits, the Moon and the holds stays a gap.
   */
  function fillGaps() {
    const covered = new Uint8Array(n);
    for (const r of runs) covered.fill(1, r.startIdx, r.endIdx);
    if (cal) covered.fill(1, cal.a, cal.b);
    const fillOk = (cv: Curve, j: number) => j < n && !covered[j] && !calAt(j) && usable(cv, j);
    const runEnd = (cv: Curve, i: number) => {
      let j = i;
      while (fillOk(cv, j)) j++;
      return j;
    };
    const added: Run[] = [];
    let i = firstIdx;
    while (i < n) {
      if (covered[i] || calAt(i)) {
        i++;
        continue;
      }
      // the run ending here (planned, or just filled) may go on: no GoTo, no new focus, so it wins by the margin
      const prev = [...runs, ...added].find((r) => !r.pinned && r.endIdx === i);
      let best: { cv: Curve; end: number; v: number } | null = null;
      for (const cv of cvs) {
        if (!fillOk(cv, i)) continue;
        const e = runEnd(cv, i);
        const goesOn = !!prev && prev.cv === cv;
        // a stretch its own GoTo and centring would eat is not worth starting
        if (!goesOn && yieldOf({ cv, startIdx: i, endIdx: e, overheadMin: switchCost(cv, i), expectedMin: 0, pinned: false }, e - i) < GAP_FILL_MIN_YIELD) continue;
        let sum = 0;
        for (let j = i; j < e; j++) sum += cv.merit[j];
        // what is already done tonight or met its goal still beats an empty sky
        const value = Math.max(base(cv), settings.fillerWeight * clamp01((cv.c.fillerScore ?? 50) / 100), 0.05);
        const v = value * (sum / (e - i)) * Math.min(1, (e - i) / minBlockSlots) * (goesOn ? 1 + settings.switchHysteresis : 1);
        if (!best || v > best.v) best = { cv, end: e, v };
      }
      if (!best) {
        i++;
        continue;
      }
      if (prev && prev.cv === best.cv) {
        prev.extendedFrom ??= i;
        prev.endIdx = best.end;
      }
      else added.push({ cv: best.cv, startIdx: i, endIdx: best.end, overheadMin: switchCost(best.cv, i), expectedMin: 0, pinned: false, gapFill: true });
      covered.fill(1, i, best.end);
      i = best.end;
    }
    runs.push(...added);
    runs.sort((a, b) => a.startIdx - b.startIdx);
    // a fill right before its own target's next block: the scope is already there, no second switch
    for (let k = 1; k < runs.length; k++) if (runs[k].cv === runs[k - 1].cv && runs[k].startIdx === runs[k - 1].endIdx && !runs[k].pinned) runs[k].overheadMin = 0;
    // expected minutes for what was extended or added
    for (const r of runs) r.expectedMin = yieldOf(r, r.endIdx - r.startIdx);
  }

  /**
   * The slots an SHO target was given, shared between its two filters: over every number of narrowband
   * slots, the cheapest order of them (a filter change costs its time, a slot costs what the filter
   * makes less of it than the other), then the number that brings the target's totals nearest the
   * ratio, counted with the minutes each part really yields. Its runs are cut where the filter changes.
   */
  function splitLegs(cv: Curve): void {
    const mine = runs.filter((x) => x.cv === cv);
    if (!mine.length) return;
    const sho = cv.c.sho!;
    const LEGS = ['narrowband', 'broadband'] as const;
    const change = SHO_CHANGE_COST + input.overheadMin / SLOT_MIN;
    /** joined: the scope is on the target already, so another filter than the last is a change */
    const at: Array<{ j: number; run: Run; joined: boolean }> = [];
    for (const run of mine) for (let j = run.startIdx; j < run.endIdx; j++) at.push({ j, run, joined: at.length > 0 && at[at.length - 1].j === j - 1 });
    const slotCost = (leg: ShoLeg, j: number) => {
      const own = cv.legs![leg].merit[j];
      const other = cv.legs![leg === 'narrowband' ? 'broadband' : 'narrowband'].merit[j];
      if (!(own > 0)) return other > 0 ? SHO_FORBIDDEN : 0;
      if (cv === running && lockedAt(j) && lock?.leg && lock.leg !== leg) return SHO_FORBIDDEN;
      return 1 - own / Math.max(own, other);
    };
    // the first slot: the filter in use goes on, or the one the plan had for now
    const onNow = cv === running ? input.current!.leg : undefined;
    const planNow = cv === kept ? planned!.leg : undefined;
    const enter = (leg: ShoLeg) => (at[0].j !== firstIdx ? 0 : onNow ? (onNow === leg ? 0 : change) : planNow && planNow !== leg ? change : 0);
    // cost[k][l]: the cheapest way to slot i with k narrowband slots so far, on leg l there
    let cost = Array.from({ length: at.length + 1 }, () => [Infinity, Infinity]);
    const back: Uint8Array[][] = [];
    LEGS.forEach((leg, l) => (cost[l === 0 ? 1 : 0][l] = enter(leg) + slotCost(leg, at[0].j)));
    for (let i = 1; i < at.length; i++) {
      const next = Array.from({ length: at.length + 1 }, () => [Infinity, Infinity]);
      const from2 = Array.from({ length: at.length + 1 }, () => new Uint8Array(2));
      for (let k = 0; k <= i + 1; k++) {
        for (const l of [0, 1]) {
          const k0 = l === 0 ? k - 1 : k;
          if (k0 < 0) continue;
          const stay = cost[k0][l];
          const turn = cost[k0][1 - l] + (at[i].joined ? change : 0);
          from2[k][l] = turn < stay ? 1 - l : l;
          next[k][l] = Math.min(stay, turn) + slotCost(LEGS[l], at[i].j);
        }
      }
      cost = next;
      back.push(from2);
    }
    const partsOf = (legs: number[]): Run[] => {
      const parts: Run[] = [];
      at.forEach(({ j, run, joined }, i) => {
        const leg = LEGS[legs[i]];
        const cur = parts[parts.length - 1];
        const fresh = run.startIdx === j;
        if (!fresh && cur.leg === leg) {
          cur.endIdx = j + 1;
          return;
        }
        const goesOn = i === 0 ? cv === running && j === firstIdx && (!onNow || onNow === leg) : joined && cur.leg === leg;
        const overheadMin = fresh ? (goesOn ? 0 : Math.max(run.overheadMin, joined || (i === 0 && cv === running && j === firstIdx) ? input.overheadMin : 0)) : input.overheadMin;
        parts.push({ ...run, startIdx: j, endIdx: j + 1, overheadMin, leg });
      });
      for (const x of parts) {
        x.expectedMin = yieldOf({ ...x, cv: cv.legs![x.leg!] }, x.endIdx - x.startIdx);
        // what the gap fill did belongs to the part it did it to
        if (x.extendedFrom !== undefined && (x.extendedFrom < x.startIdx || x.extendedFrom >= x.endIdx)) x.extendedFrom = undefined;
      }
      return parts;
    };
    const have = { narrowband: sho.narrowband.collectedMin, broadband: sho.broadband.collectedMin };
    const offBy = (parts: Run[]) => {
      const got = (leg: ShoLeg) => parts.reduce((a, x) => a + (x.leg === leg ? x.expectedMin : 0), 0);
      const n1 = have.narrowband + got('narrowband');
      const total = n1 + have.broadband + got('broadband');
      let want = total / (1 + sho.ratio);
      // a half that has its share of the goal waits for the other
      const capN = Math.max(sho.narrowband.goalMin, have.narrowband);
      const capB = Math.max(sho.broadband.goalMin, have.broadband);
      if (total <= capN + capB) want = Math.min(capN, Math.max(total - capB, want));
      want = Math.min(total - have.broadband, Math.max(have.narrowband, want));
      return Math.abs(n1 - want) / slotYield;
    };
    let best: { parts: Run[]; v: number } | null = null;
    for (let k = 0; k <= at.length; k++) {
      for (const l of [0, 1]) {
        if (!Number.isFinite(cost[k][l])) continue;
        const legs = new Array<number>(at.length);
        let kk = k;
        let ll = l;
        for (let i = at.length - 1; i >= 0; i--) {
          legs[i] = ll;
          if (i === 0) break;
          const prev = back[i - 1][kk][ll];
          if (ll === 0) kk--;
          ll = prev;
        }
        const parts = partsOf(legs);
        const v = cost[k][l] + SHO_DEVIATION_COST * offBy(parts);
        if (!best || v < best.v - 1e-9) best = { parts, v };
      }
    }
    for (const x of mine) runs.splice(runs.indexOf(x), 1);
    runs.push(...best!.parts);
    runs.sort((a, b) => a.startIdx - b.startIdx);
  }

  // ---- blocks: the runs, and what is between them
  const prefix = input.idPrefix ?? 'b';
  const blocks: Block[] = [];
  const meanSky = (a: number, b: number) => {
    const xs = allSlots.slice(a, b).map((s) => s.sky).filter((x): x is number => x !== null);
    return xs.length ? Math.round(xs.reduce((p, q) => p + q, 0) / xs.length) : null;
  };
  let cursor = firstIdx;
  /**
   * Why nothing is usable in slots [a, b): each target that wanted time tonight, by what kept it out
   * for most of the gap, counted. "Below the limits" alone hid a horizon raised over the whole sky.
   */
  const gapWhy = (a: number, b: number): string => {
    const why = { low: 0, map: 0, moon: 0, held: 0, waiting: 0, short: 0 };
    let covered = 0;
    let opensFirst = Infinity;
    for (const cv of wanted) {
      // what tonight's blocks already give it covers its goal: it has nothing left to take
      if (!(remaining.get(cv) ?? 0)) {
        covered++;
        continue;
      }
      const k = { low: 0, map: 0, moon: 0, held: 0, waiting: 0, short: 0 };
      const opens = opensAt.get(cv);
      for (let i = a; i < b; i++) {
        if (!cv.geom[i]) k[cv.alt[i] < Math.max(settings.minAltitude, cv.c.minAltitude ?? 0) ? 'low' : 'map']++;
        else if (!cv.geomMoon[i]) k.moon++;
        else if (heldAt(holds, cv, i, allSlots[i].t)) k.held++;
        else if (opens !== undefined && i < opens) k.waiting++;
        else k.short++;
      }
      const top = (Object.keys(k) as Array<keyof typeof k>).reduce((x, y) => (k[y] > k[x] ? y : x));
      why[top]++;
      if (top === 'waiting' && opens !== undefined) opensFirst = Math.min(opensFirst, allSlots[opens].t);
    }
    const parts = [
      why.low && `${why.low} below the minimum altitude (${settings.minAltitude}°)`,
      why.map && `${why.map} behind the obstruction map`,
      why.moon && `${why.moon} too close to the Moon`,
      why.held && `${why.held} held`,
      why.waiting && `${why.waiting} kept for ${why.waiting === 1 ? 'its' : 'their'} best hours (from ${hhmm(opensFirst)}), with nothing else to shoot before then`,
      why.short && `${why.short} up only for runs a target change would eat (the switch is ${Math.round(input.overheadMin)} min of GoTo, centring and focus, and leaves less than ${GAP_FILL_MIN_YIELD} min to collect)`,
    ].filter(Boolean);
    const met = [
      goalsMet && `${goalsMet} program target${goalsMet === 1 ? ' has' : 's have'} met ${goalsMet === 1 ? 'its goal' : 'their goals'}`,
      covered && `${covered} ${covered === 1 ? 'gets' : 'get'} all ${covered === 1 ? 'it still needs' : 'they still need'} in tonight's other blocks`,
    ].filter(Boolean).join('; ');
    const still = wanted.length - covered;
    const fillersOff = settings.fillers ? '' : '; fillers are off';
    if (!still) return `nothing left to shoot then: ${met || 'no targets'}${fillersOff}`;
    return `no target is usable then: of the ${still} with time still to collect, ${parts.join(', ')}${met ? `; ${met}` : ''}${fillersOff}`;
  };
  // a gap is nothing usable (limits, the Moon, holds, every goal met): the forecast alone never makes one
  const pushGap = (a: number, b: number) => {
    const cloudyMin = allSlots.slice(a, b).filter((s) => s.cloudy).length * SLOT_MIN;
    blocks.push({
      id: `${prefix}${blocks.length}`,
      kind: 'gap',
      start: Math.max(allSlots[a].t, from),
      end: Math.min(allSlots[b - 1].t + SLOT_MS, input.end.getTime()),
      overheadMin: 0,
      expectedMin: 0,
      sky: meanSky(a, b),
      merit: 0,
      reason: `${gapWhy(a, b)}${cloudyMin ? `; the forecast is also below ${settings.weatherMinScore}/100 for ${cloudyMin} min of it` : ''}`,
      alternates: [],
    });
  };
  /** the advisory a block carries when the forecast has part of it below the floor */
  const cloudsOf = (a: number, b: number, target: string): Block['clouds'] => {
    const cloudyMin = allSlots.slice(a, b).filter((s) => s.cloudy).length * SLOT_MIN;
    if (!cloudyMin) return undefined;
    const xs = allSlots.slice(a, b).filter((s) => s.cloudy).map((s) => s.sky!);
    const sky = xs.length ? Math.round(xs.reduce((p, q) => p + q, 0) / xs.length) : null;
    const whole = cloudyMin >= (b - a) * SLOT_MIN;
    return {
      cloudyMin,
      sky,
      floor: settings.weatherMinScore,
      advisory: `clouds forecast (${sky}/100, below the ${settings.weatherMinScore}/100 floor) for ${whole ? 'the whole block' : `${cloudyMin} min of it`}: advisory — check the sky (sky_check) before and during it; if ${target} is obscured, night_plan action=obscured cause=cloud for an alternate (or night_plan action=alternates for a clear part of the sky); capture settings favour shorter subs so a passing cloud costs less`,
    };
  };
  const segments: Array<{ a: number; b: number; run: Run | null }> = [...runs.map((r) => ({ a: r.startIdx, b: r.endIdx, run: r })), ...(cal ? [{ a: cal.a, b: cal.b, run: null }] : [])].sort((x, y) => x.a - y.a);
  for (const sg of segments) {
    if (sg.a > cursor) pushGap(cursor, sg.a);
    blocks.push(sg.run ? blockOf(sg.run, `${prefix}${blocks.length}`) : calibrationBlock(`${prefix}${blocks.length}`));
    cursor = sg.b;
  }
  if (cursor < n) pushGap(cursor, n);

  function calibrationBlock(id: string): Block {
    const c = cal!;
    const minutes = Math.round((Math.min(allSlots[c.b - 1].t + SLOT_MS, input.end.getTime()) - Math.max(allSlots[c.a].t, from)) / 60e3);
    const clouds = cloudsOf(c.a, c.b, c.field.displayName);
    return {
      id,
      kind: 'calibration',
      start: Math.max(allSlots[c.a].t, from),
      end: Math.min(allSlots[c.b - 1].t + SLOT_MS, input.end.getTime()),
      overheadMin: 0,
      expectedMin: 0,
      alt: { start: Math.round(c.field.altDeg), end: Math.round(c.field.altDeg), max: Math.round(c.field.altDeg) },
      sky: meanSky(c.a, c.b),
      merit: 0,
      clouds,
      reason: `focus calibration on ${c.field.displayName} (alt ${Math.round(c.field.altDeg)}°, near the zenith): the filter focus offsets, measured once per device — ${c.why}`,
      alternates: [],
      calibration: { field: c.field, minutes, why: c.why, seeingIdx: c.seeingIdx, running: c.running || undefined },
    };
  }

  function blockOf(r: Run, id: string): Block {
    const { cv } = r;
    const a = r.startIdx;
    const b = r.endIdx;
    const alts = Array.from(cv.alt.slice(a, b));
    let moonUp = 0;
    let minSep = 180;
    for (let j = a; j < b; j++) {
      if (allSlots[j].moonAlt > MOON_HORIZON) {
        moonUp += SLOT_MIN;
        minSep = Math.min(minSep, cv.moonSep[j]);
      }
    }
    const own = r.leg ? cv.legs![r.leg] : cv;
    const half = r.leg ? cv.c.sho![r.leg] : null;
    const merit = alts.length ? Array.from(own.merit.slice(a, b)).reduce((p, q) => p + q, 0) / alts.length : 0;
    const q = quadrantOf(cv.az[Math.floor((a + b - 1) / 2)]);
    const c = cv.c;
    const why: string[] = [];
    if (r.pinned) {
      let down = 0;
      for (let j = a; j < b; j++) if (!(own.merit[j] > 0)) down += SLOT_MIN;
      why.push(down ? `pinned; below the limits or the Moon's for ${down} min of it (no integration then)` : 'pinned');
    }
    if (c.source === 'program') {
      const left = Math.max(0, (c.goalMin ?? 0) - (c.collectedMin ?? 0));
      why.push(`program, priority ${c.priority ?? 3}`, left > 0 ? `${Math.round(left)} of ${c.goalMin} min still to collect` : 'goal met, collecting more');
      if (half) why.push(`SHO ${c.sho!.ratio}:1, the ${r.leg} half through ${half.filter} (${Math.round(half.collectedMin)} of ${Math.round(half.goalMin)} min collected)`);
      if (cv.season && cv.season.urgency >= 0.5) why.push(`its season is closing${cv.season.endsAround ? ` (usable until about ${cv.season.endsAround})` : ''}`);
    } else if (fillerInProgress(c)) why.push(`filler in progress (${Math.round(c.collectedMin ?? 0)} of ${c.goalMin} min collected, planner score ${Math.round(c.fillerScore ?? 0)})`);
    else why.push(`filler (planner score ${Math.round(c.fillerScore ?? 0)})`);
    if (r.extendedFrom !== undefined) why.push(`goes on from ${hhmm(allSlots[r.extendedFrom].t)} past what it needed tonight: nothing else fits a ${settings.minBlockMin}-min block then, and the sky is not left empty`);
    if (r.gapFill) why.push(`fills a stretch no ${settings.minBlockMin}-min block fits (a hold, the limits or the night's end), rather than leave it empty`);
    why.push(`alt ${Math.round(alts[0])}°→${Math.round(alts[alts.length - 1])}° (max ${Math.round(Math.max(...alts))}°), ${q}`);
    if (moonUp) why.push(`Moon up ${moonUp} min, ≥${Math.round(minSep)}° away`);
    const clouds = cloudsOf(a, b, c.displayName);
    if (clouds) why.push(clouds.advisory);
    return {
      id,
      kind: 'target',
      start: Math.max(allSlots[a].t, from),
      end: Math.min(allSlots[b - 1].t + SLOT_MS, input.end.getTime()),
      target: { key: c.key, name: c.name, displayName: c.displayName, gotoName: c.gotoName, raHours: c.raHours, decDeg: c.decDeg, source: c.source, programId: c.programId, filter: half?.filter ?? c.filter, leg: r.leg, mosaic: c.mosaic, notes: c.notes || undefined },
      overheadMin: r.overheadMin,
      expectedMin: Math.round(r.expectedMin),
      alt: { start: r1(alts[0]), end: r1(alts[alts.length - 1]), max: r1(Math.max(...alts)) },
      az: { start: Math.round(cv.az[a]), end: Math.round(cv.az[b - 1]) },
      quadrant: q,
      moon: moonUp ? { sepDeg: Math.round(minSep), upMin: moonUp, illumPct: Math.round(illum * 100) } : undefined,
      sky: meanSky(a, b),
      merit: Math.round(merit * 100) / 100,
      pinned: r.pinned || undefined,
      clouds,
      reason: why.join('; '),
      alternates: alternatesFor(cvs, cv, a, b, minBlockSlots),
    };
  }

  function alternatesFor(all: Curve[], own: Curve | null, a: number, b: number, minSlots: number): Alternate[] {
    // where things stand when the block starts: on a long block the middle can be another part of the sky
    const atIdx = a;
    const ownQ = own ? quadrantOf(own.az[atIdx]) : null;
    const ownAz = own ? own.az[atIdx] : null;
    const rows: Alternate[] = [];
    /** new fillers rank after the program and the fillers in progress; azimuth at the block's start */
    const info = new Map<Alternate, { newFiller: boolean; azMid: number }>();
    for (const cv of all) {
      if (cv === own) continue;
      let k = 0;
      for (let j = a; j < n && usable(cv, j); j++) k++;
      if (k < Math.min(minSlots, b - a)) continue;
      if (cv.c.source === 'program' && base(cv) <= 0) continue;
      const meanMerit = Array.from(cv.merit.slice(a, a + k)).reduce((p, q) => p + q, 0) / k;
      const q = quadrantOf(cv.az[atIdx]);
      const c = cv.c;
      const row: Alternate = {
        key: c.key,
        displayName: c.displayName,
        gotoName: c.gotoName,
        raHours: c.raHours,
        decDeg: c.decDeg,
        source: c.source,
        quadrant: q,
        az: Math.round(cv.az[a]),
        alt: Math.round(cv.alt[a]),
        usableMin: k * SLOT_MIN,
        value: Math.round(Math.max(base(cv), 0.05) * meanMerit * 100) / 100,
        reason: `${c.source === 'program' ? `program (priority ${c.priority ?? 3})` : fillerInProgress(c) ? 'filler in progress' : 'filler'}, ${q} at alt ${Math.round(cv.alt[a])}°, usable ${Math.round((k * SLOT_MIN) / 6) / 10} h`,
      };
      rows.push(row);
      info.set(row, { newFiller: c.source === 'filler' && !fillerInProgress(c), azMid: cv.az[atIdx] });
    }
    const rank = (r: Alternate) => (info.get(r)!.newFiller ? 1 : 0);
    rows.sort((x, y) => rank(x) - rank(y) || y.value - x.value);
    const azClear = (r: Alternate) => ownAz !== null && Math.abs(((info.get(r)!.azMid - ownAz + 540) % 360) - 180) >= OWN_QUADRANT_AZ_CLEAR;
    const out: Alternate[] = [];
    const seen = new Set<Quadrant>();
    // the best of each other quadrant (cloud over part of the sky), then one in the block's own quadrant
    // but around the sky from it (a vertical obstruction), then whatever is left by value
    for (const pass of [0, 1, 2]) {
      for (const r of rows) {
        if (out.length >= ALTERNATES || out.includes(r)) continue;
        if (pass === 0 && (seen.has(r.quadrant) || r.quadrant === ownQ)) continue;
        if (pass === 1 && (r.quadrant !== ownQ || seen.has(r.quadrant) || !azClear(r))) continue;
        seen.add(r.quadrant);
        out.push(r);
      }
    }
    return out;
  }

  // ---- outlook per program target
  const outlook: TargetOutlook[] = [];
  for (const cv of cvs.filter((x) => x.c.source === 'program')) {
    const c = cv.c;
    const planned = blocks.filter((b) => b.target?.key === c.key).reduce((p, b) => p + b.expectedMin, 0);
    let use = 0;
    let bestFrom: number | null = null;
    let bestUntil: number | null = null;
    let run = 0;
    let runFrom = 0;
    let bestRun = 0;
    for (let i = firstIdx; i < n; i++) {
      // usable here: up, the Moon allowing it, and the forecast above the floor
      if (cv.merit[i] > 0 && !allSlots[i].cloudy) {
        use += SLOT_MIN;
        if (!run) runFrom = allSlots[i].t;
        run++;
        if (run > bestRun) {
          bestRun = run;
          bestFrom = runFrom;
          bestUntil = Math.min(allSlots[i].t + SLOT_MS, input.end.getTime());
        }
      } else run = 0;
    }
    const goal = c.goalMin ?? 0;
    const collectedMin = Math.round(c.collectedMin ?? 0);
    const left = Math.max(0, goal - collectedMin);
    const anyGeom = cv.geom.slice(firstIdx).some(Boolean);
    const anyMoon = cv.geomMoon.slice(firstIdx).some(Boolean);
    const anyHeld = holds.some((h) => (h.kind === 'hold' || h.kind === 'skip') && h.target === c.key && (h.until === null || h.until > from));
    let status: TargetOutlook['status'];
    let reason: string;
    const mine = blocks.filter((b) => b.target?.key === c.key);
    if (mine.length) {
      // on tonight's plan whatever it is expected to yield: a forecast at 0/100 plans it for nothing, it is still planned
      status = 'scheduled';
      const cloudy = mine.some((b) => b.clouds);
      reason = `${mine.map((b) => `${hhmm(b.start)}–${hhmm(b.end)}${b.target!.leg ? ` ${b.target!.filter}` : ''}`).join(', ')}: about ${Math.round(planned)} min${cloudy ? ` (the forecast is below ${settings.weatherMinScore}/100 for ${planned > 0 ? 'part' : 'all'} of it: advisory, the sky decides)` : ''}${left > 0 ? `, ${Math.max(0, Math.round(left - planned))} min to go after tonight` : ''}`;
    } else if (left <= 0 && !c.keepCollecting) {
      status = 'complete';
      reason = `goal of ${goal} min reached (${collectedMin} min collected)`;
    } else if (!anyGeom) {
      status = 'not-up';
      reason = `not above the limits tonight (minimum altitude ${Math.max(settings.minAltitude, c.minAltitude ?? 0)}°${settings.useHorizon && input.horizon ? ' and the obstruction map' : ''})`;
    } else if (!anyMoon) {
      status = 'moon';
      reason = `the Moon (${Math.round(illum * 100)}%) is too close whenever it is up`;
    } else if (!use) {
      status = 'weather';
      reason = 'up, but the forecast is below the floor whenever it is (advisory: it can still be planned then, other targets made more of those hours)';
    } else if (anyHeld) {
      status = 'held';
      reason = 'held: ' + holds.filter((h) => h.target === c.key).map((h) => h.reason).join('; ');
    } else {
      status = 'outcompeted';
      reason = `usable ${Math.round(use / 6) / 10} h tonight (best ${hhmm(bestFrom)}–${hhmm(bestUntil)}), but other targets made more of those hours`;
    }
    outlook.push({
      key: c.key,
      programId: c.programId,
      displayName: c.displayName,
      gotoName: c.gotoName,
      source: c.source,
      priority: c.priority,
      goalMin: goal,
      collectedMin,
      plannedMin: Math.round(planned),
      remainingMin: Math.max(0, Math.round(left - planned)),
      usableMin: use,
      status,
      reason,
      bestFrom,
      bestUntil,
      season: cv.season ?? undefined,
      legs: c.sho
        ? (['narrowband', 'broadband'] as const).map((leg) => ({
            leg,
            filter: c.sho![leg].filter,
            goalMin: Math.round(c.sho![leg].goalMin),
            collectedMin: Math.round(c.sho![leg].collectedMin),
            plannedMin: mine.filter((b) => b.target!.leg === leg).reduce((p, b) => p + b.expectedMin, 0),
          }))
        : undefined,
    });
  }
  for (const x of input.excluded ?? []) outlook.push({ source: 'program', plannedMin: 0, remainingMin: x.goalMin !== undefined ? Math.max(0, x.goalMin - x.collectedMin) : null, usableMin: 0, bestFrom: null, bestUntil: null, ...x });

  // ---- history: the night so far, from the plan that was in force
  // only this window's: a block of another night (a plan filed under the wrong night) is not history
  const past = (input.history ?? [])
    .filter((b) => b.end > input.start.getTime() && b.start < from)
    .map((b) => {
      const end = Math.min(b.end, from);
      // a block cut short by the re-plan yields its share of what it was planned for
      const share = b.end > b.start ? Math.max(0, (end - b.start) / 60e3 - b.overheadMin) / Math.max(1, (b.end - b.start) / 60e3 - b.overheadMin) : 0;
      return { ...b, end, past: true, expectedMin: Math.round(b.expectedMin * Math.min(1, share)) };
    });
  const first = blocks[0];
  const last = past[past.length - 1];
  if (first && last && first.kind === last.kind && first.target?.key === last.target?.key && first.target?.leg === last.target?.leg && last.end >= first.start - 1000) {
    // one block: what its earlier part yielded and the switch it began with stay part of it
    first.start = last.start;
    first.expectedMin += last.expectedMin;
    first.overheadMin = last.overheadMin;
    past.pop();
  }
  if (!input.conditions || !settings.useForecast) notes.push('no forecast: scheduled on geometry and the Moon alone');
  if (!input.candidates.some((c) => c.source === 'program')) notes.push('the program is empty: the night is filled from the catalog planner (add targets in the Plan tab)');

  const shown = new Set([...blocks, ...past].map((b) => b.target?.key).filter(Boolean));
  const tracks = cvs.filter((cv) => cv.c.source === 'program' || shown.has(cv.c.key)).map((cv) => ({ key: cv.c.key, displayName: cv.c.displayName, source: cv.c.source, alt: Array.from(cv.alt, (a) => Math.round(a)) }));
  return {
    slots: allSlots,
    tracks,
    blocks: [...past, ...blocks].filter((b) => b.end > b.start),
    outlook,
    moon: { illumPct: Math.round(illum * 100), daysFromFull: r1(daysFromFull(illum)) },
    notes,
  };
}

/**
 * Rank alternates for a moment outside the plan's blocks (night_plan action=alternates).
 *
 * The agent asks for these after it looked at the sky (sky_check), often because the block's
 * target is clouded. An hour the forecast puts below its floor is advisory and still planned, so
 * there are rows; they say the forecast has it below the floor and that the sky check decides.
 */
export function alternatesAt(input: SolveInput, at: Date, opts: { exclude?: string[]; quadrant?: Quadrant; limit?: number } = {}): Alternate[] {
  const rows = alternateRows(input, at, opts);
  const c = input.settings.useForecast ? input.conditions?.(at) : undefined;
  if (!c || !Number.isFinite(c.observability) || c.observability >= input.settings.weatherMinScore) return rows;
  const note = `; the forecast has this hour below ${input.settings.weatherMinScore}/100 (advisory: the sky check decides)`;
  return rows.map((r) => ({ ...r, reason: r.reason + note }));
}

function alternateRows(input: SolveInput, at: Date, opts: { exclude?: string[]; quadrant?: Quadrant; limit?: number }): Alternate[] {
  const sub: SolveInput = { ...input, from: at, history: [] };
  const solved = solveNight({ ...sub, candidates: input.candidates.filter((c) => !(opts.exclude ?? []).includes(c.key)) });
  const b = solved.blocks.find((x) => !x.past && x.start <= at.getTime() + SLOT_MS && x.end > at.getTime());
  const fromBlock = b?.target ? [{ key: b.target.key, displayName: b.target.displayName, gotoName: b.target.gotoName, raHours: b.target.raHours, decDeg: b.target.decDeg, source: b.target.source, quadrant: b.quadrant!, az: b.az?.start ?? 0, alt: Math.round(b.alt?.start ?? 0), usableMin: Math.round((b.end - b.start) / 60e3), value: 99, reason: `the plan's best pick from now: ${b.reason}` } satisfies Alternate] : [];
  const rows = [...fromBlock, ...(b?.alternates ?? [])].filter((r) => !opts.quadrant || r.quadrant === opts.quadrant);
  return rows.slice(0, opts.limit ?? 5);
}
