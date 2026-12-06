/**
 * A blocked view: the patch of sky the tele was pointing at when something on the ground was found
 * in the way (mark_blocked, night_plan obscured cause=obstruction). Nothing is kept: obstructions are
 * the site's obstruction map's (horizon.ts), and a blocked view only answers, for that one target,
 * when its path takes it clear (raisedBy, clearsAt). An earlier version wrote every one to
 * blocked-sightings.json, which nothing read, and a misread frame left a false obstruction on file
 * (2026-12-05).
 */
import { altAz, type Site } from './sky.js';
import type { Horizon } from './horizon.js';

/** The blocked altitude plus this: the frame was blocked, so its top edge is at least about this high. */
const ALT_MARGIN_DEG = 1.5;
/** Half the azimuth width a sighting covers at the horizon; it widens with 1/cos(alt), as a frame does. */
const AZ_HALF_DEG = 2;
const AZ_HALF_MAX_DEG = 10;
/** Steps when searching for the time a target clears. */
const CLEAR_STEP_MIN = 5;

export interface Sighting {
  target: string;
  azimuth: number;
  altitude: number;
}

const azDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/** The altitude below which the sightings block this azimuth (0 where none covers it). */
export function sightingLimit(sightings: Sighting[], azDeg: number): number {
  let lim = 0;
  for (const s of sightings) {
    const half = Math.min(AZ_HALF_MAX_DEG, AZ_HALF_DEG / Math.max(0.1, Math.cos((s.altitude * Math.PI) / 180)));
    if (azDiff(s.azimuth, azDeg) <= half) lim = Math.max(lim, s.altitude + ALT_MARGIN_DEG);
  }
  return lim;
}

/** The site's horizon raised by these sightings (for one target's own hold: when its path takes it clear of where it was blocked). */
export function raisedBy(base: Horizon | undefined, sightings: Sighting[]): Horizon {
  return {
    limit: (az) => Math.max(base?.limit(az) ?? 0, sightingLimit(sightings, az)),
    summary: base?.summary ?? 'blocked view',
  };
}

/**
 * When a target is next clear of the horizon and above the minimum altitude, searching from `from`
 * to `until`: `from` itself when it is clear now, null when it does not clear in that time (it is
 * setting behind the obstruction, or the night ends first).
 */
export function clearsAt(site: Site, raHours: number, decDeg: number, minAlt: number, horizon: Horizon | undefined, from: Date, until: Date): Date | null {
  for (let t = from.getTime(); t <= until.getTime(); t += CLEAR_STEP_MIN * 60e3) {
    const d = new Date(t);
    const aa = altAz(site, raHours, decDeg, d);
    if (aa.altitude >= Math.max(minAlt, horizon?.limit(aa.azimuth) ?? 0)) return d;
  }
  return null;
}
