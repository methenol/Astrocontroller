import type { FakeHttpApi } from './fake-http.js';

/** A zip that only stores its files, as the Dwarf's /downloadLog serves it. */
export function storedZip(files: Array<[string, string]>): Buffer {
  const parts: Buffer[] = [];
  const dir: Buffer[] = [];
  let at = 0;
  for (const [name, text] of files) {
    const n = Buffer.from(name);
    const d = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(d.length, 18);
    local.writeUInt32LE(d.length, 22);
    local.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(d.length, 20);
    entry.writeUInt32LE(d.length, 24);
    entry.writeUInt16LE(n.length, 28);
    entry.writeUInt32LE(at, 42);
    parts.push(local, n, d);
    dir.push(entry, n);
    at += 30 + n.length + d.length;
  }
  const directory = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}

/**
 * The mini's firmware log (fw 1.1.5.19 line formats, 2026-12-28), written as the fake mount moves and
 * served by the fake HTTP API. Its clock is the telescope's: a local time, a little behind this computer.
 */
export class FakeDeviceLog {
  lines: string[] = [];
  /** the file before the current one (bilbo.log.0) */
  older = '';
  clockAheadMs = -5 * 3600_000 - 1100;
  countDeg = 0;

  constructor(api: FakeHttpApi) {
    let zip: Buffer = Buffer.alloc(0);
    api.route('GET /logInfo', () => {
      zip = storedZip([['zlog/x.dmp', 'dump'], ['zlog/bilbo.log', this.lines.join('')], ['zlog/bilbo.log.0', this.older]]);
      return { data: { fileName: 'log.zip', fileSize: zip.length, hasLogFile: true, timestamp: this.stamp(Date.now()).replace(/[ :.]/g, '-') } };
    });
    api.route('GET /downloadLog', () => ({ file: zip }));
    this.write('[:1][main] started', Date.now() - 60_000);
  }

  stamp(at: number): string {
    return new Date(at + this.clockAheadMs).toISOString().replace('T', ' ').replace('Z', '');
  }

  write(text: string, at = Date.now()): void {
    this.lines.push(`[INFO][${this.stamp(at)}]${text}\n`);
  }

  command(cmd: number): void {
    this.write(`[:1001][handleMessage] handle astro message, cmd = ${cmd}`);
  }

  solve(ok: boolean): void {
    this.write(`[:329][start] plate solving ${ok ? 'success' : 'failed'}`);
  }

  count(): void {
    this.write(`[:1624][getElectronicLimitPosition] get electronic limit position motor:1 enabled:1 position:0 angle:${this.countDeg.toFixed(6)}`);
  }

  /** A whole move of the base (+ = the direction the driver counts up), over in no time. */
  turn(deg: number): void {
    const steps = Math.round((Math.abs(deg) * 8) / 0.018);
    this.write(`[:2362][printAllParameter] id:1, angle:${Math.abs(deg).toFixed(6)}, speed:14.400000, pulse:${steps}, freq:6399, res:8.000000, ramp:0, dir:${deg > 0 ? 1 : 0}, infnt:0, hires:0, time:1.0`);
    this.write(`[:241][parseUartReceiveData] motor 1 stopped, num_steps:${steps}`);
    this.countDeg += Math.sign(deg) * ((steps * 0.018) / 8);
  }
}
