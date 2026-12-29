/**
 * How far the Dwarf mini's base turned, from the telescope's own log (http/device-log.ts).
 *
 * No command reports the mini's rotation (its axis has no reference, the IMU does not start: "Gyro
 * initialization failed"), but the firmware logs every move of motor 1, its own routines' too:
 *   printAllParameter] id:1, angle:158.390885, speed:14.4, pulse:70396, …, res:8.0, …, dir:1, infnt:0
 *   motor 1 stopped, num_steps:70396
 * (dir:1 = the direction the driver counts up; infnt:1 = until stopped: tracking, the joystick; a step is
 * 0.018° / res), and around its GoTos the motor controller's own count from power-on, kept for the
 * 270° anti-tangle limit:
 *   getElectronicLimitPosition] get electronic limit position motor:1 enabled:1 position:… angle:163.827563
 * Verified 2026-12-28 on fw 1.1.5.19: that count stayed within 0.6–1.7° of the plate-solved sky on
 * three nights, facing the ground included. Both are commanded steps, not a sensor: a step the motor
 * misses is counted all the same (6° once, that night), so a plate solve always outranks them.
 */
import { deviceTime } from '../http/device-log.js';

const STEP_DEG_AT_RES_1 = 0.018;
/** the clock runs from 2038-01-01 between a power-on and the first time sync */
const UNSYNCED_YEAR = '2038-';
/** the controller's count and the logged moves agree better than this; beyond it the count is right */
const COUNT_DISAGREES_DEG = 0.5;
/** an endless move faster than this is a slew under way, not tracking (sidereal is 0.0042°/s) */
const TRACKING_MAX_DEG_S = 0.05;
/** a finite move without a logged stop is over this long after it was due */
const STOP_OVERDUE_MS = 3000;
/** where a command's own line is looked for, around the time it was sent */
const COMMAND_EARLY_MS = 2000;
const COMMAND_LATE_MS = 15_000;
/** the astro module's commands (11000–11999) are always logged when the firmware takes them up */
const isAstro = (cmd: number): boolean => cmd >= 11_000 && cmd < 12_000;

export interface BaseMove {
  start: number;
  /** when it stopped; the end of the log while it still runs */
  end: number;
  /** + = the direction the driver counts up */
  deg: number;
  degPerS: number;
  running: boolean;
  /** runs until stopped (tracking, the joystick): no length of its own */
  endless: boolean;
  /** the length it was started with */
  lengthDeg: number;
}

export interface BaseLog {
  /** the first and last times it covers, on the telescope's clock (ms) */
  from: number;
  to: number;
  /** it starts at a power-on (what came before says nothing about where the base is) */
  sincePowerOn: boolean;
  moves: BaseMove[];
  /** the motor controller's own count from power-on */
  counts: Array<{ at: number; deg: number }>;
  /** commands the firmware took up */
  commands: Array<{ at: number; cmd: number }>;
  /** plate solves, by how they ended */
  solves: Array<{ at: number; ok: boolean }>;
}

const LINE_TIME = /^\[[A-Z]+\]\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+)\]/;
const MOVE = /printAllParameter\] id:1, angle:(-?[\d.]+), speed:(-?[\d.]+),.* res:([\d.]+),.* dir:(\d), infnt:(\d)/;
const STOP = /motor 1 stopped, num_steps:(\d+)/;
const COUNT = /getElectronicLimitPosition\] get electronic limit position motor:1 enabled:1 .*angle:(-?[\d.]+)/;
const COMMAND = /handleMessage\] handle .*message, cmd = (\d+)/;
/** the solver's own verdict; the "first plate solving failed." of the search that follows one is not another */
const SOLVE = /\]\[start\] plate solving (success|failed)/;

/** The time of the first dated line, or undefined; a power-on in the text counts as reaching any time before it. */
export function logReaches(text: string, at: number): boolean {
  if (text.includes(`][${UNSYNCED_YEAR}`)) return true;
  for (let i = 0; i < text.length; ) {
    const nl = text.indexOf('\n', i);
    const m = LINE_TIME.exec(text.slice(i, nl < 0 ? undefined : nl));
    if (m) return (deviceTime(m[1]) ?? Infinity) <= at;
    if (nl < 0) return false;
    i = nl + 1;
  }
  return false;
}

