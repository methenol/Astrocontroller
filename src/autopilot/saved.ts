/** The Agent / Autopilot switch as a profile left it: read by the profile's process, and by the hub for its cards. */
import fs from 'node:fs';
import type { ControllerId } from '../agent/duty.js';

/**
 * Without an LLM always the autopilot. Else the later choice wins: a NIGHT_CONTROLLER set since the
 * switch was last used is newer than the switch.
 */
export function savedController(file: string, o: { agentEnabled: boolean; setting: ControllerId | null }, onBad: (e: unknown) => void = () => undefined): ControllerId {
  if (!o.agentEnabled) return 'autopilot';
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8')) as { controller?: unknown; setting?: unknown };
    const settingChanged = !!o.setting && s.setting !== o.setting;
    if (!settingChanged && (s.controller === 'agent' || s.controller === 'autopilot')) return s.controller;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') onBad(e);
  }
  return o.setting ?? 'agent';
}
