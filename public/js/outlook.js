/** The Weather tab's outlook strip: the next few nights in a word each, with a line icon. */
import { esc } from './dom.js';
import { temp, speed } from './units.js';

// line icons drawn in currentColor; the Moon stands for night, as on the guard's sky
const MOON = '<path d="M17 6a8 8 0 1 0 9 11 6.5 6.5 0 0 1-9-11z" fill="currentColor"/>';
const STARS = '<path d="M28 5v4M26 7h4M31 13v2M30 14h2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>';
const CLOUD = (x = 0, y = 0, fill = '#8ea3bd') => `<path transform="translate(${x} ${y})" d="M11 30h17a6 6 0 0 0 0-12 8 8 0 0 0-15-2 6 6 0 0 0-2 14z" fill="${fill}"/>`;
export const OUTLOOK_ICONS = {
  clear: MOON + STARS,
  thin: MOON + STARS + '<path d="M3 26h22M7 31h26M3 36h18" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".85"/>',
  partly: MOON + STARS + CLOUD(4, 6, '#9fb2c9'),
  cloudy: CLOUD(4, -4, '#5f7189') + CLOUD(0, 2, '#9fb2c9'),
  rain: CLOUD(0, -4, '#9fb2c9') + '<path d="M14 30l-2 5M20 30l-2 5M26 30l-2 5" stroke="#93c5fd" stroke-width="2" stroke-linecap="round"/>',
  storm: CLOUD(0, -4, '#7d8ea6') + '<path d="M21 27l-4 6h4l-3 6" stroke="#fbbf24" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 30l-2 4M29 30l-2 4" stroke="#93c5fd" stroke-width="2" stroke-linecap="round"/>',
  snow: CLOUD(0, -4, '#9fb2c9') + '<g fill="#e5edf7"><circle cx="13" cy="33" r="1.6"/><circle cx="20" cy="36" r="1.6"/><circle cx="27" cy="33" r="1.6"/></g>',
  fog: '<path d="M5 14h28M3 20h32M7 26h26M4 32h24" stroke="#9fb2c9" stroke-width="2.4" stroke-linecap="round"/>',
};
const outlookTone = (n) => (n.icon === 'storm' || n.icon === 'snow' ? 'danger' : n.icon === 'rain' || n.icon === 'fog' || n.icon === 'cloudy' ? 'bad' : n.clearHours >= Math.max(3, n.hours / 2) ? 'good' : '');

/** The strip for /api/weather/outlook's answer. */
export function outlookHtml(r) {
  const nights = r?.nights ?? [];
  if (!nights.length) return '<span class="muted small">No night in the forecast yet.</span>';
  const age = r.stale ? `<div class="muted small">forecast from ${esc(r.ageMin)} min ago${r.staleError ? ` (refresh failed: ${esc(r.staleError)})` : ''}</div>` : '';
  return `<div class="outlook">${nights
    .map((n) => {
      const title = `${n.label} (${n.date}): ${n.condition}${n.windy ? ', windy' : ''} — ${n.clearHours} of ${n.hours} h clear${n.partial ? ' (the forecast ends inside this night)' : ''}, observability ${n.score}/100, cloud ${n.cloudPct}% on average, rain chance up to ${n.rainPct}%, gusts to ${speed(n.gustKmh)}, low ${temp(n.minTempC)}`;
      return `<div class="outlook-n ${outlookTone(n)}" title="${esc(title)}">
        <svg viewBox="0 0 40 40" aria-hidden="true">${OUTLOOK_ICONS[n.icon] ?? OUTLOOK_ICONS.cloudy}</svg>
        <div><div class="ol-day">${esc(n.label)}</div><div class="ol-cond">${esc(n.condition)}${n.windy ? ', windy' : ''}</div>
        <div class="ol-sub">${esc(n.clearHours)}/${esc(n.hours)}${n.partial ? '+' : ''} h clear · ${esc(temp(n.minTempC))}</div></div>
      </div>`;
    })
    .join('')}</div>${age}`;
}
