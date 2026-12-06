/**
 * The Dwarf's test cohorts for the collection quality engine (astro/acquisition/probe.ts). The
 * Dwarf has no raw single shot in DSO mode (its photos are processed JPEGs), so a point is a short
 * tele stack at the point's exposure, gain and filter, stopped once its subs are on the SD card:
 * they are copied into the job's temp folder, and the stack's whole session (subs, stack, album
 * entry) is then deleted from the scope, so no DWARF_RAW dataset is left and nothing reaches the
 * journal (it ignores stacks while a probe runs) or the transfers.
 *
 * The session is finished (go live, the official app's Finish) and listed in the album before it is
 * copied and deleted. Deleted unfinished, the firmware kept it open: the next stack start's go live
 * finished a folder that was gone, and the astro service answered -11501 ASTRO_FUNCTION_BUSY or
 * stacked without saving a sub until it was recovered (the Dwarf mini, 2026-12-05: every delete
 * "refused, no album entry found", then every following point failed).
 *
 * The stack is started forced: the firmware otherwise refuses it when its dark master was taken at
 * another sensor temperature (-11530, seen 2026-11-13 on C 20) or is missing, and the probe only
 * wants the raw subs (they are saved uncalibrated either way; the analysis reads the dark itself).
 */
import fs from 'node:fs';
import path from 'node:path';
import { errMsg, logger } from '../../log.js';
import { deviceLibrary } from '../../library/device-library.js';
import type { ProbeDriver, ProbeShot } from '../../astro/acquisition/probe.js';
import { dwarfSessionSubs } from './acquisition.js';
import { listDir } from './ftp.js';
import { resolveFilter } from './controller/util.js';
import type { Dwarf } from './device.js';

const log = logger('dwarf.probe');

const POLL_MS = 2_000;
/** beyond the subs' exposures: the start (mode switch, settle after a stop), the first frame's reference, read-out */
const START_SLACK_MS = 90_000;
const FILE_MAX_BYTES = 64 * 1024 * 1024;
/** the session folder appears on the card a little after the stop */
const AFTER_STOP_MS = 5_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** how long the subs may take to appear on the card once the stack has counted them */
const SAVE_WAIT_MS = 60_000;
/** how long a finished session may take to appear in the album (it is deleted through its entry) */
const ALBUM_WAIT_MS = 30_000;
const ASTRO_MEDIA = 4;

async function astronomyFolders(): Promise<string[]> {
  return (await listDir('/Astronomy')).filter((f) => f.isDir).map((f) => f.name);
}

