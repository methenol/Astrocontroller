/** The Agent / Autopilot switch, the autopilot's own controls, and its policy. */
import express, { type Router } from 'express';
import { z } from 'zod';
import { atDriftLevel, FACTS, FOCUS_DRIFT, loadPolicy, RULE_ACTIONS, savePolicy } from '../../autopilot/policy.js';
import { preflight } from '../../autopilot/preflight.js';
import { config } from '../../config.js';
import { observerSite } from '../context.js';
import type { WebContext } from '../context.js';
import { badRequest, body, HttpError, notFound, route } from '../http.js';
import { errMsg } from '../../log.js';

export function autopilotRoutes({ controller, autopilot, scope, night }: WebContext): Router {
  const api = express.Router();
  const need = () => {
    if (!controller || !autopilot) throw notFound('this telescope has no autopilot');
    return { controller, autopilot };
  };
  api.get('/controller', route(async () => need().controller.status()));
  api.post(
    '/controller',
    route(async (req) => {
      const { controller: c } = need();
      const b = body(req, z.object({ controller: z.enum(['agent', 'autopilot']) }));
      try {
        await c.set(b.controller);
      } catch (e) {
        // refused with a reason (no agent, an objective of the owner's): not a server fault
        throw new HttpError(409, errMsg(e));
      }
      return c.status();
    }),
  );
  api.post(
    '/autopilot',
    route(async (req) => {
      const { controller: c, autopilot: ap } = need();
      const { action } = body(req, z.object({ action: z.enum(['pause', 'resume', 'skip']) }));
      if (action === 'pause') {
        ap.pause('paused by you');
        await ap.interrupt('paused by the owner');
      } else if (action === 'skip') {
        const t = ap.memory.target;
        if (!t || !night) throw badRequest('no target to skip now');
        // the plan is solved again without it; the autopilot stops its stack and goes to the next
        await night.plan.skip(t.settings.name ?? t.goto.name, { reason: 'skipped from the Autopilot card', by: 'user' });
        ap.nudge();
      } else ap.resume();
      return c.status();
    }),
  );
  api.get(
    '/autopilot/preflight',
    route(async () => {
      const snap = need().autopilot.snapshot();
      return { items: preflight({ driver: scope.driver, site: observerSite(scope), connected: snap.connected, batteryPct: snap.batteryPct, charging: snap.charging, ownDarks: need().autopilot.ownDarks, starfront: config.starfront.available }) };
    }),
  );
  api.get('/autopilot/policy', route(async () => ({ policy: loadPolicy(), facts: FACTS, actions: RULE_ACTIONS })));
  api.post(
    '/autopilot/policy',
    route(async (req) => {
      try {
        // a level chosen on its own also sets the star-growth rule; a whole policy is saved as it is
        if (req.body && typeof req.body === 'object' && 'setFocusDrift' in req.body) {
          const { setFocusDrift } = z.object({ setFocusDrift: z.enum(FOCUS_DRIFT) }).strict().parse(req.body);
          return { policy: savePolicy(atDriftLevel(loadPolicy(), setFocusDrift)) };
        }
        return { policy: savePolicy(req.body) };
      } catch (e) {
        throw badRequest(e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : errMsg(e));
      }
    }),
  );
  return api;
}
