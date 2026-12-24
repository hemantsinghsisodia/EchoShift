# Bright Lab, Step 4: Hunter - Implementation Plan

> **For agentic workers:** implement task by task, in order. Steps use checkbox (`- [ ]`) syntax for tracking. One subagent implements; the main session reviews twice: after Task 1 (the look of the model) and at the end.

**Goal:** The Hunter in room 6 looks and moves like `docs/concepts/hunter-calm-and-hunting.webp`, `hunter-side.webp` and `hunter-in-room.webp`: a closed charcoal bud with a red slit on patrol, which snaps open into eight red-edged blades round a white-hot core when it hears someone.

**Architecture:** A Blender script models a core, two blades and a tail link, and writes them as named nodes with each blade's closed and open turn. The game merges them into one skinned mesh with one bone per moving part, so the whole Hunter is one draw call. A plain class without Three.js turns what the simulated Hunter is doing into a pose (openness, heat, twitch, facing); the view only applies it.

**Tech Stack:** Three.js 0.186, Vitest; Blender 5.2 in background mode (developer tool only).

**Spec:** `docs/superpowers/specs/2026-12-23-bright-lab-overhaul-design.md` (sections "Step 4: Hunter", "Colour language", "Anti-goals")

## Global Constraints

- Branch `feat/bright-lab-overhaul`. One commit or more per task. Never push.
- No new npm dependencies.
- Files that may change: `src/render/` (`HunterView.js`, new `HunterModel.js`, `HunterMaterial.js`, `HunterPose.js`, `SceneView.js`), one line in `src/core/Game.js` to start loading the model, `tools/`, `public/`, `tests/`, `README.md`. **No change to `src/hunter/`, `Simulation.js`, `config.js` or room 6.** The Hunter hears, moves and catches exactly as today; `tests/hunter.test.js` and `tests/solutions.test.js` pass untouched.
- `npm test` passes after every task. Never delete or loosen a test to get a pass.
- Nothing a player must read uses additive blending. The Hunter's glow is the danger red `0xff2a3a`, white only at the hottest point. No amber, green or blue on it.
- `public/models/hunter.glb` under 300 KB; `public/models` + `public/textures` under 3 MB (today 1.25 MB).
- At most 7,000 triangles as drawn in the game.
- Speed against `main`, 1280 x 720, pixel ratio 1, medians of at least five alternating runs: room 6 with the Hunter open, in view, 3 m away, and 2 Echoes walking. Low and Medium at most +5% GPU time, High at most +10%.
- All four tiers work. With `hunter.glb` missing or late, today's shape (dark octahedron, eye, four shards) shows and still tells patrol from hunting.

## Review Focus

1. **Which state is it in?** From 10 m, against a pale wall and against the red laser wall: closed or open, seen from the front, side and back (Task 3 check).
2. **Blades through walls and blocks:** room 6 has 1.1 m blocks and wall gaps on the patrol route (Task 2 test).
3. **Restart while it is hunting:** it must reappear closed at its start, not swing or slide there (Task 2 test).
4. **Lost and found again quickly:** an Echo that stops and starts must not make the blades flap every tick (Task 2 test).
5. **Model arriving late, or never** (Task 2 test).

## What is there today

- `HunterView` (one per room with a hunter; only room 6): `update(time, alpha)`, driven by `Hunter`'s `pos`, `prevPos`, `target`, `state` (`patrol` / `hunt`), `lostTicks`. `lostTicks` counts up to 180 while a target is silent; the Hunter keeps walking to it meanwhile.
- Collision: radius 0.45 m, height 1.4 m, speed 2.2 m/s, catches at 0.8 m. It hears a walking player at 3 m, a sprinting one at 8 m.
- Bus events: `hunter:alert { hunter, target }`; `hunter:strike { hunter, target, pos }` when it catches an Echo; `player:death { reason: 'hunter' }` when it catches the player (the simulation then stops stepping the Hunter until the restart); `room:reset`.
- The game's front is -Z.

## How the shape works

The three pictures agree if each blade is a **cabinet door**. Closed, the blades wrap the core, and the front ones' red edges meet on the centre line: that is the slit. Each then swings out about 180 degrees on an arm at the core's rim, so its inner face turns to the viewer and its red edge ends up on the outside. That is why the red edges in the open picture all face left or right, away from the centre line.

Sizes in metres, floor at 0, for the Hunter hovering:

| Part | Size |
| --- | --- |
| Whole Hunter, closed | from 0.25 to 1.75 |
| Closed bud | from 0.60 to 1.75, about 0.44 wide and 0.37 deep; widest at 1.17 |
| Core | centre at 1.17, drum about 0.19 radius, faces the front |
| Open blade | about 0.68 from hinge to tip, at 22.5, 67.5, 112.5 ... degrees round the core |
| Open sweep | tips leaned back 40 degrees, so no point is more than 0.78 from the vertical axis |
| Tail | from under the core to 0.25; its upper part is hidden in the closed bud |

