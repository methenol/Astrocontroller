import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { loadCollectingFilters, recordCollectingFilters } from '../night/collecting-filter.js';

describe('the filter an auto target is collected through', () => {
  const file = path.join(config.paths.data, 'plan', 'collecting-filters.json');

  test('a measured filter is kept, and replaced when the engine moves the target (Soul Nebula LP → IRCUT, 2026-11-30)', () => {
    fs.rmSync(file, { force: true });
    assert.deepEqual(loadCollectingFilters(), {});
    recordCollectingFilters(new Map([['ic 1848', 'LP']]), 1000);
    assert.deepEqual(loadCollectingFilters()['ic 1848'], { filter: 'LP', at: 1000 });
    // the same answer again does not touch the record
    recordCollectingFilters(new Map([['ic 1848', 'LP']]), 2000);
    assert.equal(loadCollectingFilters()['ic 1848'].at, 1000);
    recordCollectingFilters(new Map([['ic 1848', 'IRCUT'], ['m 81', 'IRCUT']]), 3000);
    assert.deepEqual(loadCollectingFilters()['ic 1848'], { filter: 'IRCUT', at: 3000 });
    assert.equal(loadCollectingFilters()['m 81'].filter, 'IRCUT');
    fs.rmSync(file, { force: true });
  });

  test('a damaged file reads as nothing measured', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    assert.deepEqual(loadCollectingFilters(), {});
    fs.writeFileSync(file, JSON.stringify({ a: { filter: '', at: 1 }, b: { filter: 'LP' }, c: { filter: 'LP', at: 5 } }));
    assert.deepEqual(loadCollectingFilters(), { c: { filter: 'LP', at: 5 } });
    fs.rmSync(file, { force: true });
  });
});