/** The exposure a Dwarf session folder is named for (…_EXP_15_GAIN_60_…), seconds; null when it says none. */
export function sessionExposureS(folder: string): number | null {
  const v = Number(folder.match(/_EXP_([\d.]+)_GAIN_/)?.[1]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** The newest session folder new since `before` (the probe's own), or null when the stack saved none. */
async function newSession(before: Set<string>): Promise<string | null> {
  const fresh = (await astronomyFolders().catch(() => [] as string[])).filter((n) => !before.has(n) && n.startsWith('DWARF_RAW_TELE_'));
  // the folder names end with the start time (…_2026-12-05-19-58-53-758): the newest sorts last
  return fresh.sort((a, b) => (a.slice(-23) < b.slice(-23) ? -1 : 1)).at(-1) ?? null;
}

/** Until the album lists the session (true), or ALBUM_WAIT_MS passes (false). */
async function albumLists(folder: string, signal: AbortSignal): Promise<boolean> {
  const until = Date.now() + ALBUM_WAIT_MS;
  while (Date.now() < until && !signal.aborted) {
    const items = await deviceLibrary().album.list(ASTRO_MEDIA, 0, 10).catch(() => []);
    if (items.some((i) => i.filePath.includes(`/${folder}`))) return true;
    await sleep(3_000);
  }
  return false;
}

const FITS_CARD = 80;
const FITS_BLOCK = 2880;

/** The filter a Dwarf sub's name says it was shot through ("LBN 534_90s50_Duo-Band_20261205-…"), null when it names none. */
export function subNameFilter(name: string): string | null {
  return /_\d+(?:\.\d+)?s\d+_(.+?)_\d{8}-\d+/.exec(name)?.[1] ?? null;
}

const filterIndex = (v: string | null | undefined): number | null => {
  if (!v) return null;
  try {
    return resolveFilter(v.trim());
  } catch {
    return null;
  }
};

/** The header's FILTER card: its value and byte offset, the END card's offset and the header's length. */
function filterCard(buf: Buffer): { value: string | null; at: number | null; end: number; headerLen: number } {
  for (let i = 0; i + FITS_CARD <= buf.length; i += FITS_CARD) {
    const key = buf.toString('latin1', i, i + 8).trimEnd();
    if (key === 'END') {
      let at: number | null = null;
      let value: string | null = null;
      for (let j = 0; j < i; j += FITS_CARD) {
        if (buf.toString('latin1', j, j + 8).trimEnd() === 'FILTER') {
          at = j;
          value = /=\s*'([^']*)'/.exec(buf.toString('latin1', j, j + FITS_CARD))?.[1]?.trim() ?? null;
        }
      }
      return { value, at, end: i, headerLen: Math.ceil((i + FITS_CARD) / FITS_BLOCK) * FITS_BLOCK };
    }
  }
  return { value: null, at: null, end: -1, headerLen: 0 };
}

/**
 * Check a copied sub was shot through the filter asked for. Its name (the firmware's own label) is
 * the witness: another filter there fails the point. A header that disagrees with a name that
 * agrees is the header's fault and is corrected in the copy, so the sample is filed under the filter
 * it was shot through (the Dwarf mini, fw 1.1.5.19, 2026-12-05: Duo-Band points filed as Astro at a
 * sky of 22.5 mag/arcsec², no broadband sky at this site). Returns a note when it corrected one.
 */
export function checkSubFilter(file: string, asked: string): string | null {
  const want = filterIndex(asked);
  if (want === null) return null;
  const name = subNameFilter(path.basename(file));
  const byName = filterIndex(name);
  if (byName !== null && byName !== want) throw new Error(`the scope shot through ${name}, not the ${asked} asked for (${path.basename(file)}): the point is not measured`);
  const buf = fs.readFileSync(file);
  const card = filterCard(buf);
  if (filterIndex(card.value) === want) return null;
  if (byName === null) throw new Error(`the sub's header says filter ${card.value ?? '(none)'} and its name none, not the ${asked} asked for (${path.basename(file)}): the point is not measured`);
  const text = `FILTER  = ${`'${asked}'`.padEnd(20)} / selected filter`.padEnd(FITS_CARD).slice(0, FITS_CARD);
  if (card.at !== null) buf.write(text, card.at, 'latin1');
  else if (card.end >= 0 && card.end + 2 * FITS_CARD <= card.headerLen) {
    buf.write(text, card.end, 'latin1');
    buf.write('END'.padEnd(FITS_CARD), card.end + FITS_CARD, 'latin1');
  } else throw new Error(`the sub's header has no FILTER card and no room for one (${path.basename(file)}): the point is not measured`);
  fs.writeFileSync(file, buf);
  return `${path.basename(file)}: its header said filter ${card.value ?? '(none)'}, its name and the request ${asked}: the copy's header corrected`;
}

/** Until a session folder new since `before`, of this point's exposure and gain, holds `frames` subs. */
async function waitForSubs(before: Set<string>, o: ProbeShot, frames: number): Promise<void> {
  const re = new RegExp(`^DWARF_RAW_TELE_.*_EXP_${String(o.subS).replace('.', '\\.')}_GAIN_${o.gain}_`);
  const until = Date.now() + SAVE_WAIT_MS;
  while (Date.now() < until && !o.signal.aborted) {
    try {
      const fresh = (await astronomyFolders()).filter((n) => !before.has(n) && re.test(n));
      for (const f of fresh) if ((await dwarfSessionSubs(f)).length >= frames) return;
    } catch (e) {
      log.debug(`probe: card not listed: ${errMsg(e)}`);
    }
    await sleep(3_000);
  }
  log.warn(`probe: the ${o.subS}s gain ${o.gain} subs did not appear on the card within ${SAVE_WAIT_MS / 1000}s; stopping the stack anyway`);
}

export function dwarfProbeDriver(dwarf: Dwarf): ProbeDriver {
  return {
    busy() {
      const st = dwarf.state;
      if (!st.connected || st.released) return 'the Dwarf is not connected';
      if (st.stacking.tele.state === 'running') return 'a tele stack is running: live_stacking action=stop first (test cohorts are shot before the stack)';
      if (st.darkCapture && /running|capturing/.test(String((st.darkCapture as { state?: string }).state ?? ''))) return 'dark frames are being taken';
      return null;
    },

    async shoot(o: ProbeShot) {
      const notes: string[] = [];
      const startedAt = Date.now();
      // one more frame than needed: the stacker's first is its reference. A 1-frame stack never
      // counts a frame nor saves a sub (2026-11-14 C 20: 220 s of a 120 s 1-frame stack, no session on the card)
      const frames = o.count + 1;
      // forced: the probe needs the raw subs, never the Dwarf's own dark-calibrated stack, so a dark
      // master of another sensor temperature (-11530) or none of this pair must not refuse it
      const before = new Set(await astronomyFolders().catch(() => [] as string[]));
      await dwarf.startStackingWith('tele', { exposure: o.subS, gain: o.gain, filter: o.filter, frames, force: true, startedBy: 'agent' });
      const shotStart = Date.now();
      let counted = false;
      try {
        const until = shotStart + frames * (o.subS * 1000 + 3_000) + START_SLACK_MS;
        let last = -1;
        while (Date.now() < until) {
          if (o.signal.aborted) throw new Error('cancelled');
          const tele = dwarf.state.stacking.tele;
          // a count is only this stack's once its exposures can have elapsed: the firmware repeats
          // the previous stack's last progress after a start (2026-11-13 C 20: "sub 1/1" 9 s into a
          // 90 s sub, the stack stopped before it saved anything)
          const possible = Math.floor((Date.now() - shotStart) / (o.subS * 1000));
          const n = Math.min(tele.currentCount ?? 0, possible);
          if (n !== last) {
            last = n;
            if (n) o.progress(`${o.filter} gain ${o.gain} ${o.subS}s: sub ${n}/${frames}`);
          }
          if (n >= frames) {
            counted = true;
            break;
          }
          // a stack that ends before its exposures can have elapsed is the start settling, not the end
          if (tele.state !== 'running' && Date.now() - shotStart > Math.max(30_000, o.subS * 1000)) break;
          await sleep(POLL_MS);
        }
        // the count comes when a frame is taken, before the firmware writes it: a stop then leaves no
        // session on the card (2026-11-14 C 20, 1-sub 120s point: 0 subs). Wait for the subs themselves.
        if (counted) await waitForSubs(before, o, o.count);
      } finally {
        if (dwarf.state.stacking.tele.state === 'running') await dwarf.stopStacking('tele', true).catch((e) => log.warn(`probe stack not stopped: ${errMsg(e)}`));
      }
      await sleep(AFTER_STOP_MS);
      // finished before anything is copied or deleted: an unfinished session deleted from under the
      // firmware left its astro service busy (see the module comment)
      await dwarf.finishStackSession('tele', 'the probe copies and deletes its session');
      const folder = await newSession(before);
      if (!folder) throw new Error(`no new session on the card since the probe began (${Math.round((Date.now() - startedAt) / 1000)} s ago): the stack saved no subs`);
      const s = await deviceLibrary().resolveSession(folder);
      const listed = await albumLists(s.folder, o.signal);
      if (!listed) log.warn(`probe: the session ${s.folder} is not in the album ${ALBUM_WAIT_MS / 1000} s after it was finished; deleting it by its folder`);
      // the firmware can acknowledge an exposure and stack at another: the Mini's 1 s points were shot
      // at 15 s (session EXP_15) and recorded as 1 s, their sky 15× too bright (2026-11-26)
      const shotAt = sessionExposureS(s.folder);
      if (shotAt !== null && Math.abs(shotAt - o.subS) > 0.01 * o.subS) {
        await deviceLibrary().deleteSession(s).catch(() => undefined);
        throw new Error(`the scope stacked at ${shotAt}s, not the ${o.subS}s asked for (session ${s.folder}): the point is not measured`);
      }
      const subs = (await dwarfSessionSubs(s.folder)).slice(-o.count);
      const files: string[] = [];
      try {
        for (const p of subs) {
          const file = path.join(o.dir, path.basename(p));
          fs.writeFileSync(file, await deviceLibrary().album.fetch(p, FILE_MAX_BYTES));
          files.push(file);
          const fixed = checkSubFilter(file, o.filter);
          if (fixed) {
            log.warn(`probe: ${fixed}`);
            if (!notes.some((n) => n.startsWith('a sub header'))) notes.push(`a sub header named the wrong filter and was corrected in the copy: ${fixed}`);
          }
        }
      } finally {
        const del = await deviceLibrary().deleteSession(s).catch((e) => ({ deleted: false, note: errMsg(e) }));
        if (!del.deleted) notes.push(`the probe session ${s.folder} could not be deleted from the card: ${del.note ?? 'unknown'} — delete it (delete_album_items) so it is not transferred`);
      }
      return { files, how: `a ${frames}-sub stack at ${o.subS}s, gain ${o.gain}, ${o.filter}: ${files.length} sub(s) copied, the session deleted from the card`, notes };
    },
  };
}
