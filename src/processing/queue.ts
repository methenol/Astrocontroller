/**
 * Processing outbox: sessions waiting to be processed by AstroPhoto Studio (persisted by
 * store.ts; a field session's items wait, and go out once the server answers again).
 *
 * For each item the reconciler:
 *   1. checks that the server sees every sub of the session in the library it reads (the NAS), at
 *      ASTROPHOTO_LIBRARY_PATH; until it does the item waits, and says where it looked. The subs
 *      are never sent to the server: an upload path once filled its output volume with 55 GB of
 *      copies of the NAS, when a wrong library path made the server "not see" sessions it had
 *   2. submits the job (idempotent: the server dedupes on client_ref, so a lost reply is harmless)
 *   3. polls it until it finishes, then copies the outputs into <session>/processed/.
 *
 * Cancelling or retrying an item while a step is in flight is safe: every step re-checks that the
 * item is still the same live generation after each await, and a job the server accepted after
 * a cancel is cancelled there too.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { logger, errMsg } from '../log.js';
import { isPlainName } from '../library/sessions.js';
import * as studioApi from './studio.js';
import { OutboxStore, isOpen, type ProcessingItem } from './store.js';
import { withoutCredentials } from '../util/url.js';
import { applyStudioReport, manifestFor, type MosaicManifest, type MosaicProject } from '../night/mosaics.js';
import { SafeEmitter } from '../util/events.js';
import type { ShoSessions } from './sho.js';

export type { ItemState, ProcessingItem } from './store.js';

const log = logger('processing');

/** Sends/polls that fail this many times in a row fail the item. */
const MAX_ATTEMPTS = 10;
/** A server restart mid-job is resent this many times. */
const MAX_RESENDS = 3;
/** With nothing open, the server's reachability is re-checked this often. */
const IDLE_RECHECK_MS = 300000;
const MIN_POLL_S = 10;
/** Longest target name accepted (it labels the job on the server). */
const MAX_TARGET_CHARS = 200;

export type StudioClient = Pick<typeof studioApi, 'health' | 'resolve' | 'submit' | 'submitMosaic' | 'job' | 'cancel' | 'download'>;

/** The item was cancelled or retried while this step was in flight: stop quietly. */
class Superseded extends Error {
  constructor() {
    super('superseded');
  }
}

const posix = (...p: string[]) => path.posix.join(...p.filter(Boolean));
const isFitsName = (f: string) => /\.fits?$/i.test(f);
/**
 * The CALI_FRAME camera folder of a session's masters: the Dwarf's cam_0 / cam_1, the Seestar's
 * seestar_cam_0 / seestar_cam_1, so one library can hold both telescopes without mixing their darks.
 */
export const calibrationCamera = (session: string): string => `${/^SEESTAR_RAW_/i.test(session) ? 'seestar_' : ''}${/^(DWARF|SEESTAR)_RAW_WIDE/i.test(session) ? 'cam_1' : 'cam_0'}`;
const isSub = (f: string) => isFitsName(f) && !/^stacked/i.test(f);
/** Every session an item is made of. */
const allSessions = (it: Pick<ProcessingItem, 'sessions' | 'sho'>) => [...it.sessions, ...(it.sho?.broadband ?? [])];
/** Items of the same sessions are the same work, unless only one of them is an SHO of them. */
const sessionKey = (it: Pick<ProcessingItem, 'sessions' | 'sho'>) => [[...it.sessions].sort().join('|'), ...(it.sho ? [[...it.sho.broadband].sort().join('|')] : [])].join('||');
/** What a Studio that takes SII from broadband sessions lists among its features; an older one would ignore them and make up the SII. */
const SII_FEATURE = 'sii_paths';

/** The session's path as the server sees it, when it shares the library. */
function sharedPath(session: string): string {
  return posix(config.studio.libraryPath, session);
}

function localSubs(session: string): string[] {
  const dir = path.join(config.paths.library, session);
  try {
    return fs.readdirSync(dir).filter(isSub);
  } catch (err) {
    throw new Error(`session folder ${dir} is unreadable: ${errMsg(err)}`);
  }
}

