/**
 * focus_model: the focus model as a tool, the same for every driver.
 *
 * - apply: the target procedure's focus step — the focuser to the predicted best focus, one frame
 *   checked there; FOCUSED (go on to the stack) or SWEEP (the sweep to run, centred for it);
 * - status: the fit per filter (slope, scatter, limit, how many sweeps) and tonight's prediction;
 * - show: every recorded sweep (accepted or set aside, and why) and check;
 * - forget: drop sweeps (one id, a night's, a filter's, or all).
 */
import { z } from 'zod';
import { applyFocus, focusFit, focusRecord, forgetPoints, predictFocus, type FocusModelDriver } from '../../astro/focus-model/index.js';
import { text, type ToolFn } from './common.js';

export function registerFocusModelTools(tool: ToolFn, d: FocusModelDriver): void {
  tool(
    'focus_model',
    "This telescope's focus model: where the best focus is now, learned from every good star_focus sweep (per filter, against the scope's and the air temperature; altitude and azimuth tested), so a target is focused by prediction and swept only when the prediction is not sure enough. action apply — the target procedure's focus step: moves the focuser to the predicted best focus and checks one frame there. FOCUSED: go straight on (no autofocus, no star_focus). SWEEP: run exactly the calls it gives (the sweep is recorded and anchors the rest of the night). A frame with too few stars to judge leaves a confident prediction standing (cloud is the procedure's to handle, not a reason to sweep). action status: the fit per filter and the prediction now. action show: every recorded sweep and check. action forget (id=, night=, filter=, or all): drop bad sweeps. Every star_focus answer says whether its sweep was recorded or set aside (cloud, a frame artefact, the peak on the edge).",
    {
      action: z.enum(['apply', 'status', 'show', 'forget']),
      force: z.boolean().optional().describe('apply: move to the prediction and check it even when it is not confident (the check decides)'),
      id: z.string().optional().describe('forget: one sweep'),
      night: z.string().optional().describe('forget: one night (YYYY-MM-DD)'),
      filter: z.string().optional().describe('forget: one filter'),
      all: z.boolean().optional().describe('forget: every sweep of this device'),
    },
    async (a) => {
      const dev = await d.device();
      if (a.action === 'apply') {
        const r = await applyFocus(d, { force: a.force });
        return text({ decision: r.decision, position: r.position, next: r.next, check: r.check, prediction: { position: r.prediction.position, sigma: r.prediction.sigma, limit: r.prediction.limit, confident: r.prediction.confident, anchorsTonight: r.prediction.anchors }, line: r.line });
      }
      if (a.action === 'status') {
        const rec = focusRecord(dev.key);
        const filters = [...new Set([...(rec?.points ?? []).map((p) => p.filter), (await d.filter()) ?? ''].filter(Boolean))];
        const now = (await d.filter()) ?? undefined;
        const input = { night: d.night(), scopeC: d.scopeC(), airC: d.airC() };
        return text({
          device: dev.label,
          sweeps: { recorded: rec?.points.length ?? 0, accepted: rec?.points.filter((p) => p.accepted).length ?? 0 },
          temperatures: { scopeC: input.scopeC, airC: input.airC },
          filterNow: now,
          filters: filters.map((f) => {
            const fit = focusFit(dev.key, f, d.defaults);
            const pr = predictFocus(dev.key, f, input, d.defaults);
            return { filter: f, prediction: pr.line, fit };
          }),
          checksTonight: rec?.checks.filter((c) => c.night === input.night) ?? [],
        });
      }
      if (a.action === 'forget') {
        if (!a.id && !a.night && !a.filter && !a.all) throw new Error('forget needs id, night, filter, or all=true');
        const n = forgetPoints(dev.key, { id: a.id, night: a.night, filter: a.filter });
        return text(`${n} sweep(s) forgotten on ${dev.label}`);
      }
      const rec = focusRecord(dev.key);
      return text({ device: dev.label, points: rec?.points ?? [], checks: rec?.checks ?? [] });
    },
  );
}
