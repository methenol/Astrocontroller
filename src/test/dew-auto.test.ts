import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { dewNeed, dewTrigger, DEW_TRIGGER_CLEAR_C, DEW_TRIGGER_DAMPED_C } from '../astro/weather/dew.js';
import type { HourForecast } from '../astro/weather/score.js';
import type { Forecast } from '../astro/weather/service.js';
import { DewAuto, DEW_MIN_ON_MS, DEW_POWER_HIGH, DEW_POWER_MODERATE, DEW_RESEND_MS } from '../web/dew-auto.js';
import { BatteryTrend, batteryBudget, DEW_BATTERY_CUTOFF_PCT, DEW_BATTERY_FLOOR_PCT } from '../web/dew-battery.js';
import { dwarfParked } from '../drivers/dwarf/web.js';
import { controlRoutes } from '../web/routes/control.js';
import { jsonErrors } from '../web/http.js';
import type { WebContext } from '../web/context.js';
import type { SwitchView, WebTelescope } from '../web/telescope.js';

const NOW = Date.UTC(2026, 10, 26, 22, 20); // 22:20 UTC
const HOUR = 3600e3;
const MIN = 60e3;
const top = (i: number) => new Date(Math.floor(NOW / HOUR) * HOUR + i * HOUR);

/** hourly samples from the top of the hour under way; `at` overrides the dry, clear, calm defaults per index */
function hours(at: Record<number, Partial<HourForecast>> = {}): HourForecast[] {
  return Array.from({ length: 8 }, (_, i) => {
    const t = top(i - 1);
    return { time: t.toISOString(), local: `${t.getUTCHours()}:00`, dewSpreadC: 10, humidity: 50, weatherCode: 0, cloudTotal: 0, windKmh: 0, ...at[i - 1] } as HourForecast;
  });
}
const dryNow = { temperatureC: 10, dewPointC: 0, humidity: 50, cloudCover: 0, windKmh: 0, at: null };

describe('dew need: the current and next hour', () => {
  test('dry air with a wide spread is no need, and dry enough for a heater to go off', () => {
    const r = dewNeed(hours(), dryNow, NOW);
    assert.equal(r.level, 'none', r.reason);
    assert.equal(r.clear, true);
  });

  test('the trigger narrows with cloud and wind (the optics stop cooling below the air)', () => {
    assert.equal(dewTrigger(0, 0), DEW_TRIGGER_CLEAR_C);
    assert.equal(dewTrigger(40, 0), 3);
    assert.equal(dewTrigger(0, 12), 3);
    assert.equal(dewTrigger(90, 0), DEW_TRIGGER_DAMPED_C);
    assert.equal(dewTrigger(0, 25), DEW_TRIGGER_DAMPED_C);
    assert.equal(dewTrigger(null, undefined), DEW_TRIGGER_CLEAR_C);
  });

  test('a 3.5 °C spread next hour: moderate under a clear calm sky, none under overcast or wind (yet not dry)', () => {
    const clear = dewNeed(hours({ 1: { dewSpreadC: 3.5 } }), dryNow, NOW);
    assert.equal(clear.level, 'moderate');
    assert.match(clear.reason, /spread/);
    const overcast = dewNeed(hours({ 1: { dewSpreadC: 3.5, cloudTotal: 95 } }), dryNow, NOW);
    assert.equal(overcast.level, 'none');
    assert.equal(overcast.clear, false);
    assert.equal(dewNeed(hours({ 1: { dewSpreadC: 3.5, windKmh: 25 } }), dryNow, NOW).level, 'none');
  });

  test('a spread of 2 °C or less, humidity of 90% or more, or fog is a high need', () => {
    assert.equal(dewNeed(hours({ 0: { dewSpreadC: 1.5 } }), dryNow, NOW).level, 'high');
    assert.equal(dewNeed(hours({ 0: { humidity: 92 } }), dryNow, NOW).level, 'high');
    assert.equal(dewNeed(hours({ 1: { weatherCode: 45 } }), dryNow, NOW).level, 'high');
    assert.equal(dewNeed(hours(), { temperatureC: 5, dewPointC: 3.5, humidity: 70, at: null }, NOW).level, 'high');
  });

  test('humidity of 85–90% is no need, but not dry', () => {
    const r = dewNeed(hours({ 0: { humidity: 87 } }), dryNow, NOW);
    assert.equal(r.level, 'none');
    assert.equal(r.clear, false);
  });

  test('a risk two hours out does not count for the need, but keeps a heater on (not dry); three out does neither', () => {
    const two = dewNeed(hours({ 3: { dewSpreadC: 0 } }), dryNow, NOW);
    assert.equal(two.level, 'none');
    assert.equal(two.clear, false);
    const three = dewNeed(hours({ 4: { dewSpreadC: 0 } }), dryNow, NOW);
    assert.equal(three.level, 'none');
    assert.equal(three.clear, true);
  });

  test('a forecast without the hours for now is a moderate need (not knowing is no reason to leave it off)', () => {
    const r = dewNeed([], dryNow, NOW);
    assert.equal(r.level, 'moderate');
    assert.equal(r.unknown, true);
  });
});