---

### Task 1: Model the Hunter

**Files:** create `tools/build_hunter.py`, `public/models/hunter.glb`, `tests/hunterModel.test.js`.

**Produces:** `hunter.glb` with these nodes, all in the game's axes, origin on the floor under the Hunter:

| Node | What |
| --- | --- |
| `core` | drum, segmented rings and ribs, lens in the middle, the spine and red strips seen from the side |
| `blade_0` ... `blade_7` | origin at its hinge; node rotation = closed; `extras.open` = `[x, y, z, w]`, its open rotation; numbered clockwise from the top right, seen from the front. Mirrored blades are written as real geometry, not negative scale |
| `tail_0` ... `tail_N` | links from top to tip, each parented to the one above, origin at its joint |

Vertex colour, as in the lab kit plus two glow channels: R = baked shading (1 = open), G = red light falling on it from its own glowing edge or the core (0 to 1), B = part: 0 charcoal plate, 0.25 worn plate edge, 0.5 steel arm or bolt, 0.75 glowing edge, slit or strip, 1 core lens. One material.

**Shape, from the pictures:**

- **Blades:** long, pointed at the tip, one straight-then-angled back edge and one smooth leading edge with the red line along its outer half to two thirds. Thin wedge section with a real chamfer, slightly dished along its length so the closed set makes a rounded bud. Outer face: two or three overlapping angular plates with grooves between them, one or two bolts, a louvred vent slot. Inner face: one plate line and the same vent. Two shapes are enough (front pair, rear pair), mirrored left/right and up/down.
- **Closed:** as in `hunter-side.webp`: one red arc from top to bottom at the front, layered blades behind it, the two linkage arms and red strips showing on the flank towards the back. Dark gaps between plates, never a view of the core from the front.
- **Core:** concentric segmented rings with radial ribs round a round lens, like a camera iris in a turbine. Eight short steel arms, one to each blade; an arm belongs to its blade and turns with it.
- **Tail:** chevron-shaped overlapping vertebrae getting smaller, ending in a spike.

- [ ] **Step 1: Failing tests** (`tests/hunterModel.test.js`, real file through `GLTFLoader.parse`, as in `tests/kitViews.test.js`):
  - All nodes above exist, eight blades, at least six tail links; at most 7,000 triangles; every part value present and only those.
  - Closed: height 1.45 to 1.55, lowest point 0.24 to 0.26, no point further than 0.30 from the vertical axis.
  - Open (every blade at `extras.open`): no point further than 0.78 from the vertical axis; no blade point below 0.30; blade directions seen from the front within 6 degrees of 22.5 + 45n.
  - Halfway turns (0.1 to 0.9 in steps of 0.1, `slerp`): nothing further than 0.80 from the axis or below 0.25.
  - Closed, the glowing edges of the front blades lie within 0.02 of x = 0 and in front of everything else at their height.
- [ ] **Step 2: Model** with the helpers of `build_lab_kit.py` (import them; split nothing out unless the import is unclean). Get the hinge positions and turns by calculation from the closed and open directions; use plain blade outlines to settle them before adding detail. Check that no two blades pass through each other on the way when all open together; a slight touch at the tips is fine.
- [ ] **Step 3: Bake** shading in the closed position for outer faces and the open position for inner faces, whichever a face is seen in. Fall-off of the red light: about 0.10 from the edge, 0.12 from the core.
- [ ] **Step 4: Preview.** `--preview DIR` renders, on the pictures' light grey: `hunter_states.png` (closed and open from the front, framed like `hunter-calm-and-hunting.webp`; also once without the 40 degree lean so the outlines can be compared), `hunter_side.png` (closed, framed like `hunter-side.webp`), `hunter_opening.png` (0, 25, 50, 75, 100% open; front and three-quarter back), and `hunter_vs_concept.png` with the pictures and renders side by side. Refine until closed, open and side match at a glance.
- [ ] **Step 5:** Running the script twice gives the same file; it exits non-zero when over budget. `npm test`, **commit** `feat: Hunter modelled from the concept pictures`.
- [ ] **Step 6: Stop and report** with the previews. The main session reviews the shape before Task 2.

### Task 2: The Hunter in the game

**Files:** create `src/render/HunterModel.js`, `HunterMaterial.js`, `HunterPose.js`; modify `HunterView.js`, `SceneView.js`, `Game.js`; tests `tests/hunterPose.test.js`, `tests/hunterView.test.js`.

