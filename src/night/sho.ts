/**
 * SHO from broadband: a program target whose filter is "SHO" is collected through two of the scope's
 * filters. The dual-band one gives Hα and OIII; SII is taken out of the broadband data afterwards, in
 * AstroPhoto Studio. SII is so much fainter there that the broadband half needs several times the
 * integration of the narrowband one: PLAN_SHO_RATIO, 3 = 3:1.
 *
 * It is a recipe, not a glass: nothing is ever shot, measured or filed "through SHO". Each half (leg)
 * has its own filter, its share of the target's goal and what was collected through that filter; the
 * solver schedules the two as one target (night/solver.ts).
 */
import { config, planDefaults } from '../config.js';
import { classifyFilter } from '../astro/detect.js';
import { sameFilter } from '../astro/acquisition/devices.js';

export const SHO_FILTER = 'SHO';

export type ShoLeg = 'narrowband' | 'broadband';

export interface ShoPlan {
  /** the filter each leg is shot through */
  narrowband: string;
  broadband: string;
  /** broadband integration per minute of narrowband */
  ratio: number;
}

export const isSho = (filter: string | null | undefined): boolean => !!filter && filter.trim().toUpperCase() === SHO_FILTER;

const legFilters = () => {
  const { filters } = planDefaults();
  return { narrowband: filters.find((f) => /^duo_/.test(classifyFilter(f))), broadband: filters.find((f) => classifyFilter(f) === 'broadband') };
};

/** How this profile's scope collects SHO, or null when it cannot (shoProblem says why). */
export function shoPlan(): ShoPlan | null {
  if (!config.plan.sho.enabled) return null;
  const { narrowband, broadband } = legFilters();
  return narrowband && broadband ? { narrowband, broadband, ratio: config.plan.sho.ratio } : null;
}

export function shoProblem(): string | null {
  if (!config.plan.sho.enabled) return 'SHO from broadband is off: set SHO_FROM_BROADBAND=true in .env and restart';
  const { narrowband, broadband } = legFilters();
  if (narrowband && broadband) return null;
  return `SHO needs a dual-band and a broadband filter, and this scope's filters (${planDefaults().filters.join(', ') || 'none'}) have no ${narrowband ? 'broadband' : 'dual-band'} one`;
}

/** A target's goal shared between the legs by the ratio, whole minutes that add up to it. */
export function shoGoals(goalMin: number, ratio: number): Record<ShoLeg, number> {
  const narrowband = Math.round(goalMin / (1 + ratio));
  return { narrowband, broadband: Math.max(0, goalMin - narrowband) };
}

/** How far a collection may be from the ratio and still make a good SHO: 0.8 of it at the least, on either side (3:1 is met from 2.4:1 to 3.75:1). */
const RATIO_TOLERANCE = 0.8;

/** Whether what was collected is in the wanted ratio, so an SHO can be made of it; `short` names the half to collect more of. */
export function shoRatio(plan: Pick<ShoPlan, 'ratio'>, got: Record<ShoLeg, number>): { met: boolean; actual: number | null; short: ShoLeg | null } {
  const actual = got.narrowband > 0 ? got.broadband / got.narrowband : null;
  if (!got.narrowband || !got.broadband) return { met: false, actual, short: got.narrowband && !got.broadband ? 'broadband' : 'narrowband' };
  const least = plan.ratio * RATIO_TOLERANCE - 1e-9;
  const most = plan.ratio / RATIO_TOLERANCE + 1e-9;
  const short = actual! < least ? 'broadband' : actual! > most ? 'narrowband' : null;
  return { met: !short, actual, short };
}

export function legOfFilter(plan: ShoPlan, filter: string | undefined): ShoLeg | undefined {
  if (!filter) return undefined;
  return sameFilter(filter, plan.narrowband) ? 'narrowband' : sameFilter(filter, plan.broadband) ? 'broadband' : undefined;
}
