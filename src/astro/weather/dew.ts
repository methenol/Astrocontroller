/**
 * Dew need for the dew heater's Auto mode: how much dew risk there is on the optics in the hour
 * under way and the next one, and whether the air is dry enough for a heater that is on to go off.
 *
 * Optics facing a clear, calm sky radiate their heat away and run several degrees below the air,
 * so dew forms on them before the air itself reaches its dew point. Cloud sends that heat back and
 * wind keeps the optics at air temperature, so the dew-point spread that puts dew on them narrows
 * with cloud and wind (dewTrigger). The look-ahead to the next hour is the heater's lead time: a
 * lens already fogged takes a long while to clear, so the heater goes on before the dew does.
 *
 * The heater draws power (on Starfront's Ethernet adapters more than the charger gives back,
 * 2026-12), so the need is graded: moderate (within the trigger: a low heater power is enough)
 * or high (fog, near-saturated air, a spread of 2 °C or less: full power). A heater that is on goes
 * off only once the spread has opened DEW_CLEAR_MARGIN_C past the trigger, now and for the next
 * two hours (clear), so it does not flicker on a spread that hovers at the trigger.
 */
import type { CurrentWeather } from './service.js';
import type { HourForecast } from './score.js';
import { unitFormat, type UnitFormat } from '../../util/units.js';

/** The dew-point spread (°C) that puts dew on optics under a clear, calm sky. */
export const DEW_TRIGGER_CLEAR_C = 4;
/** …under partial cloud or a breeze. */
export const DEW_TRIGGER_PARTLY_C = 3;
/** …under overcast or in the wind, with the optics at air temperature. */
export const DEW_TRIGGER_DAMPED_C = 2;
/** At or under this spread (°C) the need is high whatever the sky. */
export const DEW_HIGH_SPREAD_C = 2;
/** Relative humidity (%) at which the need is high whatever the spread says. */
export const DEW_HIGH_HUMIDITY = 90;
/** A heater that is on goes off only with the spread this far (°C) past the trigger… */
export const DEW_CLEAR_MARGIN_C = 2;
/** …and the humidity under this (%), now and for the next two hours. */
export const DEW_CLEAR_HUMIDITY = 85;
const CLOUD_PARTLY = 30;
const CLOUD_OVERCAST = 70;
const WIND_BREEZE_KMH = 10;
const WIND_WINDY_KMH = 20;
const HOUR_MS = 3600e3;
const isFog = (c: number | null | undefined) => c === 45 || c === 48;

export type DewLevel = 'none' | 'moderate' | 'high';
const RANK: Record<DewLevel, number> = { none: 0, moderate: 1, high: 2 };

export interface DewNeed {
  /** none, moderate (within the trigger) or high (fog, saturated air, a spread of 2 °C or less) */
  level: DewLevel;
  /** the air is dry enough, now and for the next two hours, for a heater that is on to go off */
  clear: boolean;
  /** why, for the UI and the log */
  reason: string;
  /** the forecast could not say: the level is a guess (moderate) */
  unknown?: boolean;
}

interface Reading {
  label: string;
  spread: number | null;
  humidity: number | null;
  code?: number | null;
  cloud?: number | null;
  wind?: number | null;
}

/** The spread (°C) at which dew can form on the optics, for this cloud cover (%) and wind (km/h). Unknown counts as clear and calm. */
export function dewTrigger(cloud: number | null | undefined, wind: number | null | undefined): number {
  if ((cloud ?? 0) >= CLOUD_OVERCAST || (wind ?? 0) >= WIND_WINDY_KMH) return DEW_TRIGGER_DAMPED_C;
  if ((cloud ?? 0) >= CLOUD_PARTLY || (wind ?? 0) >= WIND_BREEZE_KMH) return DEW_TRIGGER_PARTLY_C;
  return DEW_TRIGGER_CLEAR_C;
}

function skyWord(t: number): string {
  return t === DEW_TRIGGER_CLEAR_C ? 'clear, calm sky' : t === DEW_TRIGGER_PARTLY_C ? 'some cloud or a breeze' : 'overcast or windy';
}

