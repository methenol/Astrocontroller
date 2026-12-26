/** When a FITS frame says it was taken. */
import { config } from '../config.js';
import { zonedWallTimeToInstant } from './time.js';

/** A frame dated further ahead than this was taken under a clock that was wrong (a Dwarf mini that booted in 2038). */
const AHEAD_MS = 24 * 3600e3;

/**
 * The instant of a header's DATE-OBS, ms, or undefined without a usable one. The standard is UTC and
 * the Seestars keep to it; the DWARFLAB scopes write their local wall clock with nothing to say so
 * ("2026-12-25T23:34:49.242" at 23:34 in New York). Read as UTC, every Dwarf cohort was filed 5 h early, with the
 * altitude, the Moon and the dark of that hour: cohorts shot under a high Moon counted as moonless ones
 * (2026-12-26).
 */
export function headerTime(header: Record<string, unknown> | undefined, now = Date.now()): number | undefined {
  const d = header?.['DATE-OBS'];
  if (typeof d !== 'string' || !d.trim()) return undefined;
  const text = d.trim();
  const zoned = /[zZ]|[+-]\d\d:?\d\d$/.test(text);
  const t = Date.parse(zoned ? text : `${text}Z`);
  if (!Number.isFinite(t)) return undefined;
  const local = !zoned && /^dwarf/i.test(String(header?.TELESCOP ?? header?.INSTRUME ?? '').trim());
  const at = local ? zonedWallTimeToInstant(t, config.observer.timezone) : t;
  return local && at > now + AHEAD_MS ? undefined : at;
}
