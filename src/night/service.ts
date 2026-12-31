/**
 * The night plan as a service that runs for weeks: it keeps tonight's schedule solved
 * (night/solver.ts) and fresh, for the Plan tab, the agent's night_plan tool and every duty sample.
 *
 * - A new night is solved when it is first asked for, and at the latest in the afternoon before it.
 * - During the night the rest of it is solved again when something it was solved from changes: the
 *   forecast was refetched, a session ended (what is collected moved), a hold was set or ran out,
 *   the program or the settings were edited; and every half hour regardless. What is past is kept
 *   as it was planned, so the Plan tab shows the night as a whole.
 * - The target being worked is locked to the end of its block: a re-solve plans around it. Only a
 *   hold on it (obscured, a sky hold, a skip), a pin, its goal or its leaving the sky ends that early,
 *   and its goal not before the minimum block. With nothing running, a routine re-solve still keeps the
 *   plan's block of now for its minimum.
 * - Holds are the plan's say from the night itself: a target obscured (by a tree or a cloud: a
 *   filler takes its place until it clears), skipped for the night, pinned to a time, or a part of
 *   the sky out for a while.
 * - The plan never starts a duty by itself: the owner starts it (the Plan tab's run, the duty bar),
 *   or Starfront's autonomous nights do when the roof opens (agent/starfront.ts).
 */
import { sameFilter, pickDevice } from '../astro/acquisition/devices.js';
import { driverSteps, type TargetSettings } from './procedure.js';
import { refocusDue } from '../astro/focus-model/index.js';
import { existingProject, ensureProject, isMosaicOn, loadProjects, mosaicProgress, panelFilters, parentKey, type MosaicProject } from './mosaics.js';
import fs from 'node:fs';
import path from 'node:path';
import { config, planDefaults } from '../config.js';
import { errMsg, logger } from '../log.js';
import { writeFileAtomic } from '../util/fs.js';
import { SafeEmitter } from '../util/events.js';
import * as sky from '../astro/sky.js';
import * as weather from '../astro/weather.js';
import { findObject, displayName, gotoLabel } from '../astro/catalog.js';
import { planNight, chooseGlass, framing } from '../astro/planner.js';
import { subPlan } from '../astro/exposure.js';
import { classifyFilter, moonlitKeep, siiMoonlitKeep, detectFor, seeingSensitivity } from '../astro/detect.js';
import { horizonFor, type Horizon } from '../astro/horizon.js';
import { clearsAt } from '../astro/sightings.js';
import { targetKey, loadRest, restSettings, restState } from '../astro/rest.js';
import type { HourConditions } from '../astro/weather.js';
import { addTarget, loadProgram, loadSettings, setEstimatedGoal, type PlanSettings, type ProgramTarget } from './program.js';
import { nightWorth } from '../astro/acquisition/readings.js';
import { generalGoalMin, goalDevice, goalForSnr, noteRigFacts, snrAfter, snrLevel, snrRate, SNR_GOAL_CAP_MIN } from '../astro/acquisition/snr-goal.js';
import { planWindow, nightKey, journalNight, hm, dur, type PlanWindow } from './clock.js';
import { buildCalendar, type CalendarOptions } from './calendar.js';
import { solveNight, alternatesAt, rankCandidates, quadrantOf, SLOT_MIN, type Block, type BlockTarget, type Candidate, type Hold, type HoldBy, type Quadrant, type Solved, type Alternate, type SolveInput, type TargetAdvice } from './solver.js';
import { cappedByLeg, collected, learn, towardGoal, type Collected, type Learned } from './progress.js';
import { isSho, legOfFilter, shoGoals, shoPlan, shoProblem, shoRatio, type ShoLeg } from './sho.js';
import { loadCollectingFilters, recordCollectingFilters } from './collecting-filter.js';
import { qualityFor, targetFilter, targetInfo, type TargetFilter as OwnFilter, type FactsSource, type LiveFacts } from '../astro/acquisition/index.js';
import { pointsDurationS } from '../astro/acquisition/quality.js';
import { qualityJob } from '../astro/acquisition/probe.js';
import { calibrationJob } from '../astro/focus-offsets/index.js';
import { calibrationInput, calibrationNeed } from './calibration.js';
import type { Journal, JournalSession } from './journal.js';

const log = logger('plan');

const TICK_MS = 60_000;
/** the rest of the night is solved again at least this often while it lasts */
const REFRESH_MS = 30 * 60_000;
/** a session ending, a hold, an edit: solved again this long after (a burst is one solve) */
const DEBOUNCE_MS = 5_000;
/** the next night is solved from this local hour */
const PREPARE_HOUR = 12;
/** the night counts as under way this long before the plan starts (time to open the arm and connect) */
const LEAD_MS = 15 * 60_000;
/**
 * A cloud (or other passing) hold with no end given lasts this long, and one the agent files never
 * lasts longer: clouds move, and a long hold only leaves the plan with holes to lift by hand. Still
 * clouded after it: the agent files it again.
 */
const HOLD_DEFAULT_MIN = 15;
/** the longest cloud / sky hold the agent may file (the owner's own holds keep what they ask for) */
const AGENT_WEATHER_HOLD_MAX_MIN = 15;
/** an obstruction's top is taken to be this much above where the target was seen blocked */
const CLEAR_RISE_DEG = 4;
/** the azimuth half-width an obstruction hold covers at the horizon (it widens with 1/cos alt, as a frame does) */
const OBSTRUCTION_AZ_HALF_DEG = 3;
const OBSTRUCTION_AZ_MAX_DEG = 12;
/** an obstruction hold is not ended by its own clear check sooner than this (the target was just seen blocked) */
const HOLD_MIN_MS = 10 * 60_000;
/** a catalog target with at least this much integration counts as started: it is finished before new ones begin */
const FILLER_STARTED_MIN = 10;
/** refocus once the forecast temperature has moved this much since the last focus, or after this long */
const REFOCUS_DELTA_C = 2;
const REFOCUS_MAX_MIN = 120;

/** How readily a running stack is stopped to focus again. The defaults are the balanced ones. */
export interface RefocusReadiness {
  /** the share of the focus model's limit the predicted drift must reach */
  modelShare: number;
  /** without a model: a forecast temperature change (°C) or an age (minutes) since the focus */
  deltaC: number;
  maxMin: number;
  /** never sooner than this after the last focus, minutes */
  minGapMin: number;
}
const BALANCED: RefocusReadiness = { modelShare: 1, deltaC: REFOCUS_DELTA_C, maxMin: REFOCUS_MAX_MIN, minGapMin: 0 };
/** the stack is flagged when, over the last REJECT_WINDOW_MIN, more than this fraction of at least REJECT_MIN_FRAMES frames was rejected */
const REJECT_WINDOW_MIN = 15;
const REJECT_FLAG = 0.5;
const REJECT_MIN_FRAMES = 6;
const NIGHTS_KEPT = 90;
/** re-solves nothing about the night has really changed for: the next block's target keeps its place by the switch margin */
const ROUTINE_REASONS = new Set(['the forecast was updated', 'half-hourly refresh', 'a session ended']);

export interface PlannedNight extends Solved {
  night: string;
  generatedAt: number;
  reason: string;
  window: { start: number; end: number };
  twilight: { sunset: number | null; astroDusk: number | null; astroDawn: number | null; sunrise: number | null };
  moon: Solved['moon'] & { phase: string };
  learned: Learned & { overheadSource: 'settings' | 'journal' | 'default'; efficiencySource: 'settings' | 'journal' | 'default' };
  horizon: string | null;
  forecast: { fetchedAt: string | null; stale: boolean } | null;
  holds: Hold[];
  totals: { programMin: number; fillerMin: number; gapMin: number; weatherMin: number; calibrationMin?: number };
}

interface NightFile {
  plan: PlannedNight | null;
  holds: Hold[];
  /** the target being worked, and until when it stays */
  lock?: { key: string; until: number; leg?: ShoLeg } | null;
}

/**
 * What each target has collected towards its goal: through the filter the owner set for it in the
 * program (an Astro night does not count towards a Duo-Band goal); a target on "auto", through the
 * filter the quality engine measured for it (collecting-filter.ts: subs through different filters
 * do not stack together), every filter until it is measured; a filler counts every filter.
 */
/** The filter a program target is collected through: the owner's, else the quality engine's measured one, else "auto" (not measured yet). An SHO target's is its narrowband one, which its SNR is about. */
function collectingFilter(t: Pick<ProgramTarget, 'name' | 'filter'>, measured = loadCollectingFilters()): string | undefined {
  if (isSho(t.filter)) return shoPlan()?.narrowband;
  if (t.filter && t.filter !== 'auto') return t.filter;
  return measured[targetKey(t.name)]?.filter ?? t.filter;
}

/** How many minutes an SHO target takes for each one its narrowband half needs. */
const shoTimes = (t: Pick<ProgramTarget, 'filter'>): number => {
  const plan = isSho(t.filter) ? shoPlan() : null;
  return plan ? 1 + plan.ratio : 1;
};

/** A program target's goal in minutes for an SNR (an SHO target's is asked of its narrowband half, and the broadband comes with it). */
function snrGoalMin(site: sky.Site, t: ProgramTarget): number | null {
  const g = goalForSnr(site, t, t.snrGoal!, collectingFilter(t));
  return g ? Math.min(SNR_GOAL_CAP_MIN, Math.round(g.goalMin * shoTimes(t))) : null;
}

function programProgress(journal: Journal | null, now: number): ReturnType<typeof collected> {
  const filters = new Map<string, string | readonly string[]>();
  const measured = loadCollectingFilters();
  const plan = shoPlan();
  const shoGoalOf = new Map<string, number>();
  for (const t of loadProgram()) {
    const key = targetKey(t.name);
    if (filters.has(key)) continue;
    if (isSho(t.filter)) {
      if (plan) {
        filters.set(key, [plan.narrowband, plan.broadband]);
        shoGoalOf.set(key, t.goalMin);
      }
      continue;
    }
    const f = collectingFilter(t, measured);
    if (f && f !== 'auto') filters.set(key, f);
  }
  for (const [key, filter] of panelFilters()) filters.set(key, filter);
  // a mosaic on "auto" collects its panels through its target's settled filter: panels do not stack across filters either
  for (const p of loadProjects()) {
    const f = p.filter === 'auto' ? measured[p.targetKey]?.filter : undefined;
    if (f) for (const x of p.panels) filters.set(targetKey(x.name), f);
  }
  const device = goalDevice();
  const worthOf = device ? (key: string, filter?: string) => nightWorth(device, key, journalNight, filter ? (f) => sameFilter(f, filter) : undefined) : undefined;
  const progress = collected(journal, { filterOf: (key) => filters.get(key), tonight: journalNight(now), worthOf });
  for (const [key, goalMin] of shoGoalOf) {
    const c = progress.get(key);
    const goals = shoGoals(goalMin, plan!.ratio);
    if (c) progress.set(key, cappedByLeg(c, [{ filter: plan!.narrowband, goalMin: goals.narrowband }, { filter: plan!.broadband, goalMin: goals.broadband }]));
  }
  return progress;
}