function judge(r: Reading, u: UnitFormat): { level: DewLevel; why: string } {
  const t = dewTrigger(r.cloud, r.wind);
  if (isFog(r.code)) return { level: 'high', why: `fog forecast ${r.label}` };
  if (r.humidity != null && r.humidity >= DEW_HIGH_HUMIDITY) return { level: 'high', why: `humidity ${Math.round(r.humidity)}% ${r.label}` };
  if (r.spread != null && r.spread <= DEW_HIGH_SPREAD_C) return { level: 'high', why: `dew-point spread ${u.tempDelta(round1(r.spread))} ${r.label}` };
  if (r.spread != null && r.spread <= t) return { level: 'moderate', why: `dew-point spread ${u.tempDelta(round1(r.spread))} ${r.label} (${skyWord(t)}: dew from ${u.tempDelta(t)})` };
  return { level: 'none', why: '' };
}

/** dry enough for a heater that is on to go off: no fog, the humidity and the spread (whichever are known, at least one) well clear */
function dry(r: Reading): boolean {
  if (isFog(r.code)) return false;
  if (r.spread == null && r.humidity == null) return false;
  if (r.humidity != null && r.humidity >= DEW_CLEAR_HUMIDITY) return false;
  return r.spread == null || r.spread >= dewTrigger(r.cloud, r.wind) + DEW_CLEAR_MARGIN_C;
}

const round1 = (x: number) => Math.round(x * 10) / 10;

function hourReading(h: HourForecast): Reading {
  return { label: `at ${h.local}`, spread: h.dewSpreadC, humidity: h.humidity, code: h.weatherCode, cloud: h.cloudTotal, wind: h.windKmh };
}

/** The need in one forecast hour (for counting the hours the heater will run). */
export function hourLevel(h: HourForecast): DewLevel {
  return judge(hourReading(h), unitFormat('metric')).level;
}

/**
 * The dew need over the hour under way and the next one, from the hourly forecast and the current
 * conditions, and whether the next two hours are dry. With neither of those hours in the forecast
 * the answer is a moderate need: not knowing is not a reason to leave the heater off.
 */
export function dewNeed(hours: HourForecast[], current: CurrentWeather | null, now: number, u: UnitFormat = unitFormat('metric')): DewNeed {
  const nowReadings: Reading[] = [];
  if (current && current.temperatureC != null && current.dewPointC != null) {
    nowReadings.push({ label: 'now', spread: current.temperatureC - current.dewPointC, humidity: current.humidity ?? null, cloud: current.cloudCover, wind: current.windKmh });
  } else if (current?.humidity != null) {
    nowReadings.push({ label: 'now', spread: null, humidity: current.humidity, cloud: current.cloudCover, wind: current.windKmh });
  }
  // an hourly value is the instant at the top of its hour: the hour under way is bracketed by the
  // sample at its start and the one at its end, the next hour by that one and the one after
  const within = (ahead: number) => hours.filter((h) => {
    const t = Date.parse(h.time);
    return t > now - HOUR_MS && t <= now + ahead * HOUR_MS;
  });
  const near = within(2);
  if (!near.length) return { level: 'moderate', clear: false, unknown: true, reason: 'the forecast has no hours for now: on at low power to be safe' };
  const readings = [...nowReadings, ...near.map(hourReading)];
  let worst: { level: DewLevel; why: string } = { level: 'none', why: '' };
  for (const r of readings) {
    const j = judge(r, u);
    if (RANK[j.level] > RANK[worst.level]) worst = j;
  }
  // dry for a heater to go off: now and through the next two hours (one more than the need looks at)
  const clear = worst.level === 'none' && [...nowReadings, ...within(3).map(hourReading)].every(dry);
  if (worst.level !== 'none') return { level: worst.level, clear: false, reason: worst.why };
  const spreads = readings.map((r) => r.spread).filter((s): s is number => s != null);
  const min = spreads.length ? u.tempDelta(round1(Math.min(...spreads))) : '?';
  return clear
    ? { level: 'none', clear: true, reason: `no dew risk this hour or next (smallest dew-point spread ${min})` }
    : { level: 'none', clear: false, reason: `no dew risk this hour or next, but the air is not yet dry (smallest dew-point spread ${min}): a heater on stays on` };
}
