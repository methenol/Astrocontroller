/**
 * The dew heater's Auto mode (on by default). It runs the heater as little as keeps dew off the
 * optics, because the heater is the biggest drain on a battery (and at Starfront, on the Ethernet
 * adapters, more than the charger gives back: 2026-12-03, 80% → 19% overnight with the heater on
 * from the roof opening). What it holds the heater to:
 *  - Under a closed observatory roof (Starfront's autonomous nights, WebTelescope.roof): off.
 *  - Parked: off. A parked scope is not in use.
 *  - Otherwise, an open roof included, the forecast (weather/dew.ts): a moderate dew risk this hour
 *    or next → on at DEW_POWER_MODERATE, a high one → DEW_POWER_HIGH (a heater with no power level,
 *    the Dwarf's, is simply on). The look-ahead is the heater's lead time. No risk → off, but only
 *    once the air is dry for the next two hours and the heater has run DEW_MIN_ON_MS: a spread
 *    hovering at the trigger does not flick it on and off. A forecast that cannot be read is a
 *    moderate risk.
 *  - The battery guard (dew-battery.ts) caps that power, from the battery percentage's trend
 *    (never the charging flag, which reads charging on a Starfront adapter that is losing): the
 *    night must end above 10%, and at 15% or under the heater is off.
 * A heater whose reported state is only a stored setting (SwitchView.unverified: the Seestar's) is
 * sent its hold again once after every connect: the Seestar turns the heater off while nothing is
 * connected to it, yet its setting still reads on. A heater with a power level is sent it again
 * every DEW_RESEND_MS while on, so a switch from elsewhere (the UI, the agent's tool: full power)
 * does not leave it at the wrong one.
 * While Auto holds the heater one way, the web UI's switch the other way is refused (turn Auto off
 * first). It runs in the server, like the Rain Guard, so a closed phone does not leave the lens to fog.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { logger, errMsg } from '../log.js';
import { writeFileAtomic } from '../util/fs.js';
import { estop } from '../safety/estop.js';
import { dewNeed, hourLevel, type DewNeed } from '../astro/weather/dew.js';
import type { Forecast } from '../astro/weather/service.js';
import { nightWindow, type Site } from '../astro/sky.js';
import { unitFormat, type Units } from '../util/units.js';
import { BatteryTrend, batteryBudget, DEW_POWER_FULL } from './dew-battery.js';
import type { WebTelescope } from './telescope.js';

const log = logger('dew-auto');

/** the switch id both drivers give the dew heater */
export const DEW_SWITCH = 'lens_defog';
export const DEW_POLL_MS = 5 * 60e3;
/** after a failed attempt to switch the heater, the next comes sooner */
const DEW_RETRY_MS = 60e3;
/** the heater power for a high dew need (fog, saturated air, a spread of 2 °C or less) */
export const DEW_POWER_HIGH = DEW_POWER_FULL;
/** …for a moderate one (within the trigger), and for a heater kept on while the air dries */
export const DEW_POWER_MODERATE = 50;
/** the powers the battery guard steps down through, highest first */
export const DEW_LEVELS = [DEW_POWER_HIGH, DEW_POWER_MODERATE, 30] as const;
/** a heater Auto turned on runs at least this long before the forecast may turn it off */
export const DEW_MIN_ON_MS = 60 * 60e3;
/** a heater with a power level is sent its power again this often while on */
export const DEW_RESEND_MS = 30 * 60e3;
/** outside the night (a daytime session) the battery is budgeted this many hours ahead */
const DAY_HORIZON_H = 2;
const HOUR_MS = 3600e3;

/** What Auto holds the heater to: on (at a power), off, or nothing (leave it as it is), and why. */
export interface DewHold {
  hold: boolean | null;
  /** the power it holds the heater to (0: off; null: no hold) */
  power: number | null;
  /** roof: a closed observatory roof; parked: the scope is parked; forecast: the dew need; battery: the dew need, capped by the battery guard */
  source: 'roof' | 'parked' | 'forecast' | 'battery';
  reason: string;
}

export interface DewAutoStatus {
  auto: boolean;
  /** the last assessment's hold (null: none, or before the first check) */
  hold: boolean | null;
  /** the power held to (0: off; null: none) */
  power: number | null;
  source: DewHold['source'] | null;
  reason: string | null;
  lastCheck: string | null;
  /** when Auto last turned the heater on */
  lastTurnedOn: string | null;
  /** when Auto last turned the heater off */
  lastTurnedOff: string | null;
  lastError: string | null;
  /** the battery as the guard sees it */
  battery: { pct: number | null; drainPctPerH: number | null; projectedPct: number | null };
  /** minutes the heater has run under Auto tonight */
  onTonightMin: number;
}

