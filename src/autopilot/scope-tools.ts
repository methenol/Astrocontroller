/**
 * The tools that do not take the telescope: they read, plan, or work on the library. Any other is
 * the owner (or the agent, asked in chat) using the scope, and the autopilot holds off for it. A new
 * tool is counted as using the scope until it is listed here: holding off once too often costs
 * minutes, two controllers on one scope cost the night.
 */
const LEAVES_SCOPE_ALONE = new Set([
  // what the scope and its files say
  'telescope_status', 'seestar_status', 'telescope_device_info', 'motor_position', 'get_camera_settings', 'get_settings', 'stacking_status', 'tunnel_status', 'zwo_devices', 'starfront_roof',
  'list_album', 'list_device_sessions', 'view_image', 'view_camera', 'get_image', 'analyze_image', 'analyze_subs',
  // the library
  'list_library', 'jobs', 'processing_status', 'processing_job', 'process_session', 'process_mosaic', 'transfer_session', 'transfer_files',
  // the sky, the plan and its records
  'sky_conditions', 'weather_forecast', 'find_target', 'search_catalog', 'object_info', 'reference_image', 'target_season', 'show_in_stellarium', 'plan_targets', 'plan_program', 'rest_target',
  'acquisition_plan', 'acquisition_measure', 'sub_length', 'night_plan', 'journal', 'duty', 'plan_mosaic', 'get_mosaic_progress', 'get_next_mosaic_panel', 'mark_blocked',
]);

/** Tools that use the scope for some of their actions only: the actions that do not. */
const ACTIONS_THAT_DO_NOT: Record<string, string[]> = {
  focus_model: ['status', 'show', 'forget'],
  focus_offsets: ['status', 'show', 'convert', 'skip', 'forget'],
  focus_position: ['get'],
  dark_frames: ['list', 'status'],
  acquisition_quality: ['status', 'submit', 'show', 'forget'],
  map_obstructions: ['status', 'show', 'evidence', 'resolve', 'clear', 'import', 'export'],
};
/** What an optional action means when it is left out. */
const DEFAULT_ACTION: Record<string, string> = { map_obstructions: 'status' };

export function usesScope(tool: string, args?: unknown): boolean {
  if (LEAVES_SCOPE_ALONE.has(tool)) return false;
  const action = (args as { action?: unknown } | undefined)?.action ?? DEFAULT_ACTION[tool];
  return !(typeof action === 'string' && ACTIONS_THAT_DO_NOT[tool]?.includes(action));
}