/** The catalog filter of fillers and suggestions (unset fields: the plan settings'). */
export interface TargetFilter {
  types?: string[];
  /** catalog keys (messier, caldwell, sh2…): an object in any of them */
  catalogs?: string[];
  minFovPercent?: number;
  maxMagnitude?: number;
  minSizeArcmin?: number;
  maxSizeArcmin?: number;
}

/** What the plan wants done now, typed: the instruction is this in the driver's words, the autopilot acts on it. */
export type PlanAction =
  /** nothing to collect: before or after the night, or no usable target; `until` when that changes */
  | { kind: 'wait'; why: 'before' | 'after' | 'no-target' | 'weather'; until: number | null }
  /** the focus-calibration block on its field */
  | { kind: 'calibrate'; gotoName: string; displayName: string; until: number; running: boolean }
  /** the scope is on the block's target */
  | { kind: 'stay'; target: ActionTarget; until: number }
  /** go to the block's target; `leaving` is what the scope is on instead */
  | { kind: 'target'; target: ActionTarget; until: number; leaving: string | null };

export interface ActionTarget {
  key: string;
  name: string;
  gotoName: string;
  displayName: string;
  /** the half of an SHO target it is about: the same target through the other filter is another job */
  leg?: ShoLeg;
  /** what to collect with, and whether it must be measured first */
  settings: TargetSettings;
  /** worked panel by panel, or by the firmware's own mosaic */
  mosaic?: { projectId: string; execution: string };
  /** the forecast is below the floor over the block (advisory) */
  cloudsForecast: boolean;
}

/** What the journal says about the stack running now, typed (sessionChecks renders it for the agent). */
export interface SessionChecks {
  /** none: no focus recorded this session; due: the focus model or the age and temperature say so */
  focus: 'ok' | 'none' | 'due';
  focusWhy?: string;
  /** most of the last frames were rejected */
  rejecting: { rejected: number; frames: number; from: number; to: number } | null;
  lines: string[];
}

export interface NowView {
  night: string;
  phase: 'before' | 'night' | 'after';
  at: number;
  block: Block | null;
  next: Block | null;
  minutesLeft: number | null;
  /** what the scope is on now, from the journal */
  scopeOn: string | null;
  onPlan: boolean | null;
  action: PlanAction;
  instruction: string;
}

export interface PlanDeps {
  site: () => sky.Site | null;
  /** the tele field of view, arcminutes */
  fovArcmin: () => { w: number; h: number };
  journal: Journal;
  /** the session the journal is recording now */
  active?: () => { night: string; session: JournalSession } | null;
  /** told when the plan changes what the agent should do now (a duty event) */
  notify?: (text: string) => void;
  now?: () => number;
  dir?: string;
  /** what the scope says about itself, for the capture settings of each block (acquisition planner) */
  facts?: FactsSource;
  /** the forecast, for tests */
  conditions?: () => Promise<((t: Date) => HourConditions | undefined) | null>;
  forecastStamp?: () => Promise<{ fetchedAt: string; stale: boolean } | null>;
}

/** Goals to start from, minutes: a cluster is bright, an easy target wants a couple of hours, a faint one many. */
const GOAL_CLUSTER_MIN = 60;
const GOAL_EASY_MIN = 120;
const GOAL_FAINT_MIN = 300;
const GOAL_UNKNOWN_MIN = 180;
const CLUSTER_TYPES = new Set(['OCl', 'GCl', '*Ass']);
function goalFor(type: string | undefined, bucket: string): number {
  if (type && CLUSTER_TYPES.has(type)) return GOAL_CLUSTER_MIN;
  return bucket === 'EASY' ? GOAL_EASY_MIN : bucket === 'NEEDS_INTEG' || bucket === 'SKIP_TONIGHT' ? GOAL_FAINT_MIN : GOAL_UNKNOWN_MIN;
}
function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const azDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
const newId = (p: string) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;

/** The night-plan duty's objective, in this driver's words (procedure.ts). */
export { planObjective } from './procedure.js';

/** A program target's SNR on this rig: the rate, what is collected reaches, and what the goal reaches (acquisition/snr-goal.ts). */
export interface ProgramSnr {
  /** SNR after one minute of integration */
  perSqrtMin: number;
  collected: number;
  atGoal: number;
  /** the owner's chart level of the goal (Acceptable … Ultra-deep) */
  level: string;
  filter: string;
  basis: string;
}

/** What an SHO target has through each of its two filters, against the ratio wanted. */
export interface ProgramSho {
  ratio: number;
  /** broadband over narrowband as collected, null without narrowband yet */
  actual: number | null;
  /** close enough to the ratio to make the SHO */
  met: boolean;
  /** narrowband first */
  legs: Array<{ leg: ShoLeg; filter: string; goalMin: number; collectedMin: number }>;
}

function shoView(t: Pick<ProgramTarget, 'filter' | 'goalMin'>, c: Collected | undefined): ProgramSho | null {
  const plan = isSho(t.filter) ? shoPlan() : null;
  if (!plan) return null;
  const goals = shoGoals(t.goalMin, plan.ratio);
  const legs = (['narrowband', 'broadband'] as const).map((leg) => ({ leg, filter: plan[leg], goalMin: goals[leg], collectedMin: c?.byFilter?.[plan[leg]]?.totalMin ?? 0 }));
  const r = shoRatio(plan, { narrowband: legs[0].collectedMin, broadband: legs[1].collectedMin });
  return { ratio: plan.ratio, actual: r.actual === null ? null : Math.round(r.actual * 10) / 10, met: r.met, legs };
}

/** A target block by name, with its filter where the target has two. */
const blockLabel = (b: Block): string => `${b.target!.displayName}${b.target!.leg ? ` through ${b.target!.filter}` : ''}`;

/** Whether the session's stack is running. */
const stackOpen = (s: JournalSession): boolean => {
  const last = [...s.marks].reverse().find((m) => m.kind === 'stack-start' || m.kind === 'stack-end');
  return last?.kind === 'stack-start';
};

export class PlanService extends SafeEmitter {
  private lastFacts: Awaited<ReturnType<PlanService['facts']>> = null;
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly cache = new Map<string, NightFile>();
  private readonly now: () => number;
  private readonly dir: string;
  private lastForecast: string | null = null;
  private lastBlockId: string | null = null;
  /** the forecast lookup of the last solve, for the duty samples' temperature checks */
  private lastConditions: ((t: Date) => HourConditions | undefined) | null = null;
  private readonly onSession = () => this.soon('a session ended');

  /** The forecast air temperature at the site at a moment (°C), while the last solve's forecast covers it. */
  temperatureAt(t = this.now()): number | undefined {
    return this.lastConditions?.(new Date(t))?.temperatureC;
  }

  constructor(private readonly d: PlanDeps) {
    super();
    this.now = d.now ?? Date.now;
    this.dir = d.dir ?? path.join(config.paths.data, 'plan', 'nights');
  }

  start(): void {
    if (this.timer) return;
    this.d.journal.on('session', this.onSession);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    setTimeout(() => void this.tick(), 3_000).unref?.();
    // the plan on file is kept after a restart, so no solve reads the forecast for minutes: a focus in
    // them had no air temperature to predict from and swept (2026-12-23, Abell 7)
    void (async () => this.conditions())().then(
      (c) => (this.lastConditions ??= c),
      (e) => log.debug(`no forecast at the start: ${errMsg(e)}`),
    );
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = this.debounce = null;
    this.d.journal.off('session', this.onSession);
  }

  // ---------------------------------------------------------------- persistence
  private file(night: string): string {
    return path.join(this.dir, `${night}.json`);
  }

