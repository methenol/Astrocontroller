import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, type ObserverLocation } from '../config.js';
import * as sky from '../astro/sky.js';
import { NIGHT_OBJECTIVE, StarfrontNights, type Roof } from '../agent/starfront.js';

const SITE = { lat: 31.5475, lon: -99.3817, elev: 400 } as ObserverLocation;
// a night at Starfront: its sunset, darkness and the next morning
const NOON = new Date('2026-10-28T17:00:00Z').getTime();
const W = sky.nightWindow(SITE, new Date(NOON));
const AFTER_SUNSET = W.sunset!.getTime() + 10 * 60_000;
const DARK = W.astroDusk!.getTime() + 30 * 60_000;
const NIGHT_KEY = sky.localDate(W.sunset!, config.observer.timezone);
const CHECK_AT = sky.parseLocal(`${NIGHT_KEY}T19:00`, config.observer.timezone).getTime();
// the duty starts the connect lead before the plan's start (astronomical dusk without a plan)
const DUTY_AT = W.astroDusk!.getTime() - config.starfront.connectLeadMin * 60_000;

function roofs(open: Record<number, boolean>): Roof[] {
  return Array.from({ length: 16 }, (_, i) => ({ device_number: i + 1, name: `Building ${i + 1}`, is_open: !!open[i + 1] }));
}

function rig(o: { building?: number; dutyStatus?: 'off' | 'active' } = {}) {
  let t = NOON;
  let roof = roofs({});
  const starts: Array<{ objective: string; until?: string }> = [];
  const events: string[] = [];
  let dutyStatus = o.dutyStatus ?? 'off';
  const nights = new StarfrontNights({
    duty: {
      start: ((s: { objective: string; until?: string }) => {
        starts.push(s);
        dutyStatus = 'active';
        return {} as never;
      }) as never,
      event: (text: string) => void events.push(text),
      order: (text: string, o?: { urgent?: boolean }) => void events.push(`ORDER ${o?.urgent ? 'URGENT ' : ''}${text}`),
      status: (() => ({ status: dutyStatus, objective: 'the user\'s own' })) as never,
    },
    site: () => SITE,
    fetchRoofs: async () => roof,
    now: () => t,
    file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'starfront-')), 'starfront.json'),
    building: o.building ?? 0,
    checkTime: '19:00',
  });
  return {
    nights,
    starts,
    events,
    at: (ms: number) => (t = ms),
    roof: (open: Record<number, boolean>) => (roof = roofs(open)),
    noRoofStatus: () => (roof = []),
    endDuty: () => (dutyStatus = 'off'),
  };
}

