# Coolant Pools, Worn Floors, Hunter Rim Light - Design

Chosen by the user on 2026-12-25 from a list made from a video of graphics terms (water caustics, roughness map and procedural noise, Fresnel rim light). The lighting on that list was already done.

## Intent

The pits end in a flat red grid, the floors shine evenly everywhere, and the Hunter's dark body reads as a black shape. Each is the weakest use of its technique in the game.

## Goals

- **Coolant pools (rooms 5 and 8):** dark liquid lit red from below, 3 m down, at the height where a fall already kills. Slow ripples, a brighter sheen at low angles, wobbling reflections of the ceiling lamps, and moving caustic light on the pit walls and the parts of platforms below floor level.
- **Worn floors (every room):** uneven polish, smudges and fine scuffs, so reflections break up as you walk.
- **Hunter rim light (room 6):** a thin pale edge, stronger from above where the lamps are, that turns red as it heats up.

## Non-goals

Jumps, platforms, collision, puzzle logic, room layouts, the baked light file, menus.

## Constraints

- Red still means danger: the pits keep their red edge line, and the coolant is red.
- The rooms stay tidy and bright (`docs/concepts/room-main.webp`): wear is seen in reflections first, and the average brightness and shine of the floor do not change.
- Everything fades with the lab's power in the ending.
- Works on every tier. Low gets fewer waves and one wear sample. Target cost: under 1 ms at 1080p on High.
- No new downloads: all of it is generated in code. The simulation never imports Three.js.

## Approaches

1. **Everything in the existing shaders (chosen).** Caustic light goes through `labGlow`, which every lit surface already calls and which returns nothing below the floor today. No extra passes or lights.
2. **A projected caustic texture and extra lights in the pits.** More lights would recompile and slow every surface.
3. **Real refraction of the pit through the liquid.** Needs a second pass; the liquid is dark, so little of it would show.

## Left to the builder

Exact colours and strengths, tuned in the game.
