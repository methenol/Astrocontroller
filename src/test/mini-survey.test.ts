/**
 * The obstruction survey on a simulated Dwarf mini: the real driver against the fake telescope, its
 * wide stills drawn from the real star catalogue behind a made-up skyline, seen from where the base
 * truly stands (which the driver never learns). MINI_SURVEY_REALTIME=1 also makes the moves take
 * their real time (pulse moves through the wire).
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { FakeDwarf } from './fake-dwarf.js';
import { FakeHttpApi } from './fake-http.js';
import { FakeMiniMount } from './fake-mini-mount.js';
import { config } from '../config.js';
import { catalog } from '../astro/catalog.js';
import { altAz } from '../astro/sky.js';
import { Dwarf } from '../drivers/dwarf/device.js';
import { Cmd } from '../drivers/dwarf/protocol.js';
import { PULSE_DEG } from '../drivers/dwarf/controller/rotation-odometer.js';
import { maskFor } from '../astro/horizon.js';
import { cameraGeom, dirToPixel, fromAltAz, pixelToDir, poseBasis, poseFor, toAltAz, type MountModel } from '../media/horizon/geometry.js';
import { ringPoses, stopSurvey, surveyObstructions } from '../media/horizon/survey.js';
import type { StreamHub } from '../media/streams.js';

const REALTIME = process.env.MINI_SURVEY_REALTIME === '1';
/** a site where it is about midnight now, whenever the test runs */
const now = new Date();
const midnightLon = ((-(now.getUTCHours() + now.getUTCMinutes() / 60) * 15 + 540) % 360) - 180;
const SITE = { lat: 28.8, lon: midnightLon, elev: 30 };
/** the wedge is not quite on the pole */
const TRUTH: MountModel = { pole: { az: 0.5, alt: 28.4 }, lambda0: 180, sense: -1, pitchOffset: 0.3 };
/** the base was powered on turned this far from the meridian */
const POWER_ON_DEG = 14;
const TRACK_DEG_PER_MS = 15.041 / 3600_000;

/** trees NE, a tall house SW to W (whole stills without a star), low elsewhere */
const skylineAt = (az: number) => (az >= 40 && az < 80 ? 24 : az >= 205 && az < 295 ? 58 : 7);