**Produces:**
- `loadHunterModel(): Promise<boolean>`, `hunterModelReady()`, `buildHunterRig(): { mesh, blades: [{ bone, closed, open }], tail: Bone[] } | null`, same pattern as `EchoModel.js`.
- `createHunterMaterial(): { material, uniforms: { uHeat, uOpen, uTime } }`.
- `class HunterPose { constructor(hunter); update(dt, { clearance }); strike(); reset(); open; heat; twitch; yaw; hover }`, no Three.js import.
- `reachAt(open): number` and `openForClearance(clearance): number` in `HunterPose.js`.
- `HunterView.update(time, alpha, dt)`, `strike()`, `reset()`, `dispose()`.

Pose by state (times are to 90% of the way):

| State | When | Blades | Heat | Movement |
| --- | --- | --- | --- | --- |
| Patrol | no target | closed, breathing open by 2 to 3% | red slit, slow pulse | faces the way it moves, turning smoothly (about 0.4 s) |
| Hunting | target, `lostTicks` under 12 | snap open in 0.18 s with a small overshoot | white-hot core, bright edges | faces the target (about 0.15 s) |
| Lost | target, `lostTicks` 12 or more | half open in 0.5 s, irregular twitches of 3 to 8% | red, flickering | faces its movement, slight searching sway |
| Catch | `strike()` | slam shut in 0.10 s, stay shut 0.6 s | a flash, then red | a short lunge forward of at most 0.12 m |

- [ ] **Step 1: Failing pose tests:** each row above, with a fake hunter; `lostTicks` flicking between 0 and 5 never moves the blades; a strike wins over a target for 0.6 s; `reset()` gives closed and the spawn position's facing at once; the same input at 30 and 120 steps a second ends within 2% of the same pose; `dt` 0 changes nothing; `reachAt(openForClearance(c)) <= c` for `c` from 0.45 to 1; openness never exceeds what the clearance allows, even in the overshoot.
- [ ] **Step 2: Failing view tests:** with the model, one skinned mesh in the Hunter besides floor marks; without it, today's shape, and a model that loads later replaces it in place, keeping the pose; no additive material; a jump of more than 1 m between frames (restart) snaps instead of sliding; along the whole of room 6's patrol route and with a target pulling it past every block corner, no blade vertex ends inside a static box of the room (sample the route each 0.25 m, blades as open as allowed).
- [ ] **Step 3: Build.** One merged geometry with rigid one-bone skinning. Clearance: distance in plan from the Hunter to the nearest `hunter.room.staticBoxes` box that reaches into the blades' height, worked out in the view each frame without allocating.
- [ ] **Step 4: Material.** Lit metal in the pictures' colours: charcoal plates about `#2b2b2e` on screen with soft highlights, paler worn edges, steel arms. Glow by part and heat: edges danger red with a paler middle line, bright enough to bloom a little; red light on the plates from channel G, scaled by heat; the lens dull red when closed, white-hot with a red rim when hunting. Bound to `labEnv` so it dims with the lab's power, while its own glow does not.
- [ ] **Step 5: Floor marks**, one quad, normal blending, in place of the scan cone:
  - a soft dark contact shadow under it on every tier (weaker where real shadows are on), wider when open;
  - on patrol, two or three faint thin red rings contracting towards it from 3 m, the distance at which it hears a walking player (`HUNTER.playerWalkRange`), fading as they shrink and gone while it hunts. They lie on the floor and are hidden by blocks, plates and walls in front of them.
- [ ] **Step 6: Motion extras:** hover of about 0.03 m; the tail trails its turns and movement by a simple lag per link, limited so it never reaches the floor or the blades.
- [ ] **Step 7: Wire up** `strike` to `hunter:strike` and to `player:death` with reason `hunter`, `reset` to `room:reset` and room changes. A small red spark burst at a strike if it helps, through `Particles.burst`. Casts one shadow where shadows are on.
- [ ] **Step 8:** `npm test`, **commit** `feat: Hunter blades open when it hears you`.

### Task 3: Check, tune and speed

- [ ] **Step 1: Picture check** at High: closed and open in room 6 framed like `hunter-in-room.webp`; compare the colours of plates, edges, lens and contact shadow by measuring, within about 20 per channel, and put picture and game side by side.
- [ ] **Step 2: States and places.** Screenshots from a player's eye height: patrol front, side and back at 4 m and 10 m; opening halfway; hunting an Echo; hunting the player at 2 m; lost; the catch of an Echo and of the player; in front of the red laser wall; beside a block and in the wall gap; the fallback shape in both states; Low, Medium and Ultra. No console errors or shader warnings on any tier, booted or switched live.
- [ ] **Step 3: Play** the scripted solution of room 6 (`__echoDebug.solve(6)`) and watch the whole patrol, alert, catch and restart for flapping, popping or parts passing through each other.
- [ ] **Step 4: Speed** as in Global Constraints, and `renderer.info` steady over several restarts.
- [ ] **Step 5:** `npm test`, `npm run build`, README (credits, `tools/build_hunter.py` command, the Hunter paragraph: closed, open, and what the rings mean), **commit** `polish: tune the Hunter`.
