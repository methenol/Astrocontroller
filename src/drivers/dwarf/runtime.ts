/**
 * The DWARFLAB Dwarf 3 driver: the device, its live streams, its MCP tools and web UI, and the
 * services that watch over a night with it (duty loop, travel guard, stack supervisor, charge watch).
 */
import type http from 'node:http';
import type { Express } from 'express';
import { config } from '../../config.js';
import { Dwarf } from './device.js';
import { StreamHub } from '../../media/streams.js';
import { dwarfMcpSpec } from '../../mcp/server.js';
import { mountWeb } from '../../web/server.js';
import { dwarfWeb } from './web.js';
import { watchCharging, type ChargeWatch } from '../../agent/charge-watch.js';
import { DutyLoop } from '../../agent/duty.js';
import { clock } from '../../agent/duty/time.js';
import { TravelGuard } from './travel-guard.js';
import { StackSupervisor } from './stack-supervisor.js';
import { cancelActiveJobs } from '../../library/transfer.js';
import { setCaptureCheck } from '../../library/device-library.js';
import { dwarfCaptureCheck } from './library.js';
import { flushWire } from './wirelog.js';
import { dwarfDuty } from './duty.js';
import type { DriverDeps, DriverRuntime, TelescopeDriver } from '../types.js';
import { createNight, withNightPlan, type NightServices } from '../../night/index.js';
import { dwarfProbe } from './journal.js';
import { dwarfDarkFrames, dwarfFacts, dwarfSessionSubs } from './acquisition.js';
import { dwarfCalibrationDriver, installDwarfFilterFocus } from './focus-offsets.js';
import { dwarfFocusModel } from './focus-model.js';
import { dwarfOperator } from './operator.js';
import { dwarfProbeDriver } from './probe.js';
import { createController } from '../../autopilot/index.js';
import { recordSweep } from '../../astro/focus-model/index.js';
import { findProject } from '../../night/mosaics.js';
import { startDwarfMosaic } from '../../mcp/tools.js';

function create({ agent }: DriverDeps): DriverRuntime {
  const dwarf = new Dwarf();
  setCaptureCheck(dwarfCaptureCheck(() => dwarf.state));
  // every tele filter change keeps the focus equivalent by the measured offsets (focus_offsets)
  installDwarfFilterFocus(dwarf);
  const hub = new StreamHub(dwarf);
  const dutyScope = dwarfDuty(dwarf);
  let night: NightServices | null = null;
  const duty = new DutyLoop(withNightPlan(dutyScope, () => night), agent);
  const travelGuard = new TravelGuard(dwarf, (t) => duty.event(t));
  const stackSupervisor = new StackSupervisor(dwarf, (t) => duty.event(t), { autoStopAfterMs: config.dwarf.stackAutoStopMin * 60_000, clock: (t) => clock(t) });
  dutyScope.stackSupervisor = stackSupervisor;
  let chargeWatch: ChargeWatch | null = null;
  night = createNight({
    site: () => dwarf.location(),
    fovArcmin: () => {
      const f = dwarf.state.fov.tele ?? { h: 2.95, v: 1.66 };
      return { w: f.h * 60, h: f.v * 60 };
    },
    probe: dwarfProbe(dwarf, hub),
    duty,
    facts: dwarfFacts(dwarf),
  });

  const focusModel = dwarfFocusModel(dwarf, hub, night);
  const acquisition = { site: () => dwarf.requireLocation(), facts: dwarfFacts(dwarf), night, sessionSubs: dwarfSessionSubs, darkFrames: dwarfDarkFrames, probe: dwarfProbeDriver(dwarf) };
  const calibration = dwarfCalibrationDriver(dwarf, hub);
  const sweep = calibration.sweep;
  // the calibration's sweeps go into the focus model, as they do when the agent runs them
  calibration.sweep = async (o) => {
    const r = await sweep(o);
    await recordSweep(focusModel, r, { source: 'calibration', filter: o.filter });
    return r;
  };
  const { controller, autopilot } = createController({
    device: dwarfOperator({ dwarf, hub }, { focusModel, acquisition }),
    night,
    duty,
    agent,
    acquisition,
    calibration: { calibration, night },
    startNative: async (id) => {
      const p = findProject(id);
      if (!p) throw new Error(`no mosaic project ${id}`);
      await startDwarfMosaic(dwarf, p);
    },
  });

  const mcp = dwarfMcpSpec({ dwarf, hub, duty, night });

  return {
    device: dwarf,
    mcp,
    mountWeb: (app: Express, server: http.Server) => mountWeb(app, server, { scope: dwarfWeb(dwarf, hub), agent, duty, night, controller, autopilot, tools: mcp }),
    start() {
      dwarf.start();
      travelGuard.start();
      stackSupervisor.start();
      night?.start();
      controller.start();
      hub.blank.start((t) => duty.event(t));
      chargeWatch = watchCharging(dwarf, agent, controller);
    },
    shutdownSteps: () => [
      // first: the process exits 1.5 s after the signal whatever is still running, and a link left
      // open holds the telescope's one controller session (it refuses every other client)
      ['telescope link', () => dwarf.stop()],
      ['transfers', () => void cancelActiveJobs()],
      ['streams', () => hub.shutdown()],
      ['autopilot', () => controller.stop()],
      ['charge watch', () => chargeWatch?.stop()],
      ['night plan', () => night?.stop()],
      ['duty', () => duty.dispose()],
      ['travel guard', () => travelGuard.stop()],
      ['stack supervisor', () => stackSupervisor.stop()],
      ['wire log', () => flushWire()],
    ],
    describeTarget: () => `Dwarf at ${config.dwarf.host}`,
  };
}

export const dwarfDriver: TelescopeDriver = { id: 'dwarf', label: 'DWARFLAB Dwarf 3 / mini', create };
