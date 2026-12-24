/** The Measurements dashboard: the scope, its link and the sky over time, what was measured of the collection, and where the night is. */
import express, { type Router } from 'express';
import type { Block } from '../../night/solver.js';
import { collectionHistory } from '../../telemetry/collection.js';
import { MAX_HOURS, type Telemetry } from '../../telemetry/sampler.js';
import { queryNumber, route } from '../http.js';
import type { WebContext } from '../context.js';

const blockView = (b: Block) => ({ kind: b.kind, name: b.target?.displayName ?? (b.calibration ? `Focus calibration on ${b.calibration.field.displayName}` : null), start: b.start, end: b.end });

/** Where the night is, from the plan already solved: a page left open never makes the server solve one. */
function nightNow(night: NonNullable<WebContext['night']>) {
  try {
    const plan = night.plan.planOf(night.plan.currentNight().night);
    const now = plan ? night.plan.viewOf(plan) : null;
    const s = night.recorder.active()?.session;
    return {
      plan: now ? { phase: now.phase, block: now.block && blockView(now.block), next: now.next && blockView(now.next) } : null,
      session: s ? { target: s.displayName ?? s.target, startedAt: s.startedAt, ...s.stats } : null,
    };
  } catch {
    // no location yet: no night to speak of
    return { plan: null, session: null };
  }
}

export function measurementRoutes({ night }: WebContext, telemetry: Telemetry): Router {
  const api = express.Router();
  api.get(
    '/measurements',
    route(async (req) => {
      const hours = Math.max(1, Math.min(MAX_HOURS, queryNumber(req, 'hours') ?? 12));
      const h = telemetry.history(hours);
      return { hours, ...h, readings: await collectionHistory(h.from), ...(night ? nightNow(night) : { plan: null, session: null }) };
    }),
  );
  return api;
}
