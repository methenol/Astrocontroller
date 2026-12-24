/** Which conversation omp opens when it starts. */
import fs from 'node:fs';
import path from 'node:path';

/** The session header is in a file's first lines, after a short title line. */
const HEAD_BYTES = 4096;

function hasSessionHeader(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
      return buf.toString('utf8', 0, n).includes('"type":"session"');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * The session created last: the current conversation. omp starts a file only for a new session
 * (its name begins with the creation time), so this is the one the last "New" made, even while it
 * is still empty. omp's own --continue skips sessions without a turn, which brought the
 * conversation before "New" back after a restart. A file without a readable header is passed over:
 * omp refuses to resume it and exits.
 */
export function currentSessionFile(dir: string): string | null {
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && /^\d{4}-\d{2}-\d{2}T.*\.jsonl$/.test(e.name))
    .map((e) => path.join(dir, e.name))
    .sort()
    .reverse();
  return files.find(hasSessionHeader) ?? null;
}
