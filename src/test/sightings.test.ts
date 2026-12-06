import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { altAz } from '../astro/sky.js';
import { clearsAt, raisedBy, sightingLimit } from '../astro/sightings.js';

const SITE = { lat: 34.05, lon: -118.25, elev: 100 };


describe('blocked views', () => {
  test("a sighting raises its own target's limit at its azimuth only, just above the blocked altitude", () => {
    const s = [{ target: 'x', azimuth: 120, altitude: 30 }];
    assert.ok(sightingLimit(s, 120) > 30, 'what was blocked stays blocked');
    assert.ok(sightingLimit(s, 121) > 30, 'across the frame');
    assert.equal(sightingLimit(s, 140), 0, 'twenty degrees round is another patch of sky');
    const h = raisedBy({ limit: () => 10, summary: 'map' }, s);
    assert.equal(h.limit(200), 10, 'the map still holds elsewhere');
    assert.ok(h.limit(120) > 30);
  });

  test('a rising target blocked now is clear later, and the time is given', () => {
    // Vega low in the north-east, rising: block where it is now
    const ra = 18.6156;
    const dec = 38.78;
    const from = new Date('2026-06-01T04:00:00Z');
    const aa = altAz(SITE, ra, dec, from);
    const h = raisedBy(undefined, [{ target: 'vega', azimuth: aa.azimuth, altitude: aa.altitude }]);
    const until = new Date(from.getTime() + 8 * 3600e3);
    const clear = clearsAt(SITE, ra, dec, 0, h, from, until);
    assert.ok(clear && clear > from, 'not clear now, clear later');
    assert.equal(clearsAt(SITE, ra, dec, 0, undefined, from, until)?.getTime(), from.getTime(), 'with nothing in the way it is clear at once');
  });
});
