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

  test('no filter in the name and the header disagrees: fails', () => {
    const f = fitsFile(dir, 'frame_0001.fits', { FILTER: "'Astro'" });
    assert.throws(() => checkSubFilter(f, 'Duo-Band'), /not measured/);
  });
});
