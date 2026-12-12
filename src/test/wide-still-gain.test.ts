import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wideStillGain } from '../media/focus/gain-floor.js';
import { dwarfModel } from '../drivers/dwarf/controller/model.js';

// EXIF 2026-12-11: Dwarf 3 wide 60 → ISO 794 (160 → 25119 washed out); mini wide 240 → ISO 847 (60 → 116, black)
test('wide stills use each model\'s own night gain', () => {
  assert.equal(wideStillGain(dwarfModel({ name: 'DWARF3_1A2B3C' })), 60);
  assert.equal(wideStillGain(dwarfModel({ name: 'DWARF_mini_6A7478' })), 240);
  assert.equal(wideStillGain(dwarfModel({ serial: 'DM0123' })), 240);
  // model not known yet: the Dwarf 3's value, never the mini's maximum
  assert.equal(wideStillGain(null), 60);
});
