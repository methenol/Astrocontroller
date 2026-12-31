# Astrocontroller

Plan, run and look after whole nights of imaging on a smart telescope: with an LLM agent, with a built-in procedure and no LLM at all, or by hand. This project was created because I love good astro data almost as much as I need to sleep at night and wanted more measurements, visibility, and control than the first-party applications offer.

You tell Astrocontroller what you want collected and how much it matters. It works out the best use of the night from the sky, the Moon, the forecast and what your own scope has measured, and then carries it out while you sleep: it points, focuses, stacks, watches the subs, reacts when something goes wrong, and moves the data off the scope and hands it to processing. The measuring and planning are plain, tested code. **You choose who acts on it:**

- **[Autopilot](#autopilot-nights-without-an-llm)** follows a fixed procedure and rules you can adjust. It needs no LLM, and nothing beyond the computer that runs the app.
- **[The agent](#the-agent-nights-with-an-llm)** is a large language model of your choice with the same tools. You can give it an objective in your own words and talk to it all night.
- **You**, by hand, from the same web page, at any time.

A switch in each telescope's page changes between Agent and Autopilot, even in the middle of a night.

> **A hobby project inside a hobby.** I made this for myself, for the telescopes I own, and I am sharing it in case anyone wants to use it, build on it, or contribute. The vast majority of the code was written with AI assistance. It is not production software: there are rough edges, things that have only been exercised on my hardware, and parts that have never seen a clear sky. Technical knowledge is required to set it up and run it (Docker, `.env` files, and a network you understand; a vision-capable LLM only if you want the agent). If that sounds like you, welcome.
>
> **Hosting a Seestar at Starfront Observatories?** Start with [Starfront Observatories: step-by-step setup](#starfront-observatories-step-by-step-setup), and see [Updating Astrocontroller](#updating-astrocontroller) to keep it current.
>
> **Firmware updates may break this. Everything here talks to the telescopes over protocols that DWARFLAB and ZWO do not document or promise to keep stable, and a future firmware or app update may change them. I will do what I can to keep it updated for the devices I own, but expect occasional breakage after an update and check the issues before upgrading your scope mid-season.

## Why not just use the app?

The vendor apps (DWARFLAB, Seestar) are good at one thing: run the session you tapped in. If clouds roll over the target, the stacker rejects frames until you notice. If focus drifts with the temperature, the stack softens until you notice. If the night plan you set at dusk stops making sense at 1 am, it carries on anyway. Sequencers like NINA are far more powerful, but you write the sequence, and they do not run on a smart telescope in the first place.

Astrocontroller closes that gap with the same foundation whoever runs the night:

- **A night solver** decides what to shoot and when, and solves the rest of the night again as the forecast, the sky and your progress change.
- **Measurements instead of guesses.** Focus, filter, gain and sub length come from frames your own scope took. Star sharpness, sub analysis, the exposure planner and the cloud and obstruction checks are all plain code with tests.
- **Something is always watching.** A stack that stopped, a target behind a tree, a focus that drifted, a dropped link or a low battery gets a reaction, not a ruined night.
- **A record of everything.** The journal keeps each target's timeline and statistics, and the planner learns from it.

### Autopilot or the agent?

| | Autopilot | Agent |
|---|---|---|
| Needs | Nothing more | A vision-capable LLM, your own or hosted |
| Runs tonight's plan from dusk to dawn | Yes | Yes |
| Focus, exposure and planning measurements | The same | The same |
| Starfront autonomous nights | Yes | Yes |
| Decides by | A fixed procedure, limits and WHEN/THEN rules; the same situation gets the same answer | Looking at the frames and reasoning, within written procedures |
| When something unforeseen happens | Holds the target, moves on and logs it | May work out what is wrong |
| Objectives and target notes in your own words | No | Yes |
| Daytime, wildlife, Moon and planet sessions, research | No: by hand | Yes |

If you have no LLM, or do not want one near your telescope, set `AGENT_ENABLED=false` and everything that needs one is hidden.

## Autopilot: nights without an LLM

**Autopilot** runs the night plan by a fixed procedure and rules, on the same planner and measurements the agent uses. You add targets, press **Run tonight's plan**, and go to bed.

**Switching.** Every profile has an **Agent | Autopilot** switch, in the bar on the Agent tab and at the top of the Plan tab. It is saved with the profile and needs no restart. Flip it during a night and the night is handed over: the one that has the scope lets go first, and a stack running on the plan's target is kept. One of them runs the night at a time. While Autopilot does, nothing wakes the agent, though you can still chat with it.

**What it does,** for each target in the plan:

1. **GoTo**, then a check that the target is really in view: the scope's plate solve on a Seestar, stars in the tele camera on a Dwarf.
2. **Focus** from the learned focus model, checked on a frame, with a sweep when the model is not sure. It never stacks on a focus that was not confirmed.
3. **Measure** the filter, gain and sub length when the plan asks for it, take a dark if one is missing (on a scope that can), and start the stack.
4. **Watch it:** check the first subs, refocus when the temperature or the stars say so, and follow the plan to the next target.

**When something is in the way,** it looks twice before it says why. Cloud is only recorded when it is seen and it lasts; a dark or starless frame alone is never called cloud. A blocked target is held and the planner gives another. A sky that is lost is waited for, for as long as the night lasts. Trailed subs are weighed against the forecast: passing gusts and cloud are left to the scope's own rejections, and the sub is shortened at most once per target, only when most frames are being lost and it is not going to pass.

**If you use the scope yourself,** by a control, a tool or a request to the agent in chat, Autopilot holds off, and carries on 30 minutes after you last touched it or when you press **Resume**.

**The Autopilot card** shows what it is doing and why, with **Pause** and **Skip target**. It is on the Plan tab and under the switch on the Agent tab, and is shown only while the switch is on Autopilot. It has:

- **Decisions:** everything it decided, with the measurement, the forecast it was weighed with, and the frame it judged where one was saved.
- **Pre-flight:** what is missing before you leave it alone (location, obstruction map, darks, battery, and so on).
- **Settings and rules:** steps on or off, limits, and WHEN/THEN rules such as *when the battery is below 20%, stop and park*. No rule can override the E-Stop, Sun avoidance, a closed roof or the confirmed focus, and none can delete files.
- **Shadow mode** (a setting, off by default): during agent nights it logs what Autopilot *would* have done, without sending anything to the scope. Turn it on in the card's settings, then switch back to Agent; its log is in the card when you next switch to Autopilot. It is a good way to judge it before you trust it.

**When the target disappears mid-stack.** At each sample Autopilot checks that light still arrives. If the stars have faded below 35% of the target's first subs (Dwarf, from its raw subs), or the telescope rejects nine frames in ten for something other than trails (both brands), at two samples in a row, it stops the stack and looks. If the target is hidden at two looks, it is held and the plan's next one is taken; if it is in view, it is focused and collected again. The Seestar has only the second sign while it stacks, because its live preview is already processed and says nothing about brightness.

**What it will not do.** It cannot follow an objective in your own words or the notes you write on a target (pre-flight lists the targets that have them). It does not do daytime, wildlife, Moon or planet sessions, or research. If it meets something no measurement covers, it holds that target, moves on, and says so in the log. An agent may work such a thing out.

**Setting up without any LLM:** set `AGENT_ENABLED=false` in `.env` (or in one profile's extra variables) and leave the `LLM_*` lines as they are. The chat, Skills and Research are then hidden and Autopilot runs the nights.

## The agent: nights with an LLM

An agent can **look** (at the live view, at the subs, at a plate solve, at the forecast), **reason** about what it sees against the plan, and **act** with the tools it has been given. The model does not drive the mount or guess at exposures by itself: it works through an MCP server of deterministic tools. What Astrocontroller adds around the model is the part that makes it trustworthy enough to leave running while you sleep:

- **The numbers are not the model's.** It decides *what to do*; what it decides on is measured by code, not hallucinated.
- **A duty loop keeps it awake.** An LLM turn ends when the model stops calling tools. The duty loop wakes the agent on a schedule it picks (30 s to 15 min) and immediately on events: a stack that stopped, a transfer that finished, a link drop, low battery, a stack that is rejecting every frame. It never gets to "sleep" and forget the scope.
- **Procedures, not vibes.** The agent's system prompt is written as numbered procedures for every situation it meets (no stack running, every new target, obscured, stack collecting, target change, dawn), with the exact tools to call. Skills add the detail. Your instructions override everything.
- **It learns in the open.** The agent keeps its playbooks (skills) and operating notes as files you can read and edit in the UI, and it is told to refine them as it learns what works on your rig and your site.

### What it does on duty

While the agent is on duty it samples the scope on its own schedule and reacts to what would affect the plan:

- **Target obscured by cloud or a tree.** It checks visibility after every GoTo. If the target is blocked it files the patch of sky (not the target) with the planner, which re-solves the rest of the night and hands back an alternate in a different quadrant of the sky. The original target comes back on its own when its path clears the obstruction or the cloud hold runs out.
- **Focus drifts.** It analyzes recent subs (star count, half-flux radius, roundness) every sample. When the planner says a refocus is due or the stars have grown, it stops the stack, re-runs the focus procedure (autofocus, then a sharpness sweep that lands on the measured best position) and resumes stacking. On Autopilot, *correct focus drift* (Autopilot settings: relaxed, balanced, eager) sets how much drift it takes.
- **Rejections start.** A stack supervisor watches the kept/rejected ratio and wakes the agent the moment a stack is collecting nothing. The agent looks at the frames and the sky and acts: cloud is a hold and an alternate, trailing or overexposure is a shorter sub or lower gain, a lost target is a new GoTo.
- **The plan moves on.** When the solver's next block starts, it stops, slews, re-runs the full target procedure on the new target, and only then transfers the previous target's session so processing can start while the scope is still working (on autonomous Starfront nights, everything waits until the roof closes).
- **Housekeeping happens when it is free.** Forecast checks, notes, dark inventories and session logs happen only while a stack is collecting. If nothing is collecting, getting a stack running is the only job.
- **Dawn or the end time.** It stops, parks, transfers everything still on the card, confirms processing is queued, and writes the night up in the journal.

You can talk to it the whole time. A message during its turn steers it at the next step, a queued message waits for the turn to end, and you can always take the controls yourself.

## Maximizing what you collect

The planning side is where the maths lives. The goal is to turn a list of things you want into the most useful integration a given night can produce, and to keep re-solving as the night changes.

**Your program.** You add targets with an integration goal, given either as hours or as a target signal-to-noise ratio (on the planner's scale: 3 is a detection, 10 a clean picture, 20 a deep one, 30+ ultra-deep; the plan works out how many hours this rig needs for that SNR on each target), a priority (1 to 5), and optionally a filter, a minimum altitude, a "not before" date, "keep collecting after the goal", and a note (which only the agent can act on). **Find targets** filters the whole catalog (about 80,000 merged objects) by type, source catalogs (any mix: Messier, Caldwell, Sharpless…), frame fill, magnitude and size, and the same filter picks the plan's **fillers**: what to shoot in the hours none of your own targets can use. The fillers are drawn to cover every hour of the night in every quadrant of the sky, so there is something to shoot, and an alternate in another direction when cloud or an obstruction takes one out. A filler you have already started is finished (up to the integration goal in the target memory, in minutes or as an SNR turned into each object's own minutes, or a goal suited to the object when none is set) before a new one begins. You decide what counts as a filler, so the scope is never idle on a clear night but never wastes dark time on things you do not want.

**The night solver.** Every night is solved from astronomical dusk to dawn as a dispatch schedule over 10-minute slots. A target's merit in a slot is the product of its altitude above the plan's minimum, its own, and the site's obstruction map (weighted by airmass); field rotation near the zenith on an alt-az mount; Moon avoidance (a Lorentzian whose width depends on phase and filter) and what moonlight leaves of the target through that filter; and the forecast (cloud hours are not scheduled, poor seeing costs galaxies and planetaries most, poor transparency costs broadband most). Targets are valued by priority, by how far they are from their goal, and by how fast their **season** is closing (usable time over the next 90 nights against what they still need), so the target about to be lost for the year beats the one that will still be there in March. A switch costs the measured **overhead** (GoTo, centring, focus) and only a share of stacking time becomes integration (the **efficiency**); both are learned from your journal, not assumed.

**Re-solved all night.** The rest of the night is solved again when the forecast updates, a session ends, a hold is set or runs out, the program or settings change, and every half hour. The target being worked is locked to the end of its block, so a re-solve plans around it: only an obscured or sky hold on it, a skip, a pin, its goal or its leaving the sky ends that early. The past is kept as it was. Every block carries alternates in other quadrants of the sky, and whoever runs the night is told the plan's line all the time: what to do now, whether the scope is on plan, holds, a refocus that is due, a stack that is rejecting.

**The exposure planner.** For each target `acquisition_plan` scores every filter, gain and sub length the device offers across the target's window with the CCD equation per Bayer cell: the target's electrons through the filter, the sky's (your zenith sky brightened by airmass and scattered moonlight, with extinction from the forecast's transparency), dark current and read noise, the per-sub overhead and dither cost, and the share of subs the stacker keeps at that sub length (learned from the journal). Candidates that trail (alt-az field rotation from the actual pointing, unguided-EQ drift, wind), that overexpose the sky or clip the target's core, or that have no dark master are removed. It tells you what bound the answer and where every number came from.

**Measured, not guessed.** `acquisition_measure` turns your rig's own raw frames into the numbers the spec sheet can only approximate: read noise, offset and dark current from darks; gain in e⁻/ADU, clip level, sky brightness in mag/arcsec², star FWHM and the real dither cost from light subs. Three good sky cohorts replace your Bortle guess with a measured sky. `sub_length` is a deterministic port of Deep Sky Detail's Sub Length Calculator run on one of your own subs: it reports the swamp factor (sky noise² over read noise²), the sub efficiency, the extra integration a shorter sub would cost, and the shortest offered sub that reaches your target factor. From then on the planner scales its sky model by the measured ratio at that pointing.

**A journal that feeds back.** Each target visit is recorded from the telescope's state whoever started it: time to get on target, focus positions, stack start and end, rejection bursts, kept and rejected frames, integration, efficiency, altitude, Moon, forecast, and the stack's stars, HFR and background. The solver's overhead and efficiency, the planner's keep rate per sub length, and the agent's own notes all come from here.

### What it measures, and what each measurement is for

Most of the numbers the planner uses, and that Autopilot and the agent act on, are measured on your own scope, at your own site, and they improve with every night. Most of them can be seen on the **Acquire** tab.

- **The focus curve.** `star_focus` steps the focuser through a range of positions, takes a still at each one and scores the stars (half-flux radius), then fits a curve through the samples around the sharpest point to find the best focus between steps. A sweep that does not look like a real focus curve is set aside instead of being trusted. That covers a sudden jump between neighbouring positions, a peak at the edge of the range, stars fading as cloud crosses, or stars much softer than usual.
- **The focus model.** Every good sweep is recorded with its filter and temperature. From these, the scope learns where best focus lies as the temperature changes. Each new target is then focused by moving straight to the predicted position and checking one frame. A full sweep only runs when the prediction is not sure enough or the check fails, which saves minutes on every target.
- **Filter focus offsets.** Each filter focuses at a slightly different position. Once per scope, in the first clear, steady stretch of a night, near the zenith, best focus is measured through each filter (**Plan settings → focus calibration**). After that, every filter change (for example IRCUT ↔ LP) moves the focuser by the measured difference, so focus stays right without a new sweep.
- **Collection quality (test cohorts).** After focusing and before stacking, the scope takes a few short test sets on the target itself: different filters, gains and sub lengths, a handful of subs each. Each set is analysed for:
  - the sky's brightness and noise through that filter
  - the read noise
  - how much of the frame is clipped
  - the stars' size and roundness at that sub length, which shows trailing, wind and focus

  The settings that collect the most signal-to-noise per hour are solved from those results. The filter is chosen once for the target, for a moonless sky, and does not change with the Moon: subs through different filters do not stack. It moves only if later moonless measurements clearly favour the other filter. The gain and sub length follow each night's sky. The measurements are kept per target and per mount, repeated after three weeks, and also when the sky changes a lot (the Moon, a much lower altitude, the season). Test subs are thrown away afterwards: they never reach your library and never count as integration.
- **Sensor and sky** (`acquisition_measure`). Darks and light subs measure:
  - read noise, offset and dark current
  - gain in e⁻/ADU and the clip level
  - sky brightness in mag/arcsec² and the stars' FWHM

  Once a few good dark-sky measurements exist, they replace your `PLAN_BORTLE` guess.
- **Sub length** (`sub_length`). This is Deep Sky Detail's swamp-factor method run on one of your own subs. It finds how long a sub must be for the sky's noise to bury the camera's read noise, and what a shorter sub would cost in extra integration.
- **SNR goals.** A goal given as an SNR is turned into minutes for each target on your rig: how bright the target is, through the filter the planner would choose, under a standard dark night. The program and the calendar can then schedule and count it like any other goal.
- **Sub quality while stacking.** `analyze_subs` reads the newest raw subs for star count, star size (focus), roundness (tracking, field rotation), background, saturation and sensor temperature. A stack supervisor watches the kept/rejected ratio. Between them they catch focus drift, trailing, dew and cloud from real data rather than the stretched preview.
- **What a sub is worth.** The same unsaturated stars are found again in every sub of a field, so thin cloud and haze show as lost light long before stars disappear. Light and noise together say what each sub adds to the stack against the best that field has given you. An SNR goal counts minutes at that worth: an hour under haze or a bright Moon does not pass for a dark one. Goals in hours count hours.
- **Drift.** Two subs in a row show how fast the field moves across the sensor. Three readings in a night settle it, and from then on it limits the sub length the planner offers, and the check tells you how far off the polar alignment must be at least.
- **Stack depth** (`acquisition_measure action=depth`). Takes subs from a finished session and checks whether their noise averages away as it should. If a fixed sensor pattern is in the way, it says how much integration that costs and how often to dither.
- **Subs the telescope already calibrated.** Some subs come off a telescope with their dark subtracted and their colours scaled, with nothing in the header to say so. They are recognised by their pixel values and read on the sensor's own scale, so the sky and the stars measure the same before and after.
- **Sky checks.** `sky_check` takes one wide-camera still and judges the sky from its star count and background: clear, partly clear, cloudy, or bright. The agent uses it to confirm cloud before holding a target, and on Starfront nights to confirm the roof.
- **The obstruction map.** The scope looks all round itself with the wide camera and builds a horizon mask in true azimuth and altitude (walls, trees, the next building). The planner then only schedules what can actually be seen. Masks can be imported from, and exported to, N.I.N.A. and Stellarium. At Starfront this needs a dark sky and an open roof.
- **Dark library.** The darks stored on the scope are listed by exposure, gain and temperature. The exposure planner avoids settings without a matching dark.
- **Overhead and efficiency.** The time each target switch really takes (GoTo, centring, focus), and the share of stacking time that becomes kept integration, are learned from the journal. The solver plans with your rig's real numbers.

The first nights with a new scope spend some time measuring: focus sweeps, test sets and the filter offsets. Later nights get on target faster and choose their settings from what was measured.

## What you can do with it

- **Run tonight's plan** with one button, by [Autopilot](#autopilot-nights-without-an-llm) or the agent, and go to bed.
- **Give the agent an objective** in your own words, with an end time (dawn, a time, or none).
- **Chat** with the agent: ask what last night did, have it research a target (SIMBAD, Wikipedia, a reference image framed to your field), ask it to image something, steer it mid-turn.
- **Drive the scope by hand** from the same page: live tele and wide views, a joystick pad, focus controls including a star-sharpness sweep, mode and exposure, photo, burst, timelapse, record, stack, home, level, park, polar alignment.
- **Watch it work**: the Measurements tab under the live view keeps what the scope is doing and how far it is on top, gauges of battery, link, storage, temperature and sky below, and charts over the last hour to the last week of the device, the network, the sky and everything the agent or Autopilot measured on your subs.
- **Keep a program** and let the Plan tab show you the solved night, each target's season, what tonight adds, why something is or is not scheduled, and what was held back and why.
- **See what is coming and going**: a Calendar tab ranks your program and filtered targets by which windows close or open next, with each target's integration against its goal, the time it has left, and a night-by-night heatmap of the hours clear of the Moon.
- **Research anything you see**: a **Research** button next to GoTo and the Stellarium buttons (Database, Plan, Tonight, the Stellarium card) has the agent put together a target package: what it is, its discovery and history, reference images (a survey plate framed to your field and the best published photo), when it is up tonight and through the year, and the filter, gain, sub length and integration it recommends for your telescope.
- **Browse the sky**: a Database tab over the merged catalog with altitude curves and "up tonight" filters, and a bundled Stellarium planetarium with your horizon, your frame, the night plan drawn on the sky, and GoTo from the map.
- **Decide whether the scope can stay out**: a Weather tab with an hour-by-hour safety report and a **Rain Guard** that watches the 15-minute forecast around your site and sounds an alarm on your phone.
- **Manage the data**: transfer sessions off the scope into a library laid out the way processing expects, free the card safely (only what is already copied), see every image the agent or Autopilot looked at.
- **Process automatically** by pairing with [AstroPhoto Studio](https://github.com/methenol/AstroPhoto-Studio), my companion processing project: each transferred session is queued, multi-night stacks of the same target, camera and filter can be pooled, and results land next to the raws.
- **Run several telescopes** from one container, each with its own plan, site, library and choice of agent or Autopilot.
- **Use it from a phone at the scope**: the UI is mobile-first, installable, keyboard-safe, and has a night mode.

### A look around

The live view and the controls stay on the left; the sections sit on the right, picked from the rail along the right edge.

![A Seestar S50 Pro stacking the Orion Nebula: the live stack, the Measurements tab beside it, and tonight's plan with Autopilot running it](docs/screenshots/desktop-overview.png)

**Measurements** is the tab to leave open. What the telescope is doing and how far it is stays on top, with gauges of now below, then everything over time: star width, star count, roundness and drift of the subs as they come in, the sky and its forecast, temperatures, focus, battery and the link.

![The Measurements tab: status and progress, ten gauges, and charts over six hours of the collection, the sky, the telescope and the network](docs/screenshots/desktop-measurements.png)

**Agent**: tell it what you want in your own words, or put it on duty for the night. It works with the same controls you have and reports what it measured.

![The Agent tab on a Dwarf 3: the agent's report at the end of a duty, beside the live stack, the wide and tele views and the aiming controls](docs/screenshots/desktop-agent.png)

| | |
|---|---|
| ![The Plan tab: Autopilot collecting M 42, tonight's solved schedule as blocks over each target's altitude, and the program](docs/screenshots/desktop-plan.png) | ![The Weather tab: the coming nights, the Rain Guard, tonight's hour-by-hour safety report, and radar and satellite maps](docs/screenshots/desktop-weather.png) |
| **Plan**: the solved night, each block over its target's altitude, the sky forecast and the Moon, who runs it, and your program below. | **Weather**: the Rain Guard, an hour-by-hour report on whether the scope can stay out, and radar and satellite. |
| ![The Calendar tab: targets whose season or best window ends soon, each with its progress and the hours left night by night](docs/screenshots/desktop-calendar.png) | ![The Journal tab: a night's totals, then each target with its timeline, focus, integration and frames](docs/screenshots/desktop-journal.png) |
| **Calendar**: which targets are closing, whether each will reach its goal, and the usable hours of every night ahead. | **Journal**: what each night really collected, target by target, with its timeline, focus and rejections. |
| ![The Stellarium tab: the sky over the site with tonight's plan drawn across it, the telescope's position and the mapped obstructions](docs/screenshots/desktop-stellarium.png) | ![The Database tab: the merged catalog filtered to nebulae that are up tonight](docs/screenshots/desktop-database.png) |
| **Stellarium**: the sky from your site, with the night's plan, the telescope and your mapped obstructions drawn in. | **Database**: about 80,000 objects with tonight's visibility, filterable by type, catalog, constellation and time. |

Several telescopes run side by side, each with its own plan, site and library. Switch between them from the top bar, activate or deactivate one, or open the profile manager.

![The telescope switcher: four profiles, three running, each with Activate or Deactivate](docs/screenshots/desktop-switcher.png)

On a phone the same page becomes one screen at a time, with a capture bar and a bottom tab bar in reach of your thumb; the telescope switcher opens as a sheet.

<p>
  <img src="docs/screenshots/phone-view.png" alt="The phone layout: the live stack, the capture bar and the bottom tabs" width="260">
  &nbsp;
  <img src="docs/screenshots/phone-measurements.png" alt="The Measurements group on a phone: status, progress and gauges" width="260">
  &nbsp;
  <img src="docs/screenshots/phone-switcher.png" alt="The telescope switcher on a phone, as a bottom sheet" width="260">
</p>

<sub>Recorded nights replayed in a demo setup: the images, frame counts, star measurements and focus are real; the site is a stand-in, and the battery, storage and link readings are sample values.</sub>

## What it currently supports

| | Status |
|---|---|
| **DWARFLAB Dwarf 3** (STA mode on your LAN) | Primary target. Verified on hardware: control, both cameras, motors, focus, photo/video, live stacking, album, transfers, weather and planning, the agent end to end. Plate-solve GoTo, EQ polar alignment, Sun/Moon tracking, sentry mode and the star-focus sweep are implemented from the protocol and tested against simulators; see [Validation status](#validation-status). |
| **ZWO Seestar S30 / S50 (and Pro)** on the LAN | Native JSON-RPC driver: live views, GoTo with plate solve, stacking, autofocus, focus sweep, park, album, transfers, obstruction survey, unattended nights. Verified on an S50 Pro. |
| **Seestar over ZWO Telescope Network** (a remote or hosted scope) | Through the bundled, modified [seestar-portfwd](https://github.com/Phaeilo/seestar-portfwd) tunnel, supervised so the scope's single remote session is taken on Connect, released on Disconnect, reconnected when it drops, and never left occupied. Several remote Seestars at once. |
| **Starfront Observatories** autonomous nights | For a Seestar hosted at Starfront: the roof opening starts it, run by the agent or [Autopilot](#autopilot-nights-without-an-llm), the night's duty starts before dark, the roof closing or dawn stops and parks it; nothing is transferred while the roof is open (Starfront asks that files wait for the morning), and the whole night is transferred once it closes, then the scope is released. Can be left on for weeks. |
| **Processing** | Optional pairing with [AstroPhoto Studio](https://github.com/methenol/AstroPhoto-Studio) over its job API; the server reads the subs from the shared library (the NAS). |
| **Planned** | DWARFLAB **Draco**, **ZWO ASIAIR**, and **NINA** as a driver for conventional rigs. I am limited to the hardware I have access to for testing, so these depend on access to the devices or on contributors who have them. |

The firmware versions each driver was last verified against are in [Validation status](#validation-status). Newer firmware may change the protocol; see the note at the top.

Device specs for the Dwarf 3, Dwarf Mini, Seestar S30, S30 Pro, S50 and S50 Pro ship in `devices/`, and you can add or correct a model by dropping a file into `<DATA_DIR>/devices/`.

## How it is put together

- **An MCP server** (TypeScript, Node 22) exposes the telescope, the cameras, focus, planning, weather, image analysis, the night solver, the journal, the library and processing as tools. Other MCP clients can use it too (`http://<host>:8080/mcp`, Streamable HTTP).
- **Autopilot** (`src/autopilot`) carries out the night plan without an LLM, through the same functions the agent's tools call.
- **[Oh My Pi](https://github.com/can1357/oh-my-pi)** (`omp`, a fork of the Pi coding agent), optional, runs headless as the agent against your own OpenAI-compatible, vision-capable LLM. Its workspace holds the agent's system prompt, skills and notes, which it updates as it goes to improve over time.
- **A web UI** served as plain HTML/CSS/JS: live views, controls, the agent chat with reasoning and tool calls streamed live, the Plan, Journal, Tonight, Weather, Database, Stellarium, Album, Library, Skills and Log tabs, and a profile hub for several telescopes.
- **Drivers** (`src/drivers/dwarf`, `src/drivers/seestar`) translate the shared tool set onto each telescope's protocol. A control a telescope cannot do is greyed out and says so.

Everything runs in Docker from one `docker-compose.yml`. The app's data (`./data`) and your imagery library (`./library`) are bind mounts on the host.

## Requirements

- **Technical comfort.** You will edit a `.env` file, run Docker Compose, read logs, and possibly extract a key from an APK. Nothing here is a one-click install.
- **Docker** with Compose (Docker Engine on Linux, Docker Desktop on Windows and macOS).
- **A telescope on your network** (Dwarf 3 in STA mode, or a Seestar on the LAN or on ZWO Telescope Network) and outbound internet for the forecast, the catalog services and, with the agent, its research tools.
- **Only for the agent: a vision-capable LLM on an OpenAI-compatible chat-completions endpoint.** [Autopilot](#autopilot-nights-without-an-llm) needs none. The agent looks at live frames, stacks and FITS subs, so vision is not optional. Any provider or local server that speaks the OpenAI API works (vLLM, llama.cpp, LM Studio, OpenRouter, OpenAI itself).
  - **Self-hosted:** a Qwen3.8-27b class general-purpose model with at least 128k of context is the recommended minimum. Smaller models lose track of the procedures over a long night.
  - **Hosted:** tested with GPT-6 Terra and Luna as well.
- **Close the official vendor app** while Astrocontroller is connected. A Dwarf drops every other control connection while the DWARFLAB app holds a session, and a Seestar serves one remote session at a time.

## Installation

Development happens on Linux. Windows and macOS use the same Docker Compose setup and are expected to work, but have had less exercise; please open an issue if something does not.

### Linux

```bash
sudo apt install docker.io docker-compose-v2 git        # or your distro's packages / Docker's own repo
sudo usermod -aG docker "$USER" && newgrp docker

git clone https://github.com/methenol/Astrocontroller.git
cd Astrocontroller
cp .env.example .env
$EDITOR .env                                             # see Configuration below
mkdir -p data library keys
docker compose up -d --build
xdg-open http://localhost:8080
```

Set `PUID` / `PGID` in `.env` to your uid and gid (`id -u`, `id -g`) so the files written to `./data` and your library belong to you. Default is 1000.

### macOS

1. Install [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/) (or OrbStack) and `git` (Xcode command line tools).
2. In a terminal:
   ```bash
   git clone https://github.com/methenol/Astrocontroller.git
   cd Astrocontroller
   cp .env.example .env
   open -e .env                                          # see Configuration below
   mkdir -p data library keys
   docker compose up -d --build
   open http://localhost:8080
   ```
3. `LIBRARY_PATH` can point at an external drive or a NAS mount (`/Volumes/Astro/library`); make sure that folder is shared with Docker Desktop (Settings → Resources → File sharing).
4. **Apple Silicon and ZWO Telescope Network:** the tunnel container builds with an x86-64 Android toolchain, so build it for amd64: `DOCKER_DEFAULT_PLATFORM=linux/amd64 docker compose build seestar-portfwd`, then `docker compose up -d`. If you only use a Dwarf or a Seestar on the LAN, leave `COMPOSE_PROFILES` unset and the tunnel container is never built.

### Windows

1. Install [Docker Desktop for Windows](https://docs.docker.com/desktop/setup/install/windows-install/) with the WSL 2 backend, and [Git](https://git-scm.com/download/win).
2. Clone **inside your WSL distribution** (for example Ubuntu) rather than on a Windows drive: bind mounts are much faster from the Linux filesystem and you avoid line-ending surprises in the build.
   ```bash
   git clone https://github.com/methenol/Astrocontroller.git
   cd Astrocontroller
   cp .env.example .env
   nano .env                                             # see Configuration below
   mkdir -p data library keys
   docker compose up -d --build
   ```
3. Open `http://localhost:8080` in a Windows browser. To keep the library on a Windows drive, set `LIBRARY_PATH=/mnt/d/Astro/library` (WSL path) in `.env`.
4. `PUID` / `PGID` are ignored by Docker Desktop; leave them at the default.

### Without Docker (development)

```bash
npm install && npm run build
# only the agent needs Oh My Pi on the PATH: bun install -g @oh-my-pi/pi-coding-agent@<version in Dockerfile>
node --env-file=.env dist/index.js       # single telescope; needs ffmpeg. AGENT_ENABLED=false runs without omp
npm run hub                              # the multi-telescope hub
npm test
```

The web UI in `public/` is served as-is: edit and reload.

## Starfront Observatories: step-by-step setup

This section takes you from nothing to a Seestar at [Starfront Observatories](https://starfront.space) that images on its own every night the roof opens. It is written for Seestar owners with a scope hosted at Starfront, and it assumes no experience with Docker. Read it once before starting, then work through it step by step. Plan on an hour or so.

**What autonomous nights do.** Once they are on, Astrocontroller watches Starfront's roof status for your building. When the roof opens, it connects to your Seestar through ZWO Telescope Network, the same route the phone app uses when you are away from the scope. It then puts whichever you chose, the AI agent or [Autopilot](#autopilot-nights-without-an-llm), on duty until astronomical dawn. From astronomical dark, it works through your target program: GoTo, centring, focus, the right filter and exposure for each target, then stacking. It moves on when the plan does. When the roof closes, it stops and parks. At dawn, it stops and parks. Once the roof has closed for the night, it transfers the night's sessions to your computer. Starfront asks that nobody downloads while others are still imaging, and Astrocontroller holds every transfer until the roof is closed. You can leave autonomous nights on for days or weeks.

### What you need

- **A computer that stays on all night.** It runs Astrocontroller and talks to the scope over the internet, so it does not need to be anywhere near Starfront. A home server, NAS, mini PC or desktop works; a laptop that goes to sleep does not. Linux, macOS and Windows all work (see [Installation](#installation)). It needs Docker, a few GB of free disk space for the containers, and room for your images.
- **Your Seestar at Starfront, on your ZWO account.** This is the e-mail and password you sign in to the Seestar app with. If your account has more than one Seestar, you also need the serial number of the one at Starfront. The Seestar app shows it in the device's information.
- **The Seestar app's Android `.xapk` (or `.apk`) download**, to extract the connection key from (Step 2). You need the Android file even if you use an iPhone. You also need **Python 3.11 or newer** to run the extractor.
- **An AI model, only if you want the agent.** [Autopilot](#autopilot-nights-without-an-llm) runs autonomous nights without one. For the agent it must be vision-capable and on an OpenAI-compatible endpoint: your own server, or a hosted provider such as OpenRouter or OpenAI. See [Requirements](#requirements).
- **Your building number at Starfront** (optional but recommended). With it, Astrocontroller follows your own roof. Set it if you use Autopilot: the agent can work out which roof is yours by looking up, and Autopilot does not try.
- **The site's details:** Starfront's latitude, longitude and elevation (a map pin on the observatory is accurate enough), and its time zone. The Texas site is on Central time, `America/Chicago`.

### Step 1: Install Docker and download Astrocontroller

Follow [Installation](#installation) for your system up to and including `cp .env.example .env` and `mkdir -p data library keys`. **Do not run `docker compose up` yet.** The key and the `.env` come first.

You now have a folder called `Astrocontroller`. Every command below is run from inside it (`cd Astrocontroller`).

### Step 2: Extract the Seestar key from the APK

Over ZWO Telescope Network, the Seestar only answers software that signs its connection with the key built into the official Seestar app. That key is **not** shipped with Astrocontroller. You extract it once from your own copy of the app, with the `extract_pem` tool from the [seestarpy](https://github.com/astronomyk/seestarpy) project. The same key file serves every Seestar you will ever connect, and it also covers the encrypted connection used from firmware 10.03 (app 3.5.0) on.

**2a. Get the APK.** The easiest route is the app's `.xapk` download. Search the web for **Seestar xapk** and download the latest version of the ZWO Seestar app (package name `com.zwo.seestar`). The file is only read for its key; it is never installed or run. An `.xapk` (or `.apks`) is a zip of several APK files, so unzip it into a folder of its own:

```bash
sudo apt install unzip                     # if unzip is missing (Debian/Ubuntu/WSL); macOS has it
mkdir -p ~/seestar-apk
unzip ~/Downloads/Seestar*.xapk -d ~/seestar-apk
ls ~/seestar-apk                           # several .apk files, e.g. com.zwo.seestar.apk and config.arm64_v8a.apk
```

If you downloaded a plain `.apk` instead, just put it in `~/seestar-apk`.

<details>
<summary>Alternative: copy the APK from an Android phone that has the Seestar app installed</summary>

Turn on USB debugging on the phone (Settings → About phone → tap *Build number* seven times, then Settings → Developer options → *USB debugging*). Connect it to the computer and install `adb` (`sudo apt install adb` on Debian/Ubuntu, `brew install android-platform-tools` on macOS). Then run:

```bash
mkdir -p ~/seestar-apk && cd ~/seestar-apk
adb shell pm path com.zwo.seestar          # lists one or more package:/data/app/.../xxx.apk lines
adb pull /data/app/.../base.apk            # repeat for every path it listed (without the "package:" in front)
cd -                                       # back to the Astrocontroller folder
```

</details>

**2b. Install the extractor.** It needs Python 3.11 or newer (`python3 --version`). A virtual environment keeps it separate from the rest of your system:

```bash
python3 -m venv ~/seestarpy-venv
~/seestarpy-venv/bin/pip install seestarpy
```

On Windows, run these inside your WSL terminal (the same Ubuntu you cloned Astrocontroller into). If `venv` is missing on Debian/Ubuntu, run `sudo apt install python3-venv` first. macOS ships an older Python; install a current one with `brew install python@3.12` and use `python3.12` in the first line.

**2c. Extract the key into `keys/seestar.pem`.** The key sits inside whichever APK holds the app's native libraries (usually the `arm64_v8a` one). This tries each file until one works. Run it from the Astrocontroller folder:

```bash
for f in ~/seestar-apk/*.apk; do ~/seestarpy-venv/bin/python -m seestarpy.extract_pem "$f" -o keys/seestar.pem && break; done
```

Files without the key print *found no PEM private key*, which is expected. The loop stops at the one that has it and reports where it wrote the key. The tool only reads plain `.apk` files: always point it at the files unzipped from the `.xapk`, never the `.xapk` itself.

**2d. Check it.**

```bash
head -1 keys/seestar.pem
```

This must print `-----BEGIN PRIVATE KEY-----`. The tool also makes the file readable only by you, which is what you want. Astrocontroller reads it as your user, through `PUID`/`PGID` (Step 3).

Keep this file private. Do not post it, attach it to an issue, or commit it. The `keys/` folder and all `*.pem`, `*.apk` and `*.xapk` files are already git-ignored. You can delete the downloaded and unzipped files now (`rm -r ~/seestar-apk`).

### Step 3: Fill in `.env`

`.env` is a plain text file with one `NAME=value` setting per line. Lines starting with `#` are comments, and a setting is switched on by deleting the `#` in front of it. Open the file with any text editor (`nano .env`, or `open -e .env` on macOS). Each value goes straight after the `=`, with no spaces around it. In the snippets below, the `#` lines only explain the setting beneath them; you don't need to copy them.

`.env.example` already comes set up for a Seestar at Starfront. The telescope type (`TELESCOPE_DRIVER=seestar`), the ZWO connection (`SEESTAR_CONNECTION=zwo`), the key's location, the tunnel container (`COMPOSE_PROFILES=seestar`), autonomous nights (`STARFRONT_REMOTE_ZWO=true`) and the time zone (`America/Chicago`) are all in place. **You only fill in what is yours:**

**Your ZWO account:**

```ini
# the e-mail and password you sign in to the Seestar app with
SEESTAR_USER=you@example.com
SEESTAR_PASSWORD=your-password
# the scope's serial number: needed only if your account has more than one Seestar
SEESTAR_SN=
```

If your password contains `$`, `#`, a space or a quote, wrap it in single quotes: `SEESTAR_PASSWORD='pa$$ word#1'`. Otherwise Docker reads part of it as something else.

**Your building** (optional; empty lets the telescope work out which roof it is under):

```ini
STARFRONT_BUILDING=
```

**The site.** This is Starfront, not your home:

```ini
# decimal degrees: north is positive, WEST IS NEGATIVE (e.g. 31.1234 and -98.1234)
OBSERVER_LATITUDE=
OBSERVER_LONGITUDE=
# metres above sea level
OBSERVER_ELEVATION_M=
# Starfront's sky class from a light-pollution map (1 darkest ... 9 inner city); fractions such as 1.5 are fine
PLAN_BORTLE=1
# imperial (°F, mph) or metric
UNITS=metric
```

**Your Seestar's optics: nothing to do.** Astrocontroller reads the model from the scope (S30, S30 Pro, S50 or S50 Pro) and takes the filters (IRCUT and LP), aperture and plate scale from its device file, so leave `PLAN_FILTERS`, `PLAN_APERTURE_MM`, `PLAN_PLATE_SCALE_ARCSEC` and `PLAN_READ_NOISE_E` empty. One choice is yours: if your scope runs in **EQ mode** on a wedge at Starfront, set `PLAN_MOUNT=eq`. The night plan's sub-length advice depends on it.

**Agent or Autopilot.** To run without an AI model, add this one line and skip the block after it; Autopilot then runs your nights:

```ini
AGENT_ENABLED=false
```

To use the agent, fill in your model:

```ini
# your endpoint, e.g. https://openrouter.ai/api/v1 or http://192.168.1.50:8000/v1
LLM_BASE_URL=
# a vision-capable model at that endpoint
LLM_MODEL=
# your API key ("none" for a local server that has no key)
LLM_API_KEY=
# openrouter for OpenRouter, openai-responses for OpenAI itself, qwen for Qwen on vLLM
LLM_THINKING_FORMAT=
# your model's context size in tokens
LLM_CONTEXT_WINDOW=131072
```

**Where files go and who owns them:**

```ini
# where transferred sessions land: a folder here, an external drive or a NAS mount
LIBRARY_PATH=./library
# Linux: the output of `id -u` and `id -g`
PUID=1000
PGID=1000
```

On Linux, add the `PUID` and `PGID` lines if they are not in the file yet. They must match your user, or the container cannot read the key you just extracted.

Save the file.

> **Read once, then the app is in charge.** On its very first start, Astrocontroller turns these telescope and site settings into a **profile**, the app's record of your Seestar. From then on you change them in the app (**Profiles → Edit**), not in `.env`. Editing the account, site, `PLAN_*` or `STARFRONT_*` lines in `.env` later does nothing to an existing profile. Shared settings such as `LLM_*`, `LIBRARY_PATH`, `UNITS` and `ASTROPHOTO_*` stay in `.env` and apply after a restart (`docker compose up -d`).

### Step 4: Start Astrocontroller and connect to your scope

1. **Close the Seestar app on your phone, and on any other device.** A Seestar serves one remote session at a time.
2. Build and start everything. The first build downloads and compiles for several minutes:
   ```bash
   docker compose up -d --build
   ```
   (Apple Silicon Mac: use the two build commands in [macOS](#macos) step 4 instead.)
3. Open **http://localhost:8080**. From another device on your home network, use the computer's IP address instead of `localhost`.
4. Your Seestar appears as a profile named *Seestar (ZWO)*, marked **Seestar · Starfront**. Click **Profiles** at the left of the top bar, then **Edit** on it, and check:
   - **Name:** call it what you like, e.g. *Starfront S50*.
   - **Starfront mode** is ticked, and **Building** shows your building. The list comes live from Starfront and shows which roofs are open right now. *Unknown* lets the telescope work out which roof it is under.
   - **Location** and **Time zone** are Starfront's.
   - **Sky and site** shows the Bortle class and minimum altitude from Step 3. Leave the **Optics and mount** fields empty (they follow your scope's device file), apart from **Mount**.

   Save. If the profile is not active, click **Activate**.
5. Open the profile and press **Connect** in the top bar. Over ZWO Telescope Network this takes **5–10 minutes**; the status line tells you what it is doing. Once connected you see the live view and the scope's status. If it fails, see [When something is wrong](#when-something-is-wrong) below.
6. Press **Disconnect** when you are done looking around. The scope does not need to stay connected: autonomous nights connect it when the night needs it. Disconnect is also how you hand the scope back to the phone app.

### Step 5: Add targets to your program

The **program** is your wish list: what you want collected, how much of it, and how much each target matters. Every night the planner fits it into the hours of darkness. It takes into account each target's altitude, the Moon, the forecast and your progress so far, and the agent or Autopilot carries out the result.

Open the **Plan** tab and find the **Program** card:

1. In **Add a target**, type a name: `M 31`, `NGC 7000`, `Sh2-155`, `IC 1805`, `Heart Nebula`… Suggestions appear as you type.
2. Set the **goal**: either **minutes** of total integration (e.g. 240 for four hours), or an **SNR**, how clean you want the result. With an SNR, Astrocontroller works out the minutes your scope needs for that target. The goal is summed over every night, so a 10-hour target is spread over as many nights as it takes.
3. Pick a **priority** from *5 top* to *1 low*, and press **Add**.
4. Optionally press **Edit** on the target's row to set:
   - a filter: `auto` lets the planner choose between IRCUT and LP; set `LP` or `IRCUT` to force one
   - its own minimum altitude
   - a *not before* date
   - *keep collecting after the goal*
   - mosaic or crop-to-target
   - a **note for the agent** (Autopilot cannot follow notes; "frame it with the Pelican in the corner")

You can also add targets from other tabs. **Plan → Find targets** ranks what is good tonight, and **Add** takes one with a suggested goal. The **Database** tab (about 80,000 objects), **Calendar** and **Stellarium** can add to the program as well. On a target's row, **Pause** keeps it in the program without planning it, and the remove button takes it out.

Each row shows progress towards the goal, counted from the sessions in your library. A target that reaches its goal is rested, unless you ticked *keep collecting*.

**Fillers.** In **Find targets**, tick **fill free time with these** to let the planner use gaps in your program with good catalog targets. This is useful while your program is short. Leave it off to image only your own targets.

**Plan settings** (at the bottom of the Plan tab) holds the window, the minimum altitude, Moon avoidance, the forecast floor, mosaics and filler value. The defaults are sensible. Leave them until you have seen a few nights.

### Step 6: Check tonight's plan

At the top of the Plan tab is tonight's timeline: which target is scheduled when, the Moon, the forecast sky quality, and each target's altitude. Tap a block to see why it was chosen and what the alternatives were. Drag a block to pin it to another time. **Re-plan** solves the rest of the night again. If the timeline is empty, the program has nothing that clears the minimum altitude in tonight's dark window, so add a target that does.

There is no need to press **Run tonight's plan**. That button runs one night by hand; autonomous nights (next step) do the same thing on their own, every night.

### Step 7: Turn on autonomous nights

1. Open the **Agent** tab.
2. In the bar under the chat, press **Auto nights: off**. Read the confirmation and press **OK**. The button now reads **Auto nights: on**, and a status line shows tonight's phase, the roof's state and the dark window. A **roof** chip in the top bar shows open/closed at a glance.
3. That is all. You can close the browser; Astrocontroller keeps running in Docker. Autonomous nights stay on across nights and across restarts of Astrocontroller until you press the button again.

If you don't see **Auto nights**, the profile is not in Starfront mode. Go to **Profiles → Edit**, tick *Starfront mode*, and save.

**Agent or Autopilot?** The switch in the same bar says who runs the nights, and what follows applies to both. Flipping it mid-night hands tonight over and stays for the nights after. On Autopilot there are two differences: it does not look up to confirm a roof, so it goes by Starfront's roof status and leaves the scope parked until its night begins; and if that status has not updated for 10 minutes, it stops and parks rather than guess.

**What happens each night:**

- **Roof opens after sunset, before dark:** the agent connects, raises the arm, looks up with the wide camera to confirm the sky, then parks and disconnects until it is time. Autopilot leaves the scope parked.
- **About 25 minutes before astronomical dark** (`STARFRONT_CONNECT_LEAD_MIN`): the night's duty starts and the scope is connected.
- **From astronomical dark:** the night plan is imaged, target after target. Each one gets the same steps: it sets exposure, gain and filter, does the GoTo, centres the target, gets focus right, starts stacking, and checks the first subs. A target found blocked or clouded is held, and the planner gives the next one.
- **Roof closes mid-night:** stacking stops, the scope parks, what it has is transferred, and it disconnects. If the roof reopens, it reconnects and carries on.
- **Astronomical dawn:** it stops and parks. The night's sessions are transferred once the roof has closed, never while it is open, so other members keep the bandwidth while they are still imaging. With [AstroPhoto Studio](#pairing-with-astrophoto-studio) set up, processing queues itself after each transfer.
- **Roof never opens:** nothing happens. The scope stays parked and disconnected.
- **The first few nights are slower.** Your scope is still being measured: focus sweeps, filter focus offsets, and short test sets for each target's settings. Later nights reuse those measurements and get on target faster (see [What it measures](#what-it-measures-and-what-each-measurement-is-for)).

**In the morning,** open the **Journal** tab for each night's targets, timelines and statistics, and the agent's own notes if it ran the night. The **Library** tab and your `LIBRARY_PATH` folder hold the transferred sessions (FITS lights, stacks, calibration frames). To see what was done and why, open the **Agent** tab: the chat holds the agent's reasoning and tool calls, and the Autopilot card its list of decisions.

**Pause the live preview when you are not watching it.** Starfront's internet connection is shared by every scope on site. The live preview in the web UI is the most bandwidth-hungry thing Astrocontroller does: it is a continuous video stream from both cameras, plus the live stack image, and a stack image can be tens of MB. Press the **pause button** (⏸) among the buttons on the main view, next to *Tele / Wide / Stack*, whenever you don't need to watch, and press ▶ to bring it back. **Pausing does not affect the night at all.** The agent or Autopilot still takes every frame it needs for centring, focus and its checks, and stacking and saving subs carry on as normal. Only the picture in your browser stops. The pause applies to every browser looking at this scope and stays in place across restarts, so leaving it paused is a good default for autonomous nights.

**Stepping in.** The **E-STOP** in the top bar halts everything immediately. On Autopilot, use **Skip target** and **Pause** on its card. With the agent, you can always type in the Agent tab: "skip the Veil tonight", "give M 33 more time", "why did you change filters?". **Enter** steers it at its next step.

### When something is wrong

- **The profile says there is no ZWO handshake key, the key cannot be read, or it is not a PEM private key.** Check that `keys/seestar.pem` exists and starts with `-----BEGIN PRIVATE KEY-----` (Step 2d). If the message says the key *cannot be read*, `PUID`/`PGID` in `.env` do not match your user; set them to `id -u` / `id -g`, then run `docker compose up -d`.
- **Connect runs for a long time and then fails, or the tunnel reports `-42`.** The scope's single remote session is still held, usually by the phone app or a session that has not timed out yet. Close the Seestar app everywhere, wait a few minutes, and connect again.
- **The building list in Profiles → Edit does not load.** Starfront's roof service did not answer; pick your building number from the fallback list.
- **Something else.** The **Log** tab shows the server's events and errors. From a terminal, `docker compose logs -f astrocontroller` shows the app's log and `docker compose logs -f seestar-portfwd` shows the ZWO tunnel's (Ctrl+C to stop following). Include both when you open an issue, but check first that they do not contain your password.

## Updating Astrocontroller

Updates arrive as new commits on GitHub. Updating keeps your `.env`, your key, your profiles, the journal, Autopilot's settings, the agent's notes, and your image library. All of these live in files and folders that git does not touch (`.env`, `keys/`, `data/`, `library/`).

**Update during the day, not during a night.** Rebuilding restarts the containers, which interrupts anything the telescope is being used for. Autonomous nights stay on through the restart.

From the Astrocontroller folder:

```bash
git pull                                   # download the latest version
docker compose up -d --build               # rebuild and restart with it
```

That is the whole update. The build takes a few minutes. Stopping the old tunnel container can take a couple of minutes on its own, because it hands the scope's ZWO session back cleanly first; this is normal.

On an **Apple Silicon Mac** with the ZWO tunnel, build the tunnel for amd64 as in [macOS](#macos) step 4:

```bash
git pull
DOCKER_DEFAULT_PLATFORM=linux/amd64 docker compose build seestar-portfwd
docker compose build astrocontroller
docker compose up -d
```

**After updating:**

- **Look for new settings.** New options appear in `.env.example`, never in your own `.env`. To see what changed in the update you just pulled:
  ```bash
  git diff HEAD@{1} -- .env.example
  ```
  Nothing printed means no new options. Copy any lines you want into your `.env`. Anything you leave out keeps its default.
- **Check that it is running:** `docker compose ps` lists both containers as running, and the web page loads. `git log -1 --oneline` shows which version you are on.
- **Free disk space now and then.** Old images pile up after many updates; `docker image prune` removes the unused ones.

**If `git pull` refuses** with *Your local changes would be overwritten*, you have edited a file that is part of the project. Set your changes aside, update, and put them back:

```bash
git stash
git pull
git stash pop
docker compose up -d --build
```

The agent's prompt and skills that you edit in the app live in `data/` and are not affected.

**If an update breaks something,** go back to the version you had:

```bash
git log --oneline -5                       # find the commit you were on
git checkout <commit>                      # e.g. git checkout 6541947
docker compose up -d --build
```

Then please open an issue. `git checkout main` followed by `git pull` returns you to the latest version later.

**Firmware and app updates.** Astrocontroller talks to the Seestar through protocols ZWO does not document, so a new Seestar firmware can break things until Astrocontroller catches up. Before updating the scope's firmware mid-season, check the issues on GitHub. A new app version normally keeps the same key; if connections start failing after one, extract the key again from the new APK (Step 2).

## Configuration

Everything is in `.env` (copy `.env.example`; it documents every variable). The essentials:

| Variable | Purpose |
|---|---|
| `TELESCOPE_DRIVER` | `seestar` (as `.env.example` ships, set up for ZWO Telescope Network and Starfront) or `dwarf` (set `DWARF_HOST` too; unset also means `dwarf`). With the profile hub, each profile sets its own. |
| `DWARF_HOST` | The Dwarf's IP on your LAN (STA mode). Can also be set in the UI. |
| `SEESTAR_CONNECTION` / `SEESTAR_HOST` | `local` with the scope's IP, or `zwo` for ZWO Telescope Network (see below). |
| `OBSERVER_LATITUDE` / `OBSERVER_LONGITUDE` / `OBSERVER_ELEVATION_M` / `OBSERVER_TIMEZONE` | Your site. Needed for planning, GoTo, polar alignment and weather. |
| `UNITS` | `metric` or `imperial` for weather display and alarms. |
| `PLAN_MIN_ALTITUDE_DEG`, `PLAN_BORTLE`, `PLAN_FILTERS`, `PLAN_APERTURE_MM`, `PLAN_READ_NOISE_E`, `PLAN_MOUNT`, `PLAN_GUIDED`, `PLAN_SKY_SQM`, `PLAN_DEVICE` | What the planner judges every target against. `PLAN_BORTLE` is the one number that moves every threshold until the sky has been measured. |
| `SHO_FROM_BROADBAND` / `PLAN_SHO_RATIO` | Adds `SHO` to the filters of a program target, and how much broadband it collects per minute of dual-band (see *SHO from broadband*). |
| `LLM_BASE_URL` / `LLM_MODEL` / `LLM_API_KEY` | Your OpenAI-compatible endpoint. |
| `LLM_CONTEXT_WINDOW` / `LLM_MAX_TOKENS` / `REASONING_EFFORT` / `LLM_THINKING_FORMAT` / `LLM_VISION` | Model limits and request shape (`qwen` for Qwen on vLLM, `openai-responses` for OpenAI reasoning models). |
| `AGENT_ENABLED` | `false` runs without an LLM: the chat, Skills and Research are hidden and Autopilot runs the nights. |
| `NIGHT_CONTROLLER` | `agent` or `autopilot`: who runs a profile's nights. The same choice as the switch in the UI; whichever was changed last wins. |
| `DUTY_INTERVAL_S` | Default time between duty samples (300). The agent can pick 30 s to 15 min per sample. |
| `LIBRARY_PATH` / `DATA_PATH` / `WEB_PORT` / `PUID` / `PGID` | Where things live on the host and who owns them. |
| `ASTROPHOTO_URL` and the other `ASTROPHOTO_*` | AstroPhoto Studio pairing (see below). Empty means processing off. |
| `COMPOSE_PROFILES=seestar` / `SEESTAR_KEY_PATH` / `SEESTAR_USER` / `SEESTAR_PASSWORD` / `SEESTAR_SN` | The ZWO Telescope Network tunnel. |
| `STARFRONT_REMOTE_ZWO` and `STARFRONT_*` | Autonomous nights for a Seestar hosted at Starfront. |
| `STELLARIUM_STREAM` | Also stream the online sky surveys into the Stellarium tab (offline sky data is bundled). |

The agent's generated config (`models.yml`, `config.yml`, `mcp.json`) is rewritten from `.env` on every start.

### Several telescopes: profiles

The page at `http://localhost:8080` is a **profile hub**. Each profile is one telescope (type, IP or ZWO account, site, extra variables) with its own process, agent or Autopilot, plan, journal, skills, data folder (`data/profiles/<id>/`) and library folder (`library/<id>/`). Switch between them, and activate or deactivate one, from the telescope's name at the left of the top bar; **Profiles** next to it opens the manager. A deactivated profile has no process at all and a deactivated ZWO profile gives the scope back to the network. Your first start turns the current `.env` into one active profile that keeps its existing data. Each telescope also opens on its own at `/p/<id>/` for a phone at the scope.

### ZWO Telescope Network and the Seestar key

Connecting to a Seestar over ZWO Telescope Network (and to any Seestar on firmware 7.18 or later) requires a signed handshake using the private key that ships inside the official Seestar app. **The key is not included in this repository** and you must extract it from your own copy of the app's APK: [Step 2 of the Starfront setup](#step-2-extract-the-seestar-key-from-the-apk) walks through it. The seestar-portfwd project documents how the tunnel and the app's libraries are obtained from the APK: see the [upstream README](https://github.com/Phaeilo/seestar-portfwd#readme) (the extraction itself is `extract_pem` from the seestarpy project). Once you have it:

```
keys/seestar.pem
```

Put it there if you plan to use the ZWO Telescope Network. The folder is mounted read-only into the container and `SEESTAR_KEY_PATH=/keys/seestar.pem` is already the default in `.env.example`. One key serves every ZWO profile. A Seestar on your LAN does not use it. From firmware 10.03 (app 3.5.0) the scope also encrypts the control connection after the handshake (`rpc1` frames, AES-128-GCM); its session keys come wrapped to the same app key, so the same `seestar.pem` covers it and nothing else needs to be set. The connection status in the Seestar's link health shows `encrypted: true` once it is in use. The `keys/` folder, `*.pem` and `*.apk` are git-ignored.

The tunnel runs as a second container (`COMPOSE_PROFILES=seestar`). It stays idle until a ZWO profile is activated and you press Connect; Disconnect releases the scope's single remote session so the phone app can have it back. For several remote Seestars, one manager runs one tunnel per profile with its own account, serial and ports. To use the tunnelled scope from other software on the host (ASCOM Alpaca, RTSP, SSH), add `docker-compose.seestar-ports.yml`. The vendored copy's own `seestar-portfwd/README.md` has the details and the full list of tunnel variables.

### Pairing with AstroPhoto Studio

[AstroPhoto Studio](https://github.com/methenol/AstroPhoto-Studio) is my companion project: a separate server that calibrates, grades, stacks and restores the raw subs. The two are built to work together, but each runs on its own. Astrocontroller's library mirrors the telescope's own `Astronomy` layout, which is what the Studio reads. Set `ASTROPHOTO_URL` to the server (a GPU box, often over Tailscale) and pick a profile with `ASTROPHOTO_PROFILE`. With `ASTROPHOTO_AUTO_PROCESS=true`, every finished transfer is queued through a persistent outbox: the server reads the session from the shared library (the NAS, at `ASTROPHOTO_LIBRARY_PATH`); an item waits, saying where the server looked, until the server sees every sub. Nothing is uploaded to it. `ASTROPHOTO_POOL_SESSIONS=true` stacks each new night with the earlier nights of the same target, camera, scope and filter. Results are copied back into `<session>/processed/`. Items wait in the outbox while the server is unreachable, so a field session needs nothing special.

## Everyday use

**First night.** Put the scope out, make sure the vendor app is closed, open the UI, press Connect, and check Tonight and Weather. Add a few targets to the program with goals and priorities, choose a filler filter, and look at the solved night on the Plan tab. Choose **Agent** or **Autopilot** at the top of that tab and press **Run tonight's plan**, or give the agent a duty with your own objective ("Image M 31 at gain 60, 15 s, Astro filter; move to the Heart Nebula when it sets") and go to bed. In the morning, read the Journal tab, and what the agent wrote or Autopilot decided.

**Talking to the agent.** Enter steers the agent at its next step; Alt+Enter queues a message for when the turn ends; Esc interrupts the turn (the duty keeps running). The agent's reasoning and every tool call stream into the chat, and automatic messages (duty samples, events) are folded and marked as such.

**The agent's workspace** (`data/workspace/`): `.omp/SYSTEM.md` is the system prompt (seeded from `agent/SYSTEM.md`, yours once you edit it), `.omp/skills/*/SKILL.md` are the playbooks (seeded once, then owned by the agent and you through the Skills tab), and `NOTES.md` is its operating notes. Shipped skills: `session-startup`, `deep-sky-imaging`, `acquisition-profiles`, `acquisition-calibration`, `collection-quality`, `session-qc`, `dark-library`, `acquisition-experiments`, `target-planning`, `cloud-gap-imaging`, `polar-alignment`, `daytime-wildlife`, `solar-system`, `image-assessment`, `data-management`, `skill-writing`. The DWARFLAB help centre pages and a spec sheet are mounted read-only as reference the agent can grep.

**Weather and Rain Guard.** The Tonight tab says whether the sky is good; the Weather tab says whether it is safe to leave the scope out, with an hour-by-hour report (precipitation, storms, gusts, cold, frost, fog, condensation) and radar and infrared satellite loops. Arm the Rain Guard before bed from the device that should sound the alarm. It watches the 15-minute forecast at the site and a ring around it every 3 minutes, alarms on rain, storms or gusts, and sounds a different alarm if it has stopped being able to check.

**Freeing the card.** The Album and Library tabs delete sessions from the telescope through the device's own album delete, and refuse anything not already complete in the library unless you force it. To have it done for you, turn on **Delete from the telescope once transferred** in a profile's settings (**Profiles → Edit**, `DELETE_AFTER_TRANSFER`, off by default). Each transfer then ends by deleting what it copied, on Agent and Autopilot nights and from the Library tab. The telescope's files are listed again and compared with the library first. A session that is incomplete or still being captured stays on the telescope, and the job says why. Dark frames, bursts and panoramas are never deleted this way.

## MCP tools

| Area | Tools |
|---|---|
| Status / system | `telescope_status`, `telescope_device_info`, `telescope_reconnect`, `sync_time_and_location`, `power`, `raw_command` |
| Camera | `set_shooting_mode`, `get_camera_settings`, `set_camera_setting`, `take_photo`, `video_recording`, `timelapse`, `view_camera` |
| Motion and focus | `motors_home`, `motor_position`, `move_motors`, `nudge`, `stop_motion`, `autofocus`, `star_sharpness`, `star_focus`, `focus_step`, `focus_position` |
| Planning | `sky_conditions`, `weather_forecast`, `sky_check`, `tele_visibility`, `plan_targets`, `rest_target`, `find_target`, `search_catalog`, `map_obstructions`, `mark_blocked`, `acquisition_plan`, `acquisition_measure`, `sub_length` |
| The night | `night_plan`, `plan_program`, `journal`, `duty` |
| Astro | `calibrate`, `goto_target`, `stop_goto`, `astro_recover`, `live_stacking`, `stacking_status`, `polar_alignment`, `track_sun_moon` |
| Daytime | `track_object`, `sentry_mode` |
| Images and data | `list_album`, `view_image`, `analyze_image`, `analyze_subs`, `dark_frames`, `delete_album_items`, `list_device_sessions`, `transfer_session`, `transfer_files`, `jobs`, `list_library` |
| Research | `object_info`, `reference_image`, `show_in_stellarium` |
| Processing | `processing_status`, `process_session`, `processing_job` |
| Seestar | `seestar_status`, `seestar_connect`, `seestar_disconnect`, `zwo_devices`, `tunnel_status`, `tunnel_restart`, `plate_solve`, `polar_align`, `start_stacking`, `stop_stacking`, `move_focuser`, `set_exposure`, `set_gain`, `set_dither`, `get_settings`, `set_settings`, `get_image`, `raw_rpc`, and the shared tools under the same names |

`node dist/tools/smoke.js` lists the tools from a shell and `node dist/tools/smoke.js <tool> '<json>'` calls one.

## SHO from broadband

A dual-band filter (LP, Duo-Band) gives Hα and OIII but blocks SII. [AstroPhoto Studio](https://github.com/methenol/AstroPhoto-Studio) can measure SII from broadband subs (IRCUT, Astro) of the same field. The signal is much fainter there, so it takes two to four times the integration. Astrocontroller collects both and has the SHO made:

1. Set `SHO_FROM_BROADBAND=true` in `.env` and restart. It applies to every profile whose scope has both kinds of filter.
2. Set the **SHO ratio** in each profile's settings (**Profiles → Edit**, `PLAN_SHO_RATIO`): broadband per minute of dual-band, 3 by default.
3. Give a program target the filter `SHO` (**Edit** on the Plan tab, or ask the agent). Its goal is the total of both filters: 8 h at 3:1 is 2 h of dual-band and 6 h of broadband.

The plan treats it as one target and shares each night's hours between the two filters, with as few filter changes as it can, so that everything collected so far comes to the ratio. Broadband is kept out of moonlight: it gets the hours when the Moon is down or takes little, and the dual-band filter gets the others. A night the Moon is up throughout collects dual-band only, and later dark nights catch up with broadband. The Plan tab shows what each filter has and the ratio so far. With an SNR goal, the SNR is the dual-band half's and the broadband hours follow from the ratio.

After a transfer, once the library holds the two in the ratio (within a fifth), the target is sent to Studio with the SHO palette and the broadband sessions as its SII source. Studio stacks those first unless their stack is up to date. Every night of the target is used, whatever `ASTROPHOTO_POOL_SESSIONS` says, and a new SHO is made after each later night that keeps the ratio. Until the ratio is met nothing is sent; **Process all … tele nights** on the target in the Library tab makes the SHO from what there is. An SHO target is not shot as a mosaic.

## Mosaics and target cropping

Both are off by default and switched on globally (Plan tab, **Settings → Mosaics & cropping**) or per target (a program target's **Edit**: on, off, or *as the settings*). A target's own choice wins.

**Mosaics.** A program target too big for the frame (catalog size plus a margin, against the connected scope's field) becomes a fixed grid of panels, kept in `DATA_DIR/plan/mosaics.json`. It stays one target to the scheduler: its goal is per panel, so 2 h on four panels is 8 h. Each panel is shot under its own name (`NGC 7000 P2`), so the journal and the library count its accepted integration across nights and restarts. AstroPhoto Studio's report feeds back the frames its grading refused and any panel that left a hole in the coverage. The agent's tools are `plan_mosaic`, `get_mosaic_progress`, `get_next_mosaic_panel`, `start_native_mosaic` and `process_mosaic`.

Panels are planned as squares of the frame's short side unless the scope is in EQ mode and `mosaicCameraAngleDeg` is set (a rectangle only holds its place when its orientation is known); in alt-az the overlap is widened too. Panel-by-panel GoTo is the default on both scopes. `mosaicAllowNative` lets the firmware's own mosaic run when the target fits inside it (Dwarf 3: 1.8 × 1.8 frames, EQ only; Seestar: `mosaic` of `iscope_start_view`); their scale units are not confirmed on hardware, see `devices/README.md`.

**Cropping.** When a target spans at most `roiCropMaxFillPct` of the frame, the processing request asks AstroPhoto Studio to crop to it. `roiCropMarginPct` is the room on each side, as a share of the target's catalog size: 100 (the default) puts the target in the middle third of the crop's short side, 50 in the middle half, 200 in the middle fifth. The request carries the crop's size on the sky (`roi_crop_arcmin`), so the framing does not change with how much of the stack's edges Studio trimmed, and `roi_crop_percent` as the fallback. When the room asked for does not fit in the frame, the image is not cropped.

## Validation status

**Autopilot**: its decisions are tested over simulated nights (cloud, wind, trees, focus drift, a hung scope, roof closures, restarts, hand-overs) and its commands against simulated telescopes. Its reading of the wide camera was replayed over 444 night frames from three telescopes: it called no clear star field blocked and no frame cloud, and where it was unsure it said so, which was often on the Seestars' dark wide frames.

**Dwarf 3** (firmware 1.5.3): connection, notifications and time/location sync; motors, joystick mapping and stop; both live streams and full-resolution grabs; every camera parameter read back from the device; photo, burst, video, autofocus, single-step and infinity focus; object tracking; album, FITS viewing and analysis, session listing and transfer with calibration frames; live stacking with the preview stream; weather, planning and lookup; the agent end to end with tool calls and vision. Plate-solve GoTo, real stacking captures, astro autofocus, EQ polar alignment, sentry mode, Sun/Moon tracking, timelapse and the star-focus pair are implemented from the protocol and tested against synthetic star fields and a simulated focuser; they had not all been exercised under a real sky when this was written.

**Seestar S50 Pro** (firmware 9.75) over ZWO Telescope Network: connection and handshake, live views on both cameras, camera selection, photos, stacking, autofocus and GoTo, stop during any operation, Home and Park, album, recording, timelapse, modes, nudging, focusing, slews, transfers and processing. The obstruction survey's refusals are verified; its sweep needs a dark sky and an open roof.

## Credits

This project stands on other people's work. Please keep these notices if you copy parts of it.

- **[seestar-portfwd](https://github.com/Phaeilo/seestar-portfwd)** by **Phaeilo** (GPLv3). A modified copy is vendored in `seestar-portfwd/` (`main` at `e61512b` plus the `tutk-t-sdk` branch at `f895492`) with local changes: a supervisor that owns the one tunnel session and takes Connect/Disconnect over HTTP, a multi-tunnel manager, the `TUTK_SUFFIX` build option, one session instead of two, and an exit code when the session is lost. Its LICENSE and README travel with it. The ThroughTek libraries in `tunnel_libs/` come from the Seestar app.
- **seestarpy**'s `extract_pem` is how the Seestar handshake key is obtained from the app. Not included here.
- **[Oh My Pi](https://github.com/can1357/oh-my-pi)** by **can1357**, the agent runtime, a fork of the Pi coding agent.
- **[@alikh/dwarflab-sdk](https://github.com/alikh31/dwarflab-sdk)** (MIT) for the Dwarf protobuf definitions, packet codec and command registry, extended in `src/drivers/dwarf/protocol.ts`. The firmware error table comes from **[dwarf_python_api](https://github.com/stevejcl/dwarf_python_api)** by **stevejcl** (MIT).
- **[DSD Sub Length Calculator](https://github.com/deepskydetail/DSD_SubCalc)** by **Deep Sky Detail**: the `sub_length` tool is a deterministic port of its method.
- **[Stellarium Web Engine](https://github.com/Stellarium/stellarium-web-engine)** (AGPL-3.0, Stellarium Labs / Noctua Software), vendored unmodified in `public/vendor/stellarium/` with its licence and source commit; `scripts/stellarium/build-engine.sh` rebuilds it.
- **[OpenNGC](https://github.com/mattiaverga/OpenNGC)** by **Mattia Verga** (CC-BY-SA 4.0) the **VizieR** catalogues (Sharpless, LBN, Cederblad, RCW, van den Bergh, van den Bergh & Herbst, Magakian's reflection nebulae, Barnard, LDN, Hartley and Feitzinger & Stüwe southern dark clouds, Strasbourg-ESO and MASH planetary nebulae, Green SNRs, Dias open clusters, Harris globulars, RC3, PGC, HyperLEDA, McConnachie's Local Group, the Updated Nearby Galaxy Catalog, Arp, Hickson, Abell, the Bright Star Catalogue), **SIMBAD** (CDS: Gum and Henize nebulae, recent planetary nebulae, common names) and the IAU star names make up the object catalog. `catalog/sources.json` carries every citation.
- **[Open-Meteo](https://open-meteo.com)** and **[7Timer!](https://www.7timer.info)** for the forecast; **RainViewer** radar, **NASA GIBS** satellite imagery and **Esri**'s dark basemap in the Weather tab; **SIMBAD**, **Wikipedia** and **NASA** imagery for the agent's research tools; **Starfront Observatories**' roof API for autonomous nights.
- The DWARFLAB **Help Center** pages in `agent/reference/dwarflab-help/` are copies of DWARFLAB's own documentation, kept for the agent to consult, with their source URLs.

Astrocontroller is not affiliated with, endorsed by, or supported by DWARFLAB, ZWO, Starfront Observatories or any of the projects above. Product and company names belong to their owners. You are driving a telescope with software written largely by an AI and tested on one person's hardware: use it at your own risk, keep an eye on it the first few nights, and arm the Rain Guard.

## Contributing

Issues, questions, and pull requests are welcome, especially from people with hardware I do not have (Draco, ASIAIR, a NINA rig, Seestar models I have not touched). The code is TypeScript with `node --test` tests against fake telescopes (`src/test/fake-dwarf.ts`, `src/test/fake-seestar.ts`), so a lot can be developed and verified without a scope in front of you. `npm test` runs the suite. If you make the agent better at something, the place to put what you learned is often a skill rather than code.

## License

MIT for Astrocontroller's own code (see `package.json`). Vendored components keep their own licences, listed above.
