/**
 * What the autopilot can do to a telescope, whatever the driver (drivers/<id>/operator.ts). Each
 * action is one the agent's tools carry out too, through the same shared functions; the autopilot
 * calls them typed instead of reading their text.
 *
 * Every action takes an abort signal: the engine aborts it when the roof closes, the E-Stop is
 * pressed, the owner takes the controls, or its time limit passes.
 */
import type { ApplyResult, SweepObservation } from '../astro/focus-model/index.js';
import type { CheckCall } from '../astro/acquisition/check.js';
import type { TargetSettings } from '../night/procedure.js';

/** The scope now, from the state its driver already keeps: reading it costs no command. */
export interface ScopeSnapshot {
  connected: boolean;
  /** Disconnect was pressed, or the scope is free between a night's phases */
  released: boolean;
  busy: string | null;
  parked: boolean | null;
  stacking: boolean;
  /** false: known to have stopped following the sky, so any sub trails; absent where the driver cannot say */
  tracking?: boolean;
  /** what the stack or the last GoTo is on, as the scope names it */
  target: string | null;
  stacked: number;
  rejected: number;
  batteryPct: number | null;
  charging: boolean;
  storageFreeMB: number | null;
  /** where it points, when that is known */
  altDeg?: number | null;
}

/** What a frame showed. unknown is an answer: a starless or dark frame alone is never cloud. */
export type SkyVerdict = 'clear' | 'obstruction' | 'cloud' | 'unknown';

export interface Look {
  verdict: SkyVerdict;
  /** the measurements behind it, in one line, for the decision log */
  why: string;
  stars?: number;
  hfrPx?: number;
  /** the frame judged, under captures/ */
  image?: string;
}

/** The newest subs of the running stack, against this target's first good ones. */
export interface SubStats {
  subs: number;
  stars: number | null;
  hfrPx: number | null;
  roundness: number | null;
  /** the brightness of the brighter stars, on raw subs only (a tone-mapped preview has none) */
  flux?: number | null;
  /** the same stars' light against their field's first good sub, and which field: what transparency is read from where the stars can be matched */
  light?: number | null;
  field?: string | null;
  /** what `hfrPx` was measured by: a baseline is only good for its own kind */
  hfrMeter?: string;
  /** what a second of these subs adds against the best this field gave, % */
  effectivePct?: number | null;
  /** how far the field drifts during one sub, px */
  driftPx?: number | null;
  image?: string;
}

export interface SweepOutcome {
  /** the sharpest position was the sweep's first or last */
  edge: boolean;
  best: number;
  observation: SweepObservation;
}

export interface GotoSpec {
  name: string;
  raHours?: number;
  decDeg?: number;
}

export interface OperatorDevice {
  readonly driver: 'dwarf' | 'seestar';
  /** the wide camera is free while the tele stacks (the Dwarf) */
  readonly looksWhileStacking: boolean;
  /** it can take a dark without somebody covering its lens */
  ownDarks(): boolean;
  snapshot(): ScopeSnapshot;
  connect(signal: AbortSignal): Promise<void>;
  disconnect(): Promise<void>;
  /** out of park, time and place set: ready for a GoTo */
  prepare(signal: AbortSignal): Promise<void>;
  /** settings that have to be in place before the GoTo, then the GoTo; solved: the scope's own plate solve confirmed it */
  goto(target: GotoSpec, settings: TargetSettings, signal: AbortSignal): Promise<{ solved: boolean; why: string }>;
  wideLook(signal: AbortSignal): Promise<Look>;
  teleLook(target: string, signal: AbortSignal): Promise<Look>;
  /** the focus model's prediction, checked on one frame */
  applyFocus(signal: AbortSignal): Promise<ApplyResult>;
  autofocus(signal: AbortSignal): Promise<void>;
  /** a sweep around a position (null: where the focuser is), recorded into the model */
  sweep(center: number | null, signal: AbortSignal): Promise<SweepOutcome>;
  captureDark(dark: NonNullable<TargetSettings['dark']>, signal: AbortSignal): Promise<void>;
  startStack(settings: TargetSettings, signal: AbortSignal): Promise<void>;
  stopStack(): Promise<void>;
  /** the running stack's newest subs judged against the limits (acquisition_measure action=check) */
  check(signal: AbortSignal): Promise<CheckCall[]>;
  subs(signal: AbortSignal): Promise<SubStats | null>;
  /** what the driver can do about a scope that keeps failing, short of a reboot */
  recover(signal: AbortSignal): Promise<string>;
  /** null when this driver should not be rebooted by a program */
  reboot: ((signal: AbortSignal) => Promise<void>) | null;
  /** null when nobody could switch this telescope on again */
  shutdown: (() => Promise<void>) | null;
  park(): Promise<void>;
  /** stop whatever is moving or exposing, now */
  abort(): Promise<void>;
}
