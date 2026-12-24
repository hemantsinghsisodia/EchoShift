# Bright Lab Step 5: Whole-Game Check - Implementation Plan

**Goal:** Fix what the walk through all eight rooms, the ending, the menus and the phone layout turned up, compare speed with `main` on every tier, and finish the README.

**Spec:** `docs/superpowers/specs/2026-12-23-bright-lab-overhaul-design.md` (step 5).

## Global constraints

- Branch `feat/bright-lab-overhaul`; no push, no merge. No change to rooms, puzzle logic, simulation, `src/hunter/` or `config.js`.
- `tests/solutions.test.js` and `tests/hunter.test.js` pass untouched. Each fix gets a test where the behaviour can be tested without a GPU.
- `public/models` + `public/textures` stay under 3 MB.
- Checked at `203338d`, 1600x900: rooms 1-8 on High, 5 and 8 on Low and Ultra, 7 on Medium, plus title, how to play, pause, settings, end screen and a 740x360 touch layout. Room brightness is close to `room-main.webp`; do not retune the lighting.

## Task 1: Fixes

1. **Title card over the hint panel.** On room entry `#toast` covers the top of `#guide` (its heading, and the first line of the hint in rooms 2, 5 and 8, where the card wraps). They must never overlap, at any window size, on desktop or touch, for the longest room name and objective. Suggested: anchor the card by its bottom edge just above the panel so that it grows upward. It must also stay clear of the two corner panels and, on touch, of the PAUSE / HINT / RESTART buttons, and stay on screen. Check at 1600x900, 1280x720, 1024x768, 740x360 and 667x375 (touch), for all eight rooms, by comparing bounding boxes; say in the report how it was checked.
2. **Flickering band beside closed doors.** Standing close to room 5's upper door `d1` (player at x 16.2, y 3, z -77, facing it; `solve(5)` for about 1,720 ticks gets there) a strip between leaf and frame shows wall on the left side and z-fighting on the right. Find the coincident surfaces and fix them for every door size and both axes, without changing collision.
3. **Bright patches on door parts in the blackout.** In the ending's red emergency phase, passing through room 8's exit door, the parts nearest the camera show large blurry tan reflections as if the lab were still lit (about 90 ticks after the dark phase starts to lift). Find why and make them follow the power level like every other surface.
4. **Menu buttons.** On the title screen the buttons are pale text on a pale, see-through fill over a white door. Give them a dark backing like the HUD panels, on the title screen only if the shared style already works elsewhere. Contrast of the label at least 4.5:1 over a white scene.
5. **Lasers behind the timeline preview.** They vanish where the faint preview figure is in front of them. A hazard must stay visible: fix it if it can be done without the preview cutting away live Echoes again (its test stays). If it needs more than a small change, stop and report the cause.

Commit: `fix: clear the last visual faults of the bright lab`.

## Task 2: Speed

Compare with `main` (separate worktree in the scratchpad, removed afterwards) at 1280x720, pixel ratio 1, alternating runs, GPU ms, with nothing else running: rooms 1, 5, 6 and 8 on Low, Medium, High and Ultra, at the start position; room 6 also with the Hunter open 3 m ahead and two Echoes. At least 5 runs each, at least 15 for Low in room 6. Report medians and spread. The spec's rule is that no tier is slower than `main`; the working limits are +5% on Low and Medium, +10% on High and Ultra. If a limit is missed by more than the spread, find the largest cost and propose a fix with its visual price; make it only if nothing visible changes.

## Task 3: README

Describe the bright look, the colour meanings (blue, green, red, amber), the asset folders and build scripts, and the current test count if one is given; remove anything that still describes the dark look. Add the speed table only if the README already has one. Commit: `docs: describe the finished bright lab`.
