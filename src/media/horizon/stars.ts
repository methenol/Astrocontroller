/**
 * Where a survey still really looks, from the stars in it.
 *
 * The motor angles place a still to within a degree or so when every turn was made as counted. The
 * Dwarf mini's rotation is only counted (no sensor), and a turn can be counted and not made (6° once,
 * 2026-12-28), which would shift every still after it. A night still shows its own truth: the bright
 * catalogue stars that should be in it are looked for among its star cells (frameStats), over a range
 * of small rotation and pitch errors, and the error where they fall into place is the pointing's.
 *
 * A still full of roof or trees shows few stars and gives no answer (null), never a guess: the match
 * must have enough stars, far more than chance puts there, and no rival elsewhere in the range.
 */
import { catalog } from '../../astro/catalog.js';
import { altAz, type Site } from '../../astro/sky.js';
import { angleDeg, dirToPixel, fromAltAz, mountFrame, poseBasis, type CameraGeom, type MountModel, type Vec } from './geometry.js';
import type { CellStats } from './mask.js';

/** Stars this bright show in the 2–2.5 s stills of both Dwarfs under a suburban sky. */
const MAG_LIMIT = 4.6;
/** How far the motor angles may be off. */
const ROTATION_SEARCH_DEG = 15;
const PITCH_SEARCH_DEG = 3;
const COARSE_STEP_DEG = 0.5;
const FINE_STEP_DEG = 0.05;
/** A catalogue star is found when a star cell lies this close to where it should be. */
const COARSE_TOL_DEG = 0.6;
const FINE_TOL_DEG = 0.35;
/** The match: at least this many stars, this many times what chance gives, this much better than any pointing RIVAL_DEG away. */
const MIN_MATCHED = 6;
const MIN_OVER_CHANCE = 2.5;
const MIN_OVER_RIVAL = 1.5;
const RIVAL_DEG = 2;
/** The outer edge of the frame (fraction) is not used. */
const EDGE = 0.02;

export interface StarFix {
  /** what to add to the motor angles for the direction the still really has */
  rotationDeg: number;
  pitchDeg: number;
  /** catalogue stars found, of those that fall inside the frame */
  matched: number;
  expected: number;
}

let bright: Array<{ raHours: number; decDeg: number }> | null = null;
function brightStars() {
  bright ??= catalog()
    .filter((o) => (o.type === '*' || o.type === '**') && o.mag !== undefined && o.mag <= MAG_LIMIT)
    .map((o) => ({ raHours: o.raHours, decDeg: o.decDeg }));
  return bright;
}

export function starFix(stats: CellStats, cam: CameraGeom, model: MountModel, pose: { rotationDeg: number; pitchDeg: number }, site: Site, when: Date): StarFix | null {
  const { gw, stars } = stats;
  const cell = cam.width / gw;
  const found: number[] = [];
  for (let i = 0; i < stars.length; i++) if (stars[i]) found.push(((i % gw) + 0.5) * cell, (Math.floor(i / gw) + 0.5) * cell);
  if (found.length / 2 < MIN_MATCHED) return null;

  const frame = mountFrame(model.pole.az, model.pole.alt);
  const centre = poseBasis(model, pose.rotationDeg, pose.pitchDeg, frame).b;
  const halfDiagonal = (Math.atan(Math.hypot(cam.width, cam.height) / 2 / cam.f) * 180) / Math.PI;
  const near: Vec[] = [];
  for (const s of brightStars()) {
    const a = altAz(site, s.raHours, s.decDeg, when);
    if (a.altitude < 0) continue;
    const v = fromAltAz(a.azimuth, a.altitude);
    if (angleDeg(v, centre) < halfDiagonal + ROTATION_SEARCH_DEG + PITCH_SEARCH_DEG) near.push(v);
  }
  const mx = cam.width * EDGE;
  const my = cam.height * EDGE;
  const judge = (dRot: number, dPitch: number, tolDeg: number) => {
    const basis = poseBasis(model, pose.rotationDeg + dRot, pose.pitchDeg + dPitch, frame);
    const tol = (tolDeg * Math.PI * cam.f) / 180;
    let score = 0;
    let matched = 0;
    let expected = 0;
    for (const v of near) {
      const p = dirToPixel(cam, basis, v);
      if (!p || p.x < mx || p.y < my || p.x > cam.width - mx || p.y > cam.height - my) continue;
      expected++;
      let d2 = tol * tol;
      for (let i = 0; i < found.length; i += 2) d2 = Math.min(d2, (found[i] - p.x) ** 2 + (found[i + 1] - p.y) ** 2);
      if (d2 >= tol * tol) continue;
      matched++;
      score += 1 - Math.sqrt(d2) / tol / 2;
    }
    return { dRot, dPitch, score, matched, expected, b: basis.b };
  };

  const tried: Array<ReturnType<typeof judge>> = [];
  for (let r = -ROTATION_SEARCH_DEG; r <= ROTATION_SEARCH_DEG; r += COARSE_STEP_DEG) for (let p = -PITCH_SEARCH_DEG; p <= PITCH_SEARCH_DEG; p += COARSE_STEP_DEG) tried.push(judge(r, p, COARSE_TOL_DEG));
  const top = tried.reduce((a, b) => (b.score > a.score ? b : a));
  const rival = tried.reduce((m, t) => (t.score > m && angleDeg(t.b, top.b) > RIVAL_DEG ? t.score : m), 0);
  if (top.matched < MIN_MATCHED || top.score < MIN_OVER_RIVAL * rival) return null;

  let best = judge(top.dRot, top.dPitch, FINE_TOL_DEG);
  for (let step = COARSE_STEP_DEG / 2; step >= FINE_STEP_DEG; ) {
    const next = [[step, 0], [-step, 0], [0, step], [0, -step]].map(([r, p]) => judge(best.dRot + r, best.dPitch + p, FINE_TOL_DEG)).reduce((a, b) => (b.score > a.score ? b : a));
    if (next.score > best.score) best = next;
    else step /= 2;
  }
  // what chance would match: the share of the frame the star cells' surroundings cover
  const tol = (FINE_TOL_DEG * Math.PI * cam.f) / 180;
  const chance = best.expected * Math.min(1, ((found.length / 2) * Math.PI * tol * tol) / (cam.width * cam.height));
  if (best.matched < MIN_MATCHED || best.matched < MIN_OVER_CHANCE * chance) return null;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return { rotationDeg: r2(best.dRot), pitchDeg: r2(best.dPitch), matched: best.matched, expected: best.expected };
}
