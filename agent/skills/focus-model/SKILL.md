---
name: focus-model
description: The focus model (focus_model) — how every target is focused by prediction plus a one-frame check, when it asks for a sweep, what a sweep "NOT recorded" means, the refocus line, and reading status; read when a focus step, a refocus or a star_focus answer mentions the focus model.
---
# The focus model

The best focus of this Dwarf drifts with temperature, and differs a little from night to night. The model learns it from every good `star_focus` sweep (per filter; the filter offsets carry sweeps across filters), fitted against the tele camera's temperature or the forecast air temperature, whichever predicts better, or a constant when neither earns a slope. Tonight's own sweeps anchor the night's level. Altitude and azimuth are recorded and tested, not used: on this EQ mount the compass direction does not set how the tube hangs, and the sweeps show nothing yet.

The owner set focusing this way (2026-11-29): a sweep on every target cost ~8 min of Wi-Fi stills, and under passing cloud it was retried into the cloud, or landed on the wrong focus.

## The focus step: `focus_model action=apply`
P2 step 4 on every target, and on every refocus. It moves the focuser to the prediction and takes one tele still there (at the filter's exposure), compared with this scope's usual sharpest stars through the filter.
- **FOCUSED**: go straight on to the stack. No `autofocus`, no `star_focus`, no `star_sharpness`.
  - The check `pass`: the stars are as sharp as usual (within 20 %, plus the reading's spread).
  - The check `unclear`: too few stars in the still. A confident prediction stands. If that is cloud, the wide look and P4 handle it; a sweep into the cloud would not.
- **SWEEP**: run exactly the calls in `next`.
  - Not confident (the first target of a night, a new filter, a big temperature change): `star_focus center=<the prediction> range=10 step=1`, no autofocus.
  - The check failed: the sweep centred where it checked.
  - The stars over twice the usual, or no model yet: `autofocus mode=astro` first, then the sweep on its result.

## Confident means
The prediction's 1σ is no wider than the larger of:
- the **depth of focus**: how far the focus can be off before the stars grow by 10 %, from the curvature of this scope's own sweeps (about ±2.5 units on the Dwarf 3);
- the **sweep repeatability**: two sweeps minutes apart on one target (about ±3).

A sweep cannot place the focus better than that, and inside it the stars do not change. A check that fails takes the confidence away for the rest of the night until a sweep is recorded.

## A sweep's `focus model:` line
Every `star_focus` answer says whether the sweep went into the model.
- **recorded**: the curve was a real focus curve. The line gives the model's new prediction.
- **NOT recorded — <why>**: the curve was not one. Causes are a step from one flat level to another (a stale frame, cloud crossing), repeats at one position that disagree, the star count falling, the stars far softer than usual (haze, dew, cloud), or the peak on the edge. Its "best" is wherever the artefact fell.
  - With a confident model: `focus_model action=apply` and take its answer. Do not sweep again into the same sky.
  - Not confident: the wide look. Cloud over the centre goes to P3 with `cause=cloud`; a clear centre gets one more sweep, centred on the best.

## Refocus
The plan's `refocus due` line comes from the model when it can tell: the fitted slope times the temperature change since the focus, against the limit. When it says so, refocus without `analyze_subs` first: `live_stacking action=stop`, `focus_model action=apply`, `live_stacking action=start`. With no slope (the focus holds with temperature) the model never asks; soft stars in `analyze_subs` still do.

## Reading status, fixing the record
- `focus_model action=status`, per filter:
  - the prediction line;
  - `fit`: `variable`/`slope` (units per °C), `betweenNights`/`withinNight` (1σ), `tolerance` (depth of focus), `sweepNoise`, `limit`, `looRms` vs `looRmsConst` (what the slope earns), `pointing` (the altitude/azimuth test);
  - `checksTonight`.
- `focus_model action=show` lists every sweep, accepted or set aside and why.
- `focus_model action=forget id=<id>` drops one sweep, or `night=<YYYY-MM-DD>` for a night's. Use it for a sweep you know was bad but that got in: the scope touched, the filter swapped, dew on the lens.