  private load(night: string): NightFile {
    const hit = this.cache.get(night);
    if (hit) return hit;
    let f: NightFile = { plan: null, holds: [] };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(night), 'utf8')) as Partial<NightFile>;
      const plan = raw.plan ?? null;
      // blocks outside the plan's own window (another night's, filed here by mistake) are dropped
      if (plan) plan.blocks = plan.blocks.filter((b) => b.end > plan.window.start && b.start < plan.window.end);
      f = { plan, holds: Array.isArray(raw.holds) ? raw.holds : [], lock: raw.lock ?? null };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`ignoring unreadable ${this.file(night)}: ${errMsg(e)}`);
    }
    this.cache.set(night, f);
    return f;
  }

  private save(night: string): void {
    const f = this.cache.get(night);
    if (!f) return;
    try {
      writeFileAtomic(this.file(night), JSON.stringify(f));
      const keys = fs.readdirSync(this.dir).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort();
      for (const k of keys.slice(0, Math.max(0, keys.length - NIGHTS_KEPT))) fs.rmSync(path.join(this.dir, k), { force: true });
    } catch (e) {
      log.warn(`could not save the plan of ${night}: ${errMsg(e)}`);
    }
  }

  // ---------------------------------------------------------------- the night
  private site(): sky.Site {
    const s = this.d.site();
    if (!s) throw new Error('the observer location is not known (OBSERVER_LAT/OBSERVER_LON in .env, or the telescope reports one)');
    return s;
  }

  /** The night the plan is about now: tonight's, or (by day) the coming one. */
  currentNight(): { night: string; window: PlanWindow } {
    const site = this.site();
    const window = planWindow(site, new Date(this.now()), loadSettings());
    return { night: window.night, window };
  }

  /** Tonight's plan, solved first when there is none yet. */
  async plan(): Promise<PlannedNight> {
    const { night } = this.currentNight();
    const f = this.load(night);
    if (f.plan) return f.plan;
    return this.replan('first look at the night');
  }

  /** The plan of a night already solved (null if it never was). */
  planOf(night: string): PlannedNight | null {
    return this.load(night).plan;
  }

  /** Solve the night again from now (from its start, by day); serialized. */
  replan(reason: string): Promise<PlannedNight> {
    const run = this.chain.then(() => this.solve(reason));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private soon(reason: string): void {
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.replan(reason).catch((e) => log.warn(`replan (${reason}): ${errMsg(e)}`));
    }, DEBOUNCE_MS);
    this.debounce.unref?.();
  }

  private async conditions(): Promise<((t: Date) => HourConditions | undefined) | null> {
    if (this.d.conditions) return this.d.conditions();
    return weather.conditionsAt(this.site(), config.observer.timezone);
  }

  /** What the scope says about itself (null without a driver's source or when it fails). */
  private async facts(): Promise<(Partial<LiveFacts> & { driver: LiveFacts['driver'] }) | null> {
    return this.d.facts ? this.d.facts().catch((e) => (log.debug(`device facts: ${errMsg(e)}`), null)) : null;
  }

  private async forecastStamp(): Promise<{ fetchedAt: string; stale: boolean } | null> {
    if (this.d.forecastStamp) return this.d.forecastStamp();
    try {
      const f = await weather.forecast(this.site(), config.observer.timezone);
      return { fetchedAt: f.fetchedAt, stale: f.stale };
    } catch {
      return null;
    }
  }

  /** The filter a target on "auto" is collected through on this rig (undefined: the scope's facts or the catalog do not say). */
  private filterOf(name: string): OwnFilter | undefined {
    if (!this.lastFacts) return undefined;
    try {
      return targetFilter({ facts: this.lastFacts, site: this.site(), target: targetInfo(name) });
    } catch {
      return undefined;
    }
  }

  /** The candidates of a night: the program's targets, then the catalog planner's best as fillers. */
  private candidates(site: sky.Site, w: PlanWindow, settings: PlanSettings, conditions: ((t: Date) => HourConditions | undefined) | null): { list: Candidate[]; excluded: NonNullable<SolveInput['excluded']> } {
    const facts = this.lastFacts;
    const defaults = planDefaults();
    const moonIllum = sky.moonState(site, new Date((w.start.getTime() + w.end.getTime()) / 2)).illuminationPercent / 100;
    const glassFilters = defaults.filter ? [defaults.filter] : defaults.filters.length ? defaults.filters : ['none'];
    const list: Candidate[] = [];
    const excluded: NonNullable<SolveInput['excluded']> = [];
    const program = loadProgram();
    // the owner's own say in the target memory (Tonight / Plan: snooze, don't suggest again); a capture's rest is the program's goal here
    const userRests = loadRest().filter((r) => r.role === 'snoozed' || r.role === 'done');
    const restDays = restSettings().restDays;
    // each target's one filter (targetFilter: measured, else the model's, never the night's). A target's
    // progress counts only the filter it is collected through, once every filter it may use is measured
    const filters = new Map<string, string>();
    const settledFilters = new Map<string, string>();
    const unsettled: string[] = [];
    for (const t of program) {
      if (!t.enabled || (t.filter && t.filter !== 'auto')) continue;
      const f = this.filterOf(t.name);
      if (!f) continue;
      const key = targetKey(t.name);
      filters.set(key, f.filter);
      if (f.source === 'measured') settledFilters.set(key, f.filter);
      else if (f.measuredFilters.length) unsettled.push(key);
    }
    recordCollectingFilters(settledFilters, this.now(), unsettled);
    const progress = programProgress(this.d.journal, this.now());
    for (const target of program) {
      const key = targetKey(target.name);
      const prog = progress.get(key);
      // a mosaic stays one target: its goal is every panel's, and only what each panel is owed counts as collected
      const project = isMosaicOn(target, settings) ? this.projectOf(target, settings, facts, w.night) : null;
      const mp = project ? mosaicProgress(project, progress) : null;
      const t = mp ? { ...target, goalMin: mp.goalS / 60 } : target;
      const got = mp ? Math.round(mp.acceptedS / 60) : towardGoal(target, prog);
      const row = { key, programId: t.id, displayName: t.displayName, gotoName: t.gotoName, priority: t.priority, goalMin: t.goalMin, collectedMin: got };
      if (!t.enabled) {
        excluded.push({ ...row, status: 'disabled', reason: 'disabled in the program' });
        continue;
      }
      const rest = restState(t.name, w.night, userRests);
      if (rest) {
        excluded.push({ ...row, status: 'held', reason: rest.kind === 'done' ? 'marked "don\'t suggest again" (lift it in the Plan or Tonight tab)' : `snoozed until ${rest.until} (lift it in the Plan or Tonight tab)` });
        continue;
      }
      // collecting on past the goal: the target rest applies, counted from the night the goal was reached
      if (t.keepCollecting && got >= t.goalMin && prog) {
        let sum = 0;
        const reached = Object.keys(prog.byNight).sort().find((n) => (sum += prog.byNight[n]) >= t.goalMin);
        const until = reached ? addDays(reached, restDays) : null;
        if (until && w.night < until) {
          excluded.push({ ...row, status: 'held', reason: `goal met on ${reached}: resting until ${until} (target rest: ${restDays} days) before collecting more` });
          continue;
        }
      }
      if (t.notBefore && t.notBefore > w.night) {
        excluded.push({ ...row, status: 'waiting', reason: `waits until ${t.notBefore}` });
        continue;
      }
      if (isSho(t.filter) && !shoPlan()) {
        excluded.push({ ...row, status: 'waiting', reason: shoProblem() ?? 'SHO cannot be collected' });
        continue;
      }
      list.push({ ...this.programCandidate(t, key, got, glassFilters, moonIllum, filters.get(key), prog), ...(project ? { mosaic: { projectId: project.id, panels: project.panels.length, execution: project.execution } } : {}) });
    }
    if (settings.fillers) {
      try {
        const have = new Set(list.map((c) => c.key));
        for (const c of this.fillerPool(site, w, settings, conditions).candidates) if (!have.has(c.key)) list.push(c);
      } catch (e) {
        log.warn(`fillers: ${errMsg(e)}`);
      }
    }
    return { list, excluded };
  }

  /**
   * The catalog targets the plan may fill free time with: the catalog planner's best for the plan's
   * window through the target filter (Find targets), as plan candidates. The plan's fillers and the
   * Find targets list are both this pool, ranked by the plan's own scoring, so they cannot disagree.
   */
  private fillerPool(site: sky.Site, w: PlanWindow, settings: PlanSettings, conditions: ((t: Date) => HourConditions | undefined) | null, filter?: TargetFilter) {
    const defaults = planDefaults();
    const glassFilters = defaults.filter ? [defaults.filter] : defaults.filters.length ? defaults.filters : ['none'];
    const moonIllum = sky.moonState(site, new Date((w.start.getTime() + w.end.getTime()) / 2)).illuminationPercent / 100;
    // what has integration towards a goal already: the owner's snoozes and "don't suggest again" still win
    const progress = programProgress(this.d.journal, this.now());
    const userRests = loadRest().filter((x) => x.role === 'snoozed' || x.role === 'done');
    const inProgram = new Set(loadProgram().map((t) => targetKey(t.name)));
    // the general goal, as minutes or as each target's minutes for the owner's SNR
    const restGoalOf = (name: string, pos?: { raHours: number; decDeg: number }) => generalGoalMin(site, name, pos);
    const started = new Set<string>();
    for (const [key, c] of progress) {
      if (inProgram.has(key) || c.totalMin < FILLER_STARTED_MIN) continue;
      const restGoal = restGoalOf(key);
      if (restGoal && c.totalMin >= restGoal) continue;
      if (!restState(key, w.night, userRests)) started.add(key);
    }
    const p = this.catalogPlan(site, w, settings, conditions, { limit: Infinity, filter, started });
    const candidates: Candidate[] = [];
    const rows = new Map<string, (typeof p.targets)[number]>();
    for (const r of p.targets) {
      // "too small" and "larger than the frame" only keep a row from being the hero: as a filler its
      // framing already lowers its score, and it beats an empty sky. Only what tonight's sky and glass
      // cannot bring up at all stays out.
      if (r.gated && r.detectBucket === 'SKIP_TONIGHT') continue;
      const key = targetKey(r.name);
      if (rows.has(key)) continue;
      // the wider pool must not bring back what the owner rested
      if (restState(r.name, w.night, userRests)) continue;
      rows.set(key, r);
      const o = findObject(r.name);
      // the filter its block would be shot through, so the Moon is weighed against the right one
      const f = (o && this.filterOf(r.name)?.filter) || String(r.suggestedFilter ?? '').split(' (')[0];
      const got = towardGoal(restSettings(), progress.get(key));
      const goal = restGoalOf(r.name, { raHours: r.raHours, decDeg: r.decDeg }) || goalFor(o?.type, r.detectBucket);
      candidates.push({
        key,
        name: r.name,
        displayName: r.displayName,
        gotoName: r.gotoName,
        raHours: r.raHours,
        decDeg: r.decDeg,
        source: 'filler',
        fillerScore: r.score,
        ...(started.has(key) && got < goal ? { goalMin: goal, collectedMin: got } : {}),
        filter: f,
        narrowband: classifyFilter(f) !== 'broadband',
        moonKeep: o ? moonlitKeep(detectFor(o, { bortle: defaults.bortle, filter: f || chooseGlass(o, { filters: glassFilters, bortle: defaults.bortle }).filter }), moonIllum) : 1 - 0.7 * moonIllum,
        type: r.type,
        seeingSens: seeingSensitivity(o?.type),
      });
    }
    return { candidates, rows, resting: p.resting, gated: p.targets.filter((r) => r.gated) };
  }

  /** The catalog planner over the plan's window, through the plan's target filter (fillers and suggestions). */
  private catalogPlan(site: sky.Site, w: PlanWindow, settings: PlanSettings, conditions: ((t: Date) => HourConditions | undefined) | null, o: { limit: number; filter?: TargetFilter; started: ReadonlySet<string> }) {
    const defaults = planDefaults();
    const f = o.filter ?? {};
    const types = f.types ?? settings.fillerTypes;
    const catalogs = f.catalogs ?? settings.fillerCatalogs;
    return planNight(site, {
      start: w.start,
      end: w.end,
      now: new Date(this.now()),
      minAltitude: settings.minAltitude,
      types: types.length ? types : undefined,
      catalogs: catalogs.length ? catalogs : undefined,
      minFovPercent: (f.minFovPercent ?? settings.fillerMinFovPercent) || undefined,
      maxMagnitude: f.maxMagnitude ?? settings.fillerMaxMagnitude ?? undefined,
      minSizeArcmin: f.minSizeArcmin ?? settings.fillerMinSizeArcmin ?? undefined,
      maxSizeArcmin: f.maxSizeArcmin ?? settings.fillerMaxSizeArcmin ?? undefined,
      limit: o.limit,
      fovArcmin: this.d.fovArcmin(),
      timezone: config.observer.timezone,
      conditions: conditions ?? undefined,
      bortle: defaults.bortle,
      filter: defaults.filter || undefined,
      filters: defaults.filters,
      rig: defaults.rig,
      horizon: settings.useHorizon ? horizonFor(site) : undefined,
      started: o.started,
      spanNight: { blockMin: settings.minBlockMin },
    });
  }

  /**
   * Targets worth adding to the program, for tonight's window through a filter (types, frame fill,
   * magnitude, size): the catalog planner's ranking, without what the program already holds, with
   * a goal suggestion from the planner's integration advice.
   */
  async suggestions(filter: TargetFilter & { limit?: number } = {}): Promise<{ targets: Array<Record<string, unknown>>; resting: Array<{ name: string; displayName: string; penalty: number; reason: string }>; rest: ReturnType<typeof restSettings> }> {
    const now = this.now();
    const { input, w, settings } = await this.inputs(now);
    const site = input.site;
    const pool = this.fillerPool(site, w, settings, this.lastConditions, filter);
    const inProgram = new Set(loadProgram().map((t) => targetKey(t.name)));
    const candidates = pool.candidates.filter((c) => !inProgram.has(c.key));
    // the plan's own scoring, from now (or the plan's start), holds included
    const ranks = new Map(rankCandidates({ ...input, candidates }).map((r) => [r.key, r]));
    const plan = await this.plan().catch(() => null);
    const blocksOf = (key: string) => (plan?.blocks ?? []).filter((b) => b.target?.key === key && !b.past);
    const fov = this.d.fovArcmin();
    const general = restSettings();
    const facts = await this.facts();
    noteRigFacts(facts);
    const end = plan?.window.end ?? w.end.getTime();
    const settingsFor = (c: Candidate, k: { bestFrom: number | null; bestUntil: number | null }) => {
      if (!facts) return null;
      try {
        const from = k.bestFrom ?? Math.max(now, w.start.getTime());
        const to = k.bestUntil ?? end;
        // the target's own measurements win over the model's, as in the plan's blocks
        const q = qualityFor({ facts, site, target: targetInfo(c.name), from: new Date(from), to: new Date(to), conditions: this.lastConditions, filterMode: 'auto', journal: this.d.journal, cloudFloor: loadSettings().weatherMinScore, now });
        return q.measured ?? q.model;
      } catch {
        return null;
      }
    };
    const rows = candidates.map((c) => {
      const r = pool.rows.get(c.key)!;
      const k = ranks.get(c.key)!;
      const blocks = blocksOf(c.key);
      const size = Number(String(r.sizeArcmin).split('×')[0]);
      const acq = settingsFor(c, k);
      return {
        name: r.name,
        displayName: r.displayName,
        gotoName: r.gotoName,
        type: r.type,
        constellation: r.constellation,
        sizeArcmin: r.sizeArcmin,
        fillPercent: Number.isFinite(size) && fov.w ? Math.round((size / fov.w) * 100) : null,
        framing: r.framing,
        magnitude: r.magnitude,
        surfaceBrightness: r.surfaceBrightness,
        raHours: r.raHours,
        decDeg: r.decDeg,
        maxAltitude: r.maxAltitude,
        detect: r.detectBucket,
        detectReason: r.detectReason,
        filter: c.filter,
        subSeconds: r.subSeconds,
        subRangeSeconds: r.subRangeSeconds,
        subs: r.subs,
        exposureAdvice: r.exposureAdvice,
        restReason: r.restReason,
        obstructedNow: r.obstructedNow,
        clearsAt: r.clearsAt,
        /** the plan's view: scheduled blocks, else when and how well it is usable tonight */
        scheduled: blocks.map((b) => ({ start: b.start, end: b.end, expectedMin: b.expectedMin })),
        usableMin: k.usableMin,
        usableFrom: k.bestFrom,
        usableUntil: k.bestUntil,
        merit: k.meanMerit,
        sky: k.sky,
        planValue: k.value,
        notUsable: k.why,
        suggestedGoalMin: generalGoalMin(site, r.name, { raHours: r.raHours, decDeg: r.decDeg }) || acq?.integration.suggestedGoalMin || goalFor(findObject(r.name)?.type, r.detectBucket),
        /** in SNR mode, the general SNR this target is suggested at (the minutes above are its estimate) */
        suggestedSnr: general.goalMode === 'snr' ? general.snrTarget : null,
        /** the acquisition planner: settings for its best hours tonight, and the hours to a clean picture */
        capture: acq ? { filter: acq.settings.filter, gain: acq.settings.gain, subS: acq.settings.subS, frames: acq.settings.frames, hoursToGood: acq.integration.hoursTo.good, backgroundPct: acq.overexposure.backgroundPct, swamp: acq.subLength.swamp, swampWanted: acq.subLength.wanted, efficiencyPct: acq.subLength.efficiencyPct } : null,
      };
    });
    // what the plan scheduled first (in its order), then by what the plan could make of each
    rows.sort((a, b) => (b.scheduled.length ? 1 : 0) - (a.scheduled.length ? 1 : 0) || (a.scheduled[0]?.start ?? 0) - (b.scheduled[0]?.start ?? 0) || b.planValue - a.planValue);
    return { targets: rows.slice(0, filter.limit ?? 25), resting: pool.resting, rest: restSettings() };
  }

  /**
   * What the Tonight tab says of a scheduled target, for its block: detectability under tonight's
   * sky through its filter, how it fits the frame, and the sub-exposure advice for the hours it has.
   */
  private advise(t: BlockTarget, b: Block, conditions: ((t: Date) => HourConditions | undefined) | null, facts: Awaited<ReturnType<FactsSource>> | null, progress: ReturnType<typeof collected> | null): TargetAdvice | undefined {
    const o = findObject(t.name);
    if (!o) return undefined;
    const defaults = planDefaults();
    const usableMin = Math.max(0, (b.end - b.start) / 60e3 - b.overheadMin);
    const acquisition = facts ? this.acquisition(t, b, usableMin, conditions, facts, (t.leg && t.filter ? progress?.get(t.key)?.byFilter?.[t.filter] : progress?.get(t.key))?.totalMin ?? 0) : null;
    // the capture settings' filter is the one the block is shot through (unless the owner fixed one)
    if (acquisition) t.filter = acquisition.filter;
    const d = detectFor(o, { bortle: defaults.bortle, filter: t.filter });
    const mid = new Date((b.start + b.end) / 2);
    const sp = subPlan({ rig: { ...defaults.rig, band: d.band }, bortle: defaults.bortle, transitAlt: b.alt?.max ?? 45, usableMin, moonUp: !!b.moon, windKmh: conditions?.(mid)?.windKmh });
    return {
      framing: framing(o, this.d.fovArcmin()).text,
      detect: d.bucket,
      detectReason: d.reason,
      surfaceBrightness: d.sb === null ? null : Math.round(d.sb * 100) / 100,
      sub: sp ? { subS: sp.subS, rangeS: sp.subRangeS, subs: sp.subs, integrationMin: sp.integrationMin, line: sp.line } : null,
      acquisition: acquisition ?? undefined,
    };
  }

  /**
   * The acquisition planner's settings for a block (null when it cannot say: no catalog row, a
   * window below 10°). The target's own measurements (the collection quality engine) win over the
   * model: once the target is measured, the block is collected with the measured settings,
   * rescaled to its Moon and weather; until then the model's stand in and the block says to measure.
   */
  private acquisition(t: BlockTarget, b: Block, usableMin: number, conditions: ((t: Date) => HourConditions | undefined) | null, facts: Awaited<ReturnType<FactsSource>>, got: number): NonNullable<TargetAdvice['acquisition']> | null {
    try {
      const program = t.programId ? loadProgram().find((p) => p.id === t.programId) : undefined;
      const owned = t.leg ? t.filter : program?.filter && program.filter !== 'auto' ? program.filter : undefined;
      const q = qualityFor({ facts, site: this.site(), target: targetInfo(t.name), from: new Date(b.start), to: new Date(b.end), usableMin, conditions, filterMode: owned ?? 'auto', collectedMin: Math.round(got), journal: this.d.journal, cloudFloor: loadSettings().weatherMinScore, now: this.now() });
      const rec = q.measured ?? q.model;
      const a = q.answer;
      const pts = a.points.length;
      const aboutMin = pts ? Math.ceil(pointsDurationS(q.rig, a.points) / 60) : 0;
      const qLine =
        a.status === 'established'
          ? `measured on this target (${a.set ? new Date(a.set.at).toISOString().slice(0, 10) : '?'})`
          : a.status === 'refresh'
            ? `measured, but ${a.why[a.why.length - 1]?.replace(/^measure again when convenient: /, '') ?? 'the sky moved'}: re-measure after focusing (${pts} cohorts, ~${aboutMin} min)`
            : a.status === 'more'
              ? `measured but not settled: ${pts} more cohort(s) after focusing (~${aboutMin} min)`
              : a.status === 'needed'
                ? `measurements needed: ${a.set && a.unmeasuredFilters?.length ? `${a.unmeasuredFilters.join(', ')} not measured on this target, so the filters cannot be compared` : 'not measured on this target'}: ${pts ? `${pts} test cohorts after focusing (~${aboutMin} min) settle the filter, gain and sub — the plan's settings meanwhile` : "tonight's test cohorts are spent or spoiled, the plan's settings stand"}`
                : 'cannot be measured (no sub on offer): the model\'s settings';
      return {
        device: rec.device.name,
        filter: rec.settings.filter,
        gain: rec.settings.gain,
        subS: rec.settings.subS,
        frames: rec.settings.frames,
        ditherEverySubs: rec.settings.ditherEverySubs,
        backgroundPct: rec.overexposure.backgroundPct,
        coreClips: rec.overexposure.coreClips,
        starSaturationMag: rec.overexposure.starSaturationMag,
        snrTonight: rec.integration.snrTonight,
        hoursToGood: rec.integration.hoursTo.good,
        suggestedGoalMin: rec.integration.suggestedGoalMin,
        swamp: rec.subLength.swamp,
        swampWanted: rec.subLength.wanted,
        efficiencyPct: rec.subLength.efficiencyPct,
        line: q.measured ? a.why.slice(1, 3).join('; ') : rec.why.slice(0, 2).join('; '),
        apply: rec.apply,
        dark: rec.dark,
        quality: { status: a.status, source: q.measured ? 'measured' : 'model', line: qLine, points: pts, aboutMin, measuredAt: a.set?.at },
      };
    } catch (e) {
      log.debug(`acquisition for ${t.displayName}: ${errMsg(e)}`);
      return null;
    }
  }

  /** A program target's mosaic project for the frame in use (made on first need, then fixed). */
  private projectOf(t: ProgramTarget, settings: PlanSettings, facts: Awaited<ReturnType<PlanService['facts']>>, today: string): MosaicProject | null {
    const field = this.d.fovArcmin();
    const eqMode = facts?.eqMode;
    const native = facts ? pickDevice(facts).spec.mosaic?.native : undefined;
    return ensureProject(t, { field, mount: eqMode === true ? 'eq' : eqMode === false ? 'altaz' : 'unknown', eqMode, native, settings }, today);
  }

  /**
   * Each SNR-goal program target's minutes, worked out again for this rig and sky (acquisition/
   * snr-goal.ts) and saved when they changed, so every reader of the program counts the same goal.
   * A target the planner cannot rate keeps the minutes it had.
   */
  private settleGoals(site: sky.Site): number {
    let changed = 0;
    for (const t of loadProgram()) {
      if (t.goalMode !== 'snr' || t.snrGoal === undefined) continue;
      const min = snrGoalMin(site, t);
      if (min && min !== t.goalMin) {
        setEstimatedGoal(t.id, min);
        changed++;
      }
    }
    return changed;
  }

  /** A program target just added or changed: its SNR goal in minutes now, not at the next solve. */
  async settleGoal(t: ProgramTarget): Promise<ProgramTarget> {
    if (t.goalMode !== 'snr' || t.snrGoal === undefined) return t;
    let site: sky.Site;
    try {
      site = this.site();
    } catch {
      return t;
    }
    noteRigFacts(this.lastFacts ?? (await this.facts()));
    const min = snrGoalMin(site, t);
    return (min && setEstimatedGoal(t.id, min)) || t;
  }

  private programCandidate(t: ProgramTarget, key: string, got: number, glassFilters: string[], moonIllum: number, own?: string, prog?: Collected): Candidate {
    const o = findObject(t.name);
    const plan = isSho(t.filter) ? shoPlan() : null;
    let filter = plan ? plan.narrowband : t.filter && t.filter !== 'auto' ? t.filter : own;
    let keep = 1 - 0.7 * moonIllum;
    if (o) {
      const defaults = planDefaults();
      if (filter) keep = moonlitKeep(detectFor(o, { bortle: defaults.bortle, filter }), moonIllum);
      else {
        const g = chooseGlass(o, { filters: glassFilters, bortle: defaults.bortle });
        filter = g.filter;
        keep = moonlitKeep(g.d, moonIllum);
      }
    }
    return {
      key,
      name: t.name,
      displayName: t.displayName,
      gotoName: t.gotoName,
      raHours: t.raHours,
      decDeg: t.decDeg,
      source: 'program',
      programId: t.id,
      priority: t.priority,
      goalMin: t.goalMin,
      collectedMin: got,
      keepCollecting: t.keepCollecting,
      minAltitude: t.minAltitude,
      filter,
      narrowband: classifyFilter(filter) !== 'broadband',
      moonKeep: keep,
      sho: plan
        ? {
            ratio: plan.ratio,
            narrowband: { filter: plan.narrowband, moonKeep: keep, goalMin: shoGoals(t.goalMin, plan.ratio).narrowband, collectedMin: towardGoal(t, prog?.byFilter?.[plan.narrowband]) },
            broadband: { filter: plan.broadband, moonKeep: siiMoonlitKeep(moonIllum), goalMin: shoGoals(t.goalMin, plan.ratio).broadband, collectedMin: towardGoal(t, prog?.byFilter?.[plan.broadband]) },
          }
        : undefined,
      type: o?.typeName,
      seeingSens: seeingSensitivity(o?.type),
      notes: t.notes,
    };
  }

  private learned(settings: PlanSettings): PlannedNight['learned'] {
    const l = learn(this.d.journal);
    return {
      ...l,
      overheadMin: settings.overheadMin ?? l.overheadMin,
      efficiency: settings.efficiency ?? l.efficiency,
      overheadSource: settings.overheadMin !== null ? 'settings' : l.overheadLearned ? 'journal' : 'default',
      efficiencySource: settings.efficiency !== null ? 'settings' : l.efficiencyLearned ? 'journal' : 'default',
    };
  }

  /** The inputs of a solve for the current night from `from`. */
  private async inputs(fromMs: number): Promise<{ input: SolveInput; w: PlanWindow; settings: PlanSettings; f: NightFile; learned: PlannedNight['learned']; horizonSummary: string | null; buildMs: number }> {
    const site = this.site();
    const settings = loadSettings();
    const w = planWindow(site, new Date(this.now()), settings);
    const f = this.load(w.night);
    this.expireHolds(w.night, site);
    const conditions = settings.useForecast ? await this.conditions().catch(() => null) : null;
    this.lastConditions = conditions;
    const tc = Date.now();
    // the rig's facts: mosaics, and the quality engine's measured settings for the program's targets
    this.lastFacts = await this.facts();
    noteRigFacts(this.lastFacts);
    this.settleGoals(site);
    const { list, excluded } = this.candidates(site, w, settings, conditions);
    const buildMs = Date.now() - tc;
    const horizon = settings.useHorizon ? horizonFor(site) : undefined;
    const learned = this.learned(settings);
    const active = this.d.active?.();
    const current = active && active.night === w.night ? { key: parentKey(active.session.target), since: active.session.startedAt, leg: this.legOn(f.plan, active.session, this.now()) } : null;
    const input: SolveInput = {
      site,
      start: w.start,
      end: w.end,
      from: new Date(Math.max(w.start.getTime(), fromMs)),
      candidates: list,
      settings,
      overheadMin: learned.overheadMin,
      efficiency: learned.efficiency,
      holds: f.holds,
      horizon,
      conditions: conditions ?? undefined,
      mount: planDefaults().rig.mount,
      current,
      lock: current ? (f.lock ?? null) : null,
      excluded,
      history: f.plan?.blocks ?? [],
      idPrefix: `${w.night}-${Date.now().toString(36)}-`,
      timezone: config.observer.timezone,
      // the filter focus offsets, while this device's are not settled: once a night, in its first clear, steady stretch
      calibration: settings.focusCalibration ? calibrationInput(site, calibrationNeed(this.lastFacts, w.night, learned.overheadMin, this.now())) : null,
    };
    return { input, w, settings, f, learned, horizonSummary: horizon?.summary ?? null, buildMs };
  }

  /**
   * The half of an SHO target the scope is on: the running stack's filter says it. Between stacks (the
   * GoTo, the focus) it is what the plan has the scope there for now, else the last stack's.
   */
  private legOn(plan: PlannedNight | null, s: JournalSession, at: number): ShoLeg | undefined {
    const sho = shoPlan();
    const key = parentKey(s.target);
    if (!sho || !loadProgram().some((t) => isSho(t.filter) && targetKey(t.name) === key)) return undefined;
    const through = legOfFilter(sho, s.stats.filter);
    const block = plan?.blocks.find((b) => b.start <= at && b.end > at)?.target;
    const wanted = block?.key === key ? block.leg : undefined;
    return stackOpen(s) ? (through ?? wanted) : (wanted ?? through);
  }

  /**
   * The lock follows the night: the scope on the plan's current block locks that target to the
   * block's end; it ends with the block, or when the scope or the plan has left the target.
   */
  private syncLock(night: string): void {
    const f = this.load(night);
    const now = this.now();
    const active = this.d.active?.();
    const key = active && active.night === night ? targetKey(active.session.target) : null;
    const block = f.plan?.blocks.find((b) => b.start <= now && b.end > now);
    const leg = key && block?.target?.leg ? this.legOn(f.plan, active!.session, now) : undefined;
    const onBlock = !!key && block?.kind === 'target' && block.target?.key === key && block.target.leg === leg;
    const before = f.lock ?? null;
    let lock = before && before.until > now && before.key === key && before.leg === leg && onBlock ? before : null;
    if (!lock && onBlock) lock = { key: key!, until: block!.end, leg };
    if (lock?.key === before?.key && lock?.until === before?.until && lock?.leg === before?.leg) return;
    f.lock = lock;
    this.save(night);
    log.info(lock ? `${blockLabel(block!)} locked until ${hm(lock.until)}` : `lock on ${before!.key} ended`);
  }

  /** The next target block of the plan in force, after the one running now. */
  private nextBlockOf(plan: PlannedNight | null, now: number): SolveInput['incumbent'] {
    const b = plan?.blocks.find((x) => x.kind === 'target' && x.start > now);
    return b?.target ? { key: b.target.key, start: b.start, end: b.end } : null;
  }

  /** The target block the plan in force has now. A pinned one is the pin's to keep. */
  private blockNow(plan: PlannedNight | null, now: number): SolveInput['planned'] {
    const b = plan?.blocks.find((x) => x.kind === 'target' && x.start <= now && x.end > now);
    return b?.target && !b.pinned ? { key: b.target.key, start: b.start, end: b.end, leg: b.target.leg } : null;
  }

  private async solve(reason: string): Promise<PlannedNight> {
    const t0 = Date.now();
    this.syncLock(this.currentNight().night);
    const { input, w, f, learned, horizonSummary, buildMs } = await this.inputs(this.now());
    if (ROUTINE_REASONS.has(reason)) {
      input.incumbent = this.nextBlockOf(f.plan, this.now());
      input.planned = this.blockNow(f.plan, this.now());
    }
    const t1 = Date.now();
    const solved = solveNight(input);
    const solveMs = Date.now() - t1;
    const facts = await this.facts();
    // what each target has collected: one look at the library for the whole night, not one per block
    const progress = facts ? programProgress(this.d.journal, this.now()) : null;
    for (const b of solved.blocks) if (b.target && !b.past && !b.target.advice) b.target.advice = this.advise(b.target, b, this.lastConditions, facts, progress);
    const site = this.site();
    const moon = sky.moonState(site, new Date((w.start.getTime() + w.end.getTime()) / 2));
    const stamp = await this.forecastStamp();
    // the whole night's (the Plan tab's 'Night of'): the part already behind counts too, so a re-solve does not shrink it
    const sumBy = (k: Block['kind'], src?: 'program' | 'filler') => solved.blocks.filter((b) => b.kind === k && (!src || b.target?.source === src)).reduce((a, b) => a + (k === 'target' ? b.expectedMin : (b.end - b.start) / 60e3), 0);
    const plan: PlannedNight = {
      ...solved,
      night: w.night,
      generatedAt: this.now(),
      reason,
      window: { start: w.start.getTime(), end: w.end.getTime() },
      twilight: { sunset: w.sunset?.getTime() ?? null, astroDusk: w.astroDusk?.getTime() ?? null, astroDawn: w.astroDawn?.getTime() ?? null, sunrise: w.sunrise?.getTime() ?? null },
      moon: { ...solved.moon, phase: moon.phase },
      learned,
      horizon: horizonSummary,
      forecast: stamp,
      holds: f.holds,
      totals: { programMin: Math.round(sumBy('target', 'program')), fillerMin: Math.round(sumBy('target', 'filler')), gapMin: Math.round(sumBy('gap')), weatherMin: Math.round(sumBy('weather')), calibrationMin: Math.round(sumBy('calibration')) },
    };
    const sequence = (p: PlannedNight | null) => (p?.blocks ?? []).filter((b) => b.kind === 'target' && b.end > this.now()).map((b) => `${b.target!.key}/${b.target!.leg ?? ''}`).join(',');
    const changedSequence = sequence(f.plan) !== sequence(plan);
    f.plan = plan;
    this.lastForecast = stamp?.fetchedAt ?? this.lastForecast;
    this.save(w.night);
    this.syncLock(w.night);
    log.info(`plan for ${w.night} solved (${reason}) in ${Date.now() - t0} ms (candidates ${buildMs} ms, schedule ${solveMs} ms, the rest waiting on the forecast): ${plan.blocks.filter((b) => b.kind === 'target' && !b.past).length} blocks, ${plan.totals.programMin} min program, ${plan.totals.fillerMin} min fillers`);
    if (changedSequence) this.d.journal.event(w.night, 'plan', `plan ${reason === 'first look at the night' || reason === 'a new night' ? 'made' : `changed (${reason})`}: ${plan.blocks.filter((b) => b.kind === 'target' && !b.past).map((b) => `${blockLabel(b)} ${hm(b.start)}–${hm(b.end)}`).join(', ') || 'no target blocks'}`, this.now());
    this.emit('plan', plan);
    this.followBlock(plan);
    return plan;
  }

  /** The agent is told when the plan's current block changes target (a duty event), once per block. */
  private followBlock(plan: PlannedNight): void {
    const v = this.viewOf(plan, this.now());
    const id = v.block?.target ? `${v.block.target.key}@${v.block.start}` : v.block?.kind === 'calibration' ? `calibration@${v.block.start}` : null;
    if (id === this.lastBlockId) return;
    const prev = this.lastBlockId;
    this.lastBlockId = id;
    if (v.phase !== 'night' || (!v.block?.target && v.block?.kind !== 'calibration')) return;
    // the calibration's turn wakes the agent even at the night's first block: it is not a target it would go to by itself
    if (prev === null && v.block?.kind !== 'calibration') return;
    this.d.notify?.(`the night plan moved on: ${v.instruction}`);
  }

  private async tick(): Promise<void> {
    let site: sky.Site;
    try {
      site = this.site();
    } catch {
      return;
    }
    try {
      const now = this.now();
      const settings = loadSettings();
      const w = planWindow(site, new Date(now), settings);
      const f = this.load(w.night);
      this.syncLock(w.night);
      const during = now >= w.start.getTime() - LEAD_MS && now < w.end.getTime();
      const localHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: config.observer.timezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(now)));
      if (!f.plan) {
        if (during || localHour >= PREPARE_HOUR || now >= w.start.getTime() - 6 * 3600e3) await this.replan('a new night');
      } else if (now < w.end.getTime()) {
        // by day as by night: the coming night is kept solved against the latest forecast
        const stamp = await this.forecastStamp();
        const expired = this.expireHolds(w.night, site);
        if (stamp && stamp.fetchedAt !== this.lastForecast && this.lastForecast !== null) await this.replan('the forecast was updated');
        else if (expired) await this.replan('a hold ran out');
        else if (now - f.plan.generatedAt >= REFRESH_MS) await this.replan('half-hourly refresh');
        else if (during) this.followBlock(f.plan);
        if (stamp) this.lastForecast = stamp.fetchedAt;
      }
    } catch (e) {
      log.warn(`plan tick: ${errMsg(e)}`);
    }
  }

  // ---------------------------------------------------------------- holds
  /** Drop holds that have run out, and end auto holds whose target has risen clear; true if any changed. */
  private expireHolds(night: string, site: sky.Site): boolean {
    const f = this.load(night);
    const now = this.now();
    const before = f.holds.length;
    f.holds = f.holds.filter((h) => {
      if (h.until !== null && h.until <= now) return false;
      if (h.kind === 'hold' && h.cause === 'obstruction' && h.markedAlt !== undefined && h.markedAz !== undefined && h.target && now - h.createdAt >= HOLD_MIN_MS) {
        const o = this.resolve(h.target);
        if (o) {
          // clear of the obstruction it was blocked by (it rose out, or moved past it in azimuth), and above every other limit
          const aa = sky.altAz(site, o.raHours, o.decDeg, new Date(now));
          const lim = Math.max(loadSettings().minAltitude, this.obstructionHorizon(site, h.markedAz, h.markedAlt).limit(aa.azimuth));
          if (aa.altitude >= lim) return false;
        }
      }
      return true;
    });
    if (f.holds.length !== before) {
      this.save(night);
      this.d.journal.event(journalNight(now), 'hold', `${before - f.holds.length} hold(s) ran out`, now);
      return true;
    }
    return false;
  }

  private resolve(ref: string): { key: string; name: string; displayName: string; gotoName: string; raHours: number; decDeg: number } | null {
    const prog = loadProgram().find((t) => t.id === ref || targetKey(t.name) === targetKey(ref) || t.gotoName.toLowerCase() === ref.trim().toLowerCase());
    if (prog) return { key: targetKey(prog.name), name: prog.name, displayName: prog.displayName, gotoName: prog.gotoName, raHours: prog.raHours, decDeg: prog.decDeg };
    const o = findObject(ref);
    if (o) return { key: targetKey(o.id), name: o.id, displayName: displayName(o), gotoName: gotoLabel(o), raHours: o.raHours, decDeg: o.decDeg };
    const fromPlan = this.cache.get(this.currentNight().night)?.plan?.blocks.find((b) => b.target && (b.target.key === targetKey(ref) || b.target.gotoName.toLowerCase() === ref.toLowerCase()))?.target;
    return fromPlan ? { key: fromPlan.key, name: fromPlan.name, displayName: fromPlan.displayName, gotoName: fromPlan.gotoName, raHours: fromPlan.raHours, decDeg: fromPlan.decDeg } : null;
  }

  private addHold(h: Omit<Hold, 'id' | 'createdAt'>): Hold {
    const { night } = this.currentNight();
    const f = this.load(night);
    const hold: Hold = { ...h, id: newId('hold'), createdAt: this.now() };
    // one hold per target and kind: a new one replaces the old
    f.holds = f.holds.filter((x) => !(x.kind === hold.kind && x.target === hold.target && x.quadrant === hold.quadrant));
    f.holds.push(hold);
    this.save(night);
    this.d.journal.event(journalNight(this.now()), 'hold', `${hold.kind}${hold.displayName ? ` ${hold.displayName}` : ''}${hold.quadrant ? ` ${hold.quadrant} sky` : ''}${hold.until ? ` until ${hm(hold.until)}` : ' for the night'} — ${hold.reason}${hold.note ? `; ${hold.note}` : ''} (${hold.by})`, this.now(), hold.displayName);
    this.emit('holds', f.holds);
    return hold;
  }

  /**
   * The horizon an obstruction hold is judged against: the site's obstruction map,
   * raised in the direction the target was blocked to a little above where it was seen blocked:
   * the obstruction's top is at least there, and the frame's top edge has to clear it too.
   */
  private obstructionHorizon(site: sky.Site, az: number, alt: number): Horizon {
    const base = horizonFor(site);
    const half = Math.min(OBSTRUCTION_AZ_MAX_DEG, OBSTRUCTION_AZ_HALF_DEG / Math.max(0.1, Math.cos((alt * Math.PI) / 180)));
    return {
      limit: (x) => Math.max(base?.limit(x) ?? 0, azDiff(x, az) <= half ? alt + CLEAR_RISE_DEG : 0),
      summary: base?.summary ?? 'obstruction',
    };
  }

  /**
   * A target is obscured now. How long it stays out depends on what is in the way:
   *
   * - an obstruction (a tree, a roofline) stands still while the sky turns. Nothing is recorded for the
   *   site (its obstructions are the obstruction map's): the target is held until its own path takes
   *   it clear of the patch it was blocked in: a target low in the east rises out of it, one
   *   in the west sinks further behind it (out for the night), one low in the north slides along
   *   it and clears when it has moved past. The hold also ends as soon as the target is seen clear.
   * - a cloud drifts with the wind, not with the sky: nothing is learned about the site, and the
   *   target is held for a while (minutes, or HOLD_DEFAULT_MIN) and then tried again.
   */
  async obscured(ref: string, o: { cause?: Hold['cause']; minutes?: number; until?: number; reason?: string; by: HoldBy }): Promise<{ hold: Hold; now: NowView }> {
    const t = this.resolve(ref);
    if (!t) throw new Error(`"${ref}" is neither in the program, the catalog nor tonight's plan`);
    const site = this.site();
    const now = this.now();
    const end = this.currentNight().window.end;
    const aa = sky.altAz(site, t.raHours, t.decDeg, new Date(now));
    // a cause not given is held for a while, like a cloud
    const cause = o.cause ?? 'other';
    const given = o.until ?? (o.minutes ? now + o.minutes * 60e3 : null);
    let until: number | null = given;
    let note: string;
    if (cause === 'obstruction') {
      const horizon = this.obstructionHorizon(site, aa.azimuth, aa.altitude);
      const clear = clearsAt(site, t.raHours, t.decDeg, loadSettings().minAltitude, horizon, new Date(now + 5 * 60e3), end);
      const soon = sky.altAz(site, t.raHours, t.decDeg, new Date(now + 20 * 60e3));
      const side = quadrantOf(aa.azimuth);
      if (clear) {
        const at = sky.altAz(site, t.raHours, t.decDeg, clear);
        note = at.altitude > aa.altitude + 1 ? `rising (${side}): clear of the obstruction about ${hm(clear)}` : `moving along the obstruction (${side}): past it about ${hm(clear)}`;
      } else note = soon.altitude < aa.altitude ? `setting (${side}): it only sinks further behind the obstruction, out for the rest of the night` : 'does not clear the obstruction before the plan ends';
      if (given === null) until = clear ? clear.getTime() : null;
    } else {
      until = this.weatherHoldUntil(now, until, o.by, cause);
      note = `${cause === 'cloud' ? 'cloud' : 'held'}: tried again at ${hm(until)}`;
    }
    const hold = this.addHold({ kind: 'hold', target: t.key, displayName: t.displayName, from: now, until, reason: o.reason ?? `obscured (${cause})`, note, by: o.by, cause, markedAlt: Math.round(aa.altitude * 10) / 10, markedAz: Math.round(aa.azimuth) });
    await this.replan(`${t.displayName} obscured`);
    return { hold, now: await this.nowView() };
  }

  /** when a cloud / sky hold ends: what was asked, else the default; the agent's never past its cap */
  private weatherHoldUntil(now: number, asked: number | null, by: HoldBy, cause: Hold['cause'] = 'cloud'): number {
    const until = asked ?? now + HOLD_DEFAULT_MIN * 60e3;
    // the autopilot's longer holds are for a target that keeps failing: a cloud is looked at again as soon as the agent would
    return by === 'agent' || (by === 'autopilot' && cause === 'cloud') ? Math.min(until, now + AGENT_WEATHER_HOLD_MAX_MIN * 60e3) : until;
  }

  async skip(ref: string, o: { reason?: string; by: HoldBy }): Promise<Hold> {
    const t = this.resolve(ref);
    if (!t) throw new Error(`"${ref}" is not known`);
    const hold = this.addHold({ kind: 'skip', target: t.key, displayName: t.displayName, from: this.now(), until: null, reason: o.reason ?? 'skipped tonight', by: o.by });
    await this.replan(`${t.displayName} skipped`);
    return hold;
  }

  /** Put a target in a time (default: from now for the minimum block). It need not be in the program. */
  async pin(ref: string, o: { from?: number; until?: number; reason?: string; by: HoldBy; addToCandidates?: boolean }): Promise<Hold> {
    const t = this.resolve(ref);
    if (!t) throw new Error(`"${ref}" is not known`);
    const from = o.from ?? this.now();
    const until = o.until ?? from + loadSettings().minBlockMin * 60e3;
    if (until <= from) throw new Error('a pin must end after it starts');
    const inPlan = (await this.plan()).blocks.some((b) => b.target?.key === t.key) || loadProgram().some((p) => targetKey(p.name) === t.key);
    if (!inPlan) {
      // a pin on a target that is neither in the program nor a filler: it joins the program at low priority, with a goal of the pin's length
      addTarget({ name: t.name, raHours: t.raHours, decDeg: t.decDeg, goalMin: Math.round((until - from) / 60e3), priority: 2, notes: 'added by a pin' }, this.currentNight().night);
    }
    const hold = this.addHold({ kind: 'pin', target: t.key, displayName: t.displayName, from, until, reason: o.reason ?? 'pinned', by: o.by });
    await this.replan(`${t.displayName} pinned`);
    return hold;
  }

  async skyHold(quadrant: Quadrant, o: { minutes?: number; until?: number; reason?: string; by: HoldBy }): Promise<Hold> {
    const now = this.now();
    const until = this.weatherHoldUntil(now, o.until ?? (o.minutes ? now + o.minutes * 60e3 : null), o.by);
    const hold = this.addHold({ kind: 'sky', quadrant, from: now, until, reason: o.reason ?? `the ${quadrant} sky is out (cloud)`, by: o.by, cause: 'cloud' });
    await this.replan(`the ${quadrant} sky held`);
    return hold;
  }

  /** Lift holds by id, or every hold on a target or quadrant. */
  async release(ref: string): Promise<number> {
    const { night } = this.currentNight();
    const f = this.load(night);
    const key = targetKey(ref);
    const before = f.holds.length;
    f.holds = f.holds.filter((h) => !(h.id === ref || h.target === key || h.quadrant === ref.toUpperCase()));
    const n = before - f.holds.length;
    if (!n) throw new Error(`no hold matches "${ref}"`);
    this.save(night);
    this.d.journal.event(journalNight(this.now()), 'hold', `${n} hold(s) lifted (${ref})`, this.now());
    await this.replan('a hold was lifted');
    return n;
  }

  holds(): Hold[] {
    return this.load(this.currentNight().night).holds;
  }

  // ---------------------------------------------------------------- what to do now
  async nowView(at = this.now()): Promise<NowView> {
    return this.viewOf(await this.plan(), at);
  }

  /** The plan's view of a moment, synchronously from a solved plan (duty samples). */
  viewOf(plan: PlannedNight, at = this.now()): NowView {
    const active = this.d.active?.();
    const scopeOn = active && active.night === plan.night ? active.session.target : null;
    const blocks = plan.blocks;
    const block = blocks.find((b) => b.start <= at && b.end > at) ?? null;
    const next = blocks.find((b) => b.start > at && b.kind === 'target') ?? null;
    const phase: NowView['phase'] = at < plan.window.start ? 'before' : at >= plan.window.end ? 'after' : 'night';
    const legOn = active && scopeOn && block?.target?.leg ? this.legOn(plan, active.session, at) : undefined;
    const onPlan = block?.target && scopeOn ? targetKey(scopeOn) === block.target.key && (!legOn || legOn === block.target.leg) : null;
    const minutesLeft = block ? Math.round((block.end - at) / 60e3) : null;
    const actionTarget = (b: Block): ActionTarget => {
      const t = b.target!;
      const acq = t.advice?.acquisition;
      const q = acq?.quality;
      const measure = q && q.points > 0 && (q.status === 'needed' || q.status === 'more' || q.status === 'refresh') ? q.status : undefined;
      return {
        key: t.key,
        name: t.name,
        gotoName: t.gotoName,
        displayName: t.displayName,
        leg: t.leg,
        settings: { filter: t.filter, subS: acq?.subS, gain: acq?.gain, gainFixed: config.telescope.driver === 'seestar', measure, name: t.name, dark: acq?.dark ?? undefined },
        mosaic: t.mosaic ? { projectId: t.mosaic.projectId, execution: t.mosaic.execution } : undefined,
        cloudsForecast: !!b.clouds,
      };
    };
    const go = (t: ActionTarget) => driverSteps().target(t.gotoName, t.settings);
    // a focus calibration still to come before the next target: it is the agent's next job, not the target
    const nextCal = blocks.find((b) => b.kind === 'calibration' && b.calibration && !b.past && b.start > at && (!next || b.start <= next.start)) ?? null;
    const calNote = (b: Block) => `the focus calibration (${hm(b.start)}–${hm(b.end)}) on ${b.calibration!.field.displayName} near the zenith — this telescope's filter focus offsets still need measuring; placed in ${b.calibration!.why}`;
    let action: PlanAction;
    let instruction: string;
    if (phase === 'before') {
      action = { kind: 'wait', why: 'before', until: plan.window.start };
      const first = blocks.find((b) => (b.kind === 'target' || (b.kind === 'calibration' && b.calibration)) && !b.past && b.end > at);
      if (first?.kind === 'calibration') {
        const after = blocks.find((b) => b.kind === 'target' && !b.past && b.start >= first.end);
        instruction = `The plan starts at ${hm(plan.window.start)} with ${calNote(first)}. At ${hm(first.start)}: ${driverSteps().calibrate(first.calibration!.field.gotoName)}. Then ${after?.target ? `${after.target.displayName} at ${hm(after.start)}` : 'no target'}. Nothing is stacked before then; get ready (connect, open the arm).`;
      } else {
        const cal = blocks.find((b) => b.kind === 'calibration' && b.calibration && !b.past && b.end > at);
        instruction = `The plan starts at ${hm(plan.window.start)} with ${first?.target ? `${first.target.displayName} (${hm(first.start)}–${hm(first.end)})` : 'no target'}${cal ? `; ${calNote(cal)}` : ''}. Nothing is stacked before then; get ready (connect, open the arm).`;
      }
    } else if (phase === 'after') {
      action = { kind: 'wait', why: 'after', until: null };
      instruction = "The plan's night has ended.";
    } else if (block?.kind === 'calibration' && block.calibration) {
      const c = block.calibration;
      const j = calibrationJob();
      action = { kind: 'calibrate', gotoName: c.field.gotoName, displayName: c.field.displayName, until: block.end, running: j?.status === 'running' };
      const then = next?.target ? `; then ${next.target.displayName} at ${hm(next.start)}` : '';
      if (j?.status === 'running') instruction = `Focus calibration running on ${j.field ?? c.field.displayName} (${j.done}/${j.planned} sweeps${j.current ? `, now ${j.current}` : ''}): wait for it (focus_offsets action=status); no stack, GoTo or focus meanwhile${then}.`;
      else instruction = `Focus calibration now (${hm(block.start)}–${hm(block.end)}, ${dur(minutesLeft ?? 0)} left): the filter focus offsets of this telescope, measured on ${c.field.displayName} near the zenith (alt ${Math.round(c.field.altDeg)}°) — ${driverSteps().calibrate(c.field.gotoName)}${then}.`;
    } else if (!block || block.kind !== 'target') {
      // 'weather' blocks come only from plans solved before the forecast floor became advisory
      action = { kind: 'wait', why: block?.kind === 'weather' ? 'weather' : 'no-target', until: block?.end ?? next?.start ?? null };
      const why = block?.kind === 'weather' ? 'the forecast is below the floor' : 'no target is usable';
      instruction = `${why} until ${block ? hm(block.end) : '?'}${nextCal ? `; then ${calNote(nextCal)}` : ''}${next?.target ? `; then ${next.target.displayName} at ${hm(next.start)}` : ''}. Check the sky (sky_check) and, if part of it is clear, night_plan action=alternates.`;
    } else if (onPlan) {
      action = { kind: 'stay', target: actionTarget(block), until: block.end };
      // an SHO target between its two filters: the scope is there, the stack through this one has still to be started
      const start = block.target!.leg && active && !stackOpen(active.session) ? ` Nothing is stacking: collect it through ${block.target!.filter} (${go(action.target)}).` : '';
      instruction = `On plan: ${blockLabel(block)} until ${hm(block.end)} (${dur(minutesLeft ?? 0)} left)${nextCal ? `; then the focus calibration at ${hm(nextCal.start)}` : ''}${next?.target ? `; next ${blockLabel(next)} at ${hm(next.start)}` : ''}.${start}`;
    } else if (scopeOn) {
      const target = actionTarget(block);
      action = { kind: 'target', target, until: block.end, leaving: scopeOn };
      instruction = `The scope is on ${scopeOn}${legOn ? ` through ${active!.session.stats.filter ?? 'another filter'}` : ''} but the plan says ${blockLabel(block)} since ${hm(block.start)} (until ${hm(block.end)}): ${driverSteps().stop}, then ${go(target)}. If ${block.target!.displayName} is clouded: night_plan action=obscured target=${block.target!.gotoName} cause=cloud; blocked by something on the ground: cause=obstruction.`;
    } else {
      const target = actionTarget(block);
      action = { kind: 'target', target, until: block.end, leaving: null };
      instruction = `Now: ${blockLabel(block)} (${hm(block.start)}–${hm(block.end)}, ${dur(minutesLeft ?? 0)} left): ${go(target)}.`;
    }
    if (phase === 'night' && block?.target && block.clouds) instruction += ` Clouds forecast (${block.clouds.sky}/100, below the ${block.clouds.floor}/100 floor; advisory): sky_check first; if ${block.target.displayName} is obscured, night_plan action=obscured target=${block.target.gotoName} cause=cloud for an alternate.`;
    if (phase === 'night' && block?.target?.notes) instruction += ` Owner's note on it: ${block.target.notes}`;
    return { night: plan.night, phase, at, block, next, minutesLeft, scopeOn, onPlan, action, instruction };
  }

  /** The plan's lines in a duty sample. */
  dutyLines(at = this.now()): string[] {
    let plan: PlannedNight | null = null;
    try {
      plan = this.load(this.currentNight().night).plan;
    } catch {
      return [];
    }
    if (!plan) return ['- night plan: not solved yet (night_plan action=show solves it)'];
    const v = this.viewOf(plan, at);
    const lines = [`- night plan: ${v.instruction}`];
    if (v.block?.target?.mosaic?.execution === 'panels') lines.push(`- mosaic: this block's target is ${v.block.target.mosaic.panels} panels (project ${v.block.target.mosaic.projectId}). Do not goto the target itself: get_next_mosaic_panel gives the panel, its coordinates and how long to stack; goto_target with that name, ra_hours and dec_deg, stack, then ask it again.`);
    if (v.phase === 'night' && v.block?.target) {
      const job = qualityJob();
      const q = v.block.target.advice?.acquisition?.quality;
      if (job?.status === 'running') lines.push(`- collection quality: measuring ${job.targetName} (${job.done}/${job.planned} cohorts${job.current ? `, now ${job.current}` : ''}): do not stack until acquisition_quality action=status says done`);
      else if (job && job.target === v.block.target.key && job.endedAt && at - job.endedAt < 30 * 60e3 && job.status === 'done' && job.answer?.settings && (!v.block.target.leg || sameFilter(job.answer.settings.filter, v.block.target.filter))) lines.push(`- collection quality: ${job.targetName} measured — collect with ${job.apply ?? JSON.stringify(job.answer.settings)}`);
      else if (q) lines.push(`- collection quality (${v.block.target.displayName}): ${q.line}`);
    }
    if (v.phase === 'night' && v.block?.kind === 'calibration') {
      const j = calibrationJob();
      if (j?.status === 'running') lines.push(`- focus calibration: ${j.done}/${j.planned} sweeps (~${j.aboutMin} min in all)${j.log.length ? `; last: ${j.log[j.log.length - 1].slice(9)}` : ''}`);
      else if (v.block.calibration) lines.push(`- focus calibration: ${v.block.calibration.why}`);
    }
    const alts = v.block?.alternates ?? [];
    if (v.phase === 'night' && alts.length) lines.push(`- plan alternates now: ${alts.slice(0, 3).map((a) => `${a.gotoName} (${a.quadrant}, alt ${a.alt}°)`).join(', ')}`);
    if (v.phase === 'night') lines.push(...this.sessionChecks(at).lines);
    const holds = plan.holds.filter((h) => h.until === null || h.until > at);
    if (holds.length) lines.push(`- plan holds: ${holds.map((h) => `${h.kind} ${h.displayName ?? h.quadrant ?? ''}${h.until ? ` until ${hm(h.until)}` : ' for the night'}${h.note ? ` (${h.note})` : ''}`).join('; ')}`);
    return lines;
  }

  /**
   * What the journal says about the stack running now: a focus that is due (the temperature has
   * moved since it, or it is old), none at all, or a stack that is rejecting most of its frames.
   */
  sessionChecks(at = this.now(), ready: RefocusReadiness = BALANCED): SessionChecks {
    const checks: SessionChecks = { focus: 'ok', rejecting: null, lines: [] };
    const act = this.d.active?.();
    if (!act) return checks;
    const s = act.session;
    const lastStart = [...s.marks].reverse().find((m) => m.kind === 'stack-start');
    const lastEnd = [...s.marks].reverse().find((m) => m.kind === 'stack-end');
    if (!lastStart || (lastEnd && lastEnd.at > lastStart.at)) return checks;
    const out = checks.lines;
    const focus = [...s.marks].reverse().find((m) => m.kind === 'focus-done' || m.kind === 'finefocus-done');
    const tempAt = (t: number) => this.lastConditions?.(new Date(t))?.temperatureC;
    if (!focus) {
      checks.focus = 'none';
      out.push(`- focus: none recorded for ${s.displayName ?? s.target} tonight; if the stars look soft (analyze_subs): ${driverSteps().refocus}`);
    } else {
      const ageMin = Math.round((at - focus.at) / 60e3);
      const t0 = tempAt(focus.at);
      const t1 = tempAt(at);
      const dT = t0 !== undefined && t1 !== undefined ? t1 - t0 : null;
      // the focus model, when it can tell: the fitted slope times the temperature change since the focus
      const model = refocusDue(focus.at, at, ready.modelShare);
      if (ageMin < ready.minGapMin) {
        // too soon after the last one
      } else if (model) {
        if (model.due) {
          checks.focus = 'due';
          checks.focusWhy = model.line;
          out.push(`- refocus due: ${model.line}; ${driverSteps().refocus}`);
        }
      } else if ((dT !== null && Math.abs(dT) >= ready.deltaC) || ageMin >= ready.maxMin) {
        const why = dT !== null && Math.abs(dT) >= ready.deltaC ? `the forecast temperature has ${dT < 0 ? 'fallen' : 'risen'} ${Math.abs(dT).toFixed(1)} °C since the focus at ${hm(focus.at)}` : `the last focus was ${dur(ageMin)} ago (${hm(focus.at)})`;
        checks.focus = 'due';
        checks.focusWhy = why;
        out.push(`- refocus due: ${why}${focus.value !== undefined ? ` at position ${focus.value}` : ''}; check analyze_subs, and if the stars have grown: ${driverSteps().refocus}`);
      }
    }
    const recent = s.samples.filter((x) => x.at >= at - REJECT_WINDOW_MIN * 60e3);
    if (recent.length >= 2) {
      const a = recent[0];
      const b = recent[recent.length - 1];
      const kept = b.stacked - a.stacked;
      const rej = b.rejected - a.rejected;
      if (kept + rej >= REJECT_MIN_FRAMES && rej / (kept + rej) > REJECT_FLAG) {
        checks.rejecting = { rejected: rej, frames: kept + rej, from: a.at, to: b.at };
        out.push(`- stack rejecting: ${rej} of the last ${kept + rej} frames rejected (${hm(a.at)}–${hm(b.at)}); look (view_camera, analyze_subs): cloud → night_plan action=obscured cause=cloud; trailing or wind → check tracking; soft stars → refocus`);
      }
    }
    return checks;
  }

  /** Ranked targets to take instead of the plan's from a moment: other quadrants first. */
  async alternates(o: { at?: number; exclude?: string[]; quadrant?: Quadrant; limit?: number } = {}): Promise<Alternate[]> {
    const at = o.at ?? this.now();
    const { input } = await this.inputs(at);
    const exclude = (o.exclude ?? []).map((x) => this.resolve(x)?.key ?? targetKey(x));
    // the plan's own current target is what the caller is replacing
    const cur = this.viewOf(await this.plan(), at).block?.target?.key;
    return alternatesAt(input, new Date(at), { exclude: cur ? [...exclude, cur] : exclude, quadrant: o.quadrant, limit: o.limit });
  }

  /** Which plan block a target belongs to at a moment (the journal ties sessions to it). */
  blockFor(target: string, at: number): { id: string } | null {
    try {
      const plan = this.load(this.currentNight().night).plan;
      const key = parentKey(target);
      const mine = (plan?.blocks ?? []).filter((x) => x.target?.key === key && x.start - 30 * 60e3 <= at && x.end > at);
      const b = mine.find((x) => x.start <= at) ?? mine[0];
      return b ? { id: b.id } : null;
    } catch {
      return null;
    }
  }

  /** The program with what each target has collected and what tonight's plan gives it. */
  async programView(): Promise<Array<ProgramTarget & { key: string; collectedMin: number; effectiveMin: number; journalOnlyMin: number; nights: number; lastNight: string | null; tonight: PlannedNight['outlook'][number] | null; snr: ProgramSnr | null; sho: ProgramSho | null }>> {
    const progress = programProgress(this.d.journal, this.now());
    let plan: PlannedNight | null = null;
    try {
      plan = await this.plan();
    } catch {
      /* no site */
    }
    const settings = loadSettings();
    const field = this.d.fovArcmin();
    let site: sky.Site | null = null;
    try {
      site = this.site();
      noteRigFacts(this.lastFacts ?? (await this.facts()));
      this.settleGoals(site);
    } catch {
      /* no site: no SNR estimates, the saved minutes stand */
    }
    return loadProgram().map((target) => {
      const key = targetKey(target.name);
      const c = progress.get(key);
      const project = isMosaicOn(target, settings) ? existingProject(key, field) : undefined;
      const mp = project ? mosaicProgress(project, progress) : null;
      const t = mp ? { ...target, goalMin: mp.goalS / 60 } : target;
      const collectedMin = mp ? Math.round(mp.acceptedS / 60) : (c?.totalMin ?? 0);
      // the SNR the integration reaches: per panel for a mosaic (each panel is its own stack)
      const panels = mp && project ? Math.max(1, project.panels.length) : 1;
      const rate = site ? snrRate(site, target, collectingFilter(target)) : null;
      const sho = shoView(target, c);
      // SHO: the SNR is the narrowband half's, and its rate is told per minute of the whole target
      const times = shoTimes(target);
      const nb = sho && c?.byFilter?.[sho.legs[0].filter];
      const atGoal = rate ? snrAfter(rate, t.goalMin / panels / times) : 0;
      const snr: ProgramSnr | null = rate
        ? { perSqrtMin: Math.round((rate.snrPerSqrtMin / Math.sqrt(times)) * 1000) / 1000, collected: snrAfter(rate, mp ? collectedMin / panels : ((sho ? nb?.effectiveMin : c?.effectiveMin) ?? 0)), atGoal, level: snrLevel(target.goalMode === 'snr' && target.snrGoal !== undefined ? target.snrGoal : atGoal), filter: rate.filter, basis: rate.basis }
        : null;
      return { ...t, key, collectedMin, effectiveMin: mp ? collectedMin : (c?.effectiveMin ?? 0), journalOnlyMin: c?.journalOnlyMin ?? 0, nights: c?.nights ?? 0, lastNight: c?.lastNight ?? null, tonight: plan?.outlook.find((x) => x.key === key) ?? null, snr, sho };
    });
  }

  /** The Calendar tab: each target's coming nights, windows and progress towards its goal. */
  async calendar(o: Pick<CalendarOptions, 'filters' | 'programOnly' | 'teleFovWidthArcmin' | 'limit'>): Promise<Awaited<ReturnType<typeof buildCalendar>>> {
    const site = this.site();
    const settings = loadSettings();
    return buildCalendar({ ...o, site, settings, horizon: settings.useHorizon ? horizonFor(site) : undefined, efficiency: this.learned(settings).efficiency, progress: programProgress(this.d.journal, this.now()), now: this.now() });
  }

  /** The program or the settings changed: solve again shortly. */
  changed(what: string): void {
    this.soon(what);
  }
}

export { quadrantOf, SLOT_MIN, nightKey };
