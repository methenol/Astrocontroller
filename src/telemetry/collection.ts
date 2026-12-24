/**
 * What each look at the collection measured, whoever took it (the agent, the autopilot, the web UI),
 * kept over time for the Measurements dashboard (<data>/collection-log.json): the full check
 * (acquisition/check.ts measureSubs), the newest subs of a stack (analyze_subs, the autopilot's
 * samples), and what they are worth to the stack.
 *
 * Only a record: nothing decides from it, and a failure to write it never fails a measurement. The
 * quality engine's probes, the sky and seeing samples and the focus sweeps have stores of their
 * own; collectionHistory() puts them all on one time line.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { errMsg, logger } from '../log.js';
import { writeFileAtomic } from '../util/fs.js';
import { median } from '../util/stats.js';
import { deviceKey, plausibleSqm, storeView } from '../astro/acquisition/store.js';
import { resolveRig } from '../astro/acquisition/devices.js';
import type { FactsSource } from '../astro/acquisition/index.js';
import { focusRecord } from '../astro/focus-model/store.js';
import type { Analysis } from '../media/image/analyze.js';
import type { FloatImage } from '../media/image/types.js';

const log = logger('telemetry');

export type CollectionSource = 'check' | 'sky' | 'look' | 'probe' | 'focus' | 'earlier';

export interface CollectionReading {
  /** when the (newest) frame was taken */
  at: number;
  source: CollectionSource;
  /** who was on duty */
  by?: 'agent' | 'autopilot';
  target?: string;
  filter?: string;
  gain?: number;
  subS?: number;
  stars?: number;
  hfrPx?: number;
  fwhmArcsec?: number;
  /** how the width was measured: the two kinds are not comparable */
  meter?: 'fit' | 'aperture';
  roundness?: number;
  /** mag/arcsec², where the scope pointed */
  skyMag?: number;
  /** the background above black, % of the sensor's range */
  backgroundPct?: number;
  clippedPct?: number;
  /** sky noise² over read noise² */
  swamp?: number;
  /** what a second of the subs adds against the best this field gave, % */
  effectivePct?: number;
  /** how far the field moves in one sub, px */
  driftPx?: number;
  focusPosition?: number;
  verdict?: string;
}

const KEEP = 2000;

const file = () => path.join(config.paths.data, 'collection-log.json');
let memo: { path: string; rows: CollectionReading[] } | null = null;

function load(): CollectionReading[] {
  const f = file();
  if (memo?.path === f) return memo.rows;
  let rows: CollectionReading[] = [];
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (Array.isArray(raw)) rows = raw.filter((r) => typeof r?.at === 'number');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`collection-log.json unreadable, starting empty: ${errMsg(e)}`);
  }
  memo = { path: f, rows };
  return rows;
}

let facts: FactsSource | undefined;
let onDuty: () => CollectionReading['by'] = () => undefined;

/** What the readings are filed with: the rig (its real plate scale) and who is on duty. Set by the driver's night services. */
export function setCollectionContext(o: { facts?: FactsSource; by?: () => CollectionReading['by'] }): void {
  facts = o.facts;
  onDuty = o.by ?? (() => undefined);
}

/** `r` without what was not measured (undefined, null, NaN, infinite). */
function clean(r: Record<string, unknown>): CollectionReading {
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined && v !== null && (typeof v !== 'number' || Number.isFinite(v)))) as unknown as CollectionReading;
}

/** Keep a reading. Another of the same frame adds to the first (the same subs looked at, then checked). */
export function recordReading(r: { [K in keyof CollectionReading]?: CollectionReading[K] | null } & { at: number; source: CollectionSource }): void {
  try {
    const rows = load();
    const row = clean({ by: onDuty(), ...r });
    const i = rows.findIndex((x) => x.at === row.at);
    if (i >= 0) rows[i] = { ...rows[i]!, ...row, source: rows[i]!.source === 'check' ? 'check' : row.source };
    else rows.push(row);
    if (rows.length > KEEP) rows.splice(0, rows.length - KEEP);
    writeFileAtomic(file(), JSON.stringify(rows));
  } catch (e) {
    log.warn(`a collection reading was not kept: ${errMsg(e)}`);
  }
}

