/**
 * The lowest gain a short tele still is shot at unless the caller names one.
 *
 * Agent sessions 2026-11-04..09: every blank result with a known gain was at 40 or 60, and none of
 * the 83 results at gain 80 or above was blank (4 s at 80 and 0.5 s at 120 both worked). A low imaging
 * gain left behind by a stack is right for its long subs and black at these exposures.
 */
const FLOOR_LONG = 80;
const FLOOR_SUBSECOND = 120;

/** `exposureS` null (the camera's own, unknown) gets the safe, higher floor. */
export function stillGainFloor(exposureS: number | null): number {
  return exposureS !== null && exposureS >= 1 ? FLOOR_LONG : FLOOR_SUBSECOND;
}

/**
 * The gain a wide still (and sky_check) is shot at, per model: the two wide cameras use different gain
 * scales, and a still taken at whatever gain was left on the camera came out wrong on both.
 * 2026-12-11, from the cameras' own EXIF and untouched JPEG levels:
 *  - Dwarf 3: left at 160, 1–2 s stills were washed out (median 154/255) and the agent read a clear
 *    sky as haze and cloud; 2.5 s at gain 60 (sky_check) gave a proper dark sky.
 *  - Dwarf mini: 2 s at gain 240 shows the stars on a mid-grey sky (median 125/255); 2.5 s at 60 is
 *    black (median 1/255).
 * EXIF ISO for the same gain numbers: Dwarf 3 wide 60 → 794, 160 → 25119; mini wide 60 → 116,
 * 240 → 847. The mini's maximum is about the Dwarf 3's 60, the amplification that works at night.
 */
export function wideStillGain(model: 'dwarf3' | 'mini' | null): number {
  return model === 'mini' ? 240 : 60;
}
