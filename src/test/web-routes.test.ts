import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { config, setTelescopeHost } from '../config.js';
import { systemRoutes } from '../web/routes/system.js';
import { mediaRoutes, ThumbCache } from '../web/routes/media.js';
import { controlRoutes } from '../web/routes/control.js';
import { jsonErrors } from '../web/http.js';
import { setDeviceLibrary, type DeviceLibrary } from '../library/device-library.js';
import type { WebContext } from '../web/context.js';

/** The system routes over a real HTTP server, with the telescope side stubbed out. */
async function withSystemRoutes(fn: (post: (p: string, b: unknown) => Promise<{ status: number; body: Record<string, unknown> }>, calls: string[]) => Promise<void>) {
  const calls: string[] = [];
  const ctx = {
    scope: {
      driver: 'dwarf',
      label: 'DWARFLAB Dwarf 3',
      capabilities: {},
      state: {},
      location: () => null,
      setHost: (h: string) => calls.push(`setHost ${h}`),
      hub: { retarget: () => calls.push('retarget'), release: () => calls.push('release') },
    },
    agent: { status: () => ({}) },
    duty: { event: () => undefined, status: () => ({}) },
    broadcast: (m: { type: string }) => calls.push(`broadcast ${m.type}`),
  } as unknown as WebContext;
  const app = express();
  app.use(express.json());
  app.use('/api', systemRoutes(ctx, () => calls.push('thumbs cleared')));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    await fn(async (p, b) => {
      const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    }, calls);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe('system routes', () => {
  test('a new telescope address moves the link and the live readers to it; the same address changes nothing', async () => {
    const before = config.dwarf.host;
    try {
      await withSystemRoutes(async (post, calls) => {
        const r = await post('/telescope-host', { host: '10.123.45.67' });
        assert.equal(r.status, 200);
        assert.equal(r.body.telescope, '10.123.45.67');
        assert.deepEqual(calls, ['thumbs cleared', 'setHost 10.123.45.67', 'retarget', 'broadcast config']);
        calls.length = 0;
        await post('/telescope-host', { host: '10.123.45.67' });
        assert.deepEqual(calls, ['broadcast config']);
      });
    } finally {
      setTelescopeHost('');
      config.dwarf.host = before;
    }
  });
});

describe('body errors', () => {
  test('a body that is not JSON or too large gets a JSON answer, JSON-RPC on /mcp, never an HTML stack trace', async () => {
    const app = express();
    app.use(express.json({ limit: '1kb' }));
    app.post('/api/x', (_req, res) => void res.json({ ok: true }));
    app.post('/mcp', (_req, res) => void res.json({ ok: true }));
    app.use(jsonErrors);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async (p: string, body: string) => {
      const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      return { status: res.status, type: res.headers.get('content-type') ?? '', body: (await res.text()) };
    };
    try {
      const bad = await post('/api/x', '{nope');
      assert.equal(bad.status, 400);
      assert.match(bad.type, /application\/json/);
      assert.deepEqual(JSON.parse(bad.body), { error: 'request body is not valid JSON' });
      const big = await post('/api/x', JSON.stringify({ t: 'x'.repeat(5000) }));
      assert.equal(big.status, 413);
      assert.deepEqual(JSON.parse(big.body), { error: 'request body too large' });
      const rpc = await post('/mcp', '{nope');
      assert.equal(rpc.status, 400);
      assert.deepEqual(JSON.parse(rpc.body), { jsonrpc: '2.0', error: { code: -32700, message: 'request body is not valid JSON' }, id: null });
      assert.doesNotMatch(bad.body + big.body + rpc.body, /at .*\.js|<html/i);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('media routes', () => {
  test('captures: the newest 60, oldest first (the web UI prepends each, so the newest shows first)', async () => {
    const before = config.paths.captures;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caps-'));
    config.paths.captures = dir;
    fs.mkdirSync(path.join(dir, 'agent'));
    const names = Array.from({ length: 62 }, (_, i) => `2026-10-12T0${Math.floor(i / 60)}-${String(i % 60).padStart(2, '0')}-00-000Z_001_x.jpg`);
    // written newest first, so the order comes from the names and not the directory
    for (const n of [...names].reverse()) fs.writeFileSync(path.join(dir, 'agent', n), '');
    fs.writeFileSync(path.join(dir, 'agent', 'notes.txt'), '');
    const app = express();
    app.use('/api', mediaRoutes({ scope: { hub: {}, capabilities: {} } } as unknown as WebContext, new ThumbCache()));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/captures`);
      const list = (await res.json()) as Array<{ path: string; name: string }>;
      assert.equal(list.length, 60);
      assert.deepEqual(list.map((c) => c.name), names.slice(-60));
      assert.equal(list[0].path, `agent/${names[2]}`);
    } finally {
      await new Promise((r) => server.close(r));
      config.paths.captures = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('media routes: the SD-card album', () => {
  async function withAlbum(album: Partial<DeviceLibrary['album']>, fn: (base: string) => Promise<void>) {
    setDeviceLibrary({ album: { isDevicePath: (p: string) => p.startsWith('/DWARF3/'), ...album } } as unknown as DeviceLibrary);
    const app = express();
    app.use('/api', mediaRoutes({ scope: { hub: {}, capabilities: { album: true } } } as unknown as WebContext, new ThumbCache()));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api`);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  test('a page read twice at once, or again within a minute, asks the telescope once; fresh=1 asks again (the Dwarf takes 7-8 s for "all")', async () => {
    let lists = 0;
    await withAlbum(
      {
        counts: async () => [{ mediaType: 0, count: 1 }],
        list: async () => {
          lists++;
          await new Promise((r) => setTimeout(r, 100));
          return [{ filePath: '/DWARF3/Videos/a.mp4' } as never];
        },
      },
      async (base) => {
        const [a, b] = await Promise.all([fetch(`${base}/album?type=0`), fetch(`${base}/album?type=0`)]);
        assert.equal(a.status, 200);
        assert.equal(b.status, 200);
        assert.equal(lists, 1);
        await fetch(`${base}/album?type=0`);
        assert.equal(lists, 1);
        await fetch(`${base}/album?type=0&fresh=1`);
        assert.equal(lists, 2);
        await fetch(`${base}/album?type=2`);
        assert.equal(lists, 3);
      },
    );
  });

  test('download streams the file as an attachment; a path outside the album is refused', async () => {
    const bytes = Buffer.alloc(300_000, 7);
    await withAlbum(
      {
        stream: async () => ({
          body: (async function* () {
            yield bytes.subarray(0, 100_000);
            yield bytes.subarray(100_000);
          })(),
          size: bytes.length,
        }),
      },
      async (base) => {
        const res = await fetch(`${base}/device-file/download?path=${encodeURIComponent('/DWARF3/Videos/DWARF3_TELE_x.mp4')}`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-disposition'), 'attachment; filename="DWARF3_TELE_x.mp4"');
        assert.equal(res.headers.get('content-type'), 'video/mp4');
        assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes));
        const bad = await fetch(`${base}/device-file/download?path=${encodeURIComponent('/etc/passwd')}`);
        assert.equal(bad.status, 400);
      },
    );
  });
});

describe('control routes: device switches', () => {
  async function withControl(scope: Record<string, unknown>, fn: (post: (b: unknown) => Promise<{ status: number; body: Record<string, any> }>, events: string[]) => Promise<void>) {
    const events: string[] = [];
    const ctx = { scope: { label: 'Test scope', ...scope }, duty: { event: (t: string) => events.push(t) } } as unknown as WebContext;
    const app = express();
    app.use(express.json());
    app.use('/api', controlRoutes(ctx));
    app.use(jsonErrors);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/control`;
    try {
      await fn(async (b) => {
        const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
        return { status: res.status, body: (await res.json()) as Record<string, any> };
      }, events);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }
  const sw = (sets: string[]) => ({
    list: async () => [{ id: 'lens_defog', label: 'Dew heater', hint: '', on: false }],
    set: async (id: string, on: boolean) => {
      sets.push(`${id} ${on}`);
      return { result: 'Dew heater on', switches: [] };
    },
  });

  test('lists and sets a switch, and tells the agent', async () => {
    const sets: string[] = [];
    await withControl({ capabilities: { switches: true }, switches: sw(sets) }, async (post, events) => {
      const l = await post({ action: 'switches' });
      assert.equal(l.status, 200);
      assert.equal(l.body.switches[0].id, 'lens_defog');
      const r = await post({ action: 'switch', id: 'lens_defog', on: true });
      assert.equal(r.status, 200);
      assert.equal(r.body.result, 'Dew heater on');
      assert.deepEqual(sets, ['lens_defog true']);
      assert.match(events.join(), /dew heater on from the web UI/);
    });
  });

  test('an unknown switch is a 404 and sends nothing; a driver without switches is a 501', async () => {
    const sets: string[] = [];
    await withControl({ capabilities: { switches: true }, switches: sw(sets) }, async (post) => {
      assert.equal((await post({ action: 'switch', id: 'warp_drive', on: true })).status, 404);
      assert.equal((await post({ action: 'switch', id: 'lens_defog' })).status, 400, 'on is required');
      assert.deepEqual(sets, []);
    });
    await withControl({ capabilities: { switches: false } }, async (post) => {
      assert.equal((await post({ action: 'switches' })).status, 501);
    });
  });
});
