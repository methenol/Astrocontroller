/**
 * What has been collected so far, per target, and what the journal has learned about the rig.
 *
 * The library is the record of what was collected (sessions transferred off the scope, counted
 * from their kept subs, library/sessions.ts): a session the owner deleted from it, or subs they
 * threw out, no longer count, and the plan goes back to collecting them. The journal (what the
 * scope stacked, recorded live) only stands in for the night in progress, whose sessions are still
 * on the scope until the end-of-night transfer: without it a target that reached its goal tonight
 * would be planned again at the next replan. Every earlier night is the library's alone.
 *
 * Only this profile's telescope counts (its library holds its own sessions; one migrated from the
 * shared root can still hold the other maker's), and with a filter wanted for a target, only what
 * was shot through it: a target asked for in Duo-Band has collected nothing towards it from an
 * Astro night. The library knows every session's filter (sessions.ts sessionFilter); the journal
 * knows the Seestar's but not the Dwarf's, so tonight's journal session with no filter counts
 * towards a filter goal (it is the only record there is yet).
 *
 * The learned numbers close the loop: a GoTo plus focus that takes 9 minutes at this site, or a
 * stacker that keeps 70 % of the wall time, makes the plan's blocks honest about what they yield.
 */
import { captureLog } from '../library/sessions.js';
import { targetKey } from '../astro/rest.js';
import type { Journal } from './journal.js';
import { journalNight, nightOfStamp } from './clock.js';
import { config } from '../config.js';
import { sameFilter } from '../astro/acquisition/devices.js';

export interface Collected {
  /** minutes of integration, all nights */
  totalMin: number;
  libraryMin: number;
  /** minutes only the journal knows of (tonight's, not transferred yet) */
  journalOnlyMin: number;
  nights: number;
  lastNight: string | null;
  /** the minutes weighed by what each night's subs were worth against the best their field gave (acquisition/readings.ts); nights without readings count whole */
  effectiveMin: number;
  /** per night, minutes */
  byNight: Record<string, number>;
  /** a target wanted through several filters (SHO): what each has, by the name asked for */
  byFilter?: Record<string, Collected>;
}

export interface Learned {
  /** minutes from the GoTo to stacking (slew, centring, focus) */
  overheadMin: number;
  /** integration per minute of stacking */
  efficiency: number;
  /** how many sessions they were learned from (0 = defaults) */
  samples: number;
  /** whether each is learned from the journal (enough sessions) or still the default */
  overheadLearned?: boolean;
  efficiencyLearned?: boolean;
}

/** Without a journal to learn from. */
export const LEARNED_DEFAULTS: Learned = { overheadMin: 8, efficiency: 0.75, samples: 0 };
const MIN_SAMPLES = 3;
const LEARN_FROM = 40;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export interface CollectedOptions {
  nights?: number;
  /** the filter wanted for a target key ("auto" or none: every filter counts), or the several it is collected through */
  filterOf?: (key: string) => string | readonly string[] | undefined;
  /** the maker whose library sessions count (default: this process's telescope); null = every one */
  device?: 'dwarf' | 'seestar' | null;
  /** the night in progress (journal night key), the only one the journal counts (default: now's) */
  tonight?: string;
  /** what a target's minutes of each night were worth, 0–1 */
  worthOf?: (key: string, filter: string | undefined) => Record<string, number>;
}

/** What counts toward a goal: an SNR is reached by light over noise, so its minutes are weighed; a time goal is the owner's hours as they are. */
export const towardGoal = (t: { goalMode?: 'time' | 'snr' }, c: Pick<Collected, 'totalMin' | 'effectiveMin'> | undefined): number => (t.goalMode === 'snr' ? c?.effectiveMin : c?.totalMin) ?? 0;