describe('battery guard', () => {
  test('the drain is the slope of the percentage over the last hour; too little history says nothing', () => {
    const t = new BatteryTrend();
    t.add(NOW, 80, 90);
    t.add(NOW + 10 * MIN, 79, 90);
    assert.equal(t.drain(NOW + 10 * MIN), null);
    t.add(NOW + 20 * MIN, 78, 90);
    t.add(NOW + 30 * MIN, 77, 90);
    const d = t.drain(NOW + 30 * MIN)!;
    assert.ok(Math.abs(d.pctPerH - 6) < 0.01, `${d.pctPerH}`);
    assert.equal(d.power, 90);
  });

  test('at the cut-off or under, the heater is off whatever the projection', () => {
    const b = batteryBudget({ battery: DEW_BATTERY_CUTOFF_PCT, drain: null, levels: [90, 50, 30], want: 90, hoursLeft: 1, heaterHours: 1 });
    assert.equal(b.power, 0);
    assert.match(b.reason ?? '', /stays off/);
  });

  test('a full battery runs the power wanted; a short one steps down, then off', () => {
    const plenty = batteryBudget({ battery: 90, drain: { pctPerH: 1, power: 0 }, levels: [90, 50, 30], want: 90, hoursLeft: 10, heaterHours: 4 });
    assert.equal(plenty.power, 90);
    assert.equal(plenty.reason, null);
    // 40%, the scope itself losing 1%/h, 8 h left, 6 h of heater: 90% → 40−8−33 < 10; 50% → 40−8−18.3 = 13.7
    const short = batteryBudget({ battery: 40, drain: { pctPerH: 1, power: 0 }, levels: [90, 50, 30], want: 90, hoursLeft: 8, heaterHours: 6 });
    assert.equal(short.power, 50);
    assert.match(short.reason ?? '', /held to 50%/);
    const none = batteryBudget({ battery: 25, drain: { pctPerH: 1.5, power: 0 }, levels: [90, 50, 30], want: 90, hoursLeft: 8, heaterHours: 6 });
    assert.equal(none.power, 0);
    assert.match(none.reason ?? '', new RegExp(`under ${DEW_BATTERY_FLOOR_PCT}%`));
  });

  test('an on/off heater asked for a moderate power runs, unless the battery really is short', () => {
    // both Dwarfs, 2026-12-25: 100%, a moderate risk, held off as if the battery would run out
    const full = batteryBudget({ battery: 100, drain: null, levels: [90], want: 50, hoursLeft: 6.3, heaterHours: 5 });
    assert.equal(full.power, 90);
    assert.equal(full.reason, null);
    const short = batteryBudget({ battery: 30, drain: null, levels: [90], want: 50, hoursLeft: 6.3, heaterHours: 5 });
    assert.equal(short.power, 0);
    assert.match(short.reason ?? '', /under 10%/);
  });

  test("a heater with no power level is on or off; the measured drain counts the heater's share already running", () => {
    const bin = batteryBudget({ battery: 40, drain: { pctPerH: 1, power: 0 }, levels: [90], want: 50, hoursLeft: 8, heaterHours: 6 });
    assert.equal(bin.power, 0);
    // losing 6.5%/h with the heater at 90 (its share 5.5): the scope's own 1%/h
    const running = batteryBudget({ battery: 60, drain: { pctPerH: 6.5, power: 90 }, levels: [90, 50, 30], want: 90, hoursLeft: 4, heaterHours: 4 });
    assert.equal(running.power, 90);
    assert.ok(Math.abs((running.projected ?? 0) - (60 - 4 - 22)) < 0.01);
  });
});

