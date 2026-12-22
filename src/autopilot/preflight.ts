/** Before a night without the LLM: what is missing, and what the autopilot will not do for it. */
import { config } from '../config.js';
import { maskFor } from '../astro/horizon.js';
import { loadProgram } from '../night/program.js';

export interface PreflightItem {
  level: 'ok' | 'warn' | 'fail';
  text: string;
}
export interface PreflightFacts {
  driver: string;
  site: { lat: number; lon: number } | null;
  connected: boolean;
  batteryPct: number | null;
  charging: boolean;
  /** this telescope takes its own darks */
  ownDarks: boolean;
  starfront: boolean;
}

export function preflight(f: PreflightFacts, targets = loadProgram(), mask = maskFor(f.site)): PreflightItem[] {
  const out: PreflightItem[] = [];
  const add = (level: PreflightItem['level'], text: string) => out.push({ level, text });
  if (f.site) add('ok', 'the location is set');
  else add('fail', 'no location: set the observing site first');
  add(f.connected ? 'ok' : 'warn', f.connected ? 'the telescope is connected' : 'the telescope is not connected now: the autopilot connects it before the night starts');
  const on = targets.filter((t) => t.enabled);
  add(on.length ? 'ok' : 'warn', on.length ? `${on.length} target${on.length === 1 ? '' : 's'} in the program` : 'the program is empty: the night is filled from the catalog');
  const noted = on.filter((t) => t.notes.trim());
  if (noted.length) add('warn', `notes the autopilot cannot follow (only the agent reads them): ${noted.map((t) => t.displayName).join(', ')}`);
  if (!mask) add('warn', 'no obstruction map: targets behind trees or walls are found out one at a time');
  if (f.batteryPct !== null && !f.charging) add(f.batteryPct < 50 ? 'warn' : 'ok', `battery ${f.batteryPct}%, not charging`);
  // which model it is, is only known once it has answered
  if (f.connected && !f.ownDarks) add('warn', 'this telescope cannot take darks by itself: take them beforehand, with the lens covered');
  if (f.starfront && !config.starfront.building) add('warn', 'STARFRONT_BUILDING is not set: without it nothing says which roof is yours until a plate solve after dark');
  return out;
}
