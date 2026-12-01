import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { describeNight, nightOutlook } from '../astro/weather/outlook.js';
import type { HourForecast } from '../astro/weather/score.js';

const HOUR = 3600e3;
/** 2026-12-01 is a Tuesday. Hours from 2026-12-01T12:00Z, dark (Sun −30°) 00:00–11:00Z each day: 18:00–05:00 in Chicago. */
const T0 = Date.parse('2026-12-01T12:00:00Z');

function hour(i: number, o: Partial<HourForecast> = {}): HourForecast {
  const t = new Date(T0 + i * HOUR);
  const utcH = t.getUTCHours();
  return {
    time: t.toISOString(),
    local: '',
    sunAltitude: utcH < 11 ? -30 : 10,
    dark: utcH < 11,
    cloudTotal: 0,
    cloudLow: 0,
    cloudMid: 0,
    cloudHigh: 0,
    humidity: 50,
    temperatureC: 5,
    dewPointC: -5,
    dewSpreadC: 10,
    windKmh: 5,
    gustKmh: 10,
    precipProbability: 0,
    precipMm: 0,
    visibilityKm: 20,
    weatherCode: 0,
    score: 95,
    rating: 'excellent',
    issues: [],
    ...o,
  };
}
const night = (n: number, o: Partial<HourForecast> = {}) => Array.from({ length: n }, (_, i) => hour(12 + i, o));

describe('night outlook', () => {
  test('a clear night', () => assert.equal(describeNight(night(11)).condition, 'Clear'));
  test('thin high clouds', () => assert.deepEqual(describeNight(night(11, { cloudHigh: 35, cloudTotal: 35 })), { condition: 'Thin high clouds', icon: 'thin', windy: false }));
  test('a thunderstorm in one hour makes it storms', () => {
    const hs = night(11);
    hs[4] = { ...hs[4], weatherCode: 95 };
    assert.equal(describeNight(hs).icon, 'storm');
  });
  test('rain likely through a quarter of the night', () => {
    const hs = night(8).map((h, i) => (i < 2 ? { ...h, precipProbability: 70 } : h));
    assert.equal(describeNight(hs).condition, 'Rain');
  });
  test('low cloud is cloudy', () => assert.equal(describeNight(night(8, { cloudLow: 90, cloudTotal: 90 })).condition, 'Cloudy'));
  test('clear first, then a deck: clouding over', () => {
    const hs = night(8).map((h, i) => (i >= 4 ? { ...h, cloudLow: 90, cloudTotal: 90 } : h));
    assert.equal(describeNight(hs).condition, 'Clouding over');
  });
  test('gusts add windy', () => assert.equal(describeNight(night(6, { gustKmh: 45 })).windy, true));

  const hours = Array.from({ length: 24 * 4 }, (_, i) => hour(i, i >= 36 && i < 47 ? { weatherCode: 95 } : {}));
  test('nights from the forecast, labelled Tonight then by weekday', () => {
    const o = nightOutlook(hours, 'America/Chicago', new Date(T0));
    assert.deepEqual(o.map((n) => n.label), ['Tonight', 'Wednesday', 'Thursday', 'Friday']);
    assert.equal(o[0].hours, 11);
    assert.equal(o[1].condition, 'Storms');
    assert.equal(o[0].date, '2026-12-01');
  });
  test('a night under way is summed up from the current hour', () => {
    const o = nightOutlook(hours, 'America/Chicago', new Date(T0 + 17 * HOUR + 20 * 60e3));
    assert.equal(o[0].label, 'Tonight');
    assert.equal(o[0].hours, 6);
  });
  test('the rest of a night under 3 hours is not shown', () => {
    const o = nightOutlook(hours, 'America/Chicago', new Date(T0 + 21 * HOUR));
    assert.equal(o[0].condition, 'Storms');
  });
  test('a night the forecast ends inside is partial', () => {
    const o = nightOutlook(hours.slice(0, 66), 'UTC', new Date(T0));
    assert.equal(o[o.length - 1].partial, true);
    assert.equal(o[0].partial, false);
  });
});
