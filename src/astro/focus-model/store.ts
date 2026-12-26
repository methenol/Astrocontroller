/**
 * The focus model's record, kept across restarts (<data>/focus-model.json): per device (model id +
 * serial), every star-focus sweep that found a trustworthy best focus, with what the focus is
 * expected to follow — the scope's own temperature, the forecast air temperature, the filter — and
 * where the scope pointed (altitude, azimuth), kept to test against, not used until it earns it.
 *
 * Sweeps that were judged untrustworthy (cloud through them, a frame artefact, the peak on the edge)
 * are kept too, marked, so the record shows what was set aside and why; only accepted ones are fitted.
 * Every predict-and-check (focus_model action=apply) is kept as well: a check that fails says the
 * model is off tonight.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { errMsg, logger } from '../../log.js';
import { writeFileAtomic } from '../../util/fs.js';

const log = logger('focus-model');

/** One star-focus sweep's answer. */
export interface FocusPoint {
  id: string;
  device: string;
  at: number;
  night: string;
  filter: string;
  /** the best focus the sweep found (fitted, else the sharpest sample) */
  position: number;
  /** the scope's own temperature (the Seestar's body, the Dwarf's tele camera), °C */
  scopeC?: number;
  /** the forecast air temperature at the site for that hour, °C */
  airC?: number;
  altDeg?: number;
  azDeg?: number;
  /** the sharpest sample's HFR, px */
  hfrPx?: number;
  /** the same sample through the sweep's common aperture, which tells a slightly soft star from a sharp one */
  wide?: { hfrPx: number; aperturePx: number };
  /** median stars per sample */
  stars?: number;
  /** HFR rise per focus unit² near the best (the curve's sharpness), when the sweep shows one */
  curvature?: number;
  target?: string;
  /** sweep | calibration (a focus-offset calibration's reference sweep) | autofocus (the telescope's own, checked on a frame) */
  source: 'sweep' | 'calibration' | 'autofocus';
  accepted: boolean;
  /** why it was set aside */
  rejectWhy?: string;
}

/** One predict-and-check: the focuser put on the prediction, one frame measured there. */
export interface FocusCheck {
  at: number;
  night: string;
  filter: string;
  predicted: number;
  sigma: number;
  hfrPx?: number;
  baselineHfrPx?: number;
  stars?: number;
  /** pass: the stars are as sharp as the baseline; fail: soft with stars enough to tell; unclear: too few stars to tell */
  result: 'pass' | 'fail' | 'unclear';
  /** what was done: the focuser left on the prediction, or a sweep asked for */
  decision: 'model' | 'sweep';
}

export interface DeviceFocusRecord {
  device: string;
  label?: string;
  points: FocusPoint[];
  checks: FocusCheck[];
}

interface FileShape {
  version: 1;
  devices: Record<string, DeviceFocusRecord>;
}

const KEEP_POINTS = 400;
const KEEP_CHECKS = 200;

const file = () => path.join(config.paths.data, 'focus-model.json');
let cache: { path: string; data: FileShape } | null = null;

function load(): FileShape {
  const f = file();
  if (cache?.path === f) return cache.data;
  let data: FileShape = { version: 1, devices: {} };
  try {
    if (fs.existsSync(f)) {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8')) as Partial<FileShape>;
      if (raw && typeof raw === 'object' && raw.devices && typeof raw.devices === 'object') data = { version: 1, devices: raw.devices };
    }
  } catch (e) {
    log.warn(`${f} not read (starting empty): ${errMsg(e)}`);
  }
  cache = { path: f, data };
  return data;
}

const save = () => writeFileAtomic(file(), JSON.stringify(load(), null, 1));

function ensure(device: string, label?: string): DeviceFocusRecord {
  const data = load();
  const d = (data.devices[device] ??= { device, label, points: [], checks: [] });
  if (label && d.label !== label) d.label = label;
  d.points ??= [];
  d.checks ??= [];
  return d;
}

export function focusRecord(device: string): DeviceFocusRecord | null {
  return load().devices[device] ?? null;
}

export function recordPoint(p: FocusPoint, label?: string): void {
  const d = ensure(p.device, label);
  d.points.push(p);
  if (d.points.length > KEEP_POINTS) d.points.splice(0, d.points.length - KEEP_POINTS);
  save();
}

export function recordCheck(device: string, c: FocusCheck, label?: string): void {
  const d = ensure(device, label);
  d.checks.push(c);
  if (d.checks.length > KEEP_CHECKS) d.checks.splice(0, d.checks.length - KEEP_CHECKS);
  save();
}

/** Drop a device's points (one night's, one filter's, or all); returns how many went. */
export function forgetPoints(device: string, o: { night?: string; filter?: string; id?: string } = {}): number {
  const d = load().devices[device];
  if (!d) return 0;
  const before = d.points.length;
  d.points = d.points.filter((p) => !((!o.night || p.night === o.night) && (!o.filter || p.filter === o.filter) && (!o.id || p.id === o.id)));
  const n = before - d.points.length;
  if (n) save();
  return n;
}

/** Tests: read the file again. */
export function reloadFocusModel(): void {
  cache = null;
}
