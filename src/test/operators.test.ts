/** The autopilot's hands: each driver's operator against its fake telescope. */
import { afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeDwarf } from './fake-dwarf.js';
import { FakeHttpApi, dsoSchema } from './fake-http.js';
import { FakeSeestar } from './fake-seestar.js';
import { config } from '../config.js';
import { Dwarf } from '../drivers/dwarf/device.js';
import { invalidateParamSchema } from '../drivers/dwarf/http.js';
import { Cmd } from '../drivers/dwarf/protocol.js';
import { dwarfOperator } from '../drivers/dwarf/operator.js';
import { Seestar } from '../drivers/seestar/device.js';
import { seestarOperator } from '../drivers/seestar/operator.js';

const never = () => new AbortController().signal;
const none = {} as never;
/** up at every hour from the test sites: the GoTo refuses a target below the horizon */
const POLAR = { name: 'Test field', raHours: 5.58, decDeg: 80 };
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('the Dwarf operator', () => {
  let fake: FakeDwarf;
  let api: FakeHttpApi;
  let dwarf: Dwarf;
  before(() => {
    config.dwarf.host = '127.0.0.1';
    config.dwarf.autoSyncTimeLocation = false;
  });
  beforeEach(async () => {
    invalidateParamSchema();
    api = await new FakeHttpApi().start();
    api.route('POST /shootingMode/getParamAndSetting', () => ({ data: dsoSchema() }));
    config.dwarf.httpPort = api.port;
    fake = await new FakeDwarf().start();
    dwarf = new Dwarf({ host: '127.0.0.1', port: fake.port, linkTiming: { requestTimeoutMs: 1000 } });
    Object.assign(dwarf.astroTiming, { calibrationMs: 3000, gotoMs: 3000, silentMs: 1500, gotoEndGraceMs: 200, calibrationEndGraceMs: 100, recoveryReleaseMs: 0, now: () => new Date('2026-10-13T07:00:00Z') });
    dwarf.locationOverride = { lat: 45.5, lon: -122.6, elev: 50 };
    dwarf.state.shootingMode = { id: 2, name: 'DSO' };
    dwarf.link.start();
    await dwarf.link.waitConnected(2000);
  });
  afterEach(async () => {
    dwarf.stop();
    await fake.stop();
    await api.stop();
  });
  const op = () => dwarfOperator({ dwarf, hub: none }, { focusModel: { pointing: () => ({ altDeg: 52 }) } as never, acquisition: none });

  test("the target's filter is in place when the GoTo step ends, so the focus is found through it", async () => {
    fake.on(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO, (_r, f) => {
      setTimeout(() => void f.notify('trackingState', { state: 1, targetName: 'Test field' }), 30);
      return { step: 1, code: 0 };
    });
    const set: unknown[][] = [];
    dwarf.currentFilterName = async () => 'VIS';
    dwarf.setSetting = async (...a: unknown[]) => (set.push(a), 'ok');
    await op().goto(POLAR, { filter: 'Duo-Band', subS: 30, gain: 60 }, never());
    assert.deepEqual(set, [['tele', 'filter', 'Duo-Band']]);
    assert.equal(fake.requestsFor(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO).length, 1);
  });

  test('a mount that already tracks is made ready without setting its clock, which it refuses then (2026-12-26)', async () => {
    const did: string[] = [];
    let tracking = true;
    dwarf.isTracking = () => tracking;
    dwarf.syncTimeLocation = async () => (did.push('clock'), []);
    dwarf.readMotorPositions = async () => ({ homed: true }) as never;
    dwarf.ensureMode = (async () => void did.push('mode')) as never;
    await op().prepare(never());
    assert.deepEqual(did, ['mode']);
    tracking = false;
    await op().prepare(never());
    assert.deepEqual(did, ['mode', 'clock', 'mode']);
  });

  test('an abort ends the step at once, and the operator stops the mount', async () => {
    fake.on(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO, () => undefined);
    const a = new AbortController();
    const p = op().goto(POLAR, {}, a.signal);
    const failed = assert.rejects(p, /the roof is closing/);
    await until(() => fake.requestsFor(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO).length === 1);
    a.abort(new Error('the roof is closing'));
    await failed;
    await op().abort();
    assert.ok(fake.requestsFor(Cmd.ASTRO_STOP_GOTO).length + fake.requestsFor(Cmd.ASTRO_STOP_ONE_CLICK_GOTO).length >= 1, 'a stop reached the telescope');
  });

  test('the snapshot reads the state and sends nothing', () => {
    dwarf.state.stacking.tele = { ...dwarf.state.stacking.tele, state: 'running', target: 'M 42', currentCount: 12, stackedCount: 9 };
    dwarf.state.motors.pitchDeg = 2.5;
    const n = fake.requests.length;
    const s = op().snapshot();
    assert.deepEqual([s.stacking, s.target, s.stacked, s.rejected, s.parked], [true, 'M 42', 9, 3, true]);
    assert.equal(fake.requests.length, n);
  });
});