export interface DewAutoOptions {
  scope: Pick<WebTelescope, 'state' | 'capabilities' | 'switches' | 'label' | 'roof' | 'parked' | 'on' | 'off'>;
  site: () => Site | null;
  tz: () => string;
  forecast: (site: Site, tz: string) => Promise<Forecast>;
  /** where the Auto setting is kept */
  file?: string;
  units?: () => Units;
  /** told whenever Auto switches the heater (the agent's duty log) */
  event?: (text: string) => void;
  now?: () => number;
  /** when the night under way ends (ms), null outside one; default: astronomical dawn from the site */
  nightEnd?: (site: Site, now: number) => number | null;
}

/** the end of the night under way (astronomical dawn), null by day */
function defaultNightEnd(site: Site, now: number): number | null {
  const w = nightWindow(site, new Date(now));
  const start = w.sunset?.getTime() ?? w.darkStart?.getTime();
  const end = w.darkEnd?.getTime();
  return start !== undefined && end !== undefined && start <= now && now < end ? end : null;
}

const duration = (ms: number) => {
  const m = Math.round(ms / 60e3);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
};

export class DewAuto extends EventEmitter {
  private autoV = true;
  private assessed: DewHold | null = null;
  private lastCheck: number | null = null;
  private lastTurnedOn: number | null = null;
  private lastTurnedOff: number | null = null;
  private lastRoof: boolean | null = null;
  private lastParked: boolean | null = null;
  private stopRoof: (() => void) | null = null;
  private lastError: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<DewAutoStatus> | null = null;
  private wasConnected = false;
  /** a connect since the heater was last sent its hold: an unverified state is not trusted */
  private resend = true;
  /** the power Auto last sent (0: off), null: not known (a connect since, or never sent) */
  private sentPower: number | null = null;
  private sentAt = 0;
  /** since when the heater has been on as far as Auto knows (null: off) */
  private onSince: number | null = null;
  private onTonightMs = 0;
  private nightKey = '';
  private readonly trend = new BatteryTrend();
  private projected: number | null = null;
  private readonly now: () => number;
  private readonly onState = (s: { connected?: boolean } | undefined) => {
    const c = !!s?.connected;
    const parked = this.parkedNow();
    this.sample();
    // a telescope that has just connected may have come up with its heater off; parking turns it off, unparking may turn it on
    if (c && !this.wasConnected) {
      this.resend = true;
      this.sentPower = null;
    }
    if ((c && !this.wasConnected) || parked !== this.lastParked) void this.check();
    this.wasConnected = c;
  };
  // the roof reports every poll: act on a change only
  private readonly onRoof = () => {
    if ((this.opts.scope.roof?.open() ?? null) !== this.lastRoof) void this.check();
  };

  constructor(private readonly opts: DewAutoOptions) {
    super();
    this.now = opts.now ?? Date.now;
    this.load();
  }

  get auto(): boolean {
    return this.autoV;
  }

  /** what Auto holds the heater to now, if anything: the web UI may not switch it the other way */
  holds(): (DewHold & { hold: boolean }) | null {
    const a = this.assessed;
    return this.autoV && a && a.hold !== null ? (a as DewHold & { hold: boolean }) : null;
  }

  start(): void {
    this.wasConnected = !!this.opts.scope.state.connected;
    this.opts.scope.on('state', this.onState);
    this.stopRoof = this.opts.scope.roof?.onChange(this.onRoof) ?? null;
    void this.check();
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.opts.scope.off('state', this.onState);
    this.stopRoof?.();
    this.stopRoof = null;
  }

  status(): DewAutoStatus {
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    const a = this.assessed;
    const now = this.now();
    const d = this.trend.drain(now);
    const tonight = this.onTonightMs + (this.onSince !== null ? now - this.onSince : 0);
    return {
      auto: this.autoV,
      hold: a?.hold ?? null,
      power: a?.power ?? null,
      source: a?.source ?? null,
      reason: a?.reason ?? null,
      lastCheck: iso(this.lastCheck),
      lastTurnedOn: iso(this.lastTurnedOn),
      lastTurnedOff: iso(this.lastTurnedOff),
      lastError: this.lastError,
      battery: { pct: this.battery(), drainPctPerH: d ? Math.round(d.pctPerH * 10) / 10 : null, projectedPct: this.projected === null ? null : Math.round(this.projected) },
      onTonightMin: Math.round(tonight / 60e3),
    };
  }

  setAuto(on: boolean): Promise<DewAutoStatus> {
    if (on !== this.autoV) {
      this.autoV = on;
      log.info(`dew heater Auto ${on ? 'on' : 'off'}`);
      this.save();
    }
    return this.check();
  }

  /** Assess the roof, the forecast and the battery and, with Auto on, hold the heater to it. One at a time. */
  check(): Promise<DewAutoStatus> {
    this.inFlight ??= this.run().finally(() => (this.inFlight = null));
    return this.inFlight;
  }