describe('Dwarf mini: the obstruction survey', () => {
  let fake: FakeDwarf;
  let api: FakeHttpApi;
  let dwarf: Dwarf;
  let mount: FakeMiniMount;
  let hub: StreamHub;
  let trackingFrom: number | null;
  let failSolves: number;
  let stills: number;
  let onStill: (n: number) => void;
  const photos = new Map<string, Buffer>();
  const realFetch = globalThis.fetch;
  const saved = { host: config.dwarf.host, port: config.dwarf.httpPort, sync: config.dwarf.autoSyncTimeLocation };

  const settleTracking = () => {
    if (trackingFrom === null) return;
    mount.rotationPulses -= ((Date.now() - trackingFrom) * TRACK_DEG_PER_MS) / PULSE_DEG;
    trackingFrom = Date.now();
  };
  const trueRotation = () => {
    settleTracking();
    return mount.rotationPulses * PULSE_DEG + POWER_ON_DEG;
  };

  async function still(): Promise<Buffer> {
    const W = 960;
    const H = 540;
    const cam = cameraGeom(W, H, 45.1);
    const basis = poseBasis(TRUTH, trueRotation(), mount.pitch);
    const px = new Float32Array(W * H);
    let seed = 1 + (stills * 7919) % 2147483646;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const blocked = (alt: number, az: number) => alt < skylineAt(az);
    for (let y = 0; y < H; y += 2) {
      for (let x = 0; x < W; x += 2) {
        const d = toAltAz(pixelToDir(cam, basis, x + 1, y + 1));
        const v = blocked(d.alt, d.az) ? 0.01 : 0.3;
        for (const i of [y * W + x, y * W + x + 1, (y + 1) * W + x, (y + 1) * W + x + 1]) px[i] = v * (0.9 + 0.2 * rnd());
      }
    }
    const when = new Date();
    for (const s of catalog()) {
      if ((s.type !== '*' && s.type !== '**') || s.mag === undefined || s.mag > 4.6) continue;
      const a = altAz(SITE, s.raHours, s.decDeg, when);
      if (blocked(a.altitude, a.azimuth)) continue;
      const p = dirToPixel(cam, basis, fromAltAz(a.azimuth, a.altitude));
      if (!p || p.x < 1 || p.y < 1 || p.x > W - 2 || p.y > H - 2) continue;
      const i = Math.floor(p.y) * W + Math.floor(p.x);
      px[i] = 1;
      for (const j of [i - 1, i + 1, i - W, i + W]) px[j] = 0.75;
    }
    const out = Buffer.alloc(W * H * 3);
    for (let i = 0; i < px.length; i++) out.fill(Math.min(255, Math.round(px[i] * 255)), i * 3, i * 3 + 3);
    return sharp(out, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  }

  beforeEach(async () => {
    trackingFrom = null;
    failSolves = 0;
    stills = 0;
    onStill = () => {};
    photos.clear();
    fs.rmSync(path.join(config.paths.data, 'mini-rotation.json'), { force: true });
    config.dwarf.host = '127.0.0.1';
    config.dwarf.autoSyncTimeLocation = false;
    api = await new FakeHttpApi().start();
    config.dwarf.httpPort = api.port;
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const jpg = photos.get(path.basename(new URL(String(url)).pathname));
      return jpg ? new Response(new Uint8Array(jpg)) : realFetch(url, init);
    }) as typeof fetch;
    fake = await new FakeDwarf().start();
    mount = new FakeMiniMount(fake);
    const stopTracking = (cmd: number) =>
      fake.on(cmd, async (_r, f) => {
        if (trackingFrom !== null) {
          settleTracking();
          trackingFrom = null;
          mount.rotationPulses = Math.round(mount.rotationPulses);
          await f.notify('trackingState', { state: 0 });
        }
        return {};
      });
    stopTracking(Cmd.ASTRO_STOP_GOTO);
    stopTracking(Cmd.ASTRO_STOP_ONE_CLICK_GOTO);
    fake.reply(Cmd.ASTRO_STOP_CALIBRATION, {});
    fake.on(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO, async (req, f) => {
      await f.notify('calibrationState', { state: 1, plateSolvingTimes: 0 });
      await f.notify('calibrationState', { state: 4, plateSolvingTimes: 1 });
      if (failSolves > 0) {
        failSolves--;
        await f.notify('calibrationState', { state: 1, plateSolvingTimes: 1 });
        return undefined;
      }
      await f.notify('calibrationResult', { azi: TRUTH.pole.az, alt: TRUTH.pole.alt });
      const a = altAz(SITE, Number(req.data.ra), Number(req.data.dec));
      const p = poseFor(TRUTH, fromAltAz(a.azimuth, a.altitude), { rotation: [-180, 180], pitch: [0, 220] })!;
      mount.rotationPulses = Math.round((p.rotationDeg - POWER_ON_DEG) / PULSE_DEG);
      mount.pitch = p.pitchDeg;
      trackingFrom = Date.now();
      await f.notify('trackingState', { state: 1, targetName: req.data.targetName });
      return undefined;
    });

    dwarf = new Dwarf({ host: '127.0.0.1', port: fake.port, linkTiming: { requestTimeoutMs: 1000 } });
    dwarf.state.device = { name: 'DWARF_mini_TEST01', serial: 'DM0001' };
    dwarf.state.shootingMode = { id: 2, name: 'DSO' };
    dwarf.state.fov = { tele: { h: 2.14, v: 1.2 }, wide: { h: 42.65, v: 24.45 } };
    dwarf.locationOverride = SITE;
    Object.assign(dwarf.astroTiming, { gotoMs: 5000, silentMs: 3000, gotoEndGraceMs: 100, recoveryReleaseMs: 0 });
    dwarf.link.start();
    await dwarf.link.waitConnected(2000);
    await dwarf.readMotorPositions();
    await dwarf.homeMotors();
    // the wide camera, without its album and settings pages
    Object.assign(dwarf, {
      cameraSettings: async () => ({ settings: { gain: { current: 240 }, exposure: { current: 'auto' } } }),
      setSetting: async () => 'ok',
      exposureSeconds: async () => null,
      takePhoto: async () => {
        onStill(++stills);
        const filePath = `/DWARF_mini/Normal_Photos/still-${stills}.jpg`;
        photos.set(path.basename(filePath), await still());
        return { fileName: path.basename(filePath), filePath, fileSize: 1, mediaType: 1, modificationTime: Date.now() / 1000 };
      },
    });
    if (!REALTIME) {
      // moves at once, with the driver's own count
      Object.assign(dwarf, {
        moveTo: async (to: { rotationDeg?: number; pitchDeg?: number }) => {
          if (trackingFrom !== null) await dwarf.stopGoto();
          await dwarf.readMotorPositions();
          const from = dwarf.state.motors.rotationDeg;
          if (to.rotationDeg !== undefined) {
            assert.ok(from !== undefined, 'the count is known when a move needs it');
            const deg = to.rotationDeg - from;
            const pulses = Math.round(deg / PULSE_DEG);
            if (!mount.slips(deg)) mount.rotationPulses += pulses;
            (dwarf as unknown as { motors: { rotation: { add(d: number): void } } }).motors.rotation.add(pulses * PULSE_DEG);
          }
          if (to.pitchDeg !== undefined) mount.pitch = to.pitchDeg;
          return 'moved';
        },
      });
    }
    hub = { dwarf, camera: () => ({ expectPause: () => {}, retryRtsp: () => {} }) } as unknown as StreamHub;
  });

  afterEach(async () => {
    dwarf.stop();
    await fake.stop();
    await api.stop();
    globalThis.fetch = realFetch;
    config.dwarf.host = saved.host;
    config.dwarf.httpPort = saved.port;
    config.dwarf.autoSyncTimeLocation = saved.sync;
  });

  /** the mask against the skyline drawn: the survey's 1° margin above it, two degrees either side of an edge left out */
  function assertMatches(profile: Array<number | null>) {
    const wrong: string[] = [];
    for (let k = 0; k < 360; k++) {
      if ([40, 80, 205, 295].some((e) => Math.abs(k + 0.5 - e) < 3)) continue;
      const want = skylineAt(k) + 1;
      if (profile[k] === null || Math.abs(profile[k]! - want) > 1.6) wrong.push(`${k}: ${profile[k]} (want ${want})`);
    }
    assert.deepEqual(wrong, []);
  }

  test('maps the skyline in true azimuth from one anchor, though the first plate solve fails and the wedge is off the pole', { timeout: 600_000 }, async () => {
    failSolves = 1;
    const r = await surveyObstructions({ dwarf, hub });
    assertMatches(r.mask.profile);
    assert.equal(fake.requestsFor(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO).length, 2, 'one anchor, its first try failed');
    assert.equal(fake.requestsFor(Cmd.ASTRO_START_CALIBRATION).length, 0, "never the firmware's own calibration search");
    assert.ok(r.mask.survey!.pointingResidualDeg! < 0.6, `residual ${r.mask.survey!.pointingResidualDeg}`);
    assert.ok(!r.notes.some((n) => /count/.test(n)), r.notes.join('; '));
    assert.equal(maskFor(SITE)?.id, r.mask.id);
    assert.equal(dwarf.state.horizonSurvey?.running, false);
  });

  test('a turn the base counts but does not make is found from the stars: the count is put right and the map is still true', { timeout: 600_000 }, async () => {
    let slipped = false;
    // while it looks at the house, where no still shows a star
    mount.slips = (deg) => {
      if (slipped || stills < 6 || Math.abs(deg) < 5) return false;
      const { az, alt } = toAltAz(poseBasis(TRUTH, trueRotation(), mount.pitch).b);
      return (slipped = az > 235 && az < 275 && alt < 20);
    };
    const r = await surveyObstructions({ dwarf, hub });
    assert.ok(slipped, 'the slip happened');
    assert.ok(r.notes.some((n) => /from its count .* the stars showed it/.test(n)), r.notes.join('; '));
    assertMatches(r.mask.profile);
    const p = await dwarf.readMotorPositions();
    const { az, alt } = toAltAz(poseBasis(TRUTH, trueRotation(), mount.pitch).b);
    assert.ok(Math.abs(alt - 65) < 1.5 && Math.abs(az - 45) < 3, `ends at the anchor: az ${az.toFixed(1)} alt ${alt.toFixed(1)}, count ${p.rotationDeg}`);
  });

  test('stop ends it with nothing saved over', async () => {
    onStill = (n) => {
      if (n === 4) void stopSurvey(dwarf);
    };
    const before = maskFor(SITE)?.id;
    await assert.rejects(surveyObstructions({ dwarf, hub }), /stopped by request/);
    assert.equal(maskFor(SITE)?.id, before);
    assert.match(dwarf.state.horizonSurvey?.error ?? '', /stopped by request/);
  });

  test('every direction of both rings is within half a turn and the pitch range', () => {
    for (const alt of [10, 32]) {
      const poses = ringPoses(TRUTH, 'eq', alt, undefined, true);
      assert.equal(poses.length, 15);
      for (const p of poses) assert.ok(Math.abs(p.rotationDeg) <= 180 && p.pitchDeg >= 0 && p.pitchDeg <= 200, JSON.stringify(p));
    }
  });
});
