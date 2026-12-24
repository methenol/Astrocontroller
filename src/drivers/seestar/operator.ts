/**
 * The Seestar as the autopilot works it: the agent's own operations (GoTo with its plate solve
 * measured, one full-resolution tele frame, the sweep, the stack), typed. The wide camera is not
 * free while the tele stacks, so nothing here borrows it then.
 */
import { config } from '../../config.js';
import { brightStarFlux, type FloatImage } from '../../media/images.js';
import { wideVerdict } from '../../media/sky-look.js';
import { applyFocus, recordSweep, type FocusModelDriver } from '../../astro/focus-model/index.js';
import { measureSubs, type AcquisitionContext } from '../../astro/acquisition/check.js';
import { stopQualityJob } from '../../astro/acquisition/probe.js';
import { displayJpeg, saveCapture } from '../../mcp/tools/common.js';
import { unlessAborted, waitFor } from '../../util/abort.js';
import type { GotoSpec, OperatorDevice } from '../../autopilot/device.js';
import type { TargetSettings } from '../../night/procedure.js';
import type { Seestar } from './device.js';
import { journalSweep, seestarFocusSweep } from './focus.js';
import { setSeestarFilter } from './filters.js';
import { seestarCentring, seestarGoto } from './mcp.js';
import { seestarNewestSubs } from './mcp-media.js';
import { seestarVisibility } from './mcp-parity.js';
import type { SeestarMedia } from './web.js';

/** the ZWO tunnel takes 5–10 min to come up */
const CONNECT_MS = 14 * 60_000;

export function seestarOperator(scope: Seestar, media: SeestarMedia, o: { focusModel: FocusModelDriver; acquisition: AcquisitionContext }): OperatorDevice {
  const settle = async (s: TargetSettings) => {
    await stopQualityJob('the autopilot sets the target up');
    if (s.filter) await setSeestarFilter(scope, s.filter);
    if (s.subS) await scope.setExposure({ stackMs: s.subS * 1000 }, 'tele');
  };
  return {
    driver: 'seestar',
    looksWhileStacking: false,
    ownDarks: () => true,
    snapshot() {
      const st = scope.state;
      return {
        connected: st.connected,
        released: !!st.released,
        busy: scope.isBusy(),
        parked: st.mount.parked ?? null,
        stacking: scope.isStacking(),
        target: st.view.target ?? null,
        stacked: scope.stackedFrames(),
        rejected: st.stack.dropped ?? 0,
        batteryPct: st.power.batteryPct ?? null,
        charging: !!st.power.charging,
        storageFreeMB: st.storage.freeMB ?? null,
        altDeg: o.focusModel.pointing().altDeg ?? null,
      };
    },
    async connect(signal) {
      if (!scope.state.connected) scope.connectLink();
      await waitFor(() => scope.state.connected, { signal, timeoutMs: CONNECT_MS, what: 'connecting to the Seestar' });
      await scope.refreshState();
    },
    disconnect: () => scope.release(),
    async prepare(signal) {
      // a connect whose first read failed knows of no stack: it is read before anything moves the scope
      await unlessAborted(scope.refreshState(), signal);
      await scope.syncTimeLocation();
      if (scope.state.mount.parked) await unlessAborted(scope.openArm(), signal);
    },
    async goto(t: GotoSpec, settings, signal) {
      await settle(settings);
      const spec = { name: t.name, raHours: t.raHours, decDeg: t.decDeg, lpFilter: settings.filter ? /^lp/i.test(settings.filter) : undefined };
      let r = await unlessAborted(seestarGoto(scope, spec), signal);
      // off-centre is fixed by the scope's own second GoTo, once
      if (r.centring.measured && r.centring.centred === false) r = await unlessAborted(seestarGoto(scope, spec), signal);
      const c = r.centring;
      if (c.measured && c.centred === false) throw new Error(`the target is not centred after a second GoTo: ${c.verdict}`);
      return { solved: c.measured && c.centred === true, why: c.verdict ?? c.note ?? 'GoTo done' };
    },
    async wideLook(signal) {
      if (scope.isStacking()) return { verdict: 'unknown', why: 'the wide camera is not free while the tele stacks' };
      const { img } = await unlessAborted(media.liveFrame('wide'), signal);
      const image = saveCapture(await displayJpeg(img, 1024), 'autopilot_wide');
      return { ...wideVerdict(img), image: `captures/${image}` };
    },
    async teleLook(target, signal) {
      const v = await unlessAborted(seestarVisibility(scope, target), signal);
      return { verdict: v.visible ? 'clear' : 'unknown', why: v.report.reason ?? 'no stars measured', stars: v.sharp.starsUsed, hfrPx: v.sharp.hfrPx, image: v.report.image };
    },
    applyFocus: (signal) => unlessAborted(applyFocus(o.focusModel, { signal }), signal),
    async autofocus(signal) {
      await unlessAborted(scope.autofocus(), signal);
    },
    async sweep(center, signal) {
      const r = await unlessAborted(seestarFocusSweep(scope, { center: center ?? undefined }), signal);
      const observation = await recordSweep(o.focusModel, r);
      journalSweep(o.focusModel, r, observation);
      return { edge: r.bestAtEdge, best: r.best.position, observation };
    },
    async captureDark() {
      /* the firmware makes its own darks */
    },
    async startStack(settings, signal) {
      await settle(settings);
      await unlessAborted(scope.startStack(false), signal);
    },
    async stopStack() {
      await stopQualityJob('the autopilot stops');
      if (scope.isStacking()) await scope.stopStack();
    },
    check: async (signal) => (await unlessAborted(measureSubs(o.acquisition, 'check', { session: 'latest' }), signal)).calls,
    async subs(signal) {
      // raw subs (~16 MB each over the tunnel, 4-16 s): the live preview is tone-mapped frame by frame,
      // so its star count and HFR drift on a steady sky (2026-12-23, S30: 2181 to 1575 stars while the raw subs held)
      if (!scope.isStacking()) return null;
      // while a new stack shoots its darks the newest subs are the last target's: they would become this one's baseline
      if (!scope.stackedFrames()) return null;
      const flux: number[] = [];
      let newest: FloatImage | null = null;
      const r = await unlessAborted(seestarNewestSubs(scope, media, { count: 2, onImage: (_f, img) => {
        newest = img;
        flux.push(brightStarFlux(img) ?? NaN);
      } }), signal);
      if (!r.subs.length || !newest) return null;
      const file = saveCapture(await displayJpeg(newest, 1024), 'autopilot_sub');
      const seen = flux.filter(Number.isFinite);
      return { subs: r.subs.length, stars: r.median.stars !== undefined ? Math.round(r.median.stars) : null, hfrPx: r.median.hfrPx ?? null, roundness: r.median.roundness ?? null, flux: seen.length ? seen.reduce((a, b) => a + b, 0) / seen.length : null, image: `captures/${file}` };
    },
    async recover(signal) {
      const { stopped } = await scope.stopWork();
      await unlessAborted(scope.refreshState(), signal);
      return stopped.length ? `stopped ${stopped.join(', ')}` : 'state read again';
    },
    // off for the Seestar: over ZWO a reboot also drops the one remote session
    reboot: null,
    // reached over ZWO it is somewhere nobody can press its button
    shutdown: config.seestar.connection === 'zwo' ? null : async () => void (await scope.power('shutdown')),
    async park() {
      if (!scope.state.mount.parked) await scope.park();
    },
    async abort() {
      await stopQualityJob('the autopilot was interrupted');
      await scope.stopWork();
    },
  };
}

export { seestarCentring };
