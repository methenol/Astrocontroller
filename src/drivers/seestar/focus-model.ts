/**
 * The Seestar's part in the focus model (astro/focus-model): its device key, the wheel's filter,
 * its body temperature, the forecast air temperature, the mount's pointing, the focuser, and one
 * full-resolution tele frame for the check — one frame over the ZWO tunnel instead of a sweep's 21.
 *
 * Defaults until the sweeps say better: the Seestar's curves were flat within ~10 % over ±10–20 of
 * its focus units (S50 Pro, S30 Pro, 2026-11), and two sweeps minutes apart landed ~6 apart.
 */
import * as sky from '../../astro/sky.js';
import type { FocusModelDriver } from '../../astro/focus-model/index.js';
import type { NightServices } from '../../night/index.js';
import { seestarFacts } from './acquisition.js';
import { measureSeestar } from './focus.js';
import { deviceOf } from './focus-offsets.js';
import { canonicalFilter, seestarWheel } from './filters.js';
import type { Seestar } from './device.js';

export function seestarFocusModel(scope: Seestar, night?: NightServices | null, facts = seestarFacts(scope)): FocusModelDriver {
  let key: { key: string; label: string } | null = null;
  return {
    driver: 'seestar',
    defaults: { toleranceUnits: 10, sweepNoiseUnits: 6 },
    async device() {
      key ??= await deviceOf(facts);
      return key;
    },
    async filter() {
      const w = await seestarWheel(scope);
      return w.position !== null && w.slots[w.position] !== undefined ? canonicalFilter(w.slots[w.position]) : null;
    },
    scopeC: () => scope.state.power.tempC,
    airC: () => night?.plan.temperatureAt(),
    pointing() {
      const m = scope.state.mount;
      const loc = scope.location();
      const target = scope.state.view.target;
      if (m.raHours === undefined || m.decDeg === undefined || !loc) return { target };
      try {
        const h = sky.altAz(loc, m.raHours, m.decDeg, new Date());
        return { altDeg: Math.round(h.altitude * 10) / 10, azDeg: Math.round(h.azimuth * 10) / 10, target };
      } catch {
        return { target };
      }
    },
    night: () => night?.nightOf() ?? new Date().toISOString().slice(0, 10),
    position: () => scope.focuserPosition('tele'),
    moveTo: (p) => scope.focusTo(p, 'tele'),
    measure: async (o) => (await measureSeestar(scope, o)).sharp,
    blocked() {
      if (!scope.state.connected || scope.state.released) return 'the Seestar is not connected';
      if (scope.state.mount.parked) return 'the arm is parked';
      if (scope.isStacking()) return 'a stack is collecting: stop_stacking first';
      const op = scope.isBusy();
      return op ? `${op} is running` : null;
    },
    min: 0,
    // the sweep lands on its best from one step below (focus.ts): the same here
    approach: 1,
    get max() {
      return scope.state.focus.maxStep ?? 2600;
    },
    sweepCall: (c) => `star_focus center=${Number.isFinite(c) ? c : '<the autofocus result>'} range=10 step=1`,
    autofocusCall: 'autofocus',
    async autofocus() {
      await scope.autofocus();
      return scope.focuserPosition('tele');
    },
    journal: (t, p) => night?.recorder.noteFocus(t, p),
  };
}
