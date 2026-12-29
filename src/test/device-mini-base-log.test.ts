import { test, describe, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeDwarf } from './fake-dwarf.js';
import { FakeHttpApi } from './fake-http.js';
import { FakeDeviceLog } from './fake-device-log.js';
import { config } from '../config.js';
import * as sky from '../astro/sky.js';
import { Dwarf } from '../drivers/dwarf/device.js';
import { Cmd } from '../drivers/dwarf/protocol.js';
import { deviceTime } from '../drivers/dwarf/http/device-log.js';
import { readDeviceLogTail } from '../drivers/dwarf/http.js';
import { countNow, lastSolve, logReaches, parseBaseLog, stillTurning, takenUpAt, turnedSince } from '../drivers/dwarf/controller/base-log.js';
import { PULSE_DEG, altitudeOfPose, pitchForDec, rotationForPointing } from '../drivers/dwarf/controller/rotation-odometer.js';

before(() => {
  config.dwarf.host = '127.0.0.1';
  config.dwarf.autoSyncTimeLocation = false;
});

/** From the mini's own log, 2026-12-28: a plain GoTo turned it to the ground, its solve failed, the next one-click GoTo found the sky. */
const REAL = `[INFO][2026-12-28 21:25:13.000][:1001][handleMessage] handle astro message, cmd = 11002
[INFO][2026-12-28 21:25:13.219][:1624][getElectronicLimitPosition] get electronic limit position motor:1 enabled:1 position:77320 angle:5.436563
[INFO][2026-12-28 21:25:13.269][:2362][printAllParameter] id:1, angle:158.390885, speed:14.400000, pulse:70396, freq:6399, res:8.000000, ramp:0, dir:1, infnt:0, hires:0, time:11.001094
[INFO][2026-12-28 21:25:24.355][:241][parseUartReceiveData] motor 1 stopped, num_steps:70396
[INFO][2026-12-28 21:25:24.499][:1624][getElectronicLimitPosition] get electronic limit position motor:1 enabled:1 position:2329992 angle:163.827563
[INFO][2026-12-28 21:25:24.550][:2362][printAllParameter] id:1, angle:5.025709, speed:1.000000, pulse:8935, freq:1777, res:32.000000, ramp:0, dir:0, infnt:0, hires:0, time:5.028137
[INFO][2026-12-28 21:25:29.661][:241][parseUartReceiveData] motor 1 stopped, num_steps:8935
[INFO][2026-12-28 21:25:34.759][:329][start] plate solving failed
[INFO][2026-12-28 21:25:35.109][:1624][getElectronicLimitPosition] get electronic limit position motor:1 enabled:1 position:2258512 angle:158.801625
[INFO][2026-12-28 21:25:35.169][:2362][printAllParameter] id:1, angle:0.069787, speed:0.011631, pulse:124, freq:2067, res:32.000000, ramp:0, dir:0, infnt:0, hires:1, time:5.999032
[INFO][2026-12-28 21:25:41.199][:241][parseUartReceiveData] motor 1 stopped, num_steps:124
[INFO][2026-12-28 21:25:41.249][:2362][printAllParameter] id:1, angle:0.000000, speed:0.004203, pulse:0, freq:5977, res:256.000000, ramp:0, dir:0, infnt:1, hires:1, time:0.000000
[INFO][2026-12-28 21:25:43.263][:1001][handleMessage] handle astro message, cmd = 11004
[INFO][2026-12-28 21:25:43.505][:241][parseUartReceiveData] motor 1 stopped, num_steps:133
`;
const REAL_LATER = `[INFO][2026-12-28 21:26:46.402][:1001][handleMessage] handle astro message, cmd = 11002
[INFO][2026-12-28 21:26:46.609][:1624][getElectronicLimitPosition] get electronic limit position motor:1 enabled:1 position:2840491 angle:199.722023
[INFO][2026-12-28 21:26:46.659][:2362][printAllParameter] id:1, angle:208.451303, speed:14.400000, pulse:92645, freq:6399, res:8.000000, ramp:0, dir:0, infnt:0, hires:0, time:14.478043
[INFO][2026-12-28 21:27:01.223][:241][parseUartReceiveData] motor 1 stopped, num_steps:92645
[INFO][2026-12-28 21:27:01.369][:1624][getElectronicLimitPosition] get electronic limit position motor:1 enabled:1 position:-124149 angle:-8.729227
[INFO][2026-12-28 21:27:11.603][:333][start] plate solving success
`;
const at = (s: string) => deviceTime(`2026-12-28 ${s}`)!;
const near = (a: number | null | undefined, b: number, tol = 0.02) => assert.ok(typeof a === 'number' && Math.abs(a - b) <= tol, `${a} is not ${b}`);

