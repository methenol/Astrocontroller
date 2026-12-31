import { test, describe, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeHttpApi } from './fake-http.js';
import { config } from '../config.js';
import { deleteMedia, listMedia } from '../drivers/dwarf/http.js';

const SESSION = '/DWARF3/Astronomy/DWARF_RAW_WIDE_C 20_EXP_15_GAIN_60_2026-10-12-04-34-34-512/stacked.jpg';

describe('album delete against the fake HTTP API', () => {
  let api: FakeHttpApi;

  before(() => {
    config.dwarf.host = '127.0.0.1';
  });

  beforeEach(async () => {
    api = await new FakeHttpApi().start();
    config.dwarf.httpPort = api.port;
  });

  afterEach(async () => {
    await api.stop();
  });

  test('sends {datas:[...]} with the album entry\'s own type, name and astro sub-type', async () => {
    api.route('POST /album/getMediaInfoByFilePath', (r) => ({
      data: { filePath: (r.body as { filePath: string }).filePath, fileName: 'DWARF_RAW_WIDE_C 20_EXP_15_GAIN_60_2026-10-12-04-34-34-512', mediaType: 4, astroSubType: 2 },
    }));
    api.route('POST /album/delete', (r) => ({ data: (r.body as { datas: Array<{ filePath: string }> }).datas.map((d) => ({ filePath: d.filePath, isSuccess: true })) }));
    const out = await deleteMedia([{ filePath: SESSION }]);
    assert.deepEqual(out, [{ filePath: SESSION, deleted: true }]);
    const body = api.requestsFor('/album/delete')[0].body as { datas: unknown[] };
    assert.ok(!Array.isArray(body), 'a bare array deletes nothing on fw 1.5.3');
    assert.deepEqual(body.datas, [{ mediaType: 4, filePath: SESSION, fileName: 'DWARF_RAW_WIDE_C 20_EXP_15_GAIN_60_2026-10-12-04-34-34-512', subType: 2 }]);
  });

  test('{data:null} (the device deleted nothing) is an error, not an empty success', async () => {
    api.route('POST /album/getMediaInfoByFilePath', () => ({ data: null }));
    api.route('POST /album/delete', () => ({ data: null }));
    await assert.rejects(deleteMedia([{ filePath: SESSION, mediaType: 4 }]), /nothing was deleted: .*did not confirm/);
  });

  test('without an album entry: astro items are named after their session folder, others after the file', async () => {
    api.route('POST /album/getMediaInfoByFilePath', () => ({ data: null }));
    api.route('POST /album/delete', (r) => ({ data: (r.body as { datas: Array<{ filePath: string }> }).datas.map((d) => ({ filePath: d.filePath, isSuccess: true })) }));
    const out = await deleteMedia([{ filePath: SESSION, mediaType: 4 }, { filePath: '/DWARF3/Normal_Photos/DWARF_TELE_2026-10-11.jpg', mediaType: 1 }]);
    const datas = (api.requestsFor('/album/delete')[0].body as { datas: Array<{ fileName: string }> }).datas;
    assert.equal(datas[0].fileName, 'DWARF_RAW_WIDE_C 20_EXP_15_GAIN_60_2026-10-12-04-34-34-512');
    assert.equal(datas[1].fileName, 'DWARF_TELE_2026-10-11.jpg');
    assert.ok(out.every((o) => o.deleted && /no album entry/.test(o.note ?? '')));
  });

  test('without an album entry or a type, a session path (its stacked image or the folder) is deleted as the whole astro session', async () => {
    api.route('POST /album/getMediaInfoByFilePath', () => ({ data: null }));
    api.route('POST /album/delete', (r) => ({ data: (r.body as { datas: Array<{ filePath: string }> }).datas.map((d) => ({ filePath: d.filePath, isSuccess: true })) }));
    const folder = SESSION.replace(/\/stacked\.jpg$/, '');
    await deleteMedia([{ filePath: SESSION }, { filePath: folder }, { filePath: '/DWARF3/Normal_Photos/DWARF_TELE_2026-10-11.jpg' }]);
    const datas = (api.requestsFor('/album/delete')[0].body as { datas: Array<{ mediaType: number; fileName: string; filePath: string }> }).datas;
    const name = 'DWARF_RAW_WIDE_C 20_EXP_15_GAIN_60_2026-10-12-04-34-34-512';
    assert.deepEqual(datas.map((d) => [d.mediaType, d.fileName]), [[4, name], [4, name], [1, 'DWARF_TELE_2026-10-11.jpg']]);
    // the folder goes as its stacked image: the device deletes the folder a path is in (for the folder path, Astronomy/)
    assert.equal(datas[1].filePath, SESSION);
  });

  test('Astronomy itself, CALI_FRAME and astro paths outside a session are refused before anything is sent', async () => {
    api.route('POST /album/getMediaInfoByFilePath', (r) => ({ data: { filePath: (r.body as { filePath: string }).filePath, fileName: 'Astronomy', mediaType: 4 } }));
    api.route('POST /album/delete', (r) => ({ data: (r.body as { datas: Array<{ filePath: string }> }).datas.map((d) => ({ filePath: d.filePath, isSuccess: true })) }));
    for (const p of [
      '/DWARF3/Astronomy',
      '/DWARF3/Astronomy/',
      '/DWARF3/Astronomy/stacked.jpg',
      '/DWARF3/Astronomy/CALI_FRAME',
      '/DWARF3/Astronomy/CALI_FRAME/dark/cam_0/dark_exp_60.000000_gain_60_bin_1_40C_stack_20.fits',
      `${SESSION.replace(/\/stacked\.jpg$/, '')}/../stacked.jpg`,
    ]) {
      await assert.rejects(deleteMedia([{ filePath: SESSION }, { filePath: p, mediaType: 4 }]), /refused to delete/, p);
    }
    await assert.rejects(deleteMedia([{ filePath: '/DWARF3/Normal_Photos/x.jpg', mediaType: 4 }]), /not in a DWARF_RAW_/);
    assert.equal(api.requestsFor('/album/delete').length, 0);
  });

  test('an album entry that points outside its session is refused', async () => {
    api.route('POST /album/getMediaInfoByFilePath', () => ({ data: { filePath: '/DWARF3/Astronomy', fileName: 'Astronomy', mediaType: 4 } }));
    api.route('POST /album/delete', () => ({ data: [] }));
    await assert.rejects(deleteMedia([{ filePath: SESSION }]), /refused to delete \/DWARF3\/Astronomy:/);
    assert.equal(api.requestsFor('/album/delete').length, 0);
  });

  test('a partial delete reports each path', async () => {
    api.route('POST /album/getMediaInfoByFilePath', () => ({ data: null }));
    api.route('POST /album/delete', () => ({ data: [{ filePath: '/a/1.jpg', isSuccess: true }, { filePath: '/a/2.jpg', isSuccess: false }] }));
    const out = await deleteMedia([{ filePath: '/a/1.jpg' }, { filePath: '/a/2.jpg' }, { filePath: '/a/3.jpg' }]);
    assert.deepEqual(
      out.map((o) => [o.filePath, o.deleted, /refused/.test(o.note ?? '') ? 'refused' : /did not confirm/.test(o.note ?? '') ? 'unconfirmed' : '']),
      [['/a/1.jpg', true, ''], ['/a/2.jpg', false, 'refused'], ['/a/3.jpg', false, 'unconfirmed']],
    );
  });

  test('a video, burst or panorama the path lookup does not know is sent as its listed entry, and a video gone from the listing is deleted whatever isSuccess says', async () => {
    const video = '/DWARF3/Videos/DWARF3_TELE_2026-11-28-13-16-29-653.mp4';
    const burst = '/DWARF3/Burst/DWARF3_WIDE_BURST_2026-10-19-19-54-21-106/0.jpg';
    const pano = '/DWARF3/Panoramas/DWARF_PANORAMA_2026-11-01-13-17-39-239/00_00.jpg';
    const card = new Map<number, Array<Record<string, unknown>>>([
      [2, [{ filePath: video, fileName: 'Videos', mediaType: 2, astroSubType: -2131134808 }]],
      [3, [{ filePath: burst, fileName: 'DWARF3_WIDE_BURST_2026-10-19-19-54-21-106', mediaType: 3, astroSubType: -2131134808 }]],
      [5, [{ filePath: pano, fileName: 'DWARF_PANORAMA_2026-11-01-13-17-39-239', mediaType: 5, astroSubType: 0 }]],
    ]);
    api.route('POST /album/getMediaInfoByFilePath', () => ({ data: null }));
    api.route('POST /album/list/mediaInfos', (r) => ({ data: card.get((r.body as { mediaType: number }).mediaType) ?? [] }));
    api.route('POST /album/delete', (r) => {
      const datas = (r.body as { datas: Array<{ filePath: string; mediaType: number; fileName: string }> }).datas;
      // as the Dwarf 3 does: the listed entry deletes; a video answers false all the same
      return {
        data: datas.map((d) => {
          const list = card.get(d.mediaType) ?? [];
          const at = list.findIndex((e) => e.filePath === d.filePath && e.fileName === d.fileName);
          if (at >= 0) list.splice(at, 1);
          return { filePath: d.filePath, isSuccess: at >= 0 && d.mediaType !== 2 };
        }),
      };
    });
    const out = await deleteMedia([{ filePath: video }, { filePath: burst }, { filePath: pano }]);
    const datas = (api.requestsFor('/album/delete')[0].body as { datas: Array<{ mediaType: number; fileName: string; subType: number }> }).datas;
    assert.deepEqual(datas.map((d) => [d.mediaType, d.fileName, d.subType]), [[2, 'Videos', 0], [3, 'DWARF3_WIDE_BURST_2026-10-19-19-54-21-106', 0], [5, 'DWARF_PANORAMA_2026-11-01-13-17-39-239', 0]]);
    assert.deepEqual(out.map((o) => o.deleted), [true, true, true]);
  });

  test('a video still listed after the delete is reported refused', async () => {
    const video = '/DWARF3/Videos/DWARF3_WIDE_2026-10-02-15-35-19-829.mp4';
    api.route('POST /album/getMediaInfoByFilePath', () => ({ data: null }));
    api.route('POST /album/list/mediaInfos', () => ({ data: [{ filePath: video, fileName: 'Videos', mediaType: 2 }] }));
    api.route('POST /album/delete', (r) => ({ data: (r.body as { datas: Array<{ filePath: string }> }).datas.map((d) => ({ filePath: d.filePath, isSuccess: false })) }));
    await assert.rejects(deleteMedia([{ filePath: video }]), /refused/);
  });

  test('a device API error code is an error', async () => {
    api.route('POST /album/getMediaInfoByFilePath', () => ({ data: null }));
    api.route('POST /album/delete', () => ({ code: -1 }));
    await assert.rejects(deleteMedia([{ filePath: '/a/1.jpg' }]), /returned code -1/);
  });

  test('an empty album ({data:null}) is listed as an empty list', async () => {
    api.route('POST /album/list/mediaInfos', () => ({ data: null }));
    assert.deepEqual(await listMedia(4, 0, 10), []);
  });
});
