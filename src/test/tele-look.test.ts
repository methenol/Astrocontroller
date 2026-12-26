import { test } from 'node:test';
import assert from 'node:assert/strict';
import { showsSky } from '../mcp/tools/motion.js';

test('trailed stars after a GoTo are a clear view; round blurs and starless frames are not', () => {
  // the Dwarf 3's looks of 2026-12-25/26
  assert.equal(showsSky({ ok: true, starsUsed: 60, hfrPx: 6.28, roundness: 0.32 }), true);
  assert.equal(showsSky({ ok: true, starsUsed: 60, hfrPx: 1.74, roundness: 0.78 }), true);
  assert.equal(showsSky({ ok: true, starsUsed: 52, hfrPx: 10.53, roundness: 0.9 }), false);
  assert.equal(showsSky({ ok: true, starsUsed: 8, hfrPx: 6.28, roundness: 0.32 }), false);
  assert.equal(showsSky({ ok: false, starsUsed: 60, hfrPx: 1.7, roundness: 0.8 }), false);
});