/** Size of a local file, or undefined when it is not there. */
function sizeOf(file: string): number | undefined {
  try {
    return fs.statSync(file).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** A refusal (bad profile, no subs) does not get better by itself; network trouble does. */
function isPermanent(e: unknown): boolean {
  return e instanceof studioApi.StudioError && e.status !== undefined && e.status >= 400 && e.status < 500 && e.status !== 404 && e.status !== 409;
}

export class ProcessingQueue {
  readonly bus = new SafeEmitter();
  private readonly store: OutboxStore;
  private running = false;
  private again = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private features: string[] = [];
  private lastReach: { ok: boolean; at: number; version?: string; error?: string } = { ok: false, at: 0 };
  private readonly aborts = new Map<string, AbortController>();
  private idle: Promise<void> = Promise.resolve();

  constructor(
    private readonly studio: StudioClient,
    dataFile: () => string,
  ) {
    this.store = new OutboxStore(dataFile);
  }

  private changed(it: ProcessingItem): void {
    this.store.save();
    this.bus.emit('item', { ...it });
  }

  listItems(limit = 50): ProcessingItem[] {
    return [...this.store.items].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  getItem(id: string): ProcessingItem | undefined {
    return this.store.find(id);
  }

  reachability() {
    return { url: config.studio.url ? withoutCredentials(config.studio.url) : null, ...this.lastReach };
  }

  /** Queue sessions (DWARF_RAW_… folder names in the library; several = one target over several nights). */
  enqueue(o: { sessions: string[]; target: string; profile?: string; kind?: string; origin?: string; roiCropPercent?: number; roiCropArcmin?: number; mosaic?: MosaicManifest; sho?: ProcessingItem['sho'] }): ProcessingItem {
    if (!config.studio.url) throw new Error('ASTROPHOTO_URL is not set in .env: processing is off');
    const target = o.target.trim();
    if (!target || target.length > MAX_TARGET_CHARS) throw new Error(`the target name must be 1-${MAX_TARGET_CHARS} characters`);
    const sessions = [...new Set(o.sessions)];
    if (!sessions.length) throw new Error('no sessions to process');
    const sho = o.sho && { broadband: [...new Set(o.sho.broadband)] };
    if (sho && !sho.broadband.length) throw new Error('no broadband sessions to take SII from');
    for (const s of allSessions({ sessions, sho })) {
      if (!isPlainName(s)) throw new Error(`not a session folder name: ${s}`);
      if (!fs.existsSync(path.join(config.paths.library, s))) throw new Error(`session not in the library: ${s}`);
    }
    const key = sessionKey({ sessions, sho });
    const dup = this.store.items.find((i) => isOpen(i) && sessionKey(i) === key);
    if (dup) return dup;
    const it: ProcessingItem = {
      id: `proc_${randomUUID()}`,
      sessions,
      target,
      profile: o.profile || config.studio.profile,
      kind: o.kind || 'all',
      origin: o.origin || 'agent',
      ...(o.roiCropPercent ? { roiCropPercent: o.roiCropPercent } : {}),
      ...(o.roiCropArcmin ? { roiCropArcmin: o.roiCropArcmin } : {}),
      ...(o.mosaic ? { mosaic: o.mosaic } : {}),
      ...(sho ? { sho } : {}),
      createdAt: Date.now(),
      state: 'waiting',
      generation: 0,
      attempts: 0,
      message: 'waiting to be sent to AstroPhoto Studio',
    };
    this.store.add(it);
    this.changed(it);
    log.info(`queued processing of ${it.target}${it.sho ? ' as SHO' : ''} (${it.sessions.join(', ')}${it.sho ? `; SII from ${it.sho.broadband.join(', ')}` : ''}), profile ${it.profile}`);
    this.kick();
    return it;
  }

  /** Cancel an open item, here and (when it was submitted) on the server. */
  async cancel(id: string): Promise<ProcessingItem> {
    const it = this.getItem(id);
    if (!it) throw new Error(`no processing item ${id}`);
    if (!isOpen(it)) throw new Error(`item is ${it.state}; only waiting or submitted items can be cancelled`);
    const jobId = it.state === 'submitted' ? it.studioJobId : undefined;
    // cancelled here first: any step in flight sees it and stops
    Object.assign(it, { state: 'cancelled', finishedAt: Date.now(), message: 'cancelled' });
    this.aborts.get(it.id)?.abort();
    if (jobId) {
      await this.studio.cancel(jobId).catch((e) => {
        it.message = `cancelled here; the server did not take the cancel (${errMsg(e)}), so its job may still run`;
        log.warn(`${it.target}: ${it.message}`);
      });
    }
    this.changed(it);
    return it;
  }

  /** Send a failed/cancelled item again (a new job on the server). */
  retry(id: string): ProcessingItem {
    const it = this.getItem(id);
    if (!it) throw new Error(`no processing item ${id}`);
    if (it.state !== 'failed' && it.state !== 'cancelled') throw new Error(`item is ${it.state}; only failed or cancelled items can be retried`);
    Object.assign(it, { state: 'waiting', generation: it.generation + 1, resends: 0, studioJobId: undefined, studio: undefined, upload: undefined, lastError: undefined, attempts: 0, finishedAt: undefined, message: 'waiting to be sent again' });
    this.changed(it);
    this.kick();
    return it;
  }

  start(): void {
    if (!config.studio.url) {
      log.info('ASTROPHOTO_URL not set: processing in AstroPhoto Studio is off');
      return;
    }
    this.stopped = false;
    log.info(`AstroPhoto Studio at ${withoutCredentials(config.studio.url)} (profile ${config.studio.profile}, library ${config.studio.libraryPath || '(its images folder)'}, auto-process ${config.studio.autoProcess})`);
    const access = (process.env.ASTROPHOTO_DATA_ACCESS ?? '').trim();
    if (access && access !== 'shared') log.warn(`ASTROPHOTO_DATA_ACCESS=${access} is ignored: the server reads the subs from the library, they are never uploaded`);
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.kick(), Math.max(MIN_POLL_S, config.studio.pollS) * 1000);
    this.timer.unref();
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const a of this.aborts.values()) a.abort();
  }

  /** Reconcile now (or right after the pass in progress). */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.idle = this.reconcile()
      .catch((e) => log.warn(`processing reconcile: ${errMsg(e)}`))
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Resolves when no pass is running (tests). */
  async settled(): Promise<void> {
    while (this.running) await this.idle;
  }

  private async reconcile(): Promise<void> {
    const open = this.store.items.filter(isOpen);
    if (!open.length && Date.now() - this.lastReach.at < IDLE_RECHECK_MS) return;
    try {
      const h = await this.studio.health();
      if (!this.lastReach.ok) log.info(`AstroPhoto Studio reachable (${h.version})`);
      this.features = h.features ?? [];
      this.lastReach = { ok: true, at: Date.now(), version: h.version };
    } catch (e) {
      if (this.lastReach.ok || !this.lastReach.at) log.warn(errMsg(e));
      this.lastReach = { ok: false, at: Date.now(), error: errMsg(e) };
      return;
    }
    for (const it of open) {
      if (this.stopped) return;
      if (!isOpen(it)) continue; // cancelled while an earlier item was being handled
      const gen = it.generation;
      const live = () => {
        if (it.state === 'cancelled' || it.generation !== gen || this.stopped) throw new Superseded();
      };
      try {
        if (it.state === 'submitted') await this.poll(it, live);
        else await this.send(it, live);
      } catch (e) {
        if (e instanceof Superseded || it.state === 'cancelled' || it.generation !== gen) {
          this.changed(it);
          continue;
        }
        this.failedStep(it, e);
      }
    }
  }

  private failedStep(it: ProcessingItem, e: unknown): void {
    it.attempts++;
    it.lastError = errMsg(e);
    if (isPermanent(e) || it.attempts >= MAX_ATTEMPTS) {
      Object.assign(it, { state: 'failed', finishedAt: Date.now(), message: `failed: ${it.lastError}` });
    } else {
      it.message = `will retry (${it.attempts}/${MAX_ATTEMPTS}): ${it.lastError}`;
    }
    log.warn(`${it.target}: ${it.message}`);
    this.changed(it);
  }

  /** Whether the server sees every sub of the item's sessions in its library; else the item waits, saying where it looked. */
  private async serverSees(it: ProcessingItem, live: () => void): Promise<boolean> {
    const sessions = allSessions(it);
    const total = sessions.reduce((a, s) => a + localSubs(s).length, 0);
    let seen: studioApi.ResolveResult | null = null;
    try {
      seen = await this.studio.resolve({ paths: sessions.map(sharedPath) });
    } catch (e) {
      if (!(e instanceof studioApi.StudioError && e.status === 404)) throw e;
    }
    live();
    if (seen?.exists && seen.n_fits >= total) return true;
    this.waits(it, `waiting: the server does not see the session (${seen?.n_fits ?? 0} of ${total} subs at ${sessions.map(sharedPath).join(', ')} in its library); check ASTROPHOTO_LIBRARY_PATH`);
    return false;
  }

  /** The item stays in the outbox, and says why. */
  private waits(it: ProcessingItem, message: string): void {
    if (it.message !== message) log.warn(`${it.target}: ${message}`);
    it.message = message;
    this.changed(it);
  }

  private async send(it: ProcessingItem, live: () => void): Promise<void> {
    if (it.sho && !this.features.includes(SII_FEATURE)) return this.waits(it, 'waiting: this AstroPhoto Studio cannot take SII from broadband sessions yet; update it');
    if (!(await this.serverSees(it, live))) return;
    it.access = 'shared';
    const sp = config.studio.stackParams;
    const where = sharedPath;
    const common = {
      source: 'images',
      profile: it.profile,
      stack_params: Object.keys(sp).length ? sp : undefined,
      params: Object.keys(config.studio.params).length ? config.studio.params : undefined,
      preset: config.studio.preset || undefined,
      client_ref: `${it.id}.${it.generation}`,
      origin: 'automation',
    };
    const res = it.mosaic
      ? await this.studio.submitMosaic({
          ...common,
          ...it.mosaic,
          panels: it.mosaic.panels.map(({ sessions, ...p }) => ({ ...p, paths: sessions.map(where) })),
          label: it.target,
        })
      : await this.studio.submit({
          ...common,
          paths: it.sessions.map(where),
          kind: it.kind,
          label: `${it.target}${it.sho ? ' SHO' : ''}${allSessions(it).length > 1 ? ` (${allSessions(it).length} sessions)` : ''}`,
          ...(it.sho ? { sii_paths: it.sho.broadband.map(where), params: { ...config.studio.params, palette: 'sho' } } : {}),
          ...(it.roiCropPercent ? { roi_crop_percent: it.roiCropPercent } : {}),
          ...(it.roiCropArcmin ? { roi_crop_arcmin: it.roiCropArcmin } : {}),
        });
    try {
      live();
    } catch (e) {
      // the server took a job nobody wants any more
      await this.studio.cancel(res.id).catch((err) => log.warn(`${it.target}: could not cancel Studio job ${res.id} after the item was cancelled: ${errMsg(err)}`));
      throw e;
    }
    Object.assign(it, { state: 'submitted', studioJobId: res.id, attempts: 0, lastError: undefined });
    this.applyJob(it, res);
    log.info(`${it.target}: submitted as Studio job ${res.id} (profile ${it.profile})${res.duplicate ? ' (already there)' : ''}`);
    this.changed(it);
  }

  private applyJob(it: ProcessingItem, j: studioApi.StudioJob): void {
    it.studio = {
      state: j.state,
      progress: Math.round((j.progress ?? 0) * 1000) / 1000,
      message: j.message,
      position: j.position,
      startsInS: j.starts_in,
      etaS: j.total_eta ?? j.stage_eta ?? null,
      activeS: j.active,
    };
    it.message = j.state === 'queued' ? `queued on the server${j.position ? ` (position ${j.position})` : ''}` : `${j.state}: ${j.message ?? ''}`;
  }

  private resend(it: ProcessingItem, message: string): void {
    Object.assign(it, { state: 'waiting', generation: it.generation + 1, resends: (it.resends ?? 0) + 1, studioJobId: undefined, studio: undefined, message });
    // sent again right after this pass, not a poll interval later
    this.again = true;
  }

  private async poll(it: ProcessingItem, live: () => void): Promise<void> {
    let j: studioApi.StudioJob;
    try {
      j = await this.studio.job(it.studioJobId!);
    } catch (e) {
      live();
      if (e instanceof studioApi.StudioError && e.status === 404) {
        this.resend(it, 'the server no longer knows the job; sending it again');
        this.changed(it);
        return;
      }
      throw e;
    }
    live();
    const before = JSON.stringify(it.studio);
    this.applyJob(it, j);
    if (j.state === 'done') {
      const outputs = config.studio.fetchOutputs ? await this.fetchOutputs(it, j, live) : (j.outputs ?? []).map((o) => `${withoutCredentials(config.studio.url)}${o.url}`);
      live();
      Object.assign(it, { outputs, state: 'done', finishedAt: Date.now() });
      if (it.mosaic && j.result?.mosaic) applyStudioReport(it.mosaic.project_id, j.result.mosaic, { jobId: j.id, outputs });
      it.message = `done in ${Math.round((j.active ?? 0) / 60)} min${outputs.length ? `: ${outputs.map((o) => path.basename(o)).join(', ')}` : ''}`;
      log.info(`${it.target}: processing finished (${it.message})`);
    } else if (j.state === 'interrupted' && (it.resends ?? 0) < MAX_RESENDS) {
      // the server restarted mid-job: queue it again
      this.resend(it, 'interrupted by a server restart; sending it again');
    } else if (j.state === 'error' || j.state === 'cancelled' || j.state === 'interrupted') {
      Object.assign(it, { state: j.state === 'cancelled' ? 'cancelled' : 'failed', finishedAt: Date.now(), lastError: j.message, message: `${j.state} on the server: ${j.message ?? ''}` });
      log.warn(`${it.target}: ${it.message}`);
    }
    if (JSON.stringify(it.studio) !== before || it.state !== 'submitted') this.changed(it);
  }

  /** Copy the job's outputs into <first session>/processed/; names from the server are reduced to plain file names. */
  private async fetchOutputs(it: ProcessingItem, j: studioApi.StudioJob, live: () => void): Promise<string[]> {
    const dir = path.join(config.paths.library, it.sessions[0], 'processed');
    fs.mkdirSync(dir, { recursive: true });
    const out: string[] = [];
    const ac = new AbortController();
    this.aborts.set(it.id, ac);
    try {
      for (const o of j.outputs ?? []) {
        live();
        const dest = this.outputFile(it, dir, o);
        if (!dest) continue;
        if (sizeOf(dest) !== o.bytes) await this.studio.download(o.url, dest, ac.signal);
        out.push(dest);
      }
    } finally {
      this.aborts.delete(it.id);
    }
    return out;
  }

  /** Where a server output goes, or null for one with an unusable name. */
  private outputFile(it: ProcessingItem, dir: string, o: studioApi.StudioJob['outputs'][number]): string | null {
    const name = path.posix.basename(String(o.name ?? '').replace(/\\/g, '/'));
    if (!isPlainName(name) || typeof o.url !== 'string') {
      log.warn(`${it.target}: skipped a server output with an unusable name ${JSON.stringify(o.name)}`);
      return null;
    }
    return path.join(dir, name);
  }
}

/** Where a done item's output can be downloaded from: a local file in the library, or a path on the Studio server. */
export type OutputSource = { local: string; name: string } | { remote: string; name: string };

/**
 * A done item's output by its file name, or null. Local outputs must lie inside the library;
 * remote ones (ASTROPHOTO_FETCH_OUTPUTS off) must be on the configured Studio server.
 */
export function outputSource(it: ProcessingItem | undefined, name: string): OutputSource | null {
  if (!it || it.state !== 'done' || !isPlainName(name)) return null;
  const out = (it.outputs ?? []).find((o) => path.posix.basename(o.replace(/\\/g, '/')) === name);
  if (!out) return null;
  const base = config.studio.url ? withoutCredentials(config.studio.url).replace(/\/+$/, '') : '';
  if (/^https?:\/\//i.test(out)) {
    if (!base || !out.startsWith(`${base}/`)) return null;
    return { remote: out.slice(base.length).replace(/^\/+/, '/'), name };
  }
  const lib = path.resolve(config.paths.library);
  const file = path.resolve(out);
  if (!file.startsWith(lib + path.sep)) return null;
  return { local: file, name };
}

const outbox = new ProcessingQueue(studioApi, () => path.join(config.paths.data, 'processing.json'));

export const processingBus = outbox.bus;
export const listItems = (limit?: number) => outbox.listItems(limit);
export const getItem = (id: string) => outbox.getItem(id);
export const reachability = () => outbox.reachability();
export const enqueueProcessing = (o: Parameters<ProcessingQueue['enqueue']>[0]) => outbox.enqueue(o);

/** Send a mosaic project to Studio: every panel's library sessions, as one job. */
export function enqueueMosaic(project: MosaicProject, profile?: string, origin?: string): ProcessingItem {
  const mosaic = manifestFor(project);
  const sessions = mosaic.panels.flatMap((p) => p.sessions);
  return outbox.enqueue({ sessions, target: project.displayName, profile, origin: origin ?? 'agent', kind: 'mosaic', mosaic });
}

/** Send a target's SHO to Studio: the dual-band sessions, and the broadband ones it measures SII from (it stacks both). */
export function enqueueSho(target: string, s: Pick<ShoSessions, 'sessions'>, o: { profile?: string; origin?: string; roiCropPercent?: number; roiCropArcmin?: number } = {}): ProcessingItem {
  return outbox.enqueue({ ...o, target, sessions: s.sessions.narrowband, sho: { broadband: s.sessions.broadband } });
}
export const cancelItem = (id: string) => outbox.cancel(id);
export const retryItem = (id: string) => outbox.retry(id);
export const startProcessing = () => outbox.start();
export const stopProcessing = () => outbox.stop();
export const kick = () => outbox.kick();
