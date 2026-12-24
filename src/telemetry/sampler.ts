/**
 * The telescope, its link and the sky over time, for the Measurements dashboard: one row a minute
 * whether or not a page is open, kept as one file per UTC day (<data>/telemetry/<day>.jsonl).
 *
 * It only reads what the server already holds (the driver's state, the cached forecast): it never
 * sends the telescope anything. While the scope is away its last values are not repeated, so the
 * charts show a gap and not a flat line.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { errMsg, logger } from '../log.js';
import * as sky from '../astro/sky.js';
import type { Forecast } from '../astro/weather.js';

const log = logger('telemetry');

export const SAMPLE_MS = 60_000;
const DAY_MS = 86_400_000;
const FIRST_MS = 10_000;
/** the longest range the dashboard shows; older files are kept KEEP_DAYS and then removed */
export const MAX_HOURS = 7 * 24;
const KEEP_DAYS = 30;
/** points a chart gets at most */
const MAX_POINTS = 360;
const HOUR_MS = 3_600_000;
const NAME = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** Rows are small on purpose: a value that is not known is left out. */
export interface TelemetryRow {
  t: number;
  battery?: number;
  charging?: number;
  bodyC?: number;
  sensorC?: number;
  storageFreeGB?: number;
  focus?: number;
  rttMs?: number;
  jitterMs?: number;
  lossPct?: number;
  /** the running stack's frames */
  kept?: number;
  rejected?: number;
  altDeg?: number;
  moonAltDeg?: number;
  sunAltDeg?: number;
  /** the forecast for the hour */
  airC?: number;
  dewSpreadC?: number;
  humidity?: number;
  cloudPct?: number;
  windKmh?: number;
  gustKmh?: number;
  seeingIdx?: number;
  transparencyIdx?: number;
  skyScore?: number;
}
type Values = Omit<TelemetryRow, 't'>;

interface Stack { state?: string; currentCount?: number; stackedCount?: number }
/** What is read of the telescope's web state (web/telescope.ts), whichever driver publishes it. */
interface ScopeState {
  connected: boolean;
  released?: boolean;
  battery?: number;
  charging?: boolean;
  temperatureC?: number;
  cmosTempC?: { tele?: number };
  storage?: { availableGB?: number };
  focusPosition?: number;
  link?: { quality?: { rttMs: number | null; jitterMs: number | null; lossPct: number; samples: number } | null };
  stacking?: { tele?: Stack; wide?: Stack };
  tracking?: { state?: string };
  pointing?: { raHours?: number; decDeg?: number; body?: string };
}

export function scopeValues(st: ScopeState, site: sky.Site | null, at: Date): Record<string, number | null | undefined> {
  if (!st.connected || st.released) return {};
  const q = st.link?.quality;
  const running = [st.stacking?.tele, st.stacking?.wide].find((s) => s?.state === 'running');
  const p = st.pointing;
  // the last GoTo's position stands for where it points only while it follows the sky
  const follows = !!running || st.tracking?.state === 'running';
  const altDeg = !site || !p || !follows ? undefined
    : p.raHours !== undefined && p.decDeg !== undefined ? sky.altAz(site, p.raHours, p.decDeg, at).altitude
    : p.body ? sky.bodyAlt(site, p.body as sky.BodyName, at)
    : undefined;
  return {
    battery: st.battery,
    charging: st.charging === undefined ? undefined : st.charging ? 1 : 0,
    bodyC: st.temperatureC,
    sensorC: st.cmosTempC?.tele,
    storageFreeGB: st.storage?.availableGB,
    focus: st.focusPosition,
    ...(q?.samples ? { rttMs: q.rttMs, jitterMs: q.jitterMs, lossPct: q.lossPct } : {}),
    ...(running ? { kept: running.stackedCount ?? 0, rejected: Math.max(0, (running.currentCount ?? 0) - (running.stackedCount ?? 0)) } : {}),
    altDeg,
  };
}

export function skyValues(f: Forecast | null, at: number): Record<string, number | null | undefined> {
  const h = f?.hours.find((x) => Math.floor(Date.parse(x.time) / HOUR_MS) === Math.floor(at / HOUR_MS));
  if (!h) return {};
  return { airC: h.temperatureC, dewSpreadC: h.dewSpreadC, humidity: h.humidity, cloudPct: h.cloudTotal, windKmh: h.windKmh, gustKmh: h.gustKmh, seeingIdx: h.seeingIdx, transparencyIdx: h.transparencyIdx, skyScore: h.score };
}

const round = (v: number) => Math.round(v * 100) / 100;

