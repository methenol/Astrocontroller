/** What the autopilot reads from a wide frame. A starless or dark frame is never cloud. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, brightStarFlux } from '../media/images.js';
import { wideVerdict } from '../media/sky-look.js';
import type { FloatImage } from '../media/images.js';

const W = 960;
const H = 540;
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

/** A night frame: a sky level with noise, stars, and what `paint` puts over it (null: leave the sky). */
function frame(o: { sky: number; stars: number; paint?: (x: number, y: number) => number | null; hide?: (x: number, y: number) => boolean }): FloatImage {
  seed = 7;
  const data = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data[y * W + x] = Math.max(0, (o.paint?.(x, y) ?? o.sky) + (rnd() - 0.5) * 0.008);
  for (let i = 0; i < o.stars; i++) {
    const cx = 5 + Math.floor(rnd() * (W - 10));
    const cy = 5 + Math.floor(rnd() * (H - 10));
    if (o.hide?.(cx, cy)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) data[(cy + dy) * W + cx + dx] = Math.min(1, data[(cy + dy) * W + cx + dx] + 0.6 * Math.exp(-(dx * dx + dy * dy) / 1.6));
  }
  return { width: W, height: H, channels: 1, data, linear: false, source: 'wide', camera: 'wide' };
}
const centre = (x: number, y: number) => Math.abs(x / W - 0.5) < 0.2 && Math.abs(y / H - 0.5) < 0.2;

describe('the wide look', () => {
  test('stars over the target: clear', () => {
    assert.equal(wideVerdict(frame({ sky: 0.12, stars: 700 })).verdict, 'clear');
  });
  test('a starless frame, bright or black, is unknown: never cloud', () => {
    for (const sky of [0, 0.01, 0.05, 0.12, 0.3, 0.6]) {
      const v = wideVerdict(frame({ sky, stars: 0 }));
      assert.notEqual(v.verdict, 'cloud', `sky ${sky}: ${v.why}`);
      assert.notEqual(v.verdict, 'clear');
    }
  });
  test('a bright smooth patch hiding stars the rest of the frame shows: cloud', () => {
    const v = wideVerdict(frame({ sky: 0.1, stars: 900, paint: (x, y) => (centre(x, y) ? 0.22 : null), hide: centre }));
    assert.equal(v.verdict, 'cloud', v.why);
  });
  test('stars missing at the centre without a patch there are not called cloud', () => {
    const v = wideVerdict(frame({ sky: 0.1, stars: 900, hide: centre }));
    assert.notEqual(v.verdict, 'cloud', v.why);
  });
});

test('star brightness follows the sky between raw frames, and a tone-mapped frame has none', () => {
  const clear = { ...frame({ sky: 0.1, stars: 400 }), linear: true };
  const dim = { ...clear, data: clear.data.map((v) => 0.1 + (v - 0.1) * 0.5) };
  const r = brightStarFlux(dim)! / brightStarFlux(clear)!;
  assert.ok(Math.abs(r - 0.5) < 0.05, String(r));
  assert.equal(brightStarFlux({ ...clear, linear: false }), null);
});

test('a raw frame of a sparse field under a moonlit gradient still counts its stars; an empty one counts none', () => {
  // the S50's Abell 7 subs of 2026-12-23: sharp stars, called blank
  const moonlit = (stars: number): FloatImage => ({ ...frame({ sky: 0.1, stars, paint: (_x, y) => 0.08 + 0.05 * (y / H) }), linear: true, source: 'tele', camera: 'tele' });
  const n = analyze(moonlit(40), 'tele').stars.count;
  assert.ok(n >= 30 && n <= 42, String(n));
  assert.equal(analyze(moonlit(0), 'tele').stars.count, 0);
});
