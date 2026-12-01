/**
 * The next few nights in a word each: the Weather tab's outlook strip ("Tonight: Thin high clouds ·
 * Wednesday: Storms · Thursday: Clear"). Not hour by hour: each night's hours with the Sun below
 * NIGHT_SUN_ALT are summed up into one condition, an icon and how many hours of it are clear.
 */
import type { HourForecast } from './score.js';
import { isSnow, isThunder } from './guard.js';

/** The hours of a night: the Sun under this (nautical darkness: what a telescope works through). */
export const NIGHT_SUN_ALT = -12;
/** A night the forecast reaches for fewer hours than this is not summed up. */
const MIN_HOURS = 3;
/** An hour at or above this score counts as clear (the Tonight tab's best-window rule). */
const CLEAR_SCORE = 60;
/** Share of the night's hours with rain likely (≥ RAIN_PCT) that makes it a rainy night. */
const RAIN_SHARE = 0.25;
const RAIN_PCT = 50;
/** A night's total precipitation (mm) that makes it a rainy night whatever the chances say. */
const RAIN_MM = 1;
/** Peak chance (%) that gives a "chance of rain". */
const CHANCE_PCT = 30;
/** Share of hours in fog (visibility under FOG_KM, or a dew-point spread under FOG_SPREAD_C). */
const FOG_SHARE = 0.5;
const FOG_KM = 1;
const FOG_SPREAD_C = 1;
/** Mean low+mid cloud (%) for cloudy, mostly cloudy, partly cloudy. */
const CLOUDY = 70;
const MOSTLY = 45;
const PARTLY = 20;
/** Mean high cloud (%) for high clouds, thin high clouds. */
const HIGH = 50;
const THIN_HIGH = 20;
/** One half of the night under this effective cloud and the other over CHANGE_HI: it changes. */
const CHANGE_LO = 30;
const CHANGE_HI = 60;
/** Peak gusts (km/h) that add "windy". */
const WINDY_KMH = 40;
const HOUR_MS = 3600e3;

export type OutlookIcon = 'clear' | 'thin' | 'partly' | 'cloudy' | 'rain' | 'storm' | 'snow' | 'fog';

export interface NightOutlook {
  /** "Tonight", then the weekday the night begins on */
  label: string;
  /** the local date the night begins on, YYYY-MM-DD */
  date: string;
  condition: string;
  icon: OutlookIcon;
  windy: boolean;
  /** hours the forecast covers, and those of them clear (score ≥ CLEAR_SCORE) */
  hours: number;
  clearHours: number;
  /** the mean observability score of the night's hours, 0–100 */
  score: number;
  cloudPct: number;
  rainPct: number;
  gustKmh: number;
  minTempC: number;
  /** the forecast ends inside this night */
  partial: boolean;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const lowMid = (h: HourForecast) => Math.max(h.cloudLow, h.cloudMid);
const effCloud = (h: HourForecast) => Math.max(lowMid(h), h.cloudHigh * 0.6, h.cloudTotal * 0.85);

/** One night's hours as a condition and its icon. */
export function describeNight(hs: HourForecast[]): { condition: string; icon: OutlookIcon; windy: boolean } {
  const windy = Math.max(...hs.map((h) => h.gustKmh)) >= WINDY_KMH;
  const pick = (condition: string, icon: OutlookIcon) => ({ condition, icon, windy });
  if (hs.some((h) => isThunder(h.weatherCode ?? null))) return pick('Storms', 'storm');
  if (hs.filter((h) => isSnow(h.weatherCode ?? null) || (h.snowfallCm ?? 0) > 0).length >= 2) return pick('Snow', 'snow');
  const mm = hs.reduce((a, h) => a + (h.precipMm ?? 0), 0);
  if (hs.filter((h) => h.precipProbability >= RAIN_PCT).length >= RAIN_SHARE * hs.length || mm >= RAIN_MM) {
    const showers = hs.reduce((a, h) => a + (h.showersMm ?? 0), 0) > mm / 2;
    return pick(showers ? 'Showers' : 'Rain', 'rain');
  }
  if (hs.filter((h) => (h.visibilityKm !== null && h.visibilityKm < FOG_KM) || h.dewSpreadC < FOG_SPREAD_C).length >= FOG_SHARE * hs.length) return pick('Fog', 'fog');
  const chance = Math.max(...hs.map((h) => h.precipProbability)) >= CHANCE_PCT;
  // a night that clears or clouds over is said so: which half is the one to use matters more than the mean
  if (hs.length >= 4) {
    const half = Math.floor(hs.length / 2);
    const a = mean(hs.slice(0, half).map(effCloud));
    const b = mean(hs.slice(half).map(effCloud));
    if (a < CHANGE_LO && b >= CHANGE_HI) return pick(chance ? 'Clouding over, chance of rain' : 'Clouding over', 'partly');
    if (a >= CHANGE_HI && b < CHANGE_LO) return pick('Clearing later', 'partly');
  }
  const lm = mean(hs.map(lowMid));
  const high = mean(hs.map((h) => h.cloudHigh));
  const sky =
    lm >= CLOUDY ? pick('Cloudy', 'cloudy')
    : lm >= MOSTLY ? pick('Mostly cloudy', 'cloudy')
    : lm >= PARTLY ? pick('Partly cloudy', 'partly')
    : high >= HIGH ? pick('High clouds', 'thin')
    : high >= THIN_HIGH ? pick('Thin high clouds', 'thin')
    : pick('Clear', 'clear');
  return chance ? { ...sky, condition: `${sky.condition}, chance of rain` } : sky;
}

const localDay = (t: Date, tz: string) => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  return p;
};
const weekday = (t: Date, tz: string) => t.toLocaleDateString('en-US', { timeZone: tz, weekday: 'long' });

