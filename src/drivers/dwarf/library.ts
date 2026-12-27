/**
 * The Dwarf 3's storage for the library: its SD card over FTP (sessions under /Astronomy, the
 * calibration masters under /Astronomy/CALI_FRAME) and its album HTTP API.
 */
import path from 'node:path';
import { config } from '../../config.js';
import { errMsg, logger } from '../../log.js';
import { downloadFiles, downloadOne, listDir, localSize, withLister, type FtpEntry } from './ftp.js';
import { cardRoot, isCardRooted, stripCardRoot } from './http/client.js';
import type { CaptureCheck, DeviceLibrary } from '../../library/device-library.js';
import type { TelescopeState } from './controller/state.js';
import { isTransferredFolder, parseSessionFolder, type DeviceSession, type DeviceSessionEntry } from '../../library/sessions.js';

const log = logger('library');

const CALIBRATION_KINDS = ['dark', 'flat', 'bias'] as const;
const isFits = (name: string) => name.toLowerCase().endsWith('.fits');
/** stacked-16_*.fits is the scope's own stack; failed_*.fits (kept) are subs its stacker rejected. */
const isSub = (e: Pick<FtpEntry, 'name'>) => isFits(e.name) && !e.name.startsWith('stacked');
const newestFirst = (a: DeviceSession, b: DeviceSession) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '');
const album = () => import('./http.js');

async function listSessions(withCounts: boolean): Promise<{ sessions: DeviceSessionEntry[]; otherFolders: string[] }> {
  return withLister(async (list) => {
    const dirs = (await list('/Astronomy')).filter((e) => e.isDir);
    const sessions: DeviceSessionEntry[] = [];
    const otherFolders: string[] = [];
    for (const d of dirs) {
      const s = parseSessionFolder(d.name);
      if (!s) {
        otherFolders.push(d.name);
        continue;
      }
      const entry: DeviceSessionEntry = { ...s, transferred: isTransferredFolder(s.folder) };
      if (withCounts) {
        const files = await list(s.path).catch((err) => {
          log.debug(`could not list ${s.path}: ${errMsg(err)}`);
          return [] as FtpEntry[];
        });
        entry.fitsCount = files.filter((f) => isFits(f.name)).length;
        entry.sizeMB = Math.round(files.reduce((a, f) => a + f.size, 0) / 1e6);
      }
      sessions.push(entry);
    }
    sessions.sort(newestFirst);
    return { sessions, otherFolders };
  });
}

/**
 * Where an album file lands: Astronomy/… mirrors the card, anything else goes to _photos/<day>.
 * Throws for a path that would leave the library.
 */
function albumLocalPath(devicePath: string, day: string): string {
  const rel = stripCardRoot(devicePath.replace(/\\/g, '/')).replace(/^\/+/, '');
  const parts = rel.split('/');
  if (!rel || parts.some((p) => p === '..' || p === '.' || p === '')) throw new Error(`bad device path ${devicePath}`);
  const root = path.resolve(config.paths.library);
  const local = parts[0] === 'Astronomy' ? path.resolve(root, ...parts) : path.resolve(root, '_photos', day, parts[parts.length - 1]);
  const inside = path.relative(root, local);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) throw new Error(`bad device path ${devicePath}`);
  return local;
}

/** a stopped stack still finishes its last frame (~14 s) */
const LAST_FRAME_MS = 30_000;

/** While a camera stacks, its newest session is the one being written (each start makes a new folder). */
export const dwarfCaptureCheck =
  (state: () => Pick<TelescopeState, 'connected' | 'stacking'>, list = () => listSessions(false)): CaptureCheck =>
  async (s) => {
    const st = state();
    if (!st.connected) return 'the telescope is not connected, so whether it is still being captured is not known';
    const stack = st.stacking[s.camera];
    const over = stack.state === 'idle' || (stack.state === 'stopped' && Date.now() - (stack.stoppedAt ?? 0) > LAST_FRAME_MS);
    if (over) return null;
    const newest = (await list()).sessions.find((x) => x.camera === s.camera);
    return !newest || newest.folder === s.folder ? 'it is still being captured' : null;
  };

/** Why a session on the card is not whole in `dir`, or null when every file of it is. */
export function notCopied(listed: FtpEntry[], dir: string): string | null {
  // the copy takes the files of the session folder itself; the scope's thumbnails are no loss
  const sub = listed.find((e) => e.isDir && e.name !== '.' && e.name !== '..' && !/thumb/i.test(e.name));
  if (sub) return `it holds a folder that is not copied (${sub.name})`;
  const files = listed.filter((e) => !e.isDir);
  if (!files.length) return 'the telescope lists no files in it';
  const missing = files.filter((f) => localSize(path.join(dir, f.name)) !== f.size);
  return missing.length ? `${missing.length} of ${files.length} file(s) on the telescope are not whole in the library (${missing[0].name})` : null;
}