describe("the mini's base moves, from its own log", () => {
  test('the moves since a command add up to what the motor controller counted; tracking is part of them', () => {
    const l = parseBaseLog(REAL);
    const from = takenUpAt(l, at('21:25:12.900'), Cmd.ASTRO_START_GOTO_DSO);
    assert.equal(from, at('21:25:13.000'), "the command's own line is where the count goes on from");
    near(turnedSince(l, from!), 158.391 - 5.026 - 0.07 - 0.009);
    near(countNow(l), 158.8016 - 0.07 - 0.009);
    assert.equal(lastSolve(l, from!), false);
    assert.equal(stillTurning(l), false);
  });

  test("where moves are missing from the text, the controller's own count decides", () => {
    const l = parseBaseLog(REAL + REAL_LATER);
    near(turnedSince(l, at('21:25:13.000')), -8.729 - 5.437);
    assert.equal(lastSolve(l, at('21:26:46.000')), true);
    assert.equal(lastSolve(l, at('21:27:20.000')), undefined);
  });

  test('a move under way is not the end of the turn; one long overdue is over', () => {
    const cut = REAL.slice(0, REAL.indexOf('[INFO][2026-12-28 21:25:24.355]'));
    assert.equal(stillTurning(parseBaseLog(cut)), true);
    assert.equal(stillTurning(parseBaseLog(`${cut}[INFO][2026-12-28 21:25:40.000][:1][x] y\n`)), false);
    const slew = '[INFO][2026-12-28 21:25:13.269][:2362][printAllParameter] id:1, angle:0.000000, speed:9.000000, pulse:0, freq:6399, res:8.000000, ramp:0, dir:1, infnt:1, hires:0, time:0.0\n';
    assert.equal(stillTurning(parseBaseLog(slew)), true, 'a joystick slew');
  });

  test('a log that does not reach back, a power-on since, or a missing command line gives no turn', () => {
    const l = parseBaseLog(REAL);
    assert.equal(turnedSince(l, at('21:20:00.000')), null);
    assert.equal(takenUpAt(l, at('21:25:13.000'), Cmd.ASTRO_START_CALIBRATION), null, 'an astro command is always logged');
    assert.equal(takenUpAt(l, at('21:25:13.000'), Cmd.STEP_MOTOR_SERVICE_JOYSTICK), at('21:25:13.000'), 'a motor command is not');
    const boot = '[INFO][2038-01-01 00:00:03.000][:1][main] boot\n';
    const after = parseBaseLog(REAL + boot + REAL_LATER);
    assert.equal(after.sincePowerOn, true);
    assert.equal(turnedSince(after, at('21:25:13.000')), null);
    near(countNow(after), -8.729);
    assert.equal(logReaches(REAL, at('21:25:12.000')), false);
    assert.equal(logReaches(REAL, at('21:25:13.000')), true);
    assert.equal(logReaches(boot + REAL, at('21:00:00.000')), true);
  });

  test('altitude from the pose: the pole at the latitude, the meridian equator at 90 − latitude, half a turn away the ground', () => {
    const site = { lat: 28.8, lon: -81.7, elev: 0 };
    near(altitudeOfPose(site, 40, 180), 28.8);
    near(altitudeOfPose(site, 0, 90), 61.2);
    near(altitudeOfPose(site, 0, 90 + 28.8), 90);
    near(altitudeOfPose(site, 180, 90), -61.2);
    // the far side of the pole agrees with the sky
    const when = new Date('2026-12-29T02:00:00Z');
    const alt = sky.altAz(site, 2, 70, when).altitude;
    near(altitudeOfPose(site, rotationForPointing(site, 2, 70, false, when), pitchForDec(70)), alt, 0.5);
    near(altitudeOfPose(site, rotationForPointing(site, 2, 70, true, when), 200), alt, 0.5);
  });
});