/** When a sub was taken: its header's DATE-OBS (UTC), as acquisition/measure.ts reads it. */
export function frameTime(img: Pick<FloatImage, 'header' | 'capturedAt'>): number {
  const d = img.header?.['DATE-OBS'];
  const t = typeof d === 'string' && d.trim() ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(d.trim()) ? d.trim() : `${d.trim()}Z`) : Number.NaN;
  return Number.isFinite(t) ? t : (img.capturedAt ?? Date.now());
}

export interface LookedSub {
  at: number;
  widthPx: number;
  header?: Record<string, unknown>;
  stars: Analysis['stars'];
  plateScale?: number;
}
export const lookedSub = (img: FloatImage, a: Analysis): LookedSub => ({ at: frameTime(img), widthPx: img.width, header: img.header, stars: a.stars, plateScale: a.plateScaleArcsecPerPx });

/** The newest tele subs as analyze_subs and the autopilot's samples read them: one reading, at the newest one's time. */
export async function recordLook(subs: LookedSub[]): Promise<void> {
  if (!subs.length) return;
  try {
    const last = subs.reduce((a, b) => (b.at > a.at ? b : a));
    const rig = facts ? await facts().then(resolveRig).catch(() => null) : null;
    // the analysis may have used a nominal plate scale: the width is put on the rig's own
    const width = (s: LookedSub) => {
      const w = s.stars.medianFwhmArcsec;
      return w === undefined ? undefined : rig && s.plateScale ? (w / s.plateScale) * ((rig.plateScale * rig.widthPx) / s.widthPx) : w;
    };
    const mid = (f: (s: LookedSub) => number | undefined) => median(subs.map(f).filter((v): v is number => v !== undefined));
    const round = (v: number, d: number) => Number(v.toFixed(d));
    const num = (v: unknown) => (v === undefined || v === '' ? Number.NaN : Number(v));
    const word = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const h = last.header;
    recordReading({
      at: last.at,
      source: 'look',
      target: word(h?.OBJECT),
      filter: word(h?.FILTER),
      gain: num(h?.GAIN),
      subS: num(h?.EXPTIME ?? h?.EXPOSURE),
      stars: Math.round(mid((s) => s.stars.count)),
      hfrPx: round(mid((s) => s.stars.medianHfrPx), 2),
      fwhmArcsec: round(mid(width), 2),
      meter: last.stars.meter,
      roundness: round(mid((s) => s.stars.medianRoundness), 3),
    });
  } catch (e) {
    log.debug(`a look at the subs was not kept: ${errMsg(e)}`);
  }
}

const sameDevice = (a: string, b: string) => a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);

/** Every measurement of this rig's collection since `since`, oldest first: this log and the stores that keep their own. */
export async function collectionHistory(since: number): Promise<CollectionReading[]> {
  const by = new Map<number, CollectionReading>();
  // a sub stamped by a scope whose clock was wrong is not off the end of the chart
  const until = Date.now() + 5 * 60e3;
  const put = (r: Record<string, unknown> & { at: number }) => {
    if (r.at >= since && r.at <= until) by.set(r.at, clean({ ...by.get(r.at), ...r }));
  };
  const rig = facts ? await facts().then(resolveRig).catch(() => null) : null;
  if (rig) {
    const dev = deviceKey(rig.spec.id, rig.serial);
    const s = storeView();
    // the least specific first: a later source of the same frame adds to it and names it
    for (const x of s.seeing) if (sameDevice(x.device, dev)) put({ at: x.at, source: 'earlier', fwhmArcsec: x.fwhmArcsec, roundness: x.roundness, meter: x.meter ?? 'aperture' });
    for (const x of s.sky) if (sameDevice(x.device, dev)) put({ at: x.at, source: 'earlier', skyMag: x.sqmThere, filter: x.filter, gain: x.gain, subS: x.subS });
    for (const q of s.quality) {
      if (!q.valid || !sameDevice(q.device, dev)) continue;
      put({ at: q.at, source: 'probe', target: q.targetName, filter: q.filter, gain: q.gain, subS: q.subS, stars: q.stars, skyMag: q.skyMag !== null && plausibleSqm(q.skyMag) ? q.skyMag : undefined, backgroundPct: q.backgroundPct, clippedPct: q.clippedPct, swamp: q.swamp });
    }
    for (const p of focusRecord(dev)?.points ?? []) if (p.accepted) put({ at: p.at, source: 'focus', target: p.target, filter: p.filter, hfrPx: p.hfrPx, focusPosition: p.position });
  }
  for (const r of load()) put({ ...r });
  return [...by.values()].sort((a, b) => a.at - b.at);
}