  private battery(): number | null {
    const b = (this.opts.scope.state as { battery?: unknown }).battery;
    return typeof b === 'number' && Number.isFinite(b) && this.opts.scope.state.connected ? b : null;
  }

  /** the heater power now, as far as Auto knows (for the battery trend) */
  private heaterPower(): number {
    return this.onSince !== null ? (this.sentPower ?? DEW_POWER_FULL) : 0;
  }

  private sample(): void {
    const b = this.battery();
    if (b !== null) this.trend.add(this.now(), b, this.heaterPower());
  }

  private levels(): number[] {
    const sw = this.opts.scope.switches;
    return sw?.setLevel && sw.levels?.includes(DEW_SWITCH) ? [...DEW_LEVELS] : [DEW_POWER_FULL];
  }

  private async assess(): Promise<DewHold> {
    const roof = this.opts.scope.roof?.open() ?? null;
    const parked = this.parkedNow();
    this.lastRoof = roof;
    this.lastParked = parked;
    this.projected = null;
    if (roof === false) return { hold: false, power: 0, source: 'roof', reason: 'the Starfront roof is closed' };
    if (parked) return { hold: false, power: 0, source: 'parked', reason: 'the scope is parked (not in use)' };
    const now = this.now();
    const site = this.opts.site();
    const end = site ? (this.opts.nightEnd ?? defaultNightEnd)(site, now) : null;
    const hoursLeft = end !== null ? Math.max(0.5, (end - now) / HOUR_MS) : DAY_HORIZON_H;
    const f = await this.forecastNeed(site, now, end, hoursLeft);
    const roofWord = roof ? 'the Starfront roof is open; ' : '';
    let want = f.need.level === 'high' ? DEW_POWER_HIGH : f.need.level === 'moderate' ? DEW_POWER_MODERATE : 0;
    let reason = f.need.reason;
    // no risk, but a heater that is on stays on until the air is dry for the next two hours and it has run its minimum
    if (!want && this.onSince !== null) {
      if (!f.need.clear) want = DEW_POWER_MODERATE;
      else if (now - this.onSince < DEW_MIN_ON_MS) {
        want = DEW_POWER_MODERATE;
        reason = `${reason}; on for its first ${duration(DEW_MIN_ON_MS)} (${duration(now - this.onSince)} so far)`;
      }
    }
    if (!want) return { hold: false, power: 0, source: 'forecast', reason: roofWord + reason };
    const levels = this.levels();
    const b = batteryBudget({ battery: this.battery(), drain: this.trend.drain(now), levels, want: Math.min(want, levels[0]!), hoursLeft, heaterHours: f.heaterHours });
    this.projected = b.projected;
    if (b.reason) return { hold: b.power > 0, power: b.power, source: 'battery', reason: `${roofWord}${reason}; ${b.reason}` };
    return { hold: true, power: b.power, source: 'forecast', reason: roofWord + reason };
  }

  private parkedNow(): boolean | null {
    return this.opts.scope.parked?.() ?? null;
  }

  /** the dew need now, and how many of the night's remaining hours the forecast gives a risk (the heater's hours, at least one) */
  private async forecastNeed(site: Site | null, now: number, end: number | null, hoursLeft: number): Promise<{ need: DewNeed; heaterHours: number }> {
    if (!site) return { need: { level: 'moderate', clear: false, unknown: true, reason: 'the observer location is unknown, so the forecast cannot be read: on at low power to be safe' }, heaterHours: hoursLeft };
    try {
      const f = await this.opts.forecast(site, this.opts.tz());
      const need = dewNeed(f.hours, f.current, now, unitFormat(this.opts.units?.() ?? 'metric'));
      if (need.unknown) return { need, heaterHours: hoursLeft };
      const until = end ?? now + hoursLeft * HOUR_MS;
      const risky = f.hours.filter((h) => {
        const t = Date.parse(h.time);
        return t > now && t <= until && hourLevel(h) !== 'none';
      }).length;
      return { need, heaterHours: Math.min(hoursLeft, Math.max(1, risky)) };
    } catch (err) {
      return { need: { level: 'moderate', clear: false, unknown: true, reason: `the forecast is unavailable (${errMsg(err)}): on at low power to be safe` }, heaterHours: hoursLeft };
    }
  }

  private async run(): Promise<DewAutoStatus> {
    let retry = false;
    try {
      this.rollNight();
      this.sample();
      this.assessed = await this.assess();
      this.lastCheck = this.now();
      this.lastError = null;
      const { hold, power, reason } = this.assessed;
      if (this.autoV && hold !== null) retry = !(await this.ensure(hold ? (power ?? DEW_POWER_FULL) : 0, reason));
    } catch (err) {
      this.lastError = errMsg(err);
      log.warn(`dew heater Auto check failed: ${this.lastError}`);
      retry = true;
    }
    this.schedule(retry ? DEW_RETRY_MS : DEW_POLL_MS);
    return this.changed();
  }

