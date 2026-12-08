/**
 * The Dwarf mini's quality probe, 2026-12-05: points asked for Duo-Band were filed as Astro (a sky of
 * 22.5 mag/arcsec² no broadband filter shows at that site). A copied sub is checked against the
 * filter asked for: its name is the firmware's own label, its header is corrected when only it is wrong.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSubFilter, subNameFilter } from '../drivers/dwarf/probe.js';
import { sameFilter } from '../astro/acquisition/devices.js';
import { resetStoreCache, storeView } from '../astro/acquisition/store.js';
import { config } from '../config.js';

/** A FITS file with these header cards (FILTER among them, or not) and a little data. */
function fitsFile(dir: string, name: string, cards: Record<string, string>): string {
  const all = { SIMPLE: 'T', BITPIX: '16', NAXIS: '2', NAXIS1: '2', NAXIS2: '2', ...cards };
  let h = Object.entries(all).map(([k, v]) => `${k.padEnd(8)}= ${v.padStart(20)}`.padEnd(80)).join('') + 'END'.padEnd(80);
  h = h.padEnd(2880);
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.concat([Buffer.from(h, 'latin1'), Buffer.alloc(2880)]));
  return file;
}
const headerFilter = (file: string) => /FILTER  =\s*'([^']*)'/.exec(fs.readFileSync(file).toString('latin1', 0, 2880))?.[1]?.trim() ?? null;

describe('the probe sub is shot through the filter asked for', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-filter-'));

  test('the filter in a Dwarf sub name', () => {
    assert.equal(subNameFilter('M 42_15s60_Duo-Band_20261127-015854121_22C.fits'), 'Duo-Band');
    assert.equal(subNameFilter('NGC 281_15s60_Astro_20261126-230529728_23C.fits'), 'Astro');
    assert.equal(subNameFilter('LBN 534_90s50_Duo-Band_20261205-200100000_33C.fits'), 'Duo-Band');
    assert.equal(subNameFilter('frame.fits'), null);
  });

  test('header and name agree with the request: nothing to do', () => {
    const f = fitsFile(dir, 'LBN 534_90s50_Duo-Band_20261205-200100000_33C.fits', { FILTER: "'Duo-Band'" });
    assert.equal(checkSubFilter(f, 'Duo-Band'), null);
    assert.equal(headerFilter(f), 'Duo-Band');
  });

  test('the name agrees, the header says Astro: the copy is corrected and said', () => {
    const f = fitsFile(dir, 'LBN 534_90s50_Duo-Band_20261205-200200000_33C.fits', { FILTER: "'Astro   '" });
    assert.match(checkSubFilter(f, 'Duo-Band') ?? '', /header said filter Astro/);
    assert.equal(headerFilter(f), 'Duo-Band');
  });

  test('a header without a FILTER card gets one', () => {
    const f = fitsFile(dir, 'LBN 534_90s50_Duo-Band_20261205-200300000_33C.fits', {});
    assert.match(checkSubFilter(f, 'Duo-Band') ?? '', /header said filter \(none\)/);
    assert.equal(headerFilter(f), 'Duo-Band');
  });

  test('the name says another filter: the point fails, nothing filed under the wrong one', () => {
    const f = fitsFile(dir, 'LBN 534_90s50_Astro_20261205-200400000_33C.fits', { FILTER: "'Astro'" });
    assert.throws(() => checkSubFilter(f, 'Duo-Band'), /shot through Astro, not the Duo-Band asked for/);
  });

  test('the mini names its Duo-Band subs HO: that is Duo-Band, header and all', () => {
    assert.equal(subNameFilter('LBN 688_90s50_HO_20261205-213357127_32C.fits'), 'HO');
    const f = fitsFile(dir, 'LBN 688_90s50_HO_20261205-213357127_32C.fits', { FILTER: "'HO      '" });
    assert.equal(checkSubFilter(f, 'Duo-Band'), null);
    assert.throws(() => checkSubFilter(f, 'Astro'), /shot through HO, not the Astro asked for/);
  });

  test('HO is the Duo-Band filter for the records too', () => {
    assert.ok(sameFilter('HO', 'Duo-Band'));
    assert.ok(!sameFilter('HO', 'Astro'));
  });

  test('no filter in the name and the header disagrees: fails', () => {
    const f = fitsFile(dir, 'frame_0001.fits', { FILTER: "'Astro'" });
    assert.throws(() => checkSubFilter(f, 'Duo-Band'), /not measured/);
  });
});

describe('measurements already filed under another filter than their sub', () => {
  test('a shot whose sub name gives another filter loses its sky, sub length and quality; its seeing and the rest stand', () => {
    const file = path.join(config.paths.data, 'acquisition.json');
    const had = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const dev = 'dwarf-mini:T1';
    const bad = { at: 1796500957771, device: dev, filter: 'Astro', gain: 50, subS: 90 };
    const good = { at: 1796400000000, device: dev, filter: 'Duo-Band', gain: 50, subS: 90 };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      sensors: {},
      sky: [{ ...bad, rateAduPerS: 0.12, sqmThere: 22.51 }, { ...good, rateAduPerS: 0.5, sqmThere: 20.9 }],
      seeing: [{ at: bad.at, device: dev, fwhmArcsec: 28 }],
      subLength: [{ ...bad, frame: 'LBN 534_90s50_HO_20261205-200237772_33C.fits' }, { ...good, frame: 'M 42_90s50_Duo-Band_20261127-015854121_22C.fits' }],
      quality: [{ ...bad, id: 'q1', frames: ['LBN 534_90s50_HO_20261205-200237772_33C.fits'] }, { ...good, id: 'q2', frames: ['M 42_90s50_HO_20261127-015854121_22C.fits'] }],
    }));
    try {
      resetStoreCache();
      const s = storeView();
      assert.deepEqual(s.sky.map((x) => x.at), [good.at]);
      assert.deepEqual(s.subLength.map((x) => x.at), [good.at]);
      assert.deepEqual(s.quality.map((x) => x.id), ['q2'], 'an HO sub filed as Duo-Band is right and stays');
      assert.equal(s.seeing.length, 1);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).quality.length, 1, 'the repair is written back');
    } finally {
      if (had) fs.writeFileSync(file, had);
      else fs.rmSync(file, { force: true });
      resetStoreCache();
    }
  });
});
