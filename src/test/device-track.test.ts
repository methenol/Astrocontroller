import { test, describe, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeDwarf } from './fake-dwarf.js';
import { FakeHttpApi, SHOOTING_MODES } from './fake-http.js';
import { config } from '../config.js';
import { Dwarf } from '../drivers/dwarf/device.js';
import { Cmd } from '../drivers/dwarf/protocol.js';
import { forgetDevice } from '../drivers/dwarf/http.js';

describe('object tracking start', () => {
  let fake: FakeDwarf;
  let dwarf: Dwarf;

  before(() => {
    config.dwarf.host = '127.0.0.1';
    config.dwarf.autoSyncTimeLocation = false;
  });

  beforeEach(async () => {
    fake = await new FakeDwarf().start();
    dwarf = new Dwarf({ host: '127.0.0.1', port: fake.port, linkTiming: { requestTimeoutMs: 1000 } });
    dwarf.link.start();
    await dwarf.link.waitConnected(2000);
  });

  afterEach(async () => {
    dwarf.stop();
    await fake.stop();
  });

  const box = { x: 900, y: 480, w: 120, h: 120 };

  test('a lock that the tracker then loses, answered -14901: an error, not "started" (fw 1.5.3.9, 2026-10-12)', async () => {
    fake.on(Cmd.TRACK_START_TRACK, async () => {
      await fake.notify('wideTrackResult', { x: 896, y: 476, w: 126, h: 119 });
      await fake.notify('wideTrackResult', { x: -100, y: -100 });
      return { code: -14901 };
    });
    await assert.rejects(dwarf.trackObject('wide', box), /could not hold the subject \(.*TRACKER_FAILED/i);
  });

  test('a lock kept (the telescope does not answer while it tracks): started', async () => {
    fake.on(Cmd.TRACK_START_TRACK, () => {
      void fake.notify('wideTrackResult', { x: 896, y: 476, w: 126, h: 119 });
      return undefined;
    });
    await dwarf.trackObject('wide', box);
  });

  test('the box goes out in frame pixels and normalised to the 1920×1080 frame, as the app sends it', async () => {
    fake.on(Cmd.TRACK_START_TRACK, () => {
      void fake.notify('trackResult', { x: 896, y: 476, w: 126, h: 119 });
      return undefined;
    });
    await dwarf.trackObject('tele', box);
    const sent = fake.requestsFor(Cmd.TRACK_START_TRACK)[0].data as Record<string, any>;
    assert.equal(sent.x, 900);
    assert.equal(sent.w, 120);
    assert.ok(Math.abs(sent.normRect.x - 900 / 1920) < 1e-6 && Math.abs(sent.normRect.height - 120 / 1080) < 1e-6, JSON.stringify(sent.normRect));
  });

  test('the Dwarf mini has no subject tracker: refused, nothing sent (fw 1.1.5.19 ignores it, 2026-11-28)', async () => {
    dwarf.state.device = { name: 'DWARF_mini_TEST01', serial: 'DM0001', firmware: '1.1.5.19' };
    await assert.rejects(dwarf.trackObject('tele', box), /not available on the Dwarf mini/);
    assert.equal(fake.requestsFor(Cmd.TRACK_START_TRACK).length, 0);
  });

  test('only "lost" results: no lock', async () => {
    fake.on(Cmd.TRACK_START_TRACK, () => {
      void fake.notify('wideTrackResult', { x: -100, y: -100 });
      return undefined;
    });
    await assert.rejects(dwarf.trackObject('wide', box), /did not report a lock/);
  });

  test('a stop is confirmed by the tracker reporting itself stopped (the telescope never answers the stop)', async () => {
    fake.on(Cmd.TRACK_START_TRACK, () => {
      void fake.notify('normalTrackState', { state: 1, cameraType: 1 });
      void fake.notify('wideTrackResult', { x: 896, y: 476, w: 126, h: 119 });
      return undefined;
    });
    await dwarf.trackObject('wide', box);
    assert.deepEqual(dwarf.state.objectTracking, { camera: 'wide', state: 'running' });
    fake.on(Cmd.TRACK_STOP_TRACK, () => {
      void fake.notify('normalTrackState', { state: 3, cameraType: 1 });
      return undefined;
    });
    const t0 = Date.now();
    await dwarf.stopTracking();
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
    assert.equal(dwarf.state.objectTracking?.state, 'stopped');
  });
});

describe('sentry mode', () => {
  let fake: FakeDwarf;
  let api: FakeHttpApi;
  let dwarf: Dwarf;
  let mode: number;

  before(() => {
    config.dwarf.host = '127.0.0.1';
    config.dwarf.autoSyncTimeLocation = false;
  });

  const withAutoTracking = [...SHOOTING_MODES, { id: 6, name: 'Auto Tracking', parentId: -1, shootingTechnology: [{ id: 1, cameraIds: [0, 1] }] }];

  async function setup(modes: unknown[]): Promise<void> {
    forgetDevice();
    api = await new FakeHttpApi().start();
    api.route('GET /shootingMode/getSupportedShootingModes', () => ({ data: { shootingModes: modes } }));
    config.dwarf.httpPort = api.port;
    fake = await new FakeDwarf().start();
    dwarf = new Dwarf({ host: '127.0.0.1', port: fake.port, linkTiming: { requestTimeoutMs: 1000 } });
    dwarf.state.shootingMode = { id: 1, name: 'Normal' };
    mode = 1;
    fake.on(Cmd.TASK_MANAGER_SWITCH_SHOOTING_MODE, (req) => {
      mode = (req.data as { mode: number }).mode;
      return {};
    });
    fake.on(Cmd.TASK_GET_DEVICE_STATE_INFO, () => ({ shootingMode: mode }));
    fake.reply(Cmd.TASK_MANAGER_ENTER_CAMERA, {});
    dwarf.link.start();
    await dwarf.link.waitConnected(2000);
  }

  afterEach(async () => {
    dwarf.stop();
    await fake.stop();
    await api.stop();
  });

  test('switches to Auto Tracking mode first, then starts with the app default (2, bird) — never 0 (UNKNOWN)', async () => {
    await setup(withAutoTracking);
    fake.on(Cmd.SENTRY_MODE_START, () => {
      void fake.notify('sentryState', { state: 2, objectType: 2 });
      return undefined;
    });
    await dwarf.sentry('start');
    assert.equal(fake.requestsFor(Cmd.TASK_MANAGER_SWITCH_SHOOTING_MODE)[0]?.data.mode, 6);
    const start = fake.requestsFor(Cmd.SENTRY_MODE_START);
    assert.equal(start.length, 1);
    assert.equal((start[0].data as { type: number }).type, 2);
    assert.equal(dwarf.state.sentry?.state, 'detect');
  });

  test('a telescope that lists no Auto Tracking mode: refused before anything is sent', async () => {
    await setup(SHOOTING_MODES);
    await assert.rejects(dwarf.sentry('start', 4), /lists no Auto Tracking mode/);
    assert.equal(fake.requestsFor(Cmd.SENTRY_MODE_START).length, 0);
    assert.equal(fake.requestsFor(Cmd.TASK_MANAGER_SWITCH_SHOOTING_MODE).length, 0);
  });

  test('the Dwarf mini: refused, nothing sent', async () => {
    await setup(withAutoTracking);
    dwarf.state.device = { name: 'DWARF_mini_TEST01', serial: 'DM0001', firmware: '1.1.5.19' };
    await assert.rejects(dwarf.sentry('start', 2), /not available on the Dwarf mini/);
    assert.equal(fake.requestsFor(Cmd.SENTRY_MODE_START).length, 0);
  });

  test('already on for the same subjects: nothing sent (a second start restarts it and drops the subject it follows)', async () => {
    await setup(withAutoTracking);
    fake.on(Cmd.SENTRY_MODE_START, () => {
      void fake.notify('sentryState', { state: 3, objectType: 7 });
      return undefined;
    });
    await dwarf.sentry('start', 7);
    const r = await dwarf.sentry('start', 7);
    assert.match(r, /already on, watching for boat/);
    assert.equal(fake.requestsFor(Cmd.SENTRY_MODE_START).length, 1);
  });

  test('a box track while sentry is on stops sentry first: the firmware otherwise hands the box to sentry', async () => {
    await setup(withAutoTracking);
    fake.on(Cmd.SENTRY_MODE_START, () => {
      void fake.notify('sentryState', { state: 2, objectType: 2 });
      return undefined;
    });
    fake.on(Cmd.SENTRY_MODE_STOP, () => {
      void fake.notify('sentryState', { state: 5, objectType: 2 }).then(() => fake.notify('sentryState', { objectType: 2 }));
      return {};
    });
    fake.on(Cmd.TRACK_START_TRACK, () => {
      void fake.notify('trackResult', { x: 896, y: 476, w: 126, h: 119 });
      return undefined;
    });
    await dwarf.sentry('start');
    await dwarf.trackObject('tele', { x: 900, y: 480, w: 120, h: 120 });
    assert.equal(fake.requestsFor(Cmd.SENTRY_MODE_STOP).length, 1);
    assert.equal(dwarf.state.sentry?.state, 'idle');
  });

  test('object type 0 (UNKNOWN) is refused', async () => {
    await setup(withAutoTracking);
    await assert.rejects(dwarf.sentry('start', 0), /unknown sentry object type 0/);
    assert.equal(fake.requestsFor(Cmd.SENTRY_MODE_START).length, 0);
  });
});
