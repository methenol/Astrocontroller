/**
 * The crop a processing request carries. AstroPhoto Studio does the cropping; all the
 * controller contributes is how much of the frame the target needs, from the target database.
 */
import { findObject } from '../astro/catalog.js';
import type { FieldSize } from '../astro/mosaic.js';
import { effectiveSwitch, findProgramTarget, loadSettings } from '../night/program.js';

let frameField: () => FieldSize | null = () => null;

/** The driver's frame size (arcminutes), for turning a catalog size into a share of the frame. */
export function setFrameField(f: () => FieldSize | null): void {
  frameField = f;
}

export interface RoiCrop {
  /** the size on the sky of the crop's short side: the target and its room on both sides. Studio trims a stack's edges, so only a sky size gives the same framing on every stack */
  arcmin: number;
  /** the same as a percentage of the telescope's frame: for a Studio that does not know the sky size, or an image without a pixel scale */
  percent: number;
  /** the percentage of the frame the target itself spans */
  recommendedPercent: number;
  fillPct: number;
}

/**
 * The share of the frame to keep for a target of this size. Measured on the frame's short side,
 * since the catalog does not say how the target lies across the frame: there the target has to fit.
 * marginPct is the room on each side as a share of the target: 100 puts the target in the middle third.
 * Null when the target already fills enough of the frame, or there is nothing worth cropping.
 */
export function roiCropPercent(majorArcmin: number | undefined, field: FieldSize, o: { maxFillPct: number; marginPct: number }): RoiCrop | null {
  if (!majorArcmin || !(field.w > 0 && field.h > 0)) return null;
  const fillPct = (majorArcmin / Math.max(field.w, field.h)) * 100;
  if (fillPct > o.maxFillPct) return null;
  const recommendedPercent = (majorArcmin / Math.min(field.w, field.h)) * 100;
  const spread = 1 + (2 * o.marginPct) / 100;
  const percent = Math.ceil(recommendedPercent * spread);
  return percent < 100 ? { arcmin: Math.round(majorArcmin * spread * 10) / 10, percent, recommendedPercent: Math.round(recommendedPercent * 10) / 10, fillPct: Math.round(fillPct * 10) / 10 } : null;
}

/** The crop fields of a processing request for a target, by the owner's settings (global, then the target's own); empty for no crop. */
export function roiForTarget(target: string): { roiCropPercent?: number; roiCropArcmin?: number } {
  const settings = loadSettings();
  if (!effectiveSwitch(settings.roiCropEnabled, findProgramTarget(target)?.roiCrop)) return {};
  const field = frameField();
  const o = findObject(target);
  if (!field || !o) return {};
  const crop = roiCropPercent(o.majorArcmin, field, { maxFillPct: settings.roiCropMaxFillPct, marginPct: settings.roiCropMarginPct });
  return crop ? { roiCropPercent: crop.percent, roiCropArcmin: crop.arcmin } : {};
}