describe('autonomous Starfront nights', () => {
  test('off: nothing happens, whatever the roof does', async () => {
    const r = rig({ building: 6 });
    r.roof({ 6: true });
    r.at(DARK);
    await r.nights.tick();
    assert.deepEqual(r.starts, []);
    assert.equal(r.nights.status().phase, 'off');
  });

  test('the roof of its building opening before dark is verified, then the duty starts before dark; other roofs do not', async () => {
    const r = rig({ building: 6 });
    r.nights.setEnabled(true);
    r.roof({ 6: true });
    r.at(NOON);
    await r.nights.tick();
    assert.equal(r.starts.length, 0, 'not in daylight');
    r.roof({ 3: true });
    r.at(AFTER_SUNSET);
    await r.nights.tick();
    assert.equal(r.starts.length, 0, 'another building opening is not ours');
    r.roof({ 3: true, 6: true });
    await r.nights.tick();
    assert.equal(r.starts.length, 0, 'not before the duty time');
    const verify = r.events.filter((e) => /^ORDER Starfront roof opened/.test(e));
    assert.equal(verify.length, 1, r.events.join('\n'));
    assert.match(verify[0], /seestar_connect.*open_arm.*starfront_roof action=report.*park, and seestar_disconnect/s);
    await r.nights.tick();
    assert.equal(r.events.filter((e) => /^ORDER Starfront roof opened/.test(e)).length, 1, 'verified once a night');
    r.at(DUTY_AT + 1000);
    await r.nights.tick();
    assert.equal(r.starts.length, 1);
    assert.equal(r.starts[0].until, 'dawn');
    assert.match(r.starts[0].objective, /seestar_connect/);
    assert.equal(r.starts[0].objective, NIGHT_OBJECTIVE);
    r.at(DARK);
    await r.nights.tick();
    assert.equal(r.starts.length, 1, 'once a night');
    assert.equal(r.nights.status().tonight.engagedBy, 'the roof of building 6 opened');
  });

  test('the roof closing and reopening during the night is told to the agent at once', async () => {
    const r = rig({ building: 6 });
    r.nights.setEnabled(true);
    r.roof({ 6: true });
    r.at(DARK);
    await r.nights.tick();
    r.roof({});
    await r.nights.tick();
    assert.ok(r.events.some((e) => /^ORDER URGENT the Starfront roof is CLOSING: stop_stacking and park NOW.*transfer.*seestar_disconnect/s.test(e)), r.events.join('\n'));
    r.roof({ 6: true });
    await r.nights.tick();
    assert.ok(r.events.some((e) => /^ORDER the Starfront roof has REOPENED: seestar_connect/.test(e)));
  });

  test("every duty sample carries the roof: closed tells the agent to stay disconnected until it reopens", async () => {
    const r = rig({ building: 6 });
    assert.deepEqual(r.nights.dutyLines(), [], 'mode off: no line');
    r.nights.setEnabled(true);
    r.roof({ 6: true });
    r.at(DARK);
    await r.nights.tick();
    assert.match(r.nights.dutyLines().join('\n'), /^- Starfront roof: open( since \d\d:\d\d)? \(building 6, as of \d\d:\d\d\)$/);
    r.at(DARK + 60_000);
    r.roof({});
    await r.nights.tick();
    // a later sample (the closing order long delivered) still says it is closed, and that nothing connects
    r.at(DARK + 35 * 60_000);
    await r.nights.tick();
    const closed = r.nights.dutyLines().join('\n');
    assert.match(closed, /^- Starfront roof: CLOSED since \d\d:\d\d \(building 6/);
    assert.match(closed, /no seestar_connect, open_arm, goto_target or night-plan step/);
    r.roof({ 6: true });
    await r.nights.tick();
    assert.match(r.nights.dutyLines().join('\n'), /^- Starfront roof: open since \d\d:\d\d/);
    // the objective defers to that line
    assert.match(NIGHT_OBJECTIVE, /roof line .* while it says CLOSED, nothing is imaged/);
    assert.match(NIGHT_OBJECTIVE, /1\. If the scope is disconnected and the roof is open: seestar_connect/);
  });

  test('with no roof status, a telescope check that saw it closed is treated as closed in the samples', async () => {
    const r = rig({ building: 6 });
    r.nights.setEnabled(true);
    r.noRoofStatus();
    r.at(Math.max(CHECK_AT, AFTER_SUNSET) + 60_000);
    await r.nights.tick();
    r.nights.report(false);
    assert.match(r.nights.dutyLines().join('\n'), /^- Starfront roof: no status .*the telescope saw it closed tonight: treat it as CLOSED/);
  });

  test('a roof reported closed is never checked with the telescope: the status is authoritative', async () => {
    const r = rig({ building: 6 });
    r.nights.setEnabled(true);
    r.roof({});
    r.at(Math.max(CHECK_AT, AFTER_SUNSET) + 60_000);
    await r.nights.tick();
    await r.nights.tick();
    r.at(DARK);
    await r.nights.tick();
    assert.deepEqual(r.events, []);
    assert.deepEqual(r.starts, []);
  });

  test('with no roof status at all, the telescope checks it at 19:00 once; seen open, the night starts at its time', async () => {
    const r = rig({ building: 6 });
    r.nights.setEnabled(true);
    r.noRoofStatus();
    // in daylight nothing is checked, whatever the clock says
    r.at(W.sunset!.getTime() - 60_000);
    await r.nights.tick();
    assert.equal(r.events.length, 0, 'not before the night');
    r.at(Math.max(CHECK_AT, AFTER_SUNSET) + 60_000);
    await r.nights.tick();
    await r.nights.tick();
    assert.equal(r.events.filter((e) => /roof check/.test(e)).length, 1);
    assert.match(r.events.find((e) => /roof check/.test(e))!, /^ORDER .*seestar_connect.*park, and seestar_disconnect/s);
    assert.equal(r.starts.length, 0);
    r.nights.report(true);
    assert.equal(r.nights.status().tonight.checkResult, 'open');
    r.at(Math.max(DUTY_AT, Math.max(CHECK_AT, AFTER_SUNSET) + 60_000) + 1000);
    await r.nights.tick();
    assert.equal(r.starts.length, 1);
  });

  test("a user's own duty is never replaced", async () => {
    const r = rig({ building: 6, dutyStatus: 'active' });
    r.nights.setEnabled(true);
    r.roof({ 6: true });
    r.at(DARK);
    await r.nights.tick();
    assert.deepEqual(r.starts, []);
    assert.match(String(r.nights.status().tonight.engagedBy), /not started: a duty was already active/);
  });

  test('without a building: any roof wakes it, and the telescope checks narrow down which roof is the scope\'s', async () => {
    const r = rig();
    r.nights.setEnabled(true);
    r.roof({ 2: true, 6: true, 9: true });
    r.at(DARK);
    await r.nights.tick();
    assert.equal(r.starts.length, 1);
    r.nights.report(true);
    assert.deepEqual(r.nights.status().candidates, [2, 6, 9]);
    r.roof({ 6: true });
    await r.nights.tick();
    r.nights.report(true);
    assert.equal(r.nights.status().building, 6);
  });

  test('nothing is transferred while the roof is open; the roof closing during the night allows it', async () => {
    const r = rig({ building: 6 });
    r.nights.setEnabled(true);
    assert.equal(r.nights.transferHold(), null, 'no night on duty yet');
    r.roof({ 6: true });
    r.at(DARK);
    await r.nights.tick();
    assert.match(String(r.nights.transferHold()), /roof is open/);
    r.roof({});
    await r.nights.tick();
    assert.equal(r.nights.transferHold(), null, 'roof closed: fair game');
    assert.ok(r.events.some((e) => /^ORDER URGENT the Starfront roof is CLOSING: stop_stacking and park NOW.*transfer/s.test(e)));
    r.roof({ 6: true });
    await r.nights.tick();
    assert.match(String(r.nights.transferHold()), /roof is open/, 'reopened: held again');
  });

  test('a roof still open at dawn: the night is transferred when it closes', async () => {
    const r = rig({ building: 6 });
    r.nights.setEnabled(true);
    r.roof({ 6: true });
    r.at(DARK);
    await r.nights.tick();
    r.endDuty();
    r.at(W.darkEnd!.getTime() + 10 * 60_000);
    await r.nights.tick();
    assert.ok(!r.events.some((e) => /roof has closed after the night/.test(e)), 'not while it is open');
    assert.match(String(r.nights.transferHold()), /roof is open/);
    assert.equal(r.nights.status().phase, 'night over: the transfer waits for the roof to close');
    r.roof({});
    await r.nights.tick();
    await r.nights.tick();
    const orders = r.events.filter((e) => /^ORDER the Starfront roof has closed after the night of /.test(e));
    assert.equal(orders.length, 1, r.events.join('\n'));
    assert.match(orders[0], new RegExp(`night of ${NIGHT_KEY}.*transfer_session.*seestar_disconnect`, 's'));
    assert.equal(r.nights.transferHold(), null);
  });
});
