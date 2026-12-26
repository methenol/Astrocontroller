import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headerTime } from '../util/frame-time.js';
import { config } from '../config.js';

test("a Dwarf's DATE-OBS is its local clock, everyone else's is UTC", () => {
  const was = config.observer.timezone;
  config.observer.timezone = 'America/New_York';
  try {
    const now = Date.UTC(2026, 11, 26, 6);
    const at = '2026-12-25T23:34:49.242';
    assert.equal(headerTime({ 'DATE-OBS': at, TELESCOP: 'DWARF mini' }, now), Date.UTC(2026, 11, 26, 4, 34, 49, 242));
    assert.equal(headerTime({ 'DATE-OBS': at, INSTRUME: 'DWARF 3 ' }, now), Date.UTC(2026, 11, 26, 4, 34, 49, 242));
    // summer time
    assert.equal(headerTime({ 'DATE-OBS': '2026-10-10T23:00:00', TELESCOP: 'DWARF 3' }, now), Date.UTC(2026, 9, 11, 3));
    assert.equal(headerTime({ 'DATE-OBS': at, TELESCOP: 'Seestar S50' }, now), Date.UTC(2026, 11, 25, 23, 34, 49, 242));
    assert.equal(headerTime({ 'DATE-OBS': `${at}Z`, TELESCOP: 'DWARF 3' }, now), Date.UTC(2026, 11, 25, 23, 34, 49, 242));
    // a clock that was wrong says nothing
    assert.equal(headerTime({ 'DATE-OBS': '2038-01-01T02:12:08', TELESCOP: 'DWARF mini' }, now), undefined);
    assert.equal(headerTime({}, now), undefined);
  } finally {
    config.observer.timezone = was;
  }
});
