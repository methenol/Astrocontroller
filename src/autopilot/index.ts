/** The autopilot put together for a driver: the engine on the plan, the forecast, the transfers and the switch. */
import { nightWindow } from '../astro/sky.js';
import * as weather from '../astro/weather.js';
import { config } from '../config.js';
import { beginQuality, type AcquisitionContext } from '../astro/acquisition/check.js';
import { qualityJob } from '../astro/acquisition/probe.js';
import type { ControllerId, DutyLoop } from '../agent/duty.js';
import type { AgentBridge } from '../agent/omp.js';
import * as library from '../library/transfer.js';
import { errMsg, logger } from '../log.js';
import { beginCalibration, skipCalibration, type FocusOffsetContext } from '../mcp/tools/focus-offsets.js';
import { nextMosaicPanel } from '../mcp/tools/mosaic.js';
import { findProject } from '../night/mosaics.js';
import type { NightServices } from '../night/index.js';
import type { HourForecast } from '../astro/weather/score.js';
import { NightController } from './controller.js';
import type { OperatorDevice } from './device.js';
import { Autopilot } from './engine.js';
import { DRIFT_LEVELS, loadPolicy } from './policy.js';
import { weatherView } from './weather.js';

export { NightController } from './controller.js';
export { Autopilot } from './engine.js';

const log = logger('autopilot');
/** the scope is made ready this long before the plan starts (over ZWO the connect lead is Starfront's) */
const LEAD_MS = 15 * 60_000;
const FORECAST_EVERY_MS = 10 * 60_000;

export interface AutopilotDeps {
  device: OperatorDevice;
  night: NightServices;
  duty: DutyLoop;
  agent: AgentBridge;
  acquisition: AcquisitionContext;
  calibration: FocusOffsetContext;
  startNative(projectId: string): Promise<void>;
  /** Starfront's autonomous nights, on a scope that has them */
  starfront?: { readonly enabled: boolean; roofNow(): boolean | null; roofAwaited(): boolean; transferHold(): string | null } | null;
}

export function createController(d: AutopilotDeps): { controller: NightController; autopilot: Autopilot } {
  let hours: HourForecast[] | null = null;
  let fetchedAt = 0;
  // decide() needs the forecast at once: it is kept here and refreshed beside the loop
  const forecast = (now: number) => {
    if (now - fetchedAt < FORECAST_EVERY_MS) return hours;
    fetchedAt = now;
    const site = d.acquisition.site;
    void (async () => weather.forecast(site(), config.observer.timezone))().then(
      (f) => (hours = f.hours),
      (e) => log.debug(`no forecast: ${errMsg(e)}`),
    );
    return hours;
  };
  const autopilot = new Autopilot({
    device: d.device,
    night: () => d.night.nightOf(),
    pastDawn: () => {
      // once the darkness has ended the window is the coming night's, whose sunset is still ahead
      const w = nightWindow(d.acquisition.site());
      const evening = w.sunset ?? w.darkStart;
      return !!evening && Date.now() < evening.getTime();
    },
    action: async () => (await d.night.plan.nowView()).action,
    leadMs: () => (d.starfront?.enabled ? Math.max(LEAD_MS, config.starfront.connectLeadMin * 60_000) : LEAD_MS),
    checks: () => d.night.plan.sessionChecks(undefined, DRIFT_LEVELS[loadPolicy().focusDrift].ready),
    weather: (until) => weatherView(forecast(Date.now()), Date.now(), until),
    facts: () => {
      const s = d.night.recorder.active()?.session;
      const focus = s ? [...s.marks].reverse().find((m) => m.kind === 'focus-done' || m.kind === 'finefocus-done') : undefined;
      const airAt = d.night.plan.temperatureAt();
      return { ...(focus ? { minutesSinceFocus: (Date.now() - focus.at) / 60_000 } : {}), ...(focus && airAt !== undefined && s ? tempChange(d.night, focus.at, airAt) : {}) };
    },
    quality: {
      view(target) {
        const j = qualityJob(target);
        return j ? { status: j.status, settings: j.answer?.settings ?? null } : null;
      },
      begin: async (name, refresh) => (await beginQuality(d.acquisition, name, { refresh })).job !== null,
    },
    calibration: {
      begin: async (field) => void (await beginCalibration(d.calibration, { field })),
      skip: async (why) => void (await skipCalibration(d.calibration, why)),
    },
    roof: () => (d.starfront?.enabled ? { open: d.starfront.roofNow(), awaited: d.starfront.roofAwaited() } : null),
    panel(projectId) {
      const p = findProject(projectId);
      if (!p) return null;
      const n = nextMosaicPanel(d.night, p);
      if ('goto' in n && n.goto) return { goto: { name: n.goto.name, raHours: n.goto.ra_hours, decDeg: n.goto.dec_deg }, minutes: n.stack_minutes, complete: false };
      return { goto: { name: p.gotoName }, minutes: 0, complete: !!n.complete };
    },
    startNative: d.startNative,
    async hold(target, h) {
      if (h.skip) await d.night.plan.skip(target, { reason: h.reason, by: 'autopilot' });
      // an obstruction is held until the target's path takes it clear, which the plan works out
      else await d.night.plan.obscured(target, { cause: h.cause, minutes: h.cause === 'obstruction' ? undefined : h.minutes, reason: h.reason, by: 'autopilot' });
    },
    async transfer(_why, o) {
      const held = d.starfront?.transferHold();
      if (held) return 'the transfers wait for the roof to close';
      const { sessions } = await library.listDeviceSessions(true);
      // a session still being written is not copied half: neither the running target's, nor the newest on the card
      const running = o?.exceptRunning ? [...sessions].sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))[0]?.folder : null;
      const flat = (x: string) => x.replace(/\s+/g, '').toLowerCase();
      const due = sessions.filter((s) => !s.transferred && (s.fitsCount ?? 0) > 0 && !(o?.exceptRunning && (s.folder === running || flat(s.target) === flat(o.exceptRunning))));
      for (const s of due) await library.transferSession(s.folder, { includeCalibration: true, includeSubframes: true });
      return due.length ? `copying ${due.length} session${due.length === 1 ? '' : 's'}` : 'everything is in the library already';
    },
    untransferred: async () => (await library.listDeviceSessions(true)).sessions.filter((s) => !s.transferred && (s.fitsCount ?? 0) > 0).length,
    transfers: () => library.listJobs().filter((j) => j.kind === 'transfer_session' && (j.status === 'queued' || j.status === 'running')).length,
    cancelTransfers: () => void library.cancelActiveJobs(),
    note(text, target) {
      const n = d.night.nightOf();
      if (n) d.night.journal.addNote(n, { text, author: 'autopilot', target });
    },
    notify(text) {
      const n = d.night.nightOf();
      if (n) d.night.journal.event(n, 'autopilot', text);
      d.agent.note('info', `Autopilot: ${text}`);
    },
    onDuty: () => d.duty.controller === 'autopilot' && d.duty.status().status === 'active',
  });
  const fallback = config.agent.nightController as ControllerId | '';
  return { autopilot, controller: new NightController({ duty: d.duty, autopilot, stopAgent: () => d.agent.abort(), fallback: fallback || null }) };
}

function tempChange(night: NightServices, at: number, now: number): { tempChangeC?: number } {
  const then = night.plan.temperatureAt(at);
  return then === undefined ? {} : { tempChangeC: Math.abs(now - then) };
}