  /** the night's heater total starts again at local noon */
  private rollNight(): void {
    const now = this.now();
    let key: string;
    try {
      key = new Intl.DateTimeFormat('en-CA', { timeZone: this.opts.tz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now - 12 * HOUR_MS));
    } catch {
      key = new Date(now - 12 * HOUR_MS).toISOString().slice(0, 10);
    }
    if (key === this.nightKey) return;
    this.nightKey = key;
    this.onTonightMs = 0;
    if (this.onSince !== null) this.onSince = Math.max(this.onSince, now);
  }

  private markOn(at: number): void {
    if (this.onSince === null) this.onSince = at;
  }

  /** the heater went off: what it ran, for the event */
  private markOff(at: number): string {
    if (this.onSince === null) return '';
    const ran = at - this.onSince;
    this.onTonightMs += ran;
    this.onSince = null;
    return ` after ${duration(ran)} on; ${duration(this.onTonightMs)} tonight`;
  }

  /** Switch the heater to `power` (0: off) unless it already is; false when it could not be (and should be tried again soon). */
  private async ensure(power: number, reason: string): Promise<boolean> {
    const { scope } = this.opts;
    const sw = scope.capabilities.switches ? scope.switches : undefined;
    // nothing to do now; the next check (or the reconnect) tries again
    if (!sw || !scope.state.connected || scope.state.released || estop.engaged) return true;
    const heater = (await sw.list()).find((s) => s.id === DEW_SWITCH);
    if (!heater) return true;
    const on = power > 0;
    const leveled = on && !!sw.setLevel && !!sw.levels?.includes(DEW_SWITCH);
    const word = on ? (leveled ? `on at ${power}%` : 'on') : 'off';
    const now = this.now();
    // an unknown state counts as the wrong one. A state that is only a stored setting (the Seestar's)
    // is sent again after a connect: the heater went off while nothing was connected, the setting did not
    if (heater.on === on) {
      if (on) this.markOn(now);
      else if (this.onSince !== null) this.markOff(now);
      const powerOff = leveled && (this.sentPower !== power || now - this.sentAt >= DEW_RESEND_MS);
      const stale = heater.unverified && this.resend;
      if (!powerOff && !stale) return true;
      const changed = leveled && this.sentPower !== null && this.sentPower !== power;
      try {
        await this.send(power, leveled);
        if (changed) {
          log.info(`dew heater Auto: heater power ${power}% (${reason})`);
          this.opts.event?.(`dew heater Auto set the ${scope.label}'s dew heater to ${power}% (${reason})`);
        } else log.info(`dew heater Auto: re-sent ${word}${stale ? ' after the connect' : ''} (${reason})`);
        return true;
      } catch (err) {
        this.lastError = `could not turn the dew heater ${word}: ${errMsg(err)}`;
        log.warn(`dew heater Auto: ${this.lastError}`);
        return false;
      }
    }
    try {
      const r = await this.send(power, leveled);
      let ran = '';
      if (on) {
        this.lastTurnedOn = now;
        this.markOn(now);
      } else {
        this.lastTurnedOff = now;
        ran = this.markOff(now);
      }
      log.info(`dew heater Auto: turned the heater ${word} (${reason})${ran}: ${r}`);
      this.opts.event?.(`dew heater Auto turned the ${scope.label}'s dew heater ${word} (${reason})${ran}`);
      return true;
    } catch (err) {
      this.lastError = `could not turn the dew heater ${word}: ${errMsg(err)}`;
      log.warn(`dew heater Auto: ${this.lastError}`);
      return false;
    }
  }

  private async send(power: number, leveled: boolean): Promise<string> {
    const sw = this.opts.scope.switches!;
    const r = leveled ? await sw.setLevel!(DEW_SWITCH, power) : await sw.set(DEW_SWITCH, power > 0);
    this.resend = false;
    this.sentPower = power;
    this.sentAt = this.now();
    return r.result;
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.check(), ms);
    this.timer.unref();
  }

  private changed(): DewAutoStatus {
    const s = this.status();
    this.emit('state', s);
    return s;
  }

  private load(): void {
    if (!this.opts.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.file, 'utf8')) as { auto?: unknown };
      // anything but an explicit false keeps the default: on
      this.autoV = raw.auto !== false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`ignoring unreadable ${this.opts.file}: ${errMsg(err)}`);
    }
  }

  private save(): void {
    if (!this.opts.file) return;
    try {
      writeFileAtomic(this.opts.file, `${JSON.stringify({ auto: this.autoV }, null, 2)}\n`);
    } catch (err) {
      log.warn(`could not save the dew heater Auto setting: ${errMsg(err)}`);
    }
  }
}
