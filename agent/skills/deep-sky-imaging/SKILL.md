---
name: deep-sky-imaging
description: End-to-end deep-sky capture with live stacking — choosing settings, calibration, GoTo, focus, test frames, monitoring, stopping and wrapping up.
---
# Deep-sky imaging workflow

**At night the system prompt's procedures run the capture: P1 (no stack), P2 (every target), P3 (obscured), P4 (while stacking), P5 (target change), P8 (duty end). This skill adds detail for housekeeping time; where it differs from P1–P8, P1–P8 win.**

## 0. Before dark
- `sky_conditions` → astronomical dusk/dawn and the Moon.
- `weather_forecast` → verdict, best clear window, cloud layers, rain, wind, dew risk, seeing/transparency. If the night is poor, say so and suggest alternatives (a short session in the best window, Moon/planets through thin cloud, or another night).
- Pick the target with the **target-planning** skill. If the user didn't name one, choose it yourself and say which and why.

## 1. Prepare
- Run **session-startup** (homed, time/location synced, RGB off).
- `set_shooting_mode mode=DSO`.
- Filter: emission nebulae (HII, SNR, PN, e.g. NGC 7000, Veil, Heart/Soul) → **Duo-Band**. Galaxies, clusters, reflection nebulae → **Astro**. With a bright Moon (> 50%, < 40° away), prefer emission targets with Duo-Band.

## 2. Point
- `goto_target name=<target>` (one-click = calibrate + GoTo; 1–5 min). If it fails with plate-solving errors: check `view_camera source=wide` for clouds, obstructions, or dew, then retry once.
- Verify: `view_camera source=tele`. The target must be centred: an off-centre target is unusable collection.
- **Stuck calibration (firmware quirk):** a `calibrate` plate-solve attempt can hang forever (`calibration.state: running`, `busyWith: calibration`, "1 plate solve"). Everything astro then dies: one-click and plain GoTo time out without moving (GoTo state stays idle), `set_shooting_mode` is not acknowledged, `sky_check`/`raw_command` probes time out, the control link flaps lost/back in cycles. `stop_goto` and repeated `telescope_reconnect` do NOT clear it — and **`power action=reboot` may not either** (the command can be handled by the wedged service: "reboot sent" but nothing happens; only HTTP port 8082 keeps answering). **A physical power-cycle recovers it** (user long-presses the power button). Diagnose: `busyWith: calibration` + motors idle + every astro command unacknowledged.

## 3. Focus — on every target (P2 steps 3–7)
The focus is the focus model's (the focus-model skill); the sweep runs when it says so.
1. (`tele_visibility` has left the focuser at infinity.)
2. `focus_model action=apply` — the predicted best focus for this filter and temperature, checked on one still. `FOCUSED`: on to the stack.
3. `SWEEP`: exactly the calls in its `next` — `autofocus mode=astro` only when it names it, then `star_focus center=<its centre> range=10 step=1` (the centre is the prediction or where it checked; `<the autofocus result>` only with no model yet or the stars far off).
   `bestAtEdge` true (the peak is on the edge of the sweep): run it again centred on the sweep's best position, same range and step, until the peak lies inside the sweep.
   The answer's `focus model:` line: `NOT recorded` (cloud through the sweep, a frame artefact) with a confident model → `focus_model action=apply`, not another sweep into the same sky.
4. After a sweep, `star_sharpness` → confirm. If **significantly** below the sweep's best score (a small difference is frame-to-frame scatter, and the sweep's best stands): verify `best−1` and `best+1` by hand (`focus_position action=goto`, `star_sharpness`), check the wide for clouds, and only if absolutely necessary re-run the sweep to confirm.
- **Astro autofocus is a finder, not an answer** (it ended at 543 on a target whose measured peak was 570–575): with a focus model it is not needed at all; without one it gives the first sweep its centre.
- Judge focus with `star_sharpness` (HFR-based, independent of exposure and gain), never with `analyze_image`'s `sharpness`.
- **Never override star_focus/star_sharpness's exposure default.** Through Duo-Band the default is 4 s (at 0.5 s too few stars show and every HFR reading is noise — a sweep at the wrong exposure "finds" absurd HFR everywhere; the same sweep at the default finds the real peak). Astro ~1 s, VIS 0.5 s.

## 4. Exposure, gain and filter: `acquisition_plan`
- The owner's settings, else `acquisition_plan action=advise target=<goto name>` (on the night plan the block's `capture` line carries it): use its `settings` (filter, gain, sub length). The qualified profiles in **acquisition-profiles** are the fallback only when it fails.
- Start: `live_stacking action=start exposure=<its sub length> gain=<its gain> filter=<its filter> frames=999` (frames 999 = until stopped).
- Settings are corrected early, on the first-cohort measurements (`acquisition_measure action=check`, `sub_length`), and reported in the journal; later only a shorter sub for cloud or wind with corroborating evidence (system prompt P2 step 8). Never change exposure or gain mid-session to "brighten" a target; every pair needs its own dark (**dark-library**).

## 5. Monitor: follow **session-qc**
- After the first cohort (12 subs; 20 at 60 s) take the baseline with `analyze_subs`, then check it on every duty sample (`stacking_status`, `analyze_subs`) along with the other night work (sky checks for the next target, hourly forecast). Between samples end your turn; the duty loop wakes you.
- Refocus on a `refocus due` line (the focus model's predicted shift) or sustained HFR growth: `focus_model action=apply`. EQ-60 → EQ-30 on trailing. Pause for clouds without touching settings.
- Stop if: the target goes behind the site's obstruction map (`obstructedNow`; without a map, below 25°), dawn within 20 min, battery < 10%, SD < 2 GB, or the stack stops growing.
- With a multi-target plan, check the time against the plan at every check, and move on when a target's slot ends (or its altitude window closes), not only when something goes wrong.
- Dew: a dew-point spread < 2 °C means dew on the lens is likely. Warn the user (a dew heater helps); falling star counts at constant cloud cover usually mean dew.

- Stopping and restarting on the same target continues the telescope's count but writes a new `DWARF_RAW_…` session folder; at the end, process all of that target's sessions together (`process_session target=…`).

## 6. Finish
- `live_stacking action=stop` (normal stop finalises the stack; `fast_stop` skips final processing).
- `list_album type=astro` → newest entry. `view_image source=device:<stacked.jpg path>` and assess it.
- `transfer_session session=latest` copies the subs, stacks and CALI_FRAME masters to the library (NAS) and, with auto-processing on, queues the session in AstroPhoto Studio. `pool=true` stacks it together with earlier nights of the same target. In an unattended plan, do this for every target without asking. The transfer runs in the background while you slew to the next target; if a transfer measurably interferes with a running stack, report it and schedule transfers between targets or at the end instead.
- `processing_status` lists the outbox and the server queue. Tell the user which profile ran and when results are expected.
- Append the target's line to `session-log.jsonl` (session-qc). Record only operational lessons in skills/NOTES.md — never site or scene information.