describe('the Seestar operator', () => {
  let fake: FakeSeestar;
  let scope: Seestar;
  let dir: string;
  beforeEach(async () => {
    fake = new FakeSeestar();
    fake.noHandshakeMethod = true;
    await fake.listen();
    fake.on('get_device_state', () => ({ result: { device: { name: 'S50', product_model: 'Seestar S50', focal_len: 250, fnumber: 5 }, camera: { chip_size: [1080, 1920], pixel_size_um: 2.9 }, mount: { equ_mode: true, close: false }, focuser: { step: 1500, max_step: 2600 } } }));
    fake.on('scope_get_equ_coord', () => ({ result: { ra: 1.5, dec: 30 } }));
    fake.on('scope_get_horiz_coord', () => ({ result: [45, 120] }));
    fake.starSession();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seestar-op-'));
    scope = new Seestar({ host: '127.0.0.1', connection: 'local', ports: fake.ports, tunnel: null, dataDir: dir, link: { backoffMinMs: 50 } });
    scope.start();
    await until(() => scope.state.connected && scope.state.device.model !== undefined && scope.exposing === 'tele');
  });
  afterEach(async () => {
    await scope.stop();
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const op = () => seestarOperator(scope, none, { focusModel: { pointing: () => ({ altDeg: 52 }) } as never, acquisition: none });
  /** A GoTo that ends with a plate solve `offDeg` in declination from its target. */
  const gotoLands = (offs: number[]) => {
    const view = fake.handlers.get('iscope_start_view')!;
    fake.on('iscope_start_view', (p: unknown, f) => {
      const g = p as { target_name?: string };
      if (g.target_name) {
        // a GoTo takes the running tele view over
        fake.session.running = false;
        const off = offs.shift() ?? 0;
        setTimeout(() => {
          // the firmware's view state carries the GoTo's target; the fake's does not
          const [ra, dec] = (scope.state.view.targetRaDec = [POLAR.raHours, POLAR.decDeg]);
          scope.state.ops.PlateSolve = { state: 'complete', at: Date.now() + 1, detail: { ra_dec: [ra, dec + off] } } as never;
          f.event({ Event: 'AutoGoto', state: 'complete', lapse_ms: 100, route: [] });
        }, 60);
      }
      return view(p, f);
    });
  };
  const gotos = () => fake.viewStarts().filter((p) => p.target_name).length;

  test('centred at once: one GoTo, confirmed by its plate solve', async () => {
    gotoLands([0]);
    const r = await op().goto(POLAR, {}, never());
    assert.equal(r.solved, true, r.why);
    assert.equal(gotos(), 1);
  });

  test('off centre: one more GoTo, and no third', async () => {
    gotoLands([0.6, 0, 0.6, 0.6]);
    const r = await op().goto(POLAR, {}, never());
    assert.equal(r.solved, true, r.why);
    assert.equal(gotos(), 2);
    await assert.rejects(op().goto(POLAR, {}, never()), /not centred after a second GoTo/);
    assert.equal(gotos(), 4);
  });

  test('it never reboots by itself, and does not borrow the wide camera from a running stack', async () => {
    assert.equal(op().reboot, null);
    scope.isStacking = () => true;
    assert.equal((await op().wideLook(never())).verdict, 'unknown');
  });
});
