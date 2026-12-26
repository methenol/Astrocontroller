/** The Dwarf 3 and mini as the autopilot works them: the agent's own operations, typed. */
import { wideVerdict } from '../../media/sky-look.js';
import type { ToolContext } from '../../mcp/tools/common.js';
import { applyFocus, recordSweep, type FocusModelDriver } from '../../astro/focus-model/index.js';
import { measureSubs, subReader, type AcquisitionContext } from '../../astro/acquisition/check.js';
import { stopQualityJob } from '../../astro/acquisition/probe.js';
import { gotoTarget, startStackRecovering } from '../../mcp/tools/astro.js';
import { teleVisibility } from '../../mcp/tools/motion.js';
import { skyCheck } from '../../mcp/tools/planning.js';
import { captureDarkMaster } from '../../mcp/tools/darks.js';
import { dwarfNewestSubs } from '../../mcp/tools/media.js';
import { starFocusSweep } from '../../media/focus.js';
import { unlessAborted, waitFor } from '../../util/abort.js';
import type { OperatorDevice } from '../../autopilot/device.js';
import { dwarfModel } from './controller/model.js';

const CONNECT_MS = 5 * 60_000;
/** pitch under which the Dwarf is parked, looking down (move_motors: 2.5 is parked) */
const PARKED_PITCH_DEG = 10;
const REBOOT_MS = 6 * 60_000;
/** the tracking reported ended this long ago is ended, not between two routines */
const TRACKING_LOST_MS = 20_000;

