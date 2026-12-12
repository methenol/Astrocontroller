import { test, describe, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeDwarf } from './fake-dwarf.js';
import { FakeHttpApi, dsoSchema } from './fake-http.js';
import { config } from '../config.js';
import { Dwarf } from '../drivers/dwarf/device.js';
import { Cmd } from '../drivers/dwarf/protocol.js';
import { invalidateParamSchema } from '../drivers/dwarf/http.js';

/** 2038-01-01, the mini's clock default: 29 tele photos stamped with it sat atop its album (2026-12-11) */
const Y2038 = 2145945962;

describe('album lookup after a photo skips entries a wrong clock dated in the future', () => {
  let fake: FakeDwarf;
  let api: FakeHttpApi;
  let dwarf: Dwarf;
  let album: Array<{ camId: number; mediaType: number; filePath: string; fileName: string; modificationTime: number }>;

  before(() => {
    config.dwarf.host = '127.0.0.1';
    config.dwarf.autoSyncTimeLocation = false;
  });

  beforeEach(async () => {
    invalidateParamSchema();
    album = Array.from({ length: 29 }, (_, i) => ({ camId: 0, mediaType: 1, filePath: `/DWARF_mini/Normal_Photos/old_${i}.jpg`, fileName: `old_${i}.jpg`, modificationTime: Y2038 - i * 20 }));
    api = await new FakeHttpApi().start();
    api.route('POST /shootingMode/getParamAndSetting', () => ({ data: dsoSchema() }));
    api.route('POST /album/list/mediaInfos', (req) => {
      const { pageIndex = 0, pageSize = 20 } = (req.body ?? {}) as { pageIndex?: number; pageSize?: number };
      return { data: album.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize) };
    });
    config.dwarf.httpPort = api.port;
    fake = await new FakeDwarf().start();
    dwarf = new Dwarf({ host: '127.0.0.1', port: fake.port, linkTiming: { requestTimeoutMs: 1000 } });
    dwarf.state.shootingMode = { id: 1, name: 'Normal' };
    const shot = (camId: number, name: string) => () => {
      album.splice(29, 0, { camId, mediaType: 1, filePath: `/DWARF_mini/Normal_Photos/${name}`, fileName: name, modificationTime: Math.floor(Date.now() / 1000) });
      setTimeout(() => void fake.notify('photoState', { state: 0, cameraType: camId }), 20);
      return { code: 0 };
    };
    fake.on(Cmd.CAMERA_WIDE_PHOTOGRAPH, shot(1, 'new_wide.jpg'));
    fake.on(Cmd.CAMERA_TELE_PHOTOGRAPH, shot(0, 'new_tele.jpg'));
    dwarf.link.start();
    await dwarf.link.waitConnected(2000);
  });

  afterEach(async () => {
    dwarf.stop();
    await fake.stop();
    await api.stop();
  });

  test('a wide still below 29 future-dated tele photos is found', async () => {
    const item = await dwarf.takePhoto('wide');
    assert.equal(item?.fileName, 'new_wide.jpg');
  });

  test('a tele still is the new photo, never an old future-dated one', async () => {
    const item = await dwarf.takePhoto('tele');
    assert.equal(item?.fileName, 'new_tele.jpg');
  });
});