/** At most MAX_POINTS rows: means over equal steps. A step nothing was recorded in stays out, so gaps stay gaps. */
export function thin(rows: TelemetryRow[], from: number, to: number): { stepMs: number; rows: TelemetryRow[] } {
  const stepMs = Math.max(SAMPLE_MS, Math.ceil((to - from) / MAX_POINTS / SAMPLE_MS) * SAMPLE_MS);
  if (stepMs === SAMPLE_MS) return { stepMs, rows };
  const out: TelemetryRow[] = [];
  let bucket: TelemetryRow[] = [];
  const flush = () => {
    if (!bucket.length) return;
    const row: TelemetryRow = { t: Math.round(bucket.reduce((a, r) => a + r.t, 0) / bucket.length) };
    for (const k of new Set(bucket.flatMap((r) => Object.keys(r) as Array<keyof TelemetryRow>))) {
      if (k === 't') continue;
      const v = bucket.map((r) => r[k]).filter((x): x is number => x !== undefined);
      // a count, a switch or a position is what it was last; the rest is averaged
      row[k] = k === 'kept' || k === 'rejected' || k === 'charging' || k === 'focus' ? v[v.length - 1] : round(v.reduce((a, b) => a + b, 0) / v.length);
    }
    out.push(row);
    bucket = [];
  };
  let step = -1;
  for (const r of rows) {
    const s = Math.floor((r.t - from) / stepMs);
    if (s !== step) flush();
    step = s;
    bucket.push(r);
  }
  flush();
  return { stepMs, rows: out };
}

export interface TelemetryOptions {
  state: () => ScopeState;
  site: () => sky.Site | null;
  forecast: (site: sky.Site) => Promise<Forecast>;
  dir?: string;
  now?: () => number;
}

export class Telemetry {
  private rows: TelemetryRow[] = [];
  private timers: NodeJS.Timeout[] = [];
  private busy = false;
  private pruned = '';
  private readonly dir: string;
  private readonly now: () => number;

  constructor(private readonly o: TelemetryOptions) {
    this.dir = o.dir ?? path.join(config.paths.data, 'telemetry');
    this.now = o.now ?? Date.now;
  }

  start(): void {
    void this.restore();
    const tick = () => void this.sample();
    this.timers = [setTimeout(tick, FIRST_MS), setInterval(tick, SAMPLE_MS)];
    for (const t of this.timers) t.unref();
  }

  close(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** What was recorded before a restart, as far back as the dashboard looks. */
  async restore(): Promise<void> {
    const from = this.now() - MAX_HOURS * HOUR_MS;
    const old: TelemetryRow[] = [];
    try {
      const days = (await fs.promises.readdir(this.dir)).map((f) => NAME.exec(f)?.[1]).filter((d): d is string => !!d && Date.parse(d) + DAY_MS >= from).sort();
      for (const d of days) {
        for (const line of (await fs.promises.readFile(path.join(this.dir, `${d}.jsonl`), 'utf8')).split('\n')) {
          try {
            const r = JSON.parse(line) as TelemetryRow;
            if (typeof r?.t === 'number' && r.t >= from) old.push(r);
          } catch {
            // an empty last line, or one a crash cut short
          }
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`telemetry not read back: ${errMsg(e)}`);
    }
    // a sample taken while the files were read is in them or after them
    const last = old[old.length - 1]?.t ?? 0;
    this.rows = [...old, ...this.rows.filter((r) => r.t > last)];
  }

  async sample(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const t = this.now();
      const at = new Date(t);
      const site = this.o.site();
      const forecast = site ? await this.o.forecast(site).catch(() => null) : null;
      const all: Record<string, number | null | undefined> = {
        ...skyValues(forecast, t),
        ...(site ? { moonAltDeg: sky.bodyAlt(site, 'Moon', at), sunAltDeg: sky.bodyAlt(site, 'Sun', at) } : {}),
        ...scopeValues(this.o.state(), site, at),
      };
      const v = Object.fromEntries(Object.entries(all).filter(([, x]) => typeof x === 'number' && Number.isFinite(x)).map(([k, x]) => [k, round(x as number)])) as Values;
      if (!Object.keys(v).length) return;
      const row: TelemetryRow = { t, ...v };
      this.rows.push(row);
      const from = t - MAX_HOURS * HOUR_MS;
      while (this.rows.length && this.rows[0]!.t < from) this.rows.shift();
      const day = at.toISOString().slice(0, 10);
      await fs.promises.mkdir(this.dir, { recursive: true });
      await fs.promises.appendFile(path.join(this.dir, `${day}.jsonl`), `${JSON.stringify(row)}\n`);
      if (this.pruned !== day) {
        this.pruned = day;
        await this.prune(t);
      }
    } catch (e) {
      log.debug(`telemetry sample: ${errMsg(e)}`);
    } finally {
      this.busy = false;
    }
  }

  private async prune(now: number): Promise<void> {
    for (const f of await fs.promises.readdir(this.dir)) {
      const d = NAME.exec(f)?.[1];
      if (d && Date.parse(d) < now - KEEP_DAYS * DAY_MS) await fs.promises.rm(path.join(this.dir, f), { force: true });
    }
  }

  history(hours: number): { from: number; to: number; stepMs: number; rows: TelemetryRow[] } {
    const to = this.now();
    const from = to - hours * HOUR_MS;
    return { from, to, ...thin(this.rows.filter((r) => r.t >= from), from, to) };
  }
}
