/**
 * What the forecast says about what the subs show. The measurement always leads: a forecast alone
 * never files cloud, shortens a sub or refocuses. What it adds is the cause, which decides what
 * helps: trails in a gust that is passing are the firmware's to reject, trails in wind that lasts
 * the block want a shorter sub, trails in calm air are the mount's, and frames rejected under a
 * cloud are no trails at all.
 */
import { CLOUDY, GUSTY, effectiveCloud, type HourForecast } from '../astro/weather/score.js';

/** wind over at least this share of the hours left on the target lasts; less of it passes */
const LASTING = 0.6;
const HOUR = 3600_000;
/** seeing index (1 best … 8 worst) from which big stars are the air's */
const POOR_SEEING = 6;

export interface WeatherView {
  windKmh: number;
  gustKmh: number;
  cloudPct: number;
  temperatureC?: number;
  windy: boolean;
  cloudy: boolean;
  poorSeeing: boolean;
  /** windy now: for most of the time left on the target, or passing before it ends */
  windLasts: boolean;
  /** the first hour the wind is below the limit again */
  calmFrom: number | null;
  line: string;
}

/** The gusts the forecast's own score marks down: from there a small mount's stars trail. */
const windy = (h: HourForecast) => h.gustKmh >= GUSTY.kmh;

/** The forecast for now and the hours left on the target; null when it does not cover now. */
export function weatherView(hours: HourForecast[] | null | undefined, now: number, until: number): WeatherView | null {
  const at = (h: HourForecast) => new Date(h.time).getTime();
  const h = hours?.find((x) => at(x) <= now && now < at(x) + HOUR);
  if (!hours || !h) return null;
  const left = hours.filter((x) => at(x) + HOUR > now && at(x) < Math.max(until, now + 1));
  const w = windy(h);
  const calm = hours.find((x) => at(x) > now && !windy(x));
  const windLasts = w && left.filter(windy).length / left.length >= LASTING;
  const v = {
    windKmh: h.windKmh,
    gustKmh: h.gustKmh,
    cloudPct: effectiveCloud(h),
    temperatureC: h.temperatureC,
    windy: w,
    cloudy: effectiveCloud(h) >= CLOUDY,
    poorSeeing: h.seeingIdx !== undefined && h.seeingIdx >= POOR_SEEING,
    windLasts,
    calmFrom: w && calm ? at(calm) : null,
  };
  return { ...v, line: `forecast: wind ${Math.round(v.windKmh)}, gusts ${Math.round(v.gustKmh)} km/h${w ? (windLasts ? ' (lasting)' : ' (passing)') : ''}, cloud ${Math.round(v.cloudPct)}%${h.seeingIdx !== undefined ? `, seeing ${h.seeingIdx}/8` : ''}` };
}

export type TrailCause = 'cloud' | 'passing-wind' | 'lasting-wind' | 'mount' | 'unknown';

/** Why most frames are being rejected as trails. */
export function trailCause(w: WeatherView | null): { cause: TrailCause; why: string } {
  if (!w) return { cause: 'unknown', why: 'no forecast to say why' };
  if (w.cloudy) return { cause: 'cloud', why: `cloud ${Math.round(w.cloudPct)}% forecast: lost frames, not a sub too long` };
  if (w.windy && !w.windLasts) return { cause: 'passing-wind', why: `gusts of ${Math.round(w.gustKmh)} km/h that pass: left to the scope's rejections` };
  if (w.windy) return { cause: 'lasting-wind', why: `gusts of ${Math.round(w.gustKmh)} km/h for the rest of this target` };
  return { cause: 'mount', why: `calm air (gusts ${Math.round(w.gustKmh)} km/h): tracking, not wind` };
}
