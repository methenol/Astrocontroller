/**
 * The Seestar's test cohorts for the collection quality engine (astro/acquisition/probe.ts), shot
 * without a stack: the filter wheel, the stack gain and the LIVE exposure are set to the point's,
 * and the next raw (Bayer) subs of the tele's live view are taken off the picture socket and
 * written as FITS (with the pointing, exposure, gain and filter) into the job's temp folder. The
 * first sub after a change is dropped: it was exposing under the old settings. The subs are taken
 * at bin 1, the bin every stack runs at (device.ts), so they are the subs the scope will collect and
 * the full-resolution dark masters match them. The wheel, gain and live exposure go back afterwards,
 * whatever happens.
 *
 * When the firmware does not hold a live exposure that long (it reads back something else), the
 * point is shot as a short stack instead: its subs are copied off the scope into the temp folder
 * and the stack's session is then deleted from the scope, so no dataset is left behind.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';
import { errMsg, logger } from '../../log.js';
import { deviceLibrary } from '../../library/device-library.js';
import type { ProbeDriver, ProbeShot } from '../../astro/acquisition/probe.js';
import { bayerFits } from './capture.js';
import { framePixels, IMG_TYPE, LIVE_IMAGE_ID } from './frames.js';
import type { Seestar } from './device.js';
import type { SeestarMedia } from './web.js';
import { seestarWheel, setSeestarFilter, slotOf } from './filters.js';

const log = logger('seestar.probe');

/** a stacked probe's subs are waited for this long beyond their exposures */
const STACK_SLACK_MS = 120_000;
const POLL_MS = 2_000;
const FILE_MAX_BYTES = 64 * 1024 * 1024;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A wait that a cancel ends at once: a raw frame can take minutes over the tunnel, and a cancelled point must let go of the scope now. */
function unlessAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('cancelled'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
/**
 * A live view that exposes for less than this share of the asked sub (measured by its frames'
 * running counter) is not shooting the point: it is shot as a short stack instead.
 */
const MIN_EXPOSED_SHARE = 0.6;
/** the live dark's exposure: the offset is what it measures (the dark current over a sub is a few ADU) */
const LIVE_DARK_MS = 1000;
/** a live dark is shot again after this long */
const LIVE_DARK_KEEP_MS = 12 * 3600_000;

/** the median of every 97th pixel of a 16-bit little-endian frame */
function sampleMedian(px: Buffer): number {
  const xs: number[] = [];
  for (let i = 0; i + 1 < px.length; i += 2 * 97) xs.push(px.readUInt16LE(i));
  xs.sort((a, b) => a - b);
  return xs[xs.length >> 1] ?? 0;
}

/** what one full-resolution RAW frame may take to come in, beyond its exposure */
const RAW_TRANSFER_MS = 180_000;

/** a - b for the frames' 16-bit image counters, across the wrap */
function idDiff(a: number, b: number): number {
  let d = (a - b) % 0x10000;
  if (d > 0x8000) d -= 0x10000;
  if (d < -0x8000) d += 0x10000;
  return d;
}

export function seestarProbeDriver(scope: Seestar, media: SeestarMedia | undefined, stackGain: () => number): ProbeDriver {
  const wheel = () => seestarWheel(scope);
  /** the live dark per gain: a file kept under the data folder, and when it was shot */
  const liveDarks = new Map<number, { file: string; at: number }>();

  /**
   * One raw frame through the wheel's dark slot, off the live view at bin 1: the reference for the
   * live view's subs. Those are not in the scale of the subs and darks the scope saves: on an S30 Pro
   * the live RAW is the sensor's 12-bit output ×16 on its own black (~800 ADU), the saved ones sit on
   * the firmware's 1116 (2026-11-29: every probe sub read ~120 ADU "below" a matching master dark).
   * Two frames are taken and the lower kept: the first can be an exposure begun before the wheel
   * turned. Kept for LIVE_DARK_KEEP_MS; null when the wheel has no dark slot.
   */
  async function liveDark(gain: number, o: ProbeShot, notes: string[]): Promise<string | null> {
    const kept = liveDarks.get(gain) ?? readKept(gain);
    if (kept && Date.now() - kept.at < LIVE_DARK_KEEP_MS && fs.existsSync(kept.file)) return kept.file;
    const w = await wheel();
    const slot = slotOf(w.slots, 'dark');
    if (slot < 0) {
      notes.push(`the wheel has no dark slot (${w.slots.join(', ') || 'none reported'}): the live subs are referenced to the scope's saved darks`);
      return null;
    }
    o.progress('a live dark through the wheel\'s dark slot (the reference for the live subs)');
    await setSeestarFilter(scope, w.slots[slot], { keepFocus: false });
    await scope.setGain(gain);
    await scope.setExposure({ continuousMs: LIVE_DARK_MS }, 'tele');
    let best: { frame: Awaited<ReturnType<Seestar['grabRaw']>>; level: number } | null = null;
    await scope.withFullRes('tele', 'a live dark (quality probe)', async () => {
      const changedAt = Date.now();
      for (let n = 0; n < 2; ) {
        if (o.signal.aborted) throw new Error('cancelled');
        const f = await scope.grabRaw('tele');
        if (f.header.imgType !== IMG_TYPE.preview || f.at < changedAt) continue;
        n++;
        const px = framePixels(f.payload, f.header.width * f.header.height * 2, `raw frame of ${f.payload.length} B`);
        const level = sampleMedian(px);
        if (!best || level < best.level) best = { frame: f, level };
      }
    });
    const b = best as { frame: Awaited<ReturnType<Seestar['grabRaw']>>; level: number } | null;
    if (!b) return null;
    const { width, height } = b.frame.header;
    const px = framePixels(b.frame.payload, width * height * 2, `raw frame of ${b.frame.payload.length} B`);
    const dir = path.join(config.paths.data, 'live-darks');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${scope.state.device.serial ?? 'seestar'}_tele_g${gain}_${width}x${height}.fit`);
    fs.writeFileSync(
      file,
      bayerFits(px, width, height, {
        CREATOR: `ZWO ${scope.state.device.model ?? 'Seestar'} via Astrocontroller (live dark)`,
        IMAGETYP: 'Bias',
        'DATE-OBS': new Date(b.frame.at).toISOString().replace('Z', ''),
        EXPTIME: LIVE_DARK_MS / 1000,
        GAIN: gain,
        FILTER: 'dark',
        BAYERPAT: 'GRBG',
      }),
    );
    liveDarks.set(gain, { file, at: Date.now() });
    log.info(`live dark at gain ${gain}: level ${Math.round(b.level)} ADU (${path.basename(file)})`);
    notes.push(`referenced to a live dark (wheel on dark, ${LIVE_DARK_MS / 1000}s, level ${Math.round(b.level)} ADU)`);
    return file;
  }

  /** a live dark kept from an earlier run of the app (the newest of this scope and gain) */
  function readKept(gain: number): { file: string; at: number } | null {
    try {
      const dir = path.join(config.paths.data, 'live-darks');
      const name = fs.readdirSync(dir).find((n) => n.startsWith(`${scope.state.device.serial ?? 'seestar'}_tele_g${gain}_`));
      if (!name) return null;
      const file = path.join(dir, name);
      return { file, at: fs.statSync(file).mtimeMs };
    } catch {
      return null;
    }
  }

  return {
    busy() {
      const st = scope.state;
      if (!st.connected || st.released) return 'the Seestar is not connected';
      if (st.mount.parked) return 'the arm is parked';
      if (scope.isStacking()) return 'a stack is running: stop_stacking first (test cohorts are shot before the stack)';
      return null;
    },

    async shoot(o: ProbeShot) {
      const notes: string[] = [];
      const before = { wheel: await wheel().catch(() => null), gain: await scope.cameraGain('tele'), liveMs: await scope.liveExposureMs('tele').catch(() => null) };
      const gain = stackGain();
      /** the wheel slot this point put in: only that is put back (a filter someone chose since stays) */
      let ownSlot: number | null = null;
      try {
        await scope.ensureLiveView();
        // the reference first: the wheel goes to the dark slot and back (the focus stays: neither
        // move is between two filters)
        const dark = before.wheel?.slots.length ? await liveDark(gain, o, notes) : null;
        const now = dark ? await wheel().catch(() => before.wheel) : before.wheel;
        // the filter
        if (now?.slots.length) {
          const i = slotOf(now.slots, o.filter);
          if (i < 0) throw new Error(`no filter ${o.filter} in the wheel (${now.slots.join(', ')})`);
          // settled, and the focus carried over by the measured filter offset (filters.ts)
          if (now.position !== i) {
            const c = await setSeestarFilter(scope, now.slots[i]);
            if (c.focus) notes.push(c.focus);
          }
          ownSlot = i;
        }
        await scope.setGain(gain);
        await scope.setExposure({ continuousMs: o.subS * 1000 }, 'tele');
        const held = await scope.liveExposureMs('tele').catch(() => null);
        if (held !== null && Math.abs(held - o.subS * 1000) > 1) {
          notes.push(`the live view holds ${held / 1000}s, not ${o.subS}s: shot as a short stack, deleted from the scope after`);
          return await stacked(o, notes);
        }
        const files: string[] = [];
        /** the live view exposes for much less than the point's sub (its counter runs too fast) */
        const short: { exposedS: number | null } = { exposedS: null };
        // at bin 1, the bin a stack runs at: a probe at another bin measures subs the scope never
        // collects and has no dark master of its size (2026-11-14 C 34: "MasterDark … is 1080×1920,
        // the sub 2160×3840" while stacks ran at bin 2; 2026-11-17 the reverse)
        await scope.withFullRes('tele', 'a quality probe', async () => {
          // a frame that began exposing before the change (its arrival less than one sub after it) is
          // the old settings' — skipped by its time, so no whole sub is thrown away
          const changedAt = Date.now();
          // a bin-1 RAW frame is 16.6 MB: ~140 s over a slow ZWO tunnel (0.12 MB/s, 2026-11-29)
          const until = Date.now() + (o.count + 1) * (o.subS * 1000 + RAW_TRANSFER_MS);
          let prev: { id: number; at: number } | null = null;
          while (files.length < o.count && Date.now() < until) {
            if (o.signal.aborted) throw new Error('cancelled');
            // up to two exposures begun before the switch to RAW come first and are skipped, then a whole
            // one, before its first byte (a picture already coming in is waited for past this, see the
            // image link). 2026-12-24, S50 Pro: at 60 s a frame to skip came after 132 s of 180
            const f = await unlessAborted(scope.grabRaw('tele', 3 * o.subS * 1000 + 60_000), o.signal);
            if (f.header.imgType !== IMG_TYPE.preview || f.at < changedAt + o.subS * 1000 - 1500) continue;
            // the counter goes up once per exposure: frames that many exposures apart, that long apart,
            // say how long the view really exposes (the FITS below is stamped with the asked length)
            if (prev && f.header.imageId !== LIVE_IMAGE_ID && prev.id !== LIVE_IMAGE_ID) {
              const n = idDiff(f.header.imageId, prev.id);
              if (n > 0) {
                const exposedS = (f.at - prev.at) / 1000 / n;
                if (exposedS < MIN_EXPOSED_SHARE * o.subS) {
                  short.exposedS = exposedS;
                  return;
                }
              }
            }
            if (f.header.imageId !== LIVE_IMAGE_ID) prev = { id: f.header.imageId, at: f.at };
            const { width, height } = f.header;
            const px = framePixels(f.payload, width * height * 2, `raw frame of ${f.payload.length} B`);
            const st = scope.state;
            const file = path.join(o.dir, `probe_${o.filter}_${o.subS}s_${String(files.length + 1).padStart(2, '0')}.fit`);
            fs.writeFileSync(
              file,
              bayerFits(px, width, height, {
                CREATOR: `ZWO ${st.device.model ?? 'Seestar'} via Astrocontroller (quality probe)`,
                IMAGETYP: 'Light',
                'DATE-OBS': new Date(f.at - o.subS * 1000).toISOString().replace('Z', ''),
                EXPTIME: o.subS,
                GAIN: gain,
                FILTER: o.filter,
                BAYERPAT: 'GRBG',
                XBINNING: scope.fullWidth('tele') && width < scope.fullWidth('tele') ? Math.round(scope.fullWidth('tele') / width) : 1,
                YBINNING: scope.fullWidth('tele') && width < scope.fullWidth('tele') ? Math.round(scope.fullWidth('tele') / width) : 1,
                ...(st.mount.raHours !== undefined && st.mount.decDeg !== undefined ? { RA: Math.round(st.mount.raHours * 15 * 1e5) / 1e5, DEC: Math.round(st.mount.decDeg * 1e5) / 1e5 } : {}),
                ...(st.focus.position !== undefined ? { FOCUSPOS: st.focus.position } : {}),
                OBJECT: o.target,
              }),
            );
            files.push(file);
            o.progress(`${o.filter} ${o.subS}s: sub ${files.length}/${o.count}`);
          }
        });
        const shortBy = short.exposedS;
        if (shortBy !== null) {
          for (const f of files) fs.rmSync(f, { force: true });
          notes.push(`the live view exposes ~${shortBy.toFixed(1)}s a frame, not ${o.subS}s (its frame counter): shot as a short stack, deleted from the scope after`);
          log.warn(`quality probe: the tele's live view exposes ~${shortBy.toFixed(1)}s a frame though ${o.subS}s was set; shooting the point as a short stack`);
          return await stacked(o, notes);
        }
        return {
          files,
          how: `${files.length} raw sub(s) off the live view at ${o.subS}s, gain ${gain}`,
          notes,
          ...(dark ? { reference: { files: [dark], from: `a live dark through the wheel's dark slot (${path.basename(dark)})` } } : {}),
        };
      } finally {
        await putBack(before, gain, ownSlot);
      }
    },
  };

  /**
   * What the point changed goes back as it was, but only what still holds the point's own value, and
   * nothing under a stack: a point that outlived its job put LP back on the wheel 2 min into a stack
   * shot for IRCUT (2026-12-12 S30 Pro IC 1396).
   */
  async function putBack(before: { wheel: Awaited<ReturnType<typeof seestarWheel>> | null; gain?: number; liveMs: number | null }, ownGain: number, ownSlot: number | null): Promise<void> {
    if (scope.isStacking()) {
      log.warn('quality probe: a stack started during the point; the wheel, gain and live exposure are left as the stack has them');
      return;
    }
    await scope.setExposure({ continuousMs: before.liveMs ?? 1000 }, 'tele').catch((e) => log.warn(`live exposure not put back: ${errMsg(e)}`));
    // only when the gain is still this point's own (someone may have set another since)
    if (before.gain !== undefined && before.gain !== ownGain && (await scope.cameraGain('tele')) === ownGain) await scope.setGain(before.gain).catch((e) => log.warn(`gain not put back: ${errMsg(e)}`));
    const back = before.wheel?.position;
    if (back === null || back === undefined || before.wheel?.slots[back] === undefined || ownSlot === null || ownSlot === back) return;
    const now = await seestarWheel(scope).catch(() => null);
    if (now?.position !== ownSlot) {
      log.info(`quality probe: the wheel is not on the point's ${before.wheel.slots[ownSlot] ?? ownSlot} any more (${now?.position !== null && now?.position !== undefined ? now.slots[now.position] : 'unknown'}): left where it was put`);
      return;
    }
    await setSeestarFilter(scope, before.wheel.slots[back]).catch((e) => log.warn(`filter wheel not put back: ${errMsg(e)}`));
  }

  /** The fallback: a short stack at the point's sub, its subs copied off, its session deleted. */
  async function stacked(o: ProbeShot, notes: string[]) {
    if (!media) throw new Error('the scope\'s storage is not reachable: cannot fetch a stacked probe');
    const startedAt = Date.now();
    await scope.setExposure({ stackMs: o.subS * 1000 }, 'tele');
    await scope.startStack(true);
    try {
      const until = Date.now() + o.count * (o.subS * 1000 + 5_000) + STACK_SLACK_MS;
      while (Date.now() < until && (scope.state.stack.stacked ?? 0) + (scope.state.stack.dropped ?? 0) < o.count) {
        if (o.signal.aborted) throw new Error('cancelled');
        await sleep(POLL_MS);
      }
    } finally {
      await scope.stopStack().catch((e) => log.warn(`probe stack not stopped: ${errMsg(e)}`));
    }
    await sleep(5_000);
    const s = await deviceLibrary().resolveSession('latest');
    const began = s.startedAt ? Date.parse(s.startedAt) : NaN;
    if (Number.isFinite(began) && began < startedAt - 120_000) throw new Error(`the newest session on the scope (${s.folder}) is older than the probe: it saved no subs (the Seestar must keep its sub-frames)`);
    const subs = (await media.storage.sessionSubs(s.folder)).slice(-o.count);
    const files: string[] = [];
    for (const p of subs) {
      const dev = p.startsWith('/') ? p : `/SEESTAR/${p}`;
      const file = path.join(o.dir, path.basename(p));
      fs.writeFileSync(file, await deviceLibrary().album.fetch(dev, FILE_MAX_BYTES));
      files.push(file);
    }
    const del = await deviceLibrary().deleteSession(s).catch((e) => ({ deleted: false, note: errMsg(e) }));
    if (!del.deleted) notes.push(`the probe stack ${s.folder} could not be deleted from the scope: ${del.note ?? 'unknown'} — delete it by hand`);
    return { files, how: `a ${files.length}-sub stack at ${o.subS}s, copied off and deleted from the scope`, notes };
  }
}
