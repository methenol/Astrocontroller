/**
 * The ZWO Seestar driver: the device (control link, image sockets, and the ZWO Telescope Network
 * tunnel when SEESTAR_CONNECTION=zwo), its MCP tools, the shared web UI through its adapter, its
 * live views and the duty loop.
 *
 * Its storage (sessions, album, transfers into the library) is registered for the library at
 * creation (storage.ts).
 */
import type http from 'node:http';
import type { Express } from 'express';
import { config } from '../../config.js';
import { DutyLoop } from '../../agent/duty.js';
import { setCaptureCheck, setDeviceLibrary } from '../../library/device-library.js';
import { cancelActiveJobs } from '../../library/transfer.js';
import { StarfrontNights } from '../../agent/starfront.js';
import { mountWeb } from '../../web/server.js';
import type { DriverDeps, DriverRuntime, TelescopeDriver } from '../types.js';
import { Seestar } from './device.js';
import { seestarDuty } from './duty.js';
import { seestarMcpSpec } from './mcp.js';
import { seestarMedia, seestarWeb } from './web.js';
import { seestarProbe } from './journal.js';
import { seestarCaptureCheck } from './storage.js';
import { createNight, withNightPlan, type NightServices } from '../../night/index.js';
import { NOMINAL_FOV } from './focus.js';
import { seestarFacts } from './acquisition.js';
import { installSeestarFilterFocus, seestarCalibrationDriver } from './focus-offsets.js';
import { seestarFocusModel } from './focus-model.js';
import { seestarOperator } from './operator.js';
import { seestarProbeDriver } from './probe.js';
import { createController } from '../../autopilot/index.js';
import { recordSweep } from '../../astro/focus-model/index.js';
import { pickDevice } from '../../astro/acquisition/devices.js';
import { findProject } from '../../night/mosaics.js';
import { startSeestarMosaic } from './mcp.js';

function create({ agent }: DriverDeps): DriverRuntime {
  const scope = new Seestar();
  // every wheel change keeps the focus equivalent by the measured offsets (focus_offsets)
  installSeestarFilterFocus(scope);
  // the night plan's lines go into every duty sample; the night needs the duty (its journal and events), so it is bound late
  let night: NightServices | null = null;
  // on autonomous nights the agent keeps being woken while the scope is released: it connects it again itself
  const duty: DutyLoop = new DutyLoop(withNightPlan(seestarDuty(scope, { autonomous: (): boolean => !!nights?.enabled, transferHold: (): string | null => nights?.transferHold() ?? null, roofLines: (): string[] => nights?.dutyLines() ?? [] }), () => night), agent);
  const media = seestarMedia(scope);
  setDeviceLibrary(media.storage);
  setCaptureCheck(seestarCaptureCheck(() => ({ connected: scope.state.connected, stacking: scope.isStacking(), target: scope.state.view.target ?? null })));
  // Starfront's autonomous nights: only with STARFRONT_REMOTE_ZWO on a scope over ZWO Telescope Network
  const nights: StarfrontNights | null = config.starfront.available
    ? new StarfrontNights({
        duty,
        site: () => scope.requireLocation(),
        planStart: () => {
          try {
            return night?.plan.currentNight().window.start.getTime() ?? null;
          } catch {
            return null;
          }
        },
      })
    : null;
  night = createNight({
    site: () => scope.location(),
    fovArcmin: () => {
      const f = scope.state.fov ?? NOMINAL_FOV;
      return { w: f.h * 60, h: f.v * 60 };
    },
    probe: seestarProbe(scope),
    duty,
    facts: seestarFacts(scope),
  });
  const focusModel = seestarFocusModel(scope, night);
  const acquisition = {
    site: () => scope.requireLocation(),
    facts: seestarFacts(scope),
    night,
    sessionSubs: (folder: string) => media.storage.sessionSubs(folder),
    darkFrames: () => media.storage.darkFrames(),
    probe: seestarProbeDriver(scope, media, () => pickDevice({ driver: 'seestar', model: scope.state.device.model, focalLengthMm: scope.state.device.focalLengthMm, chip: scope.state.device.chipSize }).spec.gain.default),
  };
  const calibration = seestarCalibrationDriver(scope);
  const sweep = calibration.sweep;
  // the calibration's sweeps go into the focus model, as they do when the agent runs them
  calibration.sweep = async (o) => {
    const r = await sweep(o);
    await recordSweep(focusModel, r, { source: 'calibration', filter: o.filter });
    return r;
  };
  const { controller, autopilot } = createController({
    device: seestarOperator(scope, media, { focusModel, acquisition }),
    night,
    duty,
    agent,
    acquisition,
    calibration: { calibration, night },
    startNative: async (id) => {
      const p = findProject(id);
      if (!p) throw new Error(`no mosaic project ${id}`);
      await startSeestarMosaic(scope, p);
    },
    starfront: nights,
  });
  const web = seestarWeb(scope, media, nights);
  const mcp = seestarMcpSpec(scope, duty, media, nights, night);
  return {
    device: scope,
    mcp,
    mountWeb: (app: Express, server: http.Server) => mountWeb(app, server, { scope: web, agent, duty, night, controller, autopilot, tools: mcp }),
    start: () => {
      scope.start();
      nights?.start();
      night?.start();
      controller.start();
    },
    shutdownSteps: () => [
      ['transfers', () => void cancelActiveJobs()],
      ['autopilot', () => controller.stop()],
      ['starfront', () => nights?.stop()],
      ['night plan', () => night?.stop()],
      ['timelapse', () => media.capture.stop()],
      ['survey', () => void media.survey.stop()],
      ['streams', () => media.hub.shutdown()],
      ['duty', () => duty.dispose()],
      ['telescope link', () => scope.stop()],
    ],
    describeTarget: () => {
      const s = config.seestar;
      return s.connection === 'zwo' ? `Seestar via ZWO Telescope Network (tunnel at ${s.host}:${s.rpcPort})` : `Seestar at ${s.host}:${s.rpcPort}`;
    },
  };
}

export const seestarDriver: TelescopeDriver = { id: 'seestar', label: 'ZWO Seestar', create };