/** A telescope with only a dew heater, recording the sets. */
class StubScope extends EventEmitter {
  state: { connected: boolean; released: boolean; battery?: number; charging?: boolean } = { connected: true, released: false };
  capabilities = { switches: true } as WebTelescope['capabilities'];
  label = 'Test scope';
  heater: boolean | null = false;
  /** the heater's state is a stored setting (the Seestar's heater_enable) */
  unverified = false;
  /** on/off sets (set) */
  sets: boolean[] = [];
  /** power sets (setLevel), where the heater has a power level */
  powers: number[] = [];
  fail = false;
  /** a Starfront roof: undefined = none; null = mode on, status unknown */
  roofState: boolean | null | undefined = undefined;
  roofFns = new Set<() => void>();
  /** what parked() answers: undefined = the driver has no parked state */
  parkedState: boolean | null | undefined = undefined;
  constructor(leveled = false) {
    super();
    if (leveled) {
      Object.assign(this.switches, {
        levels: ['lens_defog'],
        setLevel: async (_id: string, pct: number) => {
          if (this.fail) throw new Error('no answer');
          this.powers.push(pct);
          this.heater = pct > 0;
          return { result: `Dew heater ${pct}%`, switches: this.view() };
        },
      });
    }
  }
  get parked() {
    return this.parkedState === undefined ? undefined : () => this.parkedState ?? null;
  }
  park(p: boolean) {
    this.parkedState = p;
    this.emit('state', this.state);
  }
  get roof() {
    if (this.roofState === undefined) return undefined;
    return {
      open: () => this.roofState ?? null,
      onChange: (fn: () => void) => {
        this.roofFns.add(fn);
        return () => void this.roofFns.delete(fn);
      },
    };
  }
  reportRoof(open: boolean | null) {
    this.roofState = open;
    for (const fn of this.roofFns) fn();
  }
  private view = (): SwitchView[] => [{ id: 'lens_defog', label: 'Dew heater', hint: '', on: this.heater, ...(this.unverified ? { unverified: true } : {}) }];
  switches: Record<string, unknown> & { list(): Promise<SwitchView[]>; set(id: string, on: boolean): Promise<{ result: string; switches: SwitchView[] }> } = {
    list: async () => this.view(),
    set: async (_id: string, on: boolean) => {
      if (this.fail) throw new Error('no answer');
      this.sets.push(on);
      this.heater = on;
      return { result: `Dew heater ${on ? 'on' : 'off'}`, switches: this.view() };
    },
  };
}

const SITE = { lat: 45, lon: -122, elev: 0 };
const forecastOf = (h: HourForecast[]) => async () => ({ hours: h, current: dryNow }) as unknown as Forecast;

function make(o: { h?: HourForecast[]; forecast?: () => Promise<Forecast>; file?: string; events?: string[]; roof?: boolean | null; leveled?: boolean; nightEnd?: number | null } = {}) {
  const scope = new StubScope(o.leveled);
  scope.roofState = o.roof;
  const clock = { t: NOW };
  const fc = { h: o.h ?? hours() };
  const dew = new DewAuto({
    scope: scope as unknown as WebTelescope,
    site: () => SITE,
    tz: () => 'UTC',
    forecast: o.forecast ?? (async () => forecastOf(fc.h)()),
    file: o.file,
    event: (t) => o.events?.push(t),
    now: () => clock.t,
    nightEnd: () => (o.nightEnd === undefined ? null : o.nightEnd),
  });
  return { scope, dew, clock, fc };
}

