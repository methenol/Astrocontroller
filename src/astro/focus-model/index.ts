/**
 * The focus model: per device and filter, where the best focus is as a function of temperature,
 * learned from every trustworthy star-focus sweep (store.ts, quality.ts, model.ts), so a target is
 * focused by prediction plus a one-frame check, and swept only when the prediction is not sure
 * enough or the check fails (apply.ts).
 */
export { applyFocus, observeSweep, recordSweep, refocusDue, reloadLastFocus, setFocusModelDriver, type ApplyResult, type FocusModelDriver, type RefocusVerdict, type SweepObservation } from './apply.js';
export { focusFit, predictFocus, predictedShift, MIN_NIGHTS, MIN_POINTS, TOL_RISE, type DriverDefaults, type FocusFit, type FocusPrediction, type Variable } from './model.js';
export { judgeSweep, type SweepJudgement } from './quality.js';
export { focusRecord, forgetPoints, recordCheck, recordPoint, reloadFocusModel, type DeviceFocusRecord, type FocusCheck, type FocusPoint } from './store.js';
