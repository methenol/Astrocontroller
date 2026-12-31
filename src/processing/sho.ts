/**
 * SHO from broadband, the processing side (the collecting: night/sho.ts): which library sessions make
 * a target's SHO, and whether there is enough of each half yet. AstroPhoto Studio stacks both halves
 * and measures SII from the broadband one. Every night is pooled: the ratio is of all that was collected.
 */
import { config } from '../config.js';
import { targetKey } from '../astro/rest.js';
import { captureLog } from '../library/sessions.js';
import { findProgramTarget } from '../night/program.js';
import { isSho, legOfFilter, shoPlan, shoRatio, type ShoLeg } from '../night/sho.js';

export interface ShoSessions {
  /** session folders of each half, oldest first */
  sessions: Record<ShoLeg, string[]>;
  minutes: Record<ShoLeg, number>;
  /** collected in the wanted ratio, near enough */
  met: boolean;
  /** what there is of each half, and what is short */
  line: string;
}

/** The library's sessions of a program target asked for in SHO, by half; null for any other target. */
export function shoSessions(target: string): ShoSessions | null {
  const plan = isSho(findProgramTarget(target)?.filter) ? shoPlan() : null;
  if (!plan) return null;
  const key = targetKey(target);
  const sessions: ShoSessions['sessions'] = { narrowband: [], broadband: [] };
  const minutes: ShoSessions['minutes'] = { narrowband: 0, broadband: 0 };
  for (const c of captureLog().sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''))) {
    if (c.camera !== 'tele' || !c.integrationS || targetKey(c.target) !== key || (c.device && c.device !== config.telescope.driver)) continue;
    const leg = legOfFilter(plan, c.filter);
    if (!leg) continue;
    sessions[leg].push(c.folder);
    minutes[leg] += c.integrationS / 60;
  }
  const { met, actual, short } = shoRatio(plan, minutes);
  const has = `${plan.broadband} ${Math.round(minutes.broadband)} min to ${plan.narrowband} ${Math.round(minutes.narrowband)} min${actual === null ? '' : ` (${actual.toFixed(1)}:1)`}`;
  return { sessions, minutes, met, line: `${has}, ${plan.ratio}:1 wanted${short ? `: more ${plan[short]} is needed` : ''}` };
}
