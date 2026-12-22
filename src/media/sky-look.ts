/**
 * What a wide frame says is over the target, by measurement: something built or grown, a cloud, or
 * nothing it can tell. Used only when the tele shows no stars (stars there settle it).
 *
 * A dark or starless frame is never called cloud: a wide camera at night is often simply too dark
 * (2026-12-19/20: starless frames were filed as cloud under a clear forecast, once under a closed
 * roof). Cloud needs to be seen: a bright, smooth patch over the centre that hides stars while the
 * rest of the same frame shows them. An obstruction needs structure over the centre.
 */
import { evidenceOf, frameStats, skyLevelOf } from './horizon/mask.js';
import type { FloatImage } from './images.js';

export interface WideVerdict {
  verdict: 'clear' | 'obstruction' | 'cloud' | 'unknown';
  why: string;
}

/** the part of the frame around the target that is judged, per axis */
const CENTRE = 0.24;
/** mean obstruction evidence over the centre (+1 obstruction … −1 sky) */
const OBSTRUCTED = 0.45;
/** the centre's level against the rest of the sky's from which it is a lit patch */
const BRIGHT_PATCH = 1.3;
/** stars the rest of the frame must show before their absence at the centre means anything */
const MIN_STARS_AROUND = 12;
const MIN_STARS_CENTRE = 3;
/** at this level the frame has no sky signal to compare with */
const TOO_DARK = 4 / 255;

export function wideVerdict(img: FloatImage): WideVerdict {
  const s = frameStats(img);
  const sky = skyLevelOf(s);
  const ev = evidenceOf(s, sky);
  let n = 0;
  let evidence = 0;
  let level = 0;
  let stars = 0;
  let around = 0;
  for (let y = 0; y < s.gh; y++) {
    for (let x = 0; x < s.gw; x++) {
      const i = y * s.gw + x;
      if (Math.abs((x + 0.5) / s.gw - 0.5) > CENTRE / 2 || Math.abs((y + 0.5) / s.gh - 0.5) > CENTRE / 2) {
        around += s.stars[i];
        continue;
      }
      n++;
      evidence += ev.data[i];
      level += s.dark[i];
      stars += s.stars[i];
    }
  }
  evidence /= Math.max(1, n);
  const ratio = level / Math.max(1, n) / Math.max(sky, 2 / 255);
  const seen = `${stars} stars at the centre, ${around} around it`;
  if (stars >= MIN_STARS_CENTRE) return { verdict: 'clear', why: seen };
  // cloud before obstruction: a lit cloud is bright too, but it is smooth, and what it hides is stars
  // the share of the frame's stars the centre would hold if nothing hid them
  const expected = (around * n) / Math.max(1, s.gw * s.gh - n);
  if (ratio >= BRIGHT_PATCH && evidence < OBSTRUCTED && around >= MIN_STARS_AROUND && expected >= 2 && stars === 0) return { verdict: 'cloud', why: `a bright patch (${ratio.toFixed(1)}× the sky) hides the stars the rest of the frame shows (${seen})` };
  // a silhouette is dark against a sky: with no sky level to be dark against, it cannot be told
  if (evidence >= OBSTRUCTED && sky > TOO_DARK) return { verdict: 'obstruction', why: `structure over the centre (evidence ${evidence.toFixed(2)}; ${seen})` };
  return { verdict: 'unknown', why: sky <= TOO_DARK ? `the frame is too dark to tell (${seen})` : `nothing certain over the centre (${seen})` };
}