/** Per target key (rest.targetKey), minutes collected per night: the library's, and tonight's from the journal until it is transferred. */
export function collected(journal: Pick<Journal, 'recentSessions'> | null, opts: CollectedOptions = {}): Map<string, Collected> {
  // a target wanted through several filters is counted once per filter, then added up
  const wantedOf = new Map<string, readonly string[] | null>();
  const wanted = (key: string): readonly string[] | null => {
    if (!wantedOf.has(key)) {
      const f = opts.filterOf?.(key);
      wantedOf.set(key, !f || f === 'auto' ? null : typeof f === 'string' ? [f] : f);
    }
    return wantedOf.get(key)!;
  };
  /** which of the target's counts a session through `filter` goes to: '' for one wanted through any */
  const countOf = (key: string, filter: string | undefined): string | undefined => {
    const want = wanted(key);
    return want ? want.find((w) => sameFilter(filter, w)) : '';
  };
  type Counts = Map<string, Map<string, Map<string, number>>>;
  const add = (to: Counts, key: string, filter: string, night: string, min: number) => {
    const of = to.get(key) ?? new Map<string, Map<string, number>>();
    const m = of.get(filter) ?? new Map<string, number>();
    m.set(night, (m.get(night) ?? 0) + min);
    of.set(filter, m);
    to.set(key, of);
  };
  const device = opts.device === undefined ? config.telescope.driver : opts.device;
  const tonight = opts.tonight ?? journalNight(Date.now());
  const lib: Counts = new Map();
  for (const c of captureLog()) {
    const night = c.startedAt ? nightOfStamp(c.startedAt) : null;
    if (!night) continue;
    if (device && c.device && c.device !== device) continue;
    const key = targetKey(c.target);
    const to = countOf(key, c.filter);
    if (to !== undefined) add(lib, key, to, night, c.integrationS / 60);
  }
  const jour: Counts = new Map();
  for (const s of journal?.recentSessions(opts.nights ?? 3650) ?? []) {
    // an earlier night is in the library, or is not collected any more
    if (s.night !== tonight || !s.stats.integrationS) continue;
    const key = targetKey(s.target);
    // what earlier stacks of the visit took through another filter is that filter's
    const others = Object.entries(s.stats.otherFilters ?? {});
    const own = s.stats.integrationS - others.reduce((a, [, sec]) => a + sec, 0);
    const want = wanted(key);
    // no filter recorded: it counts towards a single filter's goal (the only record there is yet), but not towards one of several
    const to = !s.stats.filter && want?.length === 1 ? want[0] : countOf(key, s.stats.filter);
    if (to !== undefined && own > 0) add(jour, key, to, s.night, own / 60);
    for (const [f, sec] of others) {
      const at = countOf(key, f);
      if (at !== undefined) add(jour, key, at, s.night, sec / 60);
    }
  }
  const tally = (key: string, filter: string): Collected => {
    const l = lib.get(key)?.get(filter) ?? new Map<string, number>();
    const j = jour.get(key)?.get(filter) ?? new Map<string, number>();
    const byNight: Record<string, number> = {};
    let total = 0;
    let libraryMin = 0;
    let journalOnly = 0;
    let effective = 0;
    const worth = opts.worthOf?.(key, filter || undefined) ?? {};
    for (const n of new Set([...l.keys(), ...j.keys()])) {
      const a = l.get(n) ?? 0;
      const b = j.get(n) ?? 0;
      const v = Math.max(a, b);
      byNight[n] = Math.round(v);
      total += v;
      effective += v * (worth[n] ?? 1);
      libraryMin += a;
      if (b > a) journalOnly += b - a;
    }
    const nights = Object.keys(byNight).sort();
    return { totalMin: Math.round(total), libraryMin: Math.round(libraryMin), journalOnlyMin: Math.round(journalOnly), effectiveMin: Math.round(effective), nights: nights.length, lastNight: nights[nights.length - 1] ?? null, byNight };
  };
  const out = new Map<string, Collected>();
  for (const key of new Set([...lib.keys(), ...jour.keys()])) {
    const want = wanted(key);
    if (!want || want.length < 2) {
      out.set(key, tally(key, want?.[0] ?? ''));
      continue;
    }
    const byFilter = Object.fromEntries(want.map((f) => [f, tally(key, f)]));
    out.set(key, { ...sumCollected(Object.values(byFilter)), byFilter });
  }
  return out;
}

const sumCollected = (parts: Collected[]): Collected => {
  const byNight: Record<string, number> = {};
  for (const p of parts) for (const [n, v] of Object.entries(p.byNight)) byNight[n] = (byNight[n] ?? 0) + v;
  const nights = Object.keys(byNight).sort();
  const sum = (k: 'totalMin' | 'libraryMin' | 'journalOnlyMin' | 'effectiveMin') => parts.reduce((a, p) => a + p[k], 0);
  return { totalMin: sum('totalMin'), libraryMin: sum('libraryMin'), journalOnlyMin: sum('journalOnlyMin'), effectiveMin: sum('effectiveMin'), nights: nights.length, lastNight: nights[nights.length - 1] ?? null, byNight };
};

/** An SHO target's count towards its goal: each half up to its own share of it, so too much of one never stands in for the other. byFilter stays what was collected. */
export function cappedByLeg(c: Collected, goals: ReadonlyArray<{ filter: string; goalMin: number }>): Collected {
  if (!c.byFilter) return c;
  const parts = goals.flatMap(({ filter, goalMin }) => {
    const p = c.byFilter![filter];
    if (!p) return [];
    let left = goalMin;
    const byNight: Record<string, number> = {};
    for (const n of Object.keys(p.byNight).sort()) {
      const v = Math.min(left, p.byNight[n]);
      left -= v;
      if (v > 0) byNight[n] = v;
    }
    return [{ ...p, totalMin: Math.min(goalMin, p.totalMin), effectiveMin: Math.min(goalMin, p.effectiveMin), byNight }];
  });
  // the nights are those it was shot on, counted towards the goal or not
  return { ...sumCollected(parts), nights: c.nights, lastNight: c.lastNight, byFilter: c.byFilter };
}

/** The rig's switch overhead and stacking efficiency from recent sessions. */
export function learn(journal: Pick<Journal, 'recentSessions'> | null): Learned {
  const sessions = (journal?.recentSessions(30) ?? []).slice(0, LEARN_FROM);
  const overheads: number[] = [];
  const effs: number[] = [];
  for (const s of sessions) {
    // a session opened on a target the scope was already sent to has no GoTo mark: it counts from its start
    const began = s.marks.find((m) => m.kind === 'goto-start')?.at ?? s.startedAt;
    const firstStack = s.marks.find((m) => m.kind === 'stack-start')?.at;
    if (firstStack && firstStack > began) {
      const min = (firstStack - began) / 60e3;
      if (min > 0.5 && min < 60) overheads.push(min);
    }
    if (s.stats.efficiencyPct && s.stats.stackS && s.stats.stackS > 15 * 60) effs.push(s.stats.efficiencyPct / 100);
  }
  return {
    overheadMin: overheads.length >= MIN_SAMPLES ? Math.round(median(overheads) * 10) / 10 : LEARNED_DEFAULTS.overheadMin,
    efficiency: effs.length >= MIN_SAMPLES ? Math.round(Math.max(0.2, Math.min(1, median(effs))) * 100) / 100 : LEARNED_DEFAULTS.efficiency,
    samples: Math.min(overheads.length, effs.length),
    overheadLearned: overheads.length >= MIN_SAMPLES,
    efficiencyLearned: effs.length >= MIN_SAMPLES,
  };
}