export function parseBaseLog(text: string): BaseLog {
  let log: BaseLog = { from: 0, to: 0, sincePowerOn: false, moves: [], counts: [], commands: [], solves: [] };
  let open: { move: BaseMove; stepDeg: number; sign: number } | null = null;
  const close = (at: number, steps?: number) => {
    if (!open) return;
    const { move, stepDeg, sign } = open;
    move.end = at;
    move.running = false;
    // cut by the next move without a count of its own: what it can have done by then
    if (steps === undefined) move.deg = sign * reach(move, at);
    else move.deg = sign * steps * stepDeg;
    open = null;
  };
  for (const line of text.split('\n')) {
    const t = LINE_TIME.exec(line);
    if (!t) continue;
    if (t[1].startsWith(UNSYNCED_YEAR)) {
      log = { from: 0, to: 0, sincePowerOn: true, moves: [], counts: [], commands: [], solves: [] };
      open = null;
      continue;
    }
    const at = deviceTime(t[1])!;
    log.from ||= at;
    log.to = at;
    let m: RegExpExecArray | null;
    if ((m = MOVE.exec(line))) {
      close(at);
      const [angle, speed, res, dir, infinite] = m.slice(1).map(Number);
      if (!(res > 0)) continue;
      const sign = dir === 1 ? 1 : -1;
      const move: BaseMove = { start: at, end: at, deg: sign * angle, degPerS: Math.abs(speed), running: true, endless: infinite === 1, lengthDeg: Math.abs(angle) };
      log.moves.push(move);
      open = { move, stepDeg: STEP_DEG_AT_RES_1 / res, sign };
    } else if ((m = STOP.exec(line))) close(at, Number(m[1]));
    else if ((m = COUNT.exec(line))) log.counts.push({ at, deg: Number(m[1]) });
    else if ((m = COMMAND.exec(line))) log.commands.push({ at, cmd: Number(m[1]) });
    else if ((m = SOLVE.exec(line))) log.solves.push({ at, ok: m[1] === 'success' });
  }
  if (open) {
    const { move, sign } = open;
    move.end = log.to;
    move.deg = sign * reach(move, log.to);
  }
  return log;
}

/** How far a move without a logged end can have come by `at`. */
function reach(m: BaseMove, at: number): number {
  const byTime = (m.degPerS * Math.max(0, at - m.start)) / 1000;
  return m.endless ? byTime : Math.min(m.lengthDeg, byTime);
}

/** The logged moves from `a` until before `b`, a move under way at either end by its share. */
function moved(log: BaseLog, a: number, b: number): number {
  let sum = 0;
  for (const m of log.moves) {
    const share = (at: number) => (at <= m.start ? 0 : at >= m.end ? Math.abs(m.deg) : Math.min(Math.abs(m.deg), (m.degPerS * Math.max(0, at - m.start)) / 1000));
    sum += Math.sign(m.deg) * (share(b) - share(a));
  }
  return sum;
}

/**
 * When a command sent at `at` (telescope clock) was taken up: its own line, or the time itself for
 * the modules that log none. Null when an astro command's line is missing: then the times do not fit.
 */
export function takenUpAt(log: BaseLog, at: number, cmd?: number): number | null {
  if (cmd === undefined) return at;
  const line = log.commands.find((c) => c.cmd === cmd && c.at >= at - COMMAND_EARLY_MS && c.at <= at + COMMAND_LATE_MS);
  return line?.at ?? (isAstro(cmd) ? null : at);
}

/** How the last plate solve after `since` ended; undefined when there was none. */
export const lastSolve = (log: BaseLog, since: number): boolean | undefined => log.solves.filter((s) => s.at >= since).at(-1)?.ok;

/**
 * How far the base turned since `since` (telescope clock), + as the driver counts. Null when the log
 * does not reach back that far or the telescope was powered on in between. Where the moves and the
 * motor controller's count disagree, the count decides.
 */
export function turnedSince(log: BaseLog, since: number): number | null {
  if (!log.from || log.from > since) return null;
  let sum = moved(log, since, Infinity);
  const counts = log.counts.filter((c) => c.at >= since);
  for (let i = 1; i < counts.length; i++) {
    const off = counts[i].deg - counts[i - 1].deg - moved(log, counts[i - 1].at, counts[i].at);
    if (Math.abs(off) > COUNT_DISAGREES_DEG) sum += off;
  }
  return sum;
}

/** The motor controller's own count now: its last reading and the moves since. Null without a reading. */
export function countNow(log: BaseLog): number | null {
  const last = log.counts.at(-1);
  return last ? last.deg + moved(log, last.at, Infinity) : null;
}

/** Whether the base still turns at the log's end (tracking aside). */
export function stillTurning(log: BaseLog): boolean {
  const m = log.moves.at(-1);
  if (!m?.running) return false;
  if (m.endless) return m.degPerS > TRACKING_MAX_DEG_S;
  return log.to < m.start + (m.lengthDeg / Math.max(m.degPerS, 1e-6)) * 1000 + STOP_OVERDUE_MS;
}
