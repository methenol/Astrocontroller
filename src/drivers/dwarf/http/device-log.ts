/**
 * The telescope's own firmware log, read from its end. The DWARFLAB app's "export log" uses two
 * routes on :8082: GET /logInfo packs the logs into a zip and names it, GET /downloadLog serves it
 * (25 MB, over a minute on Wi-Fi). The zip only stores its files, uncompressed, and the server
 * honours Range, so the newest lines take seconds (verified 2026-12-28 on the Dwarf mini, fw 1.1.5.19).
 */
import { config } from '../../../config.js';
import { logger } from '../../../log.js';
import { assertLinked } from '../gate.js';
import { sleep } from '../controller/util.js';

const log = logger('device-log');

/** packing the zip took 0.7–1.3 s */
const INFO_TIMEOUT_MS = 15_000;
const RANGE_TIMEOUT_MS = 20_000;
/** the server drops a connection now and then (2026-12-28 21:57, between two good reads): ask again */
const TRIES = 3;
const RETRY_MS = 300;
/** read back this much at a time, and never more than the cap (about four hours of log) */
const CHUNK_BYTES = 512 * 1024;
const MAX_BYTES = 6 * 1024 * 1024;
/** the zip's directory: a handful of files */
const DIRECTORY_BYTES = 4096;

const LOCAL_HEADER = 0x04034b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER_BYTES = 30;
const DIRECTORY_ENTRY_BYTES = 46;
const STORED = 0;

export interface DeviceLogTail {
  /** the newest part of the log, oldest line first, from a whole line on */
  text: string;
  /** what the telescope's clock (its local time, read as if UTC) is ahead of this computer's (ms) */
  clockAheadMs: number;
}

/** A log time "2026-12-28 21:25:13.000" (or "2026-12-28-21-25-13-000") as ms, read as if it were UTC. */
export function deviceTime(s: string): number | undefined {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ -](\d\d)[:-](\d\d)[:-](\d\d)[.-](\d{1,3})/.exec(s);
  if (!m) return undefined;
  const [y, mo, d, h, mi, sec, ms] = m.slice(1).map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, sec, ms);
}

const url = (path: string) => `http://${config.dwarf.host}:${config.dwarf.httpPort}${path}`;

/** One read, asked again when the connection fails; an answer from the telescope, any answer, is final. */
async function ask<T>(path: string, headers: Record<string, string>, timeoutMs: number, take: (res: Response, askedAt: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    assertLinked();
    const askedAt = Date.now();
    try {
      return await take(await fetch(url(path), { headers, signal: AbortSignal.timeout(timeoutMs) }), askedAt);
    } catch (e) {
      // fetch reports every connection failure as a TypeError ("fetch failed", "terminated")
      if (!(e instanceof TypeError)) throw e;
      const cause = e.cause as { code?: string; message?: string } | undefined;
      const why = cause?.code ?? cause?.message;
      if (attempt >= TRIES) throw new Error(`${path}: ${e.message}${why ? ` (${why})` : ''}, ${TRIES} times`);
      log.info(`${path}: ${e.message}${why ? ` (${why})` : ''}; asking again`);
      await sleep(RETRY_MS);
    }
  }
}

async function range(from: number, to: number): Promise<Buffer> {
  const b = await ask('/downloadLog', { Range: `bytes=${from}-${to}` }, RANGE_TIMEOUT_MS, async (res) => {
    if (res.status !== 206) {
      // a 200 is the whole 25 MB: not worth its minute
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`the telescope's log cannot be read in parts (HTTP ${res.status})`);
    }
    return Buffer.from(await res.arrayBuffer());
  });
  if (b.length !== to - from + 1) throw new Error(`the telescope's log came short (${b.length} of ${to - from + 1} bytes)`);
  return b;
}

interface LogFile {
  /** 0 = the file being written, 1 = the one before it, … */
  age: number;
  size: number;
  headerAt: number;
}

/** The log files in the zip, newest first (bilbo.log, bilbo.log.0, bilbo.log.1, …). */
function logFiles(directory: Buffer): LogFile[] {
  const files: LogFile[] = [];
  for (let p = directory.indexOf('PK\x01\x02', 0, 'latin1'); p >= 0 && p + DIRECTORY_ENTRY_BYTES <= directory.length && directory.readUInt32LE(p) === DIRECTORY_ENTRY; ) {
    const nameLen = directory.readUInt16LE(p + 28);
    const name = directory.toString('utf8', p + DIRECTORY_ENTRY_BYTES, p + DIRECTORY_ENTRY_BYTES + nameLen);
    const m = /(?:^|\/)bilbo\.log(?:\.(\d+))?$/.exec(name);
    if (m) {
      if (directory.readUInt16LE(p + 10) !== STORED) throw new Error("the telescope's log is compressed: its end cannot be read by itself");
      files.push({ age: m[1] === undefined ? 0 : Number(m[1]) + 1, size: directory.readUInt32LE(p + 20), headerAt: directory.readUInt32LE(p + 42) });
    }
    p += DIRECTORY_ENTRY_BYTES + nameLen + directory.readUInt16LE(p + 30) + directory.readUInt16LE(p + 32);
  }
  return files.sort((a, b) => a.age - b.age);
}

/**
 * The log's end, read backwards until `enough` is satisfied with it, the cap is reached, or there is
 * no more. It only reads; throws when the telescope does not serve its log this way.
 */
export async function readDeviceLogTail(enough: (text: string, clockAheadMs: number) => boolean, maxBytes = MAX_BYTES): Promise<DeviceLogTail> {
  const { info, askedAt } = await ask('/logInfo', {}, INFO_TIMEOUT_MS, async (res, askedAt) => {
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${res.status} from /logInfo`);
    }
    return { info: ((await res.json()) as { data?: { fileSize?: unknown; timestamp?: unknown } } | null)?.data, askedAt };
  });
  const size = Number(info?.fileSize);
  const stamp = deviceTime(String(info?.timestamp ?? ''));
  if (!(size > 0) || stamp === undefined) throw new Error('the telescope has no log to read');
  const clockAheadMs = stamp - askedAt;

  const files = logFiles(await range(Math.max(0, size - DIRECTORY_BYTES), size - 1));
  if (!files.length) throw new Error('no firmware log in the telescope\'s log file');
  let read = Buffer.alloc(0);
  let text = '';
  for (const f of files) {
    const header = await range(f.headerAt, f.headerAt + LOCAL_HEADER_BYTES - 1);
    if (header.readUInt32LE(0) !== LOCAL_HEADER) throw new Error("the telescope's log changed while it was read");
    const start = f.headerAt + LOCAL_HEADER_BYTES + header.readUInt16LE(26) + header.readUInt16LE(28);
    for (let end = start + f.size; end > start; ) {
      const from = Math.max(start, end - CHUNK_BYTES);
      read = Buffer.concat([await range(from, end - 1), read]);
      end = from;
      // the first line is whole only where a file starts
      text = read.toString('utf8');
      if (end > start) text = text.slice(text.indexOf('\n') + 1);
      if (enough(text, clockAheadMs) || read.length >= maxBytes) return { text, clockAheadMs };
    }
  }
  return { text, clockAheadMs };
}
