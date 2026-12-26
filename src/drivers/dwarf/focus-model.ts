/**
 * The Dwarf's part in the focus model (astro/focus-model): its device key, the tele filter, the
 * tele camera's temperature (what the DWARFLAB app shows), the forecast air temperature, the
 * pointing, the focuser, and one tele still for the check (the star_sharpness measurement, at the
 * filter's exposure) — ~22 s instead of a sweep's ~8 min.
 *
 * Defaults until the sweeps say better: the Dwarf 3's curve is steep (the stars grow 10 % within
 * ~±2.5 focus units, 2026-11), and two sweeps minutes apart landed ~3 apart.
 */
import * as sky from '../../astro/sky.js';
import type { FocusModelDriver } from '../../astro/focus-model/index.js';
import { measureTele } from '../../media/focus.js';
import type { StreamHub } from '../../media/streams.js';
import type { NightServices } from '../../night/index.js';
import { dwarfFacts } from './acquisition.js';
import { FOCUS_MAX, type Dwarf } from './device.js';
import { deviceOf } from './focus-offsets.js';

export function dwarfFocusModel(dwarf: Dwarf, hub: StreamHub, night?: NightServices | null, facts = dwarfFacts(dwarf)): FocusModelDriver {
  let key: { key: string; label: string } | null = null;
  return {
    driver: 'dwarf',
    defaults: { toleranceUnits: 2.5, sweepNoiseUnits: 3 },
    async device() {
      if (!key) {
        const d = await deviceOf(facts);
        key = { key: d.key, label: d.label };
      }
      return key;
    },
    filter: () => dwarf.currentFilterName(),
    scopeC: () => dwarf.state.temperatureC,
    airC: () => night?.plan.temperatureAt(),
    pointing() {
      const p = dwarf.state.pointing;
      const loc = dwarf.location();
      const target = dwarf.state.goto.target ?? dwarf.state.tracking.target;
      if (p?.raHours === undefined || p.decDeg === undefined || !loc) return { target };
      try {
        const h = sky.altAz(loc, p.raHours, p.decDeg, new Date());
        return { altDeg: Math.round(h.altitude * 10) / 10, azDeg: Math.round(h.azimuth * 10) / 10, target };
      } catch {
        return { target };
      }
    },
    night: () => night?.nightOf() ?? new Date().toISOString().slice(0, 10),
    position: () => dwarf.settledFocusPosition(),
    moveTo: (p) => dwarf.focusTo(p),
    measure: async (o) => (await measureTele({ dwarf, hub }, { wideAperturePx: o?.wideAperturePx })).sharp,
    blocked() {
      const st = dwarf.state;
      if (!st.connected || st.released) return 'the Dwarf is not connected';
      if (st.stacking.tele.state === 'running') return 'a tele stack is collecting: live_stacking action=stop first';
      const op = dwarf.isBusy();
      return op ? `${op} is running` : null;
    },
    min: 0,
    max: FOCUS_MAX,
    sweepCall: (c) => `star_focus center=${Number.isFinite(c) ? c : '<the autofocus result>'} range=10 step=1, then star_sharpness`,
    autofocusCall: 'autofocus mode=astro',
    journal: (t, p) => night?.recorder.noteFocus(t, p),
  };
}
