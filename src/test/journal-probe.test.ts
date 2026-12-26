import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal } from '../night/journal.js';
import { JournalRecorder, type ScopeSnapshot } from '../night/recorder.js';
import { journalNight } from '../night/clock.js';
import { probing, whileProbing } from '../astro/acquisition/probe.js';

test('a session stays open through a long measurement, and closes once nothing is done on it (2026-12-26)', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  class FakeProbe extends EventEmitter {
    snap: ScopeSnapshot = { connected: true, goto: { state: 'idle' }, autofocus: { state: 'idle' }, fineFocus: { running: false }, stack: { running: false } };
    snapshot() {
      return structuredClone(this.snap);
    }
  }
  const journal = new Journal({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'journal-')) });
  const probe = new FakeProbe();
  let t = Date.UTC(2026, 10, 14, 5);
  const rec = new JournalRecorder({ journal, probe, site: () => ({ lat: 31.5, lon: -99.4, elev: 450 }), now: () => t, settleMs: 0 });
  const session = () => journal.night(journalNight(t)).sessions[0];
  rec.observe();
  probe.snap.stack = { running: true, target: 'M 31', stacked: 0, subS: 30 };
  rec.observe();
  t += 60e3;
  probe.snap.stack = { running: false, target: 'M 31', stacked: 2, subS: 30 };
  rec.observe();
  await whileProbing(async () => {
    for (let k = 0; k < 25; k++) {
      t += 60e3;
      rec.tick();
    }
  });
  ctx.mock.timers.tick(5_000);
  assert.ok(!probing());
  assert.equal(session().status, 'active');
  t += 21 * 60e3;
  rec.tick();
  assert.equal(session().status, 'done');
});