export const dwarfLibrary: DeviceLibrary = {
  get label() {
    return cardRoot() === '/DWARF_mini' ? 'DWARFLAB Dwarf mini' : 'DWARFLAB Dwarf 3';
  },
  listSessions,
  async resolveSession(folderOrLatest) {
    if (folderOrLatest === 'latest') {
      const { sessions } = await listSessions(false);
      if (!sessions[0]) throw new Error('no astronomy sessions on the telescope');
      return sessions[0];
    }
    const folder = folderOrLatest.replace(/\/+$/, '').replace(/^.*\/(?=DWARF_RAW_)/, '');
    const s = parseSessionFolder(folder);
    if (!s || !s.folder.startsWith('DWARF_RAW_')) throw new Error(`not a DWARF session folder: ${folderOrLatest}`);
    return s;
  },
  async copySession(s, o, onProgress, signal) {
    const dest = path.join(config.paths.library, s.folder);
    const plan: Array<{ remoteDir: string; localDir: string; filter?: (e: FtpEntry) => boolean; optional?: boolean }> = [
      { remoteDir: s.path, localDir: dest, filter: (e) => o.includeSubframes || !isSub(e) },
    ];
    if (o.includeCalibration) {
      const cam = s.camera === 'wide' ? 'cam_1' : 'cam_0';
      for (const kind of CALIBRATION_KINDS) {
        // a camera without masters of one kind is normal
        plan.push({ remoteDir: `/Astronomy/CALI_FRAME/${kind}/${cam}`, localDir: path.join(config.paths.library, 'CALI_FRAME', kind, cam), optional: true });
      }
    }
    const res = await downloadFiles(plan, onProgress, signal);
    return { ...res, calibrationDir: o.includeCalibration ? path.join(config.paths.library, 'CALI_FRAME') : null };
  },
  isSessionLight: (s, remote) => remote.startsWith(`${s.path}/`) && isSub({ name: path.posix.basename(remote) }),
  async deleteSession(s, o = {}) {
    if (o.copiedTo) {
      const why = notCopied(await listDir(s.path), o.copiedTo);
      if (why) return { deleted: false, note: why };
    }
    const [r] = await (await album()).deleteMedia([{ filePath: `${cardRoot()}${s.path}`, mediaType: 4 }]);
    return { deleted: r.deleted, ...(r.note ? { note: r.note } : {}) };
  },
  async deleteCopied(devicePath, localFile) {
    const h = await album();
    const mediaType = devicePath.split('/').at(-2) === 'Normal_Photos' ? 1 : h.mediaTypeOfPath(devicePath);
    // the device deletes the folder a session's, burst's or panorama's file is in, with everything else there
    if (mediaType !== 1 && mediaType !== 2) return { deleted: false, note: 'only single photos and videos are deleted by themselves' };
    const name = path.posix.basename(devicePath);
    const stem = (n: string) => n.replace(/\.[^.]+$/, '');
    const listed = (await listDir(path.posix.dirname(devicePath))).filter((e) => !e.isDir);
    const file = listed.find((e) => e.name === name);
    if (!file) return { deleted: false, note: 'the telescope no longer lists it' };
    if (localSize(localFile) !== file.size) return { deleted: false, note: 'the library copy is not the same size' };
    // the same shot in another format may go with its album entry
    const twin = listed.find((e) => e.name !== name && stem(e.name) === stem(name));
    if (twin) return { deleted: false, note: `${twin.name} belongs to it` };
    const [r] = await h.deleteMedia([{ filePath: devicePath, mediaType }]);
    return { deleted: r.deleted, ...(r.note ? { note: r.note } : {}) };
  },
  downloadOne,
  albumLocalPath,
  album: {
    counts: async () => (await album()).getMediaCounts(),
    list: async (type, page, size) => (await album()).listMedia(type, page, size),
    isDevicePath: (p) => isCardRooted(p) && p.split('/').length > 2 && !p.split('/').some((s) => s === '..' || s === '.'),
    fetch: async (p, maxBytes) => {
      const h = await album();
      return h.fetchFile(p, h.FILE_TIMEOUT_MS, maxBytes);
    },
    stream: async (p, signal) => (await album()).openFile(p, signal),
    delete: async (items) => (await album()).deleteMedia(items),
  },
};
