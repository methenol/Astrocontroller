/**
 * Two subs of one field laid over each other by their stars: how far the field moved and turned
 * between them, and how much brighter or fainter the same stars became.
 *
 * The brightest stars of a frame are no measure of the sky's transparency by themselves: on a dense
 * field they are saturated, so they hold their brightness while everything else fades, and another
 * star takes a lost one's rank. The same unsaturated star in both frames has neither fault.
 */
import { median } from '../util/stats.js';

export interface StarPoint {
  x: number;
  y: number;
  flux: number;
}

export interface StarMatch {
  /** where the first frame's middle landed in the second, px from its own place */
  dx: number;
  dy: number;
  /** the field's turn, radians */
  rot: number;
  /** stars found in both */
  matched: number;
  /** flux in the second over the first, the median star's */
  ratio: number;
  /** scatter of that ratio between stars (robust, relative) */
  scatter: number;
}

/** the brightest stars of each frame the pairs are made of */
const PAIR_STARS = 32;
/** a pair's length has to agree this well, px, and be at least this long to give a direction */
const LENGTH_TOL = 1;
const MIN_LENGTH = 60;
/** a star lands on its twin within this, px: while searching, then once the fit is refined */
const COARSE_TOL = 4;
const FINE_TOL = 1.5;
/** fewer twins than this, or than this share of the smaller list, could be chance */
const MIN_MATCHED = 8;
const MIN_SHARE = 0.2;

interface Move {
  rot: number;
  tx: number;
  ty: number;
}

const apply = (m: Move, p: StarPoint): [number, number] => {
  const c = Math.cos(m.rot);
  const s = Math.sin(m.rot);
  return [c * p.x - s * p.y + m.tx, s * p.x + c * p.y + m.ty];
};

/** Each star of `a` moved by `m` with its nearest one of `b` within `tol`, one twin per star. */
function twins(a: StarPoint[], b: StarPoint[], m: Move, tol: number): Array<[StarPoint, StarPoint]> {
  const out: Array<[StarPoint, StarPoint]> = [];
  const used = new Set<StarPoint>();
  for (const p of a) {
    const [x, y] = apply(m, p);
    let best: StarPoint | null = null;
    let bd = tol * tol;
    for (const q of b) {
      const d = (q.x - x) ** 2 + (q.y - y) ** 2;
      if (d < bd && !used.has(q)) {
        bd = d;
        best = q;
      }
    }
    if (best) {
      used.add(best);
      out.push([p, best]);
    }
  }
  return out;
}

/** The turn and shift that best lay the pairs over each other (least squares, no scale: one optic). */
function fit(pairs: Array<[StarPoint, StarPoint]>): Move {
  const n = pairs.length;
  let ax = 0;
  let ay = 0;
  let bx = 0;
  let by = 0;
  for (const [p, q] of pairs) {
    ax += p.x / n;
    ay += p.y / n;
    bx += q.x / n;
    by += q.y / n;
  }
  let dot = 0;
  let cross = 0;
  for (const [p, q] of pairs) {
    dot += (p.x - ax) * (q.x - bx) + (p.y - ay) * (q.y - by);
    cross += (p.x - ax) * (q.y - by) - (p.y - ay) * (q.x - bx);
  }
  const rot = Math.atan2(cross, dot);
  return { rot, tx: bx - (Math.cos(rot) * ax - Math.sin(rot) * ay), ty: by - (Math.sin(rot) * ax + Math.cos(rot) * ay) };
}

/**
 * The stars of `a` found again in `b`, whatever the shift and turn between them; null when they do
 * not overlay (another field, or too few stars left). `width` and `height` are the frames' size.
 */
export function matchStars(a: StarPoint[], b: StarPoint[], width: number, height: number): StarMatch | null {
  if (Math.min(a.length, b.length) < MIN_MATCHED) return null;
  const top = (xs: StarPoint[]) => [...xs].sort((p, q) => q.flux - p.flux).slice(0, PAIR_STARS);
  const ta = top(a);
  const tb = top(b);
  const lengths = (xs: StarPoint[]) => {
    const out: Array<{ i: StarPoint; j: StarPoint; len: number; ang: number }> = [];
    for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) {
      const len = Math.hypot(xs[j].x - xs[i].x, xs[j].y - xs[i].y);
      if (len >= MIN_LENGTH) out.push({ i: xs[i], j: xs[j], len, ang: Math.atan2(xs[j].y - xs[i].y, xs[j].x - xs[i].x) });
    }
    return out.sort((p, q) => p.len - q.len);
  };
  const pa = lengths(ta);
  const pb = lengths(tb);
  let best: Move | null = null;
  let most = 0;
  let from = 0;
  for (const p of pa) {
    while (from < pb.length && pb[from].len < p.len - LENGTH_TOL) from++;
    for (let k = from; k < pb.length && pb[k].len <= p.len + LENGTH_TOL; k++) {
      // the pair may lie either way round
      for (const flip of [0, Math.PI]) {
        const to = flip ? pb[k].j : pb[k].i;
        const rot = pb[k].ang + flip - p.ang;
        const c = Math.cos(rot);
        const s = Math.sin(rot);
        const m = { rot, tx: to.x - (c * p.i.x - s * p.i.y), ty: to.y - (s * p.i.x + c * p.i.y) };
        let hits = 0;
        for (const q of ta) {
          const [x, y] = apply(m, q);
          if (tb.some((t) => Math.abs(t.x - x) < COARSE_TOL && Math.abs(t.y - y) < COARSE_TOL)) hits++;
        }
        if (hits > most) {
          most = hits;
          best = m;
        }
      }
    }
    if (most >= 0.8 * Math.min(ta.length, tb.length)) break;
  }
  if (!best || most < 4) return null;
  let pairs = twins(a, b, best, COARSE_TOL);
  for (const tol of [COARSE_TOL, FINE_TOL]) {
    if (pairs.length < MIN_MATCHED) return null;
    pairs = twins(a, b, fit(pairs), tol);
  }
  if (pairs.length < Math.max(MIN_MATCHED, MIN_SHARE * Math.min(a.length, b.length))) return null;
  const m = fit(pairs);
  const mid = { x: width / 2, y: height / 2, flux: 0 };
  const [x, y] = apply(m, mid);
  const ratios = pairs.map(([p, q]) => q.flux / p.flux);
  const ratio = median(ratios);
  return { dx: x - mid.x, dy: y - mid.y, rot: Math.atan2(Math.sin(m.rot), Math.cos(m.rot)), matched: pairs.length, ratio, scatter: (1.4826 * median(ratios.map((r) => Math.abs(r - ratio)))) / ratio };
}
