/** DELETE_AFTER_TRANSFER: a transfer ends by deleting what it copied, and only that (Dwarf, fake FTP and album API). */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { dwarfCaptureCheck, dwarfLibrary, notCopied } from '../drivers/dwarf/library.js';
import { setCaptureCheck, setDeviceLibrary } from '../library/device-library.js';
import { drainJobs, getJob } from '../library/jobs.js';
import { parseSessionFolder } from '../library/sessions.js';
import { transferFiles, transferSession, type CardCleanup } from '../library/transfer.js';
import { FakeFtp } from './fake-ftp.js';
import { FakeHttpApi } from './fake-http.js';

const F = 'DWARF_RAW_TELE_M 31_EXP_15_GAIN_60_2026-10-12-22-00-00-000';
const OPTS = { includeCalibration: true, includeSubframes: true, process: false };

describe('deleting from the telescope after a transfer', () => {
  const saved = { data: config.paths.data, library: config.paths.library, host: config.dwarf.host, ftp: config.dwarf.ftpPort, http: config.dwarf.httpPort };
  let ftp: FakeFtp;
  let http: FakeHttpApi;
  let dir = '';

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'del-after-'));
    config.paths.data = path.join(dir, 'data');
    config.dwarf.host = '127.0.0.1';
    setDeviceLibrary(dwarfLibrary);
  });
  after(() => {
    config.paths.data = saved.data;
    config.paths.library = saved.library;
    config.dwarf.host = saved.host;
    config.dwarf.ftpPort = saved.ftp;
    config.dwarf.httpPort = saved.http;
    config.transfer.deleteAfter = false;
    setCaptureCheck(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    config.paths.library = fs.mkdtempSync(path.join(dir, 'library-'));
    config.transfer.deleteAfter = true;
    setCaptureCheck(async () => null);
    ftp = await new FakeFtp().start();
    config.dwarf.ftpPort = ftp.port;
    http = await new FakeHttpApi().start();
    config.dwarf.httpPort = http.port;
    http.route('POST /album/getMediaInfoByFilePath', () => ({ data: null }));
    http.route('POST /album/list/mediaInfos', () => ({ data: [] }));
    http.route('POST /album/delete', (r) => ({ data: (r.body as { datas: Array<{ filePath: string }> }).datas.map((d) => ({ filePath: d.filePath, isSuccess: true })) }));
    ftp.files.set(`/Astronomy/${F}/a.fits`, Buffer.alloc(5000, 1));
    ftp.files.set(`/Astronomy/${F}/stacked.jpg`, Buffer.alloc(300, 2));
    ftp.files.set('/Astronomy/CALI_FRAME/dark/cam_0/dark.fits', Buffer.alloc(400, 3));
  });
  afterEach(async () => {
    await ftp.stop();
    await http.stop();
  });

  const run = async (opts = OPTS) => {
    const { id } = await transferSession(F, opts);
    await drainJobs();
    const j = getJob(id)!;
    return { status: j.status, cleanup: (j.result as { cleanup?: CardCleanup }).cleanup };
  };
  const sent = () => http.requestsFor('/album/delete').flatMap((r) => (r.body as { datas: Array<{ filePath: string }> }).datas.map((d) => d.filePath));

  test('it is off by default', async () => {
    config.transfer.deleteAfter = false;
    assert.deepEqual(await run(), { status: 'done', cleanup: undefined });
    assert.deepEqual(sent(), []);
  });

  test('a session whole in the library is deleted, its calibration masters are not', async () => {
    assert.deepEqual(await run(), { status: 'done', cleanup: { deleted: 1, kept: [] } });
    assert.deepEqual(sent(), [`/DWARF3/Astronomy/${F}/stacked.jpg`]);
    assert.equal(fs.statSync(path.join(config.paths.library, F, 'a.fits')).size, 5000);
  });

  test('a transfer without the subs keeps the session', async () => {
    const r = await run({ ...OPTS, includeSubframes: false });
    assert.match(r.cleanup!.kept[0].why, /subs were left out/);
    assert.deepEqual(sent(), []);
  });

  test('a session still being captured, or not known to be finished, is kept', async () => {
    setCaptureCheck(async () => 'it is still being captured');
    assert.match((await run()).cleanup!.kept[0].why, /still being captured/);
    setCaptureCheck(null);
    assert.match((await run()).cleanup!.kept[0].why, /not known/);
    assert.deepEqual(sent(), []);
  });

  test('a sub written after the copy keeps the session', async () => {
    setCaptureCheck(async () => {
      ftp.files.set(`/Astronomy/${F}/b.fits`, Buffer.alloc(5000, 4));
      return null;
    });
    assert.match((await run()).cleanup!.kept[0].why, /1 of 3 file.*b\.fits/);
    assert.deepEqual(sent(), []);
  });

  test('a delete the telescope refuses does not fail the transfer', async () => {
    http.route('POST /album/delete', () => ({ data: null }));
    const r = await run();
    assert.equal(r.status, 'done');
    assert.equal(r.cleanup!.deleted, 0);
    assert.equal(r.cleanup!.kept.length, 1);
  });

  test('single photos go; a file of a session, burst or panorama never takes its folder with it', async () => {
    const photo = '/DWARF3/Normal_Photos/p.jpg';
    const paths = [photo, `/DWARF3/Astronomy/${F}/stacked.jpg`, '/DWARF3/Burst/B1/1.jpg', '/DWARF3/Normal_Photos/q.jpg'];
    for (const p of [...paths, '/DWARF3/Normal_Photos/q.fits']) ftp.files.set(p.replace('/DWARF3', ''), Buffer.alloc(100, 5));
    const { id } = transferFiles(paths);
    await drainJobs();
    const cleanup = (getJob(id)!.result as { cleanup: CardCleanup }).cleanup;
    assert.equal(cleanup.deleted, 1);
    assert.deepEqual(cleanup.kept.map((k) => k.item), paths.slice(1), 'q.jpg has a second file of the same shot');
    assert.deepEqual(sent(), [photo]);
  });

  test('a folder the copy does not take keeps the session, thumbnails aside', () => {
    const d = path.join(config.paths.library, 'x');
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'a.fits'), 'abc');
    const file = { name: 'a.fits', size: 3, isDir: false };
    assert.equal(notCopied([file, { name: 'Thumbnail', size: 0, isDir: true }], d), null);
    assert.match(notCopied([file, { name: 'extra', size: 0, isDir: true }], d) ?? '', /extra/);
    assert.match(notCopied([], d) ?? '', /no files/);
  });

  test("while the Dwarf stacks, only the camera's newest session is being written", async () => {
    const older = parseSessionFolder(F)!;
    const newest = parseSessionFolder(F.replace('M 31', 'M 33').replace('10-12', '10-13'))!;
    const list = async () => ({ sessions: [newest, older], otherFolders: [] });
    const check = (state: string, s = newest, stoppedAt?: number, connected = true) => dwarfCaptureCheck(() => ({ connected, stacking: { tele: { state, stoppedAt }, wide: { state: 'idle' } } }), list)(s);
    assert.match((await check('running')) ?? '', /still being captured/);
    assert.equal(await check('running', older), null);
    assert.match((await check('stopped', newest, Date.now())) ?? '', /still being captured/, 'its last frame is still to come');
    assert.equal(await check('stopped', newest, Date.now() - 60_000), null);
    assert.equal(await check('idle'), null);
    assert.match((await check('idle', newest, undefined, false)) ?? '', /not connected/);
  });
});
