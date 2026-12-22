/**
 * The filter each "auto" program target is being collected through: the collection quality
 * engine's measured choice (quality.ts chooseFilter: the target's, whatever the Moon), as the night plan last solved it. Subs through different filters do
 * not stack together, so a target's progress towards its goal counts only this filter's
 * (progress.ts). Without it, the Soul Nebula's 11.75 h of LP still counted towards its goal after
 * the engine moved it to IRCUT (S50 Pro, 2026-11-30).
 *
 * plan/collecting-filters.json: { [target key]: { filter, at } }.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { errMsg, logger } from '../log.js';
import { writeFileAtomic } from '../util/fs.js';

const log = logger('plan');

export interface CollectingFilter {
  filter: string;
  at: number;
}

const file = () => path.join(config.paths.data, 'plan', 'collecting-filters.json');

export function loadCollectingFilters(): Record<string, CollectingFilter> {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, CollectingFilter> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const x = v as Partial<CollectingFilter> | null;
      if (x && typeof x.filter === 'string' && x.filter && typeof x.at === 'number') out[k] = { filter: x.filter, at: x.at };
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Record the measured filters of a plan's solve (target key → filter), and forget those whose choice
 * is not settled any more (a filter of the target left unmeasured: progress counts every filter
 * meanwhile, not the one filter that happens to be measured); written only when something changed.
 */
export function recordCollectingFilters(chosen: Map<string, string>, now = Date.now(), unsettled: Iterable<string> = []): void {
  const all = loadCollectingFilters();
  let changed = false;
  for (const key of unsettled) {
    if (!all[key] || chosen.has(key)) continue;
    log.info(`${key}: its filter is not settled (a filter is left to measure); its progress counts every filter until it is`);
    delete all[key];
    changed = true;
  }
  for (const [key, filter] of chosen) {
    if (all[key]?.filter === filter) continue;
    if (all[key]) log.info(`${key}: now collected through ${filter} (was ${all[key].filter}); its progress counts ${filter} only`);
    all[key] = { filter, at: now };
    changed = true;
  }
  if (!changed) return;
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    writeFileAtomic(file(), JSON.stringify(all, null, 1));
  } catch (e) {
    log.warn(`collecting filters not saved: ${errMsg(e)}`);
  }
}