/**
 * The nights the forecast reaches, from the one under way (or the coming one) on: each a run of
 * consecutive hours with the Sun under NIGHT_SUN_ALT, from the current hour on.
 */
export function nightOutlook(hours: HourForecast[], tz: string, now = new Date(), maxNights = 5): NightOutlook[] {
  const from = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const runs: HourForecast[][] = [];
  let run: HourForecast[] = [];
  let last = -Infinity;
  for (const h of hours) {
    const t = new Date(h.time).getTime();
    const night = h.sunAltitude < NIGHT_SUN_ALT;
    if (night && t - last <= HOUR_MS && run.length) run.push(h);
    else {
      if (run.length) runs.push(run);
      run = night ? [h] : [];
    }
    if (night) last = t;
  }
  if (run.length) runs.push(run);
  const lastHour = hours.length ? new Date(hours[hours.length - 1].time).getTime() : 0;
  const out: NightOutlook[] = [];
  for (const r of runs) {
    // a night under way is summed up from the current hour; one already over is not shown
    const hs = r.filter((h) => new Date(h.time).getTime() >= from);
    if (hs.length < MIN_HOURS) continue;
    const begin = new Date(r[0].time);
    // the forecast's last hour still dark: the night runs on past what is known of it
    const partial = new Date(r[r.length - 1].time).getTime() >= lastHour && r[r.length - 1].sunAltitude < NIGHT_SUN_ALT;
    const d = describeNight(hs);
    out.push({
      label: out.length === 0 && begin.getTime() - from < 24 * HOUR_MS ? 'Tonight' : weekday(begin, tz),
      date: localDay(begin, tz),
      ...d,
      hours: hs.length,
      clearHours: hs.filter((h) => h.score >= CLEAR_SCORE).length,
      score: Math.round(mean(hs.map((h) => h.score))),
      cloudPct: Math.round(mean(hs.map((h) => h.cloudTotal))),
      rainPct: Math.max(...hs.map((h) => h.precipProbability)),
      gustKmh: Math.round(Math.max(...hs.map((h) => h.gustKmh))),
      minTempC: Math.round(Math.min(...hs.map((h) => h.temperatureC)) * 10) / 10,
      partial,
    });
    if (out.length >= maxNights) break;
  }
  return out;
}