describe('dew heater Auto', () => {
  test('defaults to on, and turns the heater on when dew is possible', async () => {
    const events: string[] = [];
    const { scope, dew } = make({ h: hours({ 1: { humidity: 95 } }), events });
    assert.equal(dew.auto, true);
    const s = await dew.check();
    dew.close();
    assert.deepEqual(scope.sets, [true]);
    assert.equal(s.hold, true);
    assert.ok(s.lastTurnedOn);
    assert.match(events[0] ?? '', /dew heater on/);
  });

  test('a heater with a power level runs low for a moderate need, full for a high one', async () => {
    const events: string[] = [];
    const { scope, dew, fc } = make({ leveled: true, h: hours({ 1: { dewSpreadC: 3.5 } }), events });
    const s = await dew.check();
    assert.equal(s.power, DEW_POWER_MODERATE);
    assert.deepEqual(scope.powers, [DEW_POWER_MODERATE]);
    assert.match(events[0] ?? '', /on at 50%/);
    fc.h = hours({ 0: { dewSpreadC: 1 } });
    await dew.check();
    dew.close();
    assert.deepEqual(scope.powers, [DEW_POWER_MODERATE, DEW_POWER_HIGH]);
    assert.match(events[1] ?? '', /to 90%/);
    assert.deepEqual(scope.sets, []);
  });

  test('a heater with no power level is on for a moderate need, on a full battery', async () => {
    const { scope, dew } = make({ h: hours({ 1: { dewSpreadC: 3.5 } }), nightEnd: NOW + 6 * HOUR });
    scope.state.battery = 100;
    const s = await dew.check();
    dew.close();
    assert.deepEqual(scope.sets, [true]);
    assert.equal(s.hold, true);
    assert.equal(s.source, 'forecast');
  });

  test('no risk with the heater off: it stays off', async () => {
    const { scope, dew } = make();
    const s = await dew.check();
    dew.close();
    assert.equal(s.hold, false);
    assert.deepEqual(scope.sets, []);
  });

  test('a heater left on (not by Auto) with dry air is turned off', async () => {
    const { scope, dew } = make();
    scope.heater = true;
    await dew.check();
    dew.close();
    assert.deepEqual(scope.sets, [false]);
  });

  test('hysteresis: on until the air is dry for two hours and it has run an hour, then off with its run time', async () => {
    const events: string[] = [];
    const { scope, dew, clock, fc } = make({ leveled: true, h: hours({ 1: { dewSpreadC: 3.5 } }), events });
    await dew.check();
    assert.equal(scope.heater, true);
    // the risk passes, but the spread hovers within the margin: stays on, low
    fc.h = hours({ 1: { dewSpreadC: 5 } });
    clock.t += 30 * MIN;
    let s = await dew.check();
    assert.equal(s.hold, true);
    assert.match(s.reason ?? '', /not yet dry/);
    // dry, but it has run only 40 min
    fc.h = hours();
    clock.t += 10 * MIN;
    s = await dew.check();
    assert.equal(s.hold, true);
    assert.match(s.reason ?? '', /first 1 h 00 min/);
    clock.t += DEW_MIN_ON_MS;
    s = await dew.check();
    dew.close();
    assert.equal(s.hold, false);
    assert.equal(scope.heater, false);
    assert.match(events.at(-1) ?? '', /off .*after 1 h 40 min on; 1 h 40 min tonight/);
    assert.equal(s.onTonightMin, 100);
  });

  test('a heater with a power level is sent its power again every half hour while on, quietly', async () => {
    const events: string[] = [];
    const { scope, dew, clock } = make({ leveled: true, h: hours({ 1: { dewSpreadC: 3.5 } }), events });
    await dew.check();
    clock.t += 5 * MIN;
    await dew.check();
    assert.deepEqual(scope.powers, [50]);
    clock.t += DEW_RESEND_MS;
    await dew.check();
    dew.close();
    assert.deepEqual(scope.powers, [50, 50]);
    assert.equal(events.length, 1);
  });

  test('a heater reported on only by its stored setting is sent on again after each connect, quietly', async () => {
    const events: string[] = [];
    const { scope, dew } = make({ h: hours({ 0: { dewSpreadC: 1 } }), events });
    scope.heater = true;
    scope.unverified = true;
    dew.start();
    const s = await dew.check();
    await dew.check();
    // the Seestar's heater_enable stays true while the heater went off with nothing connected
    assert.deepEqual(scope.sets, [true]);
    scope.state.connected = false;
    scope.emit('state', scope.state);
    scope.state.connected = true;
    scope.emit('state', scope.state);
    await dew.check();
    await dew.check();
    dew.close();
    assert.deepEqual(scope.sets, [true, true]);
    assert.deepEqual(events, []);
    assert.equal(s.lastTurnedOn, null);
  });

  test('an unknown heater state counts as off', async () => {
    const { scope, dew } = make({ h: hours({ 0: { dewSpreadC: 1 } }) });
    scope.heater = null;
    await dew.check();
    dew.close();
    assert.deepEqual(scope.sets, [true]);
  });

  test('a forecast that fails turns the heater on at low power to be safe', async () => {
    const { scope, dew } = make({ leveled: true, forecast: async () => Promise.reject(new Error('offline')) });
    const s = await dew.check();
    dew.close();
    assert.equal(s.hold, true);
    assert.match(s.reason ?? '', /unavailable/);
    assert.deepEqual(scope.powers, [DEW_POWER_MODERATE]);
  });

  test('Auto off does nothing; a disconnected telescope is left until it connects', async () => {
    const off = make({ h: hours({ 0: { dewSpreadC: 1 } }) });
    await off.dew.setAuto(false);
    off.dew.close();
    assert.deepEqual(off.scope.sets, []);

    const { scope, dew } = make({ h: hours({ 0: { dewSpreadC: 1 } }) });
    scope.state.connected = false;
    dew.start();
    await dew.check();
    assert.deepEqual(scope.sets, []);
    scope.state.connected = true;
    scope.emit('state', scope.state);
    await dew.check();
    dew.close();
    assert.deepEqual(scope.sets, [true]);
  });

  test('a failed set is reported, not thrown', async () => {
    const { scope, dew } = make({ h: hours({ 0: { dewSpreadC: 1 } }) });
    scope.fail = true;
    const s = await dew.check();
    dew.close();
    assert.match(s.lastError ?? '', /could not turn the dew heater on/);
  });

  test('the Auto setting persists; a missing file means on', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dew-auto-'));
    const file = path.join(dir, 'dew-auto.json');
    try {
      const a = make({ file });
      assert.equal(a.dew.auto, true);
      await a.dew.setAuto(false);
      a.dew.close();
      assert.equal(make({ file }).dew.auto, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dew heater Auto and the battery', () => {
  test('the guard goes by the percentage falling, not the charging flag: held low, then off, as a "charging" scope drains', async () => {
    const events: string[] = [];
    // a high need all night; 8 h of night left
    const { scope, dew, clock } = make({ leveled: true, h: hours({ 0: { dewSpreadC: 1 }, 1: { dewSpreadC: 1 }, 2: { dewSpreadC: 1 }, 3: { dewSpreadC: 1 }, 4: { dewSpreadC: 1 }, 5: { dewSpreadC: 1 }, 6: { dewSpreadC: 1 } }), events, nightEnd: NOW + 8 * HOUR });
    scope.state.battery = 70;
    scope.state.charging = true;
    dew.start();
    let s = await dew.check();
    // no drain measured yet: 70 − 5.5 × 6 h of heater = 37: full power
    assert.equal(s.power, DEW_POWER_HIGH);
    // a Starfront adapter that gives back less than the heater draws: 1% every 6 min
    for (let i = 0; i < 6; i++) {
      clock.t += 6 * MIN;
      scope.state.battery! -= 1;
      scope.emit('state', scope.state);
    }
    s = await dew.check();
    assert.equal(s.battery.drainPctPerH, 10);
    assert.equal(s.source, 'battery');
    assert.ok(s.power! < DEW_POWER_HIGH, `${s.power}`);
    assert.match(events.at(-1) ?? '', /dew heater to (50|30)%/);
    scope.state.battery = DEW_BATTERY_CUTOFF_PCT;
    s = await dew.check();
    dew.close();
    assert.equal(s.hold, false);
    assert.equal(scope.heater, false);
    assert.match(s.reason ?? '', /stays off so the scope lasts the night/);
  });

  test('a heater held off by the battery refuses On in the UI (Auto holds it off)', async () => {
    const { scope, dew } = make({ h: hours({ 0: { dewSpreadC: 1 } }) });
    scope.state.battery = 12;
    await dew.check();
    dew.close();
    assert.equal(dew.holds()?.hold, false);
    assert.equal(dew.holds()?.source, 'battery');
  });

  test('no battery reported: the dew need alone decides', async () => {
    const { scope, dew } = make({ leveled: true, h: hours({ 0: { dewSpreadC: 1 } }) });
    const s = await dew.check();
    dew.close();
    assert.equal(s.source, 'forecast');
    assert.deepEqual(scope.powers, [DEW_POWER_HIGH]);
  });
});

describe('dew heater Auto under a Starfront roof', () => {
  test('roof open with no dew in the forecast: off (the roof no longer turns it on)', async () => {
    const { scope, dew } = make({ roof: true });
    scope.heater = true;
    const s = await dew.check();
    dew.close();
    assert.equal(s.source, 'forecast');
    assert.equal(s.hold, false);
    assert.match(s.reason ?? '', /roof is open; no dew risk/);
    assert.deepEqual(scope.sets, [false]);
  });

  test('roof open with dew forecast: on', async () => {
    const { scope, dew } = make({ roof: true, h: hours({ 1: { dewSpreadC: 1 } }) });
    const s = await dew.check();
    dew.close();
    assert.equal(s.hold, true);
    assert.deepEqual(scope.sets, [true]);
  });

  test('roof closed: off, even with dew in the forecast', async () => {
    const events: string[] = [];
    const { scope, dew } = make({ roof: false, h: hours({ 0: { dewSpreadC: 0 } }), events });
    scope.heater = true;
    const s = await dew.check();
    dew.close();
    assert.equal(s.hold, false);
    assert.equal(s.source, 'roof');
    assert.deepEqual(scope.sets, [false]);
    assert.ok(s.lastTurnedOff);
    assert.match(events[0] ?? '', /dew heater off .*roof is closed/);
  });

  test('the roof closing turns it off at once; reopening hands it back to the forecast', async () => {
    const { scope, dew } = make({ roof: true, h: hours({ 0: { dewSpreadC: 1 } }) });
    dew.start();
    await dew.check();
    assert.equal(scope.heater, true);
    scope.reportRoof(false);
    await dew.check();
    assert.equal(scope.heater, false);
    scope.reportRoof(true);
    await dew.check();
    dew.close();
    assert.equal(scope.heater, true);
    assert.deepEqual(scope.sets, [true, false, true]);
  });

  test('a roof report that changes nothing does not check again', async () => {
    const { scope, dew } = make({ roof: true });
    dew.start();
    await dew.check();
    let checks = 0;
    dew.on('state', () => checks++);
    scope.reportRoof(true);
    await new Promise((r) => setImmediate(r));
    dew.close();
    assert.equal(checks, 0);
  });

  test('Auto off leaves the heater to the user under the roof too', async () => {
    const { scope, dew } = make({ roof: false });
    scope.heater = true;
    await dew.setAuto(false);
    dew.close();
    assert.deepEqual(scope.sets, []);
  });
});

describe('dew heater Auto and parking', () => {
  test('parking turns the heater off, even with dew possible; unparking turns it back on', async () => {
    const { scope, dew } = make({ h: hours({ 0: { dewSpreadC: 1 } }) });
    scope.parkedState = false;
    dew.start();
    await dew.check();
    assert.equal(scope.heater, true);
    scope.park(true);
    const parked = await dew.check();
    assert.equal(parked.source, 'parked');
    assert.equal(scope.heater, false);
    scope.park(false);
    await dew.check();
    dew.close();
    assert.equal(scope.heater, true);
    assert.deepEqual(scope.sets, [true, false, true]);
  });

  test('Starfront: a park under an open roof turns the heater off too', async () => {
    const { scope, dew } = make({ roof: true, h: hours({ 0: { dewSpreadC: 1 } }) });
    scope.parkedState = false;
    dew.start();
    await dew.check();
    scope.park(true);
    const s = await dew.check();
    dew.close();
    assert.equal(s.source, 'parked');
    assert.deepEqual(scope.sets, [true, false]);
  });

  test('state reports that change neither the park nor the link do not check again', async () => {
    const { scope, dew } = make({ roof: true });
    scope.parkedState = true;
    dew.start();
    await dew.check();
    let checks = 0;
    dew.on('state', () => checks++);
    scope.emit('state', scope.state);
    await new Promise((r) => setImmediate(r));
    dew.close();
    assert.equal(checks, 0);
  });

  test('parked: On is refused while Auto holds the heater off', async () => {
    const { scope, dew } = make();
    scope.parkedState = true;
    await dew.check();
    dew.close();
    assert.equal(dew.holds()?.hold, false);
    void scope;
  });
});

describe('dew heater Auto in the control route', () => {
  async function withApp(dew: DewAuto, scope: StubScope, fn: (post: (p: string, b: unknown) => Promise<{ status: number; body: any }>) => Promise<void>) {
    const ctx = { scope, duty: { event: () => undefined } } as unknown as WebContext;
    const app = express();
    app.use(express.json());
    app.use('/api', controlRoutes(ctx, dew));
    app.use(jsonErrors);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    try {
      await fn(async (p, b) => {
        const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
        return { status: res.status, body: await res.json() };
      });
    } finally {
      dew.close();
      await new Promise((r) => server.close(r));
    }
  }

  test('Off is refused while Auto holds the heater on, and allowed once Auto is off', async () => {
    const { scope, dew } = make({ h: hours({ 0: { dewSpreadC: 1 } }) });
    await dew.check();
    await withApp(dew, scope, async (post) => {
      const refused = await post('/control', { action: 'switch', id: 'lens_defog', on: false });
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /turn Auto off first/);
      const s = await post('/dew-auto', { auto: false });
      assert.equal(s.body.auto, false);
      const ok = await post('/control', { action: 'switch', id: 'lens_defog', on: false });
      assert.equal(ok.status, 200);
      assert.equal(scope.heater, false);
    });
  });

  test('roof closed: On is refused while Auto holds the heater off', async () => {
    const { scope, dew } = make({ roof: false });
    await dew.check();
    await withApp(dew, scope, async (post) => {
      const refused = await post('/control', { action: 'switch', id: 'lens_defog', on: true });
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /keeping the dew heater off/);
      assert.equal((await post('/control', { action: 'switch', id: 'lens_defog', on: false })).status, 200);
    });
  });

  test('with no dew risk Auto holds the heater off: Off is allowed, On refused', async () => {
    const { scope, dew } = make();
    await dew.check();
    await withApp(dew, scope, async (post) => {
      assert.equal((await post('/control', { action: 'switch', id: 'lens_defog', on: false })).status, 200);
      assert.equal((await post('/control', { action: 'switch', id: 'lens_defog', on: true })).status, 409);
    });
  });
});

describe('the Dwarf parked, from its pose', () => {
  const st = (pitchDeg: number | undefined, o: { homed?: boolean; tracking?: string; connected?: boolean } = {}) =>
    ({ connected: o.connected ?? true, motors: { pitchDeg, homed: o.homed ?? true }, tracking: { state: o.tracking ?? 'idle' } }) as Parameters<typeof dwarfParked>[0];
  test('the park pitch is parked; pointing up, or tracking, is not; unread or unhomed is unknown', () => {
    assert.equal(dwarfParked(st(2.5)), true);
    assert.equal(dwarfParked(st(4)), true);
    assert.equal(dwarfParked(st(45)), false);
    assert.equal(dwarfParked(st(2.5, { tracking: 'running' })), false);
    assert.equal(dwarfParked(st(undefined)), null);
    assert.equal(dwarfParked(st(2.5, { homed: false })), null);
    assert.equal(dwarfParked(st(2.5, { connected: false })), null);
  });
});
