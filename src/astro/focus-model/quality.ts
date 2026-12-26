/**
 * Whether a star-focus sweep's best focus can be believed, before it goes into the model.
 *
 * A real focus curve is smooth: the stars grow steadily either side of the best focus. What came
 * out of the sweeps on these scopes (2026-11, the Dwarf 3 in Florida, the S50/S30 in Texas) was often
 * not: the HFR sat on one level for a few positions, jumped 40 % to 10× between two neighbouring
 * positions, and stayed flat on the new level (a frame from before the move, a binned frame, cloud
 * crossing), or the stars faded mid-sweep. The "best" of such a sweep is wherever the artefact fell.
 * Set aside here:
 * - too few positions measured, or most of them failed;
 * - the peak on the edge of the sweep (the best may lie beyond it);
 * - a step: a jump of more than JUMP between neighbouring positions near the best, after which the
 *   curve stops rising (a real curve keeps going);
 * - repeats at one position that disagree by more than JUMP;
 * - the star count falling below STARS_DROP of its median in the samples near the best (cloud);
 * - stars much softer than this scope's usual best focus through the filter (haze, cloud, dew).
 */
import { median } from '../../util/stats.js';
import type { FocusSweepResult } from '../../media/focus.js';

/** neighbouring positions this much apart in HFR are a step, unless the curve keeps rising after it */
const JUMP = 1.35;
/** the samples that decide the best: within this factor of the sharpest */
const NEAR = 2.5;
const MIN_GOOD = 7;
const MIN_GOOD_SHARE = 0.7;
const MIN_STARS = 8;
const STARS_DROP = 0.5;
/** sharpest HFR over this × the usual best: not a focus reading */
const SOFT_VS_BASELINE = 2;
/** with no baseline yet: a flat sweep this soft (px) is cloud, not focus */
const ABSURD_HFR_PX = 12;
const FLAT = 1.08;
const MAX_SPIKES = 2;

export interface SweepJudgement {
  accepted: boolean;
  why?: string;
  position: number;
  hfrPx: number;
  stars: number;
  curvature?: number;
}

export function judgeSweep(r: FocusSweepResult, o: { baselineHfrPx?: number } = {}): SweepJudgement {
  const good = r.samples.filter((s) => !s.error && Number.isFinite(s.hfrPx) && s.hfrPx > 0);
  const position = Math.round(r.fittedPosition ?? r.best.position);
  // in the terms of a single frame's reading, which is what the earlier sweeps and the checks recorded
  const hfrPx = r.best.readingHfrPx ?? r.best.hfrPx;
  const stars = good.length ? median(good.map((s) => s.stars)) : 0;
  const out = (why?: string, curvature?: number): SweepJudgement => ({ accepted: !why, why, position, hfrPx, stars, curvature });
  if (good.length < MIN_GOOD || good.length < MIN_GOOD_SHARE * r.samples.length) return out(`only ${good.length} of ${r.samples.length} positions measured stars`);
  if (r.bestAtEdge) return out(`the sharpest position (${r.best.position}) is on the edge of the sweep`);
  if (stars < MIN_STARS) return out(`too few stars (median ${stars} a frame)`);

  // per position: the repeats, then their median, in focuser order
  const byPos = new Map<number, number[]>();
  for (const s of good) byPos.set(s.position, [...(byPos.get(s.position) ?? []), s.hfrPx]);
  for (const [p, hs] of byPos) {
    if (hs.length > 1 && Math.max(...hs) / Math.min(...hs) > JUMP) return out(`frames at the same position (${p}) disagree (HFR ${Math.min(...hs).toFixed(2)} and ${Math.max(...hs).toFixed(2)} px): a frame artefact or cloud`);
  }
  let curve = [...byPos.entries()].map(([p, hs]) => ({ p, h: median(hs) })).sort((a, b) => a.p - b.p);
  // one bad frame between two that agree is a spike, left out; more than MAX_SPIKES is a bad sweep
  const spikes = curve.filter((c, i) => i > 0 && i < curve.length - 1 && c.h > JUMP * Math.max(curve[i - 1].h, curve[i + 1].h));
  if (spikes.length > MAX_SPIKES) return out(`${spikes.length} single-frame spikes in the curve (at ${spikes.map((s) => s.p).join(', ')}): an unsteady sky or frame artefacts`);
  curve = curve.filter((c) => !spikes.includes(c));
  const bi = curve.reduce((b, c, i) => (c.h < curve[b].h ? i : b), 0);
  const hMin = curve[bi].h;
  if (o.baselineHfrPx && hfrPx > SOFT_VS_BASELINE * o.baselineHfrPx) return out(`the sharpest stars (HFR ${hfrPx.toFixed(2)} px) are ${(hfrPx / o.baselineHfrPx).toFixed(1)}× this scope's usual best (${o.baselineHfrPx.toFixed(2)} px): cloud, haze or dew, not a focus reading`);
  const flat = Math.max(...curve.map((c) => c.h)) / hMin < FLAT;
  if (!o.baselineHfrPx && flat && hMin > ABSURD_HFR_PX) return out(`a flat sweep of soft stars (HFR ~${hMin.toFixed(1)} px everywhere): cloud, not a focus reading`);

  // a step: walking outward from the best, a jump after which the curve stops rising
  for (const dir of [-1, 1]) {
    for (let i = bi; i + dir >= 0 && i + dir < curve.length; i += dir) {
      const a = curve[i];
      const b = curve[i + dir];
      if (a.h > NEAR * hMin && b.h > NEAR * hMin) break;
      const r2 = Math.max(a.h, b.h) / Math.min(a.h, b.h);
      if (r2 <= JUMP) continue;
      const after = [];
      for (let j = i + 2 * dir; j >= 0 && j < curve.length && after.length < 3; j += dir) after.push(curve[j].h);
      if (b.h > a.h && after.length >= 2 && after.every((h) => Math.abs(h / b.h - 1) <= (r2 - 1) / 3)) {
        return out(`a step in the curve: HFR ${a.h.toFixed(2)} → ${b.h.toFixed(2)} px between ${a.p} and ${b.p}, then flat — a frame artefact or cloud, not the focus curve`);
      }
      if (b.h < a.h) return out(`a second dip in the curve at ${b.p} (HFR ${b.h.toFixed(2)} px after ${a.h.toFixed(2)}): the samples are not one curve`);
    }
  }

  // the samples near the best: stars steady through them
  const near = good.filter((s) => s.hfrPx <= NEAR * hMin);
  const nearStars = median(near.map((s) => s.stars));
  const fewest = Math.min(...near.map((s) => s.stars));
  if (fewest < STARS_DROP * nearStars) return out(`the star count fell to ${fewest} (median ${nearStars}) during the sweep: cloud crossing`);

  return out(undefined, curvatureOf(curve, curve[bi].p, hMin));
}

/** HFR / best − 1 against (position − best)²: least squares through the origin, near the best. */
function curvatureOf(curve: Array<{ p: number; h: number }>, p0: number, h0: number): number | undefined {
  let sxy = 0;
  let sxx = 0;
  for (const c of curve) {
    if (c.h > NEAR * h0) continue;
    const x = (c.p - p0) ** 2;
    sxy += x * (c.h / h0 - 1);
    sxx += x * x;
  }
  if (sxx <= 0) return undefined;
  const k = sxy / sxx;
  return k > 0 ? Math.round(k * 1e5) / 1e5 : undefined;
}
