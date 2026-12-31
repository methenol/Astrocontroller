/** The album: media counts and listings, and deleting items. */
import { call } from './client.js';

export const MEDIA_TYPES: Readonly<Record<number, string>> = Object.freeze({
  0: 'all',
  1: 'photo',
  2: 'video',
  3: 'burst',
  4: 'astro',
  5: 'panorama',
});

const ASTRO_MEDIA = 4;
const PHOTO_MEDIA = 1;

export interface MediaItem {
  fileName: string;
  filePath: string;
  fileSize: number;
  mediaType: number;
  modificationTime: number;
  thumbnailPath?: string;
  camId?: number;
  astroTargetName?: string;
  astroSubType?: number;
  subType?: number;
  astroImageDetails?: { srcDir?: string; shotsStacked?: number; shotsTaken?: number; totalExp?: number; params?: Record<string, unknown>; [k: string]: unknown };
  exifInfo?: Record<string, unknown>;
  [k: string]: unknown;
}

export const getMediaCounts = (): Promise<Array<{ mediaType: number; count: number }>> => call('POST', '/album/list/mediaCounts');

/**
 * Listing "all" (type 0) takes the Dwarf 3 7-8 s with ~11,000 items on the card (2026-11-28; one type
 * alone answers in ~0.07 s); with thumbnails being fetched alongside it, the usual 15 s ran out.
 */
const LIST_TIMEOUT_MS = 45_000;

/** One page of the album. With nothing to list the device answers `data: null`, not an empty list (2026-12-30, both Dwarfs). */
export const listMedia = async (mediaType: number, pageIndex = 0, pageSize = 20): Promise<MediaItem[]> =>
  (await call<MediaItem[] | null>('POST', '/album/list/mediaInfos', { mediaType, pageIndex, pageSize }, LIST_TIMEOUT_MS)) ?? [];

export interface DeleteOutcome {
  filePath: string;
  deleted: boolean;
  /** why it was not deleted, or what was assumed */
  note?: string;
}