/** The mini's mount with its log: pulse moves and firmware routines both turn the base and are logged. */
class LoggedMount {
  rotation = 0;
  pitch = 2.5;
  homed = false;
  constructor(
    fake: FakeDwarf,
    readonly log: FakeDeviceLog,
  ) {
    fake.on(Cmd.STEP_MOTOR_GET_POSITION, (r) => (Number(r.data.id) === 2 && this.homed ? { id: 2, code: 0, position: this.pitch } : { id: r.data.id, code: -14520 }));
    fake.on(Cmd.STEP_MOTOR_RESET, (r) => ((this.homed = true), { id: r.data.id, code: 0 }));
    fake.on(Cmd.STEP_MOTOR_RUN_TO, (r) => ((this.pitch = Number(r.data.endPosition)), { id: r.data.id, code: 0 }));
    fake.on(Cmd.STEP_MOTOR_RUN_IN_PULSE, (r) => {
      this.turn((r.data.direction ? 1 : -1) * Number(r.data.pulse) * PULSE_DEG);
      return { id: r.data.id };
    });
  }
  turn(deg: number): void {
    this.rotation += deg;
    this.log.turn(deg);
  }
}

describe('Dwarf mini: the rotation taken up again from its log', () => {
  const site = { lat: 28.7977, lon: -81.701, elev: 30 };
  const night = new Date('2026-12-29T02:00:00Z');
  const lst = (((sky.hourAngle(site, 0, 0, night) % 24) + 24) % 24);
  /** two hours east of the meridian: rotation ≈ 30° */
  const target = { ra: (lst + 2) % 24, dec: 20 };
  const targetRotation = rotationForPointing(site, target.ra, target.dec, false, night);
  let fake: FakeDwarf;
  let api: FakeHttpApi;
  let log: FakeDeviceLog;
  let mount: LoggedMount;
  let dwarf: Dwarf;
  let solves = true;

  const connect = async () => {
    dwarf = new Dwarf({ host: '127.0.0.1', port: fake.port, linkTiming: { requestTimeoutMs: 1000 } });
    dwarf.state.device = { name: 'DWARF_mini_TEST01', serial: 'DM0001' };
    dwarf.state.shootingMode = { id: 2, name: 'DSO' };
    dwarf.locationOverride = site;
    Object.assign(dwarf.astroTiming, { calibrationMs: 3000, gotoMs: 3000, silentMs: 2000, gotoEndGraceMs: 50, recoveryReleaseMs: 0, now: () => night });
    dwarf.link.start();
    await dwarf.link.waitConnected(2000);
  };

  beforeEach(async () => {
    fs.rmSync(path.join(config.paths.data, 'mini-rotation.json'), { force: true });
    api = await new FakeHttpApi().start();
    config.dwarf.httpPort = api.port;
    fake = await new FakeDwarf().start();
    log = new FakeDeviceLog(api);
    mount = new LoggedMount(fake, log);
    solves = true;
    fake.on(Cmd.ASTRO_STOP_GOTO, async (_r, f) => {
      log.command(Cmd.ASTRO_STOP_GOTO);
      await f.notify('trackingState', { state: 0 });
      return {};
    });
    // a plain GoTo that lands off its target, as on 2026-12-28; tracking is reported whether or not it solved
    fake.on(Cmd.ASTRO_START_GOTO_DSO, (r, f) => {
      log.command(Cmd.ASTRO_START_GOTO_DSO);
      log.count();
      setTimeout(async () => {
        await f.notify('gotoState', { state: 1 });
        mount.turn(40);
        mount.pitch = 100;
        log.solve(solves);
        await f.notify('trackingState', { state: 1, targetName: r.data.targetName });
      }, 20);
      return undefined;
    });
    // a one-click GoTo solves only with the sky in view
    fake.on(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO, (r, f) => {
      log.command(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO);
      const sees = solves && altitudeOfPose(site, mount.rotation, mount.pitch) > 0;
      setTimeout(async () => {
        await f.notify('calibrationState', { state: 1, plateSolvingTimes: 3 });
        await f.notify('calibrationState', { state: 4, plateSolvingTimes: 1 });
        log.solve(sees);
        if (sees) return f.notify('trackingState', { state: 1, targetName: r.data.targetName });
        mount.turn(20);
        await f.notify('calibrationState', { state: 1, plateSolvingTimes: 1 });
      }, 20);
      return undefined;
    });
    await connect();
    await dwarf.readMotorPositions();
    await dwarf.homeMotors();
    await dwarf.moveTo({ rotationDeg: 10, pitchDeg: 120 }, 20);
  });

  afterEach(async () => {
    dwarf.stop();
    await fake.stop();
    await api.stop();
  });

  const lose = async (turned: number) => {
    fake.on(Cmd.ASTRO_START_EQ_SOLVING, () => {
      log.command(Cmd.ASTRO_START_EQ_SOLVING);
      mount.turn(turned);
      return { code: -11516 };
    });
    await dwarf.raw(Cmd.ASTRO_START_EQ_SOLVING, { lon: 0, lat: 0 }).catch(() => null);
    assert.equal((await dwarf.readMotorPositions()).rotationDeg, undefined, 'the count is lost');
  };

  test('lost, the angle is read back, and a move goes where it was told to', async () => {
    await lose(47);
    near((await dwarf.readMotorPositionsFull()).rotationDeg, 57);
    assert.equal(dwarf.state.motors.rotationCounted, false, 'only reading it changes nothing');
    await dwarf.moveTo({ rotationDeg: -5 }, 20);
    near(mount.rotation, -5);
    assert.equal(dwarf.state.motors.rotationCounted, true);
  });

  test('homing turns the base back to its power-on position through a lost count, over a restart of the program too', async () => {
    await lose(-60);
    dwarf.stop();
    await connect();
    const msg = await dwarf.homeMotors();
    near(mount.rotation, 0);
    assert.match(msg, /rotation back at its power-on position/);
  });

  test('the log rolled over since: the older file is read as well', async () => {
    await lose(100);
    log.older = log.lines.join('');
    log.lines = [];
    log.write('[:1][x] a new file');
    near((await dwarf.readMotorPositionsFull()).rotationDeg, 110);
  });

  test("without a start to count from, the motor controller's own count is used", async () => {
    await lose(25);
    dwarf.stop();
    fs.rmSync(path.join(config.paths.data, 'mini-rotation.json'), { force: true });
    log.count();
    await connect();
    await dwarf.moveTo({ rotationDeg: 0 }, 20);
    near(mount.rotation, 0);
  });

  test('a connection the telescope drops is asked again; one that keeps failing says why', async () => {
    await lose(30);
    api.drop = 2;
    near((await dwarf.readMotorPositionsFull()).rotationDeg, 40);
    api.drop = 3;
    await assert.rejects(readDeviceLogTail(() => true), /\/logInfo: fetch failed \(.+\), 3 times/);
  });

  test('only the end of the log is asked for', async () => {
    log.older = `${'x'.repeat(200)}\n`.repeat(5000);
    await lose(30);
    await dwarf.readMotorPositionsFull();
    assert.ok(api.requestsFor('/downloadLog').every((r) => /^bytes=\d+-\d+$/.test(r.range ?? '')));
    const bytes = api.requestsFor('/downloadLog').map((r) => r.range!.slice(6).split('-').map(Number)).reduce((s, [a, b]) => s + b - a + 1, 0);
    assert.ok(bytes < 100_000, `${bytes} bytes`);
    const capped = await readDeviceLogTail(() => false, 600_000);
    assert.ok(capped.text.length < 1_100_000);
  });

  test('a one-click GoTo with the count lost and the ground in view turns to the target first, then solves', async () => {
    await lose(45);
    mount.pitch = 10;
    assert.ok(altitudeOfPose(site, mount.rotation, mount.pitch) < 0, 'facing the ground');
    const msg = await dwarf.withPointingRecovery('GoTo', () => dwarf.gotoRaDec(target.ra, target.dec, 'X', true));
    near(mount.rotation, targetRotation, 0.05);
    assert.equal(mount.pitch, 110);
    assert.match(msg, /now tracking X\. Before it, the scope was turned to X for the first plate solve \(it was at altitude -\d+°; its rotation was read back/);
  });

  test('a one-click GoTo that starts under the sky with an exact count is not turned first', async () => {
    const msg = await dwarf.gotoRaDec(target.ra, target.dec, 'X', true);
    near(mount.rotation, 10);
    assert.doesNotMatch(msg, /Before it/);
  });

  for (const how of ['stopGoto', 'stopMotion'] as const) test(`a stop during that first turn ends the GoTo before it is sent (${how})`, async () => {
    await lose(150);
    const p = dwarf.withPointingRecovery('GoTo', () => dwarf.gotoRaDec(target.ra, target.dec, 'X', true)).catch((e: Error) => e);
    const from = mount.rotation;
    while (mount.rotation === from) await new Promise((r) => setTimeout(r, 10));
    await dwarf[how]();
    const r = await p;
    assert.ok(r instanceof Error && /stopped by request/.test(r.message), String(r));
    assert.equal(fake.requestsFor(Cmd.ASTRO_START_ONE_CLICK_GOTO_DSO).length, 0);
  });

  test('a failed one-click GoTo that turned the base with pitch unchanged is turned back', async () => {
    solves = false;
    await assert.rejects(
      dwarf.withPointingRecovery('GoTo', () => dwarf.gotoRaDec(target.ra, target.dec, 'X', true)),
      (e: Error) => /returned it to the previous pointing \(rotation 10\.?\d*°, pitch 120°\)/.test(e.message) && !/not known/.test(e.message),
    );
    near(mount.rotation, 10);
  });

  test('a plain GoTo reported as tracking although its plate solve failed is stopped, returned, and an error', async () => {
    solves = false;
    await assert.rejects(dwarf.withPointingRecovery('GoTo', () => dwarf.gotoRaDec(target.ra, target.dec, 'X', false)), /GoTo X did not find its target: .* its own log says the plate solve there failed .* returned it to the previous pointing/);
    assert.ok(fake.requestsFor(Cmd.ASTRO_STOP_GOTO).length >= 1);
    near(mount.rotation, 10);
    assert.equal(mount.pitch, 120);
    assert.equal(dwarf.state.motors.rotationCounted, true);
  });

  test('a plain GoTo that solved, or whose log cannot be read, stands as reported', async () => {
    assert.match(await dwarf.gotoRaDec(target.ra, target.dec, 'X', false), /now tracking X$/);
    solves = false;
    api.route('GET /logInfo', () => ({ status: 500 }));
    assert.match(await dwarf.gotoRaDec(target.ra, target.dec, 'X', false), /now tracking X$/);
  });
});
