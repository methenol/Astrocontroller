---
name: star-focus
description: The fine focus sweep (star_focus) — run it when focus_model action=apply answers SWEEP (and as its next says): sweep +/- 10 focus steps with a step of 1 around the centre it gives, and land on the sharpest measured value. Focus is critical on all targets.
---
# Star focus (fine tune)

Focus decides the whole image. Every target is focused by `focus_model action=apply` (the focus-model skill): the predicted best focus, checked on one frame. This sweep runs when that answers **SWEEP**, exactly as its `next` gives it — never skipped then, never shortened, never merged with autofocus — and in a focus-offset calibration. The owner set it so (2026-11-29).

## Position in the procedure

`goto_target` → wide look → `focus_model action=apply` → (SWEEP: `autofocus` only when `next` names it → **`star_focus`**) → `start_stacking`.

## The sweep — exact parameters

Take the centre (below), then:

```
star_focus center=<the chosen centre> range=10 step=1
```

- `center`: the centre `focus_model action=apply` gave in its `next` (the prediction, or where it checked). When `next` says `<the autofocus result>` (no model yet, or the check found the stars far off), the `position` the `autofocus` result reports. Say in one line which centre you used.
- `range` = **10** (10 focus steps either side of the centre).
- `step` = **1** (a sample at every single focus step across the sweep).
- `apply` stays on: the focuser is left on the best position.

Always pass `range=10 step=1` explicitly (they are also the tool's defaults). Never widen the range, coarsen the step, sample fewer points, or stop early.

## Landing

The focuser must end on the sharpest measured position — the sweep's `best`/`finalPosition` (the fit is `fittedPosition`). A "close" value is a violation. Check the verdict says `Focused:` and that `finalPosition` equals `best.position`. If `bestAtEdge` is true the peak sits on the edge of the sweep and the sharpest focus may lie beyond it: run the sweep again with `center=` the sweep's `best.position`, `range=10 step=1`, and repeat until the peak lies inside the sweep. The goal is the absolute sharpest focus; never stack on a peak at the edge.

Judge the sweep on `hfrPx`/`score` and their uncertainties; a sample whose `cautions` warn the scope was far from focus or the stars disagree (wide HFR error) is a transient frame, not a focus reading — the landing still comes from the fit, and if the final reading is much worse than the best sample's, measure `star_sharpness` once and report it.

## The focus model's line

The answer's `focusModel` says whether this sweep was recorded into the model. **NOT recorded** means the curve was not a focus curve — a step from one flat level to another (a stale or binned frame), repeats that disagree, the star count falling (cloud), the stars far softer than this Seestar's usual best — so its "best" is wherever the artefact fell. When it also says the model is confident: `focus_model action=apply` and take that, rather than sweeping again into the same sky. Not confident: the wide look; cloud over the centre goes to P2b with `cause=cloud`, a clear centre gets one more sweep centred on its best position.

## Verification before stacking

After the sweep, confirm with the tool result (not memory) that the focuser is at `best.position` and the peak is inside the sweep, then `start_stacking`. During the stack, a `refocus due` line: `stop_stacking` → `focus_model action=apply` (and this sweep only if it answers SWEEP) → `start_stacking` (no restart: the same stack continues).