interface DeleteEntry {
  mediaType: number;
  filePath: string;
  fileName: string;
  subType: number;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** A capture session folder (DWARF_RAW_<camera>_…), or a file directly in one. */
const SESSION_FOLDER = /^DWARF_RAW_(TELE|WIDE)_/;

/**
 * The session folder an astro path names: the folder itself or its stacked image. The device's
 * lookup by path does not find the sessions' album entries (2026-10-13: every DWARF_RAW_ session
 * answered null, and a delete sent as a photo removed only stacked.jpg and left the FITS).
 */
export function astroSessionOf(filePath: string): string | undefined {
  const parts = filePath.split('/').filter(Boolean);
  if (parts.at(-1) && SESSION_FOLDER.test(parts.at(-1)!)) return parts.at(-1);
  if (parts.at(-2) && SESSION_FOLDER.test(parts.at(-2)!)) return parts.at(-2);
  return undefined;
}

/**
 * Refuses a path under Astronomy/ that is not inside a session folder: the folder itself, CALI_FRAME
 * (the calibration masters) or anything else there is never an album item, and the device's astro
 * delete removes the package folder a path is in.
 */
function assertDeletable(filePath: string, opts: { folderOk?: boolean } = {}): void {
  const parts = filePath.split('/').filter(Boolean);
  const at = parts.indexOf('Astronomy');
  if (at === -1) return;
  if (parts.some((p) => p === '..' || p === '.')) throw new Error(`refused to delete ${filePath}: not a plain album path. Nothing was deleted.`);
  // folderOk: the session folder itself, which is sent as its stacked image (deleteEntry)
  const inSession = parts.length >= at + (opts.folderOk ? 2 : 3) && SESSION_FOLDER.test(parts[at + 1]);
  if (!inSession) throw new Error(`refused to delete ${filePath}: only a file inside an Astronomy/DWARF_RAW_… session folder can be deleted (its album entry, e.g. …/<session>/stacked.jpg); Astronomy itself and CALI_FRAME never. Nothing was deleted.`);
}

/** The media type a card path's folder holds (the Dwarf 3's /DWARF3/<folder>/…); undefined for any other. */
export function mediaTypeOfPath(filePath: string): number | undefined {
  const parts = filePath.split('/').filter(Boolean);
  if (astroSessionOf(filePath) || parts.includes('Astronomy')) return ASTRO_MEDIA;
  if (parts.includes('Videos')) return 2;
  if (parts.includes('Burst')) return 3;
  if (parts.includes('Panoramas')) return 5;
  if (parts.includes('Photos')) return PHOTO_MEDIA;
  return undefined;
}

/** pages of one media type's listing read to find an entry (the types other than astro hold tens) */
const FIND_PAGE_SIZE = 50;
const FIND_MAX_PAGES = 40;

/** One media type's album entries by path, read once per delete request. */
type Listings = Map<number, Promise<Map<string, MediaItem>>>;
function listingOf(type: number, cache: Listings): Promise<Map<string, MediaItem>> {
  let hit = cache.get(type);
  if (!hit) {
    hit = (async () => {
      const out = new Map<string, MediaItem>();
      for (let page = 0; page < FIND_MAX_PAGES; page++) {
        const items = await listMedia(type, page, FIND_PAGE_SIZE);
        for (const i of items ?? []) if (i?.filePath) out.set(i.filePath, i);
        if (!items || items.length < FIND_PAGE_SIZE) break;
      }
      return out;
    })();
    cache.set(type, hit);
  }
  return hit;
}

/** The delete entry for one path: from its album entry where the device has one. */
async function deleteEntry(item: { filePath: string; mediaType?: number }, listings: Listings): Promise<{ entry: DeleteEntry; note?: string }> {
  const session = astroSessionOf(item.filePath);
  let info = await call<MediaItem | null>('POST', '/album/getMediaInfoByFilePath', { filePath: item.filePath }).catch(() => null);
  // the lookup by path answers null for videos, bursts and panoramas (2026-12-08) as for astro
  // sessions; their entry is then found in the listing of their type. Sent as a photo under the file's
  // own name, the device refuses them: a video's entry is named "Videos", a burst's or panorama's after
  // its folder, and only that entry deletes.
  const listedType = item.mediaType ?? mediaTypeOfPath(item.filePath);
  if (!info && !session && listedType !== undefined && listedType !== ASTRO_MEDIA) {
    const listed = (await listingOf(listedType, listings).catch(() => null))?.get(item.filePath);
    // a listed entry's astroSubType is noise outside astro (-2131134808 on a video); 0 is what deletes
    if (listed) info = { ...listed, astroSubType: 0, subType: 0 };
  }
  const mediaType = num(info?.mediaType) ?? item.mediaType ?? (session ? ASTRO_MEDIA : PHOTO_MEDIA);
  if (mediaType === ASTRO_MEDIA && !session) throw new Error(`refused to delete ${item.filePath} as an astro session: the path is not in a DWARF_RAW_… session folder. Nothing was deleted.`);
  const parts = item.filePath.split('/').filter(Boolean);
  // the session folder itself goes as its stacked image, as the album's own entries name it: the
  // device deletes the folder a path is in, which for the folder path is Astronomy/ with every session
  const sessionFile = mediaType === ASTRO_MEDIA && parts.at(-1) === session ? `${item.filePath.replace(/\/+$/, '')}/stacked.jpg` : item.filePath;
  const filePath = str(info?.filePath) ?? sessionFile;
  assertDeletable(filePath);
  // an astro session's album entry is named after its folder; any other item after its file
  const fallbackName = (mediaType === ASTRO_MEDIA ? session : parts.at(-1)) ?? '';
  return {
    entry: {
      mediaType,
      filePath,
      fileName: str(info?.fileName) ?? fallbackName,
      subType: num(info?.astroSubType) ?? num(info?.subType) ?? 0,
    },
    note: info ? undefined : `no album entry found; sent as media type ${mediaType}, name "${fallbackName}"`,
  };
}

/**
 * Delete album items. The body must be `{datas:[{mediaType, filePath, fileName, subType}]}`: a bare
 * array is answered `{data:null}` and deletes nothing (verified 2026-10-11, as in the SDK). Each
 * path's album entry is looked up first so the type, name and astro sub-type are the device's own.
 * The outcome is per path, from the device's answer; a path it does not confirm is not deleted,
 * and when nothing at all was deleted this throws (an empty or null answer is not a success).
 */
export async function deleteMedia(items: Array<{ filePath: string; mediaType?: number }>): Promise<DeleteOutcome[]> {
  if (items.length === 0) return [];
  // every path is checked before anything is sent: one refused path stops the whole request
  for (const i of items) assertDeletable(i.filePath, { folderOk: true });
  const listings: Listings = new Map();
  const prepared: Array<{ entry: DeleteEntry; note?: string }> = [];
  for (const i of items) prepared.push(await deleteEntry(i, listings));
  const datas = prepared.map((p) => p.entry);
  const answer = await call<Array<{ filePath?: unknown; isSuccess?: unknown }> | null>('POST', '/album/delete', { datas });
  const byPath = new Map<string, boolean>();
  for (const r of Array.isArray(answer) ? answer : []) {
    if (r && typeof r.filePath === 'string') byPath.set(r.filePath, r.isSuccess === true);
  }
  // a video answers isSuccess false and is gone all the same (2026-12-08): a path not confirmed,
  // outside astro, is checked against its type's listing read again — absent from it is deleted
  const recheck: Listings = new Map();
  const confirmed = await Promise.all(
    items.map(async (i, k) => {
      const ok = byPath.get(datas[k].filePath) ?? byPath.get(i.filePath);
      if (ok === true || datas[k].mediaType === ASTRO_MEDIA || !listings.has(datas[k].mediaType)) return ok;
      const still = await listingOf(datas[k].mediaType, recheck).then((m) => m.has(datas[k].filePath)).catch(() => null);
      return still === false ? true : ok;
    }),
  );
  const out = items.map((i, k): DeleteOutcome => {
    const ok = confirmed[k];
    const note = [ok === undefined ? 'the telescope did not confirm this path' : ok ? '' : 'the telescope refused to delete it', prepared[k].note ?? ''].filter(Boolean).join('; ');
    return { filePath: i.filePath, deleted: ok === true, ...(note ? { note } : {}) };
  });
  if (!out.some((o) => o.deleted)) {
    throw new Error(`nothing was deleted: ${out.map((o) => `${o.filePath} (${o.note})`).join(', ')}. Check the paths against list_album.`);
  }
  return out;
}