export function dwarfOperator({ dwarf, hub }: Pick<ToolContext, 'dwarf' | 'hub'>, o: { focusModel: FocusModelDriver; acquisition: AcquisitionContext }): OperatorDevice {
  const ready = async () => {
    // a mount that tracks was pointed with the clock and site already set, and the scope refuses them now
    // (after a restart between two stacks this failed the autopilot's first step, 2026-12-26)
    if (!dwarf.isTracking()) await dwarf.syncTimeLocation();
    const p = await dwarf.readMotorPositions().catch(() => null);
    if (!p?.homed && !dwarf.isTracking()) await dwarf.homeMotors();
    await dwarf.ensureMode('DSO');
  };
  return {
    driver: 'dwarf',
    looksWhileStacking: true,
    ownDarks: () => dwarfModel(dwarf.state.device) === 'mini',
    snapshot() {
      const st = dwarf.state;
      const s = st.stacking.tele;
      const pitch = st.motors.pitchDeg;
      return {
        connected: st.connected,
        released: !!st.released,
        busy: dwarf.isBusy(),
        parked: pitch === undefined ? null : pitch < PARKED_PITCH_DEG,
        stacking: s.state === 'running',
        // only from a report: after a connect the state is not known until the scope sends one
        tracking: dwarf.isTracking() ? true : st.tracking.at !== undefined && /^(idle|stopped)$/.test(st.tracking.state) && Date.now() - st.tracking.at > TRACKING_LOST_MS ? false : undefined,
        target: s.state === 'running' ? (s.target ?? st.goto.target ?? null) : (st.goto.target ?? null),
        stacked: s.stackedCount ?? 0,
        rejected: s.currentCount !== undefined && s.stackedCount !== undefined ? Math.max(0, s.currentCount - s.stackedCount) : 0,
        batteryPct: st.battery ?? null,
        charging: !!st.charging,
        storageFreeMB: st.storage?.availableGB !== undefined ? st.storage.availableGB * 1024 : null,
        altDeg: o.focusModel.pointing().altDeg ?? null,
      };
    },
    async connect(signal) {
      if (!dwarf.state.connected) dwarf.connectLink();
      await waitFor(() => dwarf.state.connected, { signal, timeoutMs: CONNECT_MS, what: 'connecting to the Dwarf' });
      await dwarf.refreshState();
    },
    async disconnect() {
      dwarf.release();
    },
    prepare: (signal) => unlessAborted(ready(), signal),
    async goto(t, settings, signal) {
      await stopQualityJob('the autopilot sets the target up');
      const why = await unlessAborted(gotoTarget(dwarf, { name: t.name, raHours: t.raHours, decDeg: t.decDeg }), signal);
      // before any look or focus: the best focus is the filter's, and the stack is taken through this one
      if (settings.filter && settings.filter !== (await dwarf.currentFilterName())) await unlessAborted(dwarf.setSetting('tele', 'filter', settings.filter), signal);
      return { solved: false, why };
    },
    async wideLook(signal) {
      const v = await unlessAborted(skyCheck({ dwarf, hub, site: () => dwarf.requireLocation() }), signal);
      return { ...wideVerdict(v.img), image: `captures/${v.image}` };
    },
    async teleLook(target, signal) {
      const v = await unlessAborted(teleVisibility({ dwarf, hub }, { target }), signal);
      return { verdict: v.visible ? 'clear' : 'unknown', why: v.report.reason ?? 'no stars measured', stars: v.sharp.starsUsed, hfrPx: v.sharp.hfrPx, image: v.report.image };
    },
    applyFocus: (signal) => unlessAborted(applyFocus(o.focusModel), signal),
    async autofocus(signal) {
      await unlessAborted(dwarf.autofocus('astro'), signal);
    },
    async sweep(center, signal) {
      const r = await unlessAborted(starFocusSweep({ dwarf, hub }, { center: center ?? undefined }), signal);
      return { edge: r.bestAtEdge, best: r.best.position, observation: await recordSweep(o.focusModel, r) };
    },
    async captureDark(dark, signal) {
      // the Dwarf 3 has no dark filter: its darks are the owner's, with the lens covered
      if (dwarfModel(dwarf.state.device) !== 'mini') throw new Error('this telescope cannot take darks by itself');
      await captureDarkMaster(dwarf, dark);
      await waitFor(() => dwarf.state.darkCapture?.state !== 'running', { signal, timeoutMs: (dark.minutes + 5) * 60_000, what: 'the dark master', everyMs: 3000 });
      if (dwarf.state.darkCapture?.state === 'failed') throw new Error('the dark capture failed');
    },
    async startStack(s, signal) {
      await stopQualityJob('the autopilot starts a stack');
      await unlessAborted(startStackRecovering(dwarf, () => dwarf.startStackingWith('tele', { exposure: s.subS, gain: s.gain, filter: s.filter, startedBy: 'agent' })), signal);
    },
    async stopStack() {
      await stopQualityJob('the autopilot stops');
      if (dwarf.state.stacking.tele.state === 'running') await dwarf.stopStacking('tele');
    },
    check: async (signal) => (await unlessAborted(measureSubs(o.acquisition, 'check', { session: 'latest' }), signal)).calls,
    async subs(signal) {
      const reader = await subReader(o.acquisition);
      const r = await unlessAborted(dwarfNewestSubs(hub, { count: 2, onImage: reader.see }), signal);
      const read = await reader.done();
      return { subs: r.subs.length, stars: r.median.stars ?? null, hfrPx: r.median.hfrPx ?? null, roundness: r.median.roundness ?? null, ...read };
    },
    recover: async (signal) => (await unlessAborted(dwarf.recoverAstroService(), signal)).steps.join(', '),
    async reboot(signal) {
      await dwarf.power('reboot');
      await waitFor(() => !dwarf.state.connected, { signal, timeoutMs: 60_000, what: 'the reboot' }).catch(() => undefined);
      await waitFor(() => dwarf.state.connected, { signal, timeoutMs: REBOOT_MS, what: 'the telescope coming back' });
    },
    shutdown: async () => void (await dwarf.power('shutdown')),
    async park() {
      await dwarf.park();
    },
    async abort() {
      await stopQualityJob('the autopilot was interrupted');
      await dwarf.stopGoto().catch(() => undefined);
      await dwarf.stopMotion();
    },
  };
}
