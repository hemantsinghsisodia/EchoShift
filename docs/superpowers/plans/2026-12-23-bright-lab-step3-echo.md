# Bright Lab, Step 3: Echo - Implementation Plan

> **For agentic workers:** implement task by task, in order. Steps use checkbox (`- [ ]`) syntax for tracking. One subagent implements; the main session reviews twice: after Task 1 (the look of the model) and at the end.

**Goal:** Every Echo looks like `docs/concepts/echo-in-game.webp`: a translucent deep-blue figure in the armoured suit of `docs/concepts/echo-turnaround.webp`, with cyan circuit lines, a glowing chest device and two fading afterimages, readable against pale walls.

**Architecture:** A Blender script models one new suit mesh on the existing skeleton and splices it into `echo.glb`, leaving the skeleton and clips byte for byte as they are. Each vertex carries its part kind and baked shading, so the whole figure is one mesh and one material. The figure is drawn in two passes (depth, then colour), so no inner surface shows through. Afterimages are the same mesh posed with bone matrices remembered from a moment ago.

**Tech Stack:** Three.js 0.186, Vitest; Blender 5.2 in background mode (developer tool only).

**Spec:** `docs/superpowers/specs/2026-12-23-bright-lab-overhaul-design.md` (sections "Step 3: Echo", "Colour language", "Anti-goals")

## Global Constraints

- Branch `feat/bright-lab-overhaul`. One commit or more per task. Never push.
- No new npm dependencies.
- Files that may change: `src/echo/EchoView.js`, `EchoMaterial.js`, `EchoFx.js`, new view files beside them, `src/render/EchoModel.js`, `src/render/SceneView.js`, `src/render/Particles.js` (Task 4 only), `tools/`, `public/`, `tests/`, `README.md`. No change to Echo simulation (`Echo.js`, `EchoTrack.js`, `EchoManager.js`, `EchoAbilities.js`, `Corruption.js`, ...), puzzles, collision or timing.
- `npm test` passes after every task. A test that pins an old look may be updated in the same commit, with the reason in the commit body. Never delete or loosen a test to get a pass.
- Nothing a player must read uses additive blending: it disappears on pale walls. That covers the body, outline, afterimages, badge, floor ring and lens.
- Reserved colours: green `0x27ff8a`, red `0xff2a3a`, amber `0xffb020` keep their meanings. No Echo hue may come near them.
- `public/models/echo.glb` under 700 KB; `public/models` + `public/textures` under 3 MB.
- At most 8,600 triangles for the suit (8,000 until the helmet and collar fixes after the Task 1 review).
- Speed against `main`, 1280 x 720, pixel ratio 1, medians of at least five alternating runs: room 6 with 2 Echoes walking and room 7 with 4. Low and Medium at most +5% GPU time, High at most +10%.
- All four tiers work. With `echo.glb` missing, the procedural body still shows in the new look.

## Review Focus

1. **An Echo against a white wall, a dark laser frame, and in the ending's blackout:** its outline, facing and state read in all three (Task 4).
2. **Four Echoes at once (rooms 7 and 8):** a player can tell which is which (Task 2 test, Task 4 check).
3. **Extreme poses:** run, jump and the crouched landing never open gaps at joints or push plates through each other (Task 1 previews).
4. **Swap, rewind and room restart with afterimages on:** no afterimage is left behind or stretched across the room (Task 3 test).
5. **Model arriving late, or never** (Task 2 test).

## What is there today

- `echo.glb`: skin of 32 joints, clips `Man_Idle`, `Man_Walk`, `Man_Run`, `Man_Jump`, two meshes (`BaseHuman` 1,851 triangles and `EchoSuit` 2,880). Quaternius's CC0 character with an added suit.
- **The old suit's ring and pack sit in front of the chest.** The front of the character is the way its toes point: +Z in the file (-Y in Blender). Check the new suit against the toes, not against the old suit.
- `EchoModel.js` scales the figure by its bounding box to 1.75 m. The new mesh would change that box and so the stride, so the scale becomes a constant: 1.75 / 4.8966 = 0.35739 metres per file unit.
- Rest pose is a T-pose, in metres after that scale (x left, y up, z front):

| Joint | Position | Joint | Position |
| --- | --- | --- | --- |
| Hips | 0, 0.70, 0.04 | UpperArm.L / .R | 0.167 / -0.162, 1.366, -0.01 |
| Abdomen | 0, 0.84, 0.01 | LowerArm.L / .R | 0.431 / -0.404, 1.345, -0.03 |
| Torso | 0, 1.11, 0.01 | Palm.L / .R | 0.724 / -0.701, 1.360, -0.03 |
| Neck | 0, 1.45, -0.05 | UpperLeg.L / .R | 0.108 / -0.114, 0.770, 0.01 |
| Head | 0, 1.52, -0.05 | LowerLeg.L / .R | 0.108 / -0.114, 0.477, 0.055 |
| Shoulder.L / .R | 0.088 / -0.083, 1.286, -0.01 | Foot.L / .R | 0.109 / -0.112, 0.019, -0.014 |

The two sides are not mirror images: build each limb from its own joints. `Foot` and `PoleTarget` hang from the root bone, not from the shins, so the ankle must blend between `LowerLeg` and `Foot`.

---

### Task 1: Model the suit

**Files:** create `tools/build_echo.py`; replace `public/models/echo.glb`; create `tests/echoModel.test.js`.

**Produces:** `echo.glb` with one mesh node `EchoSuit` (one primitive, one material `EchoSuit`), skinned to the existing skin. Attributes: `POSITION`, `NORMAL`, `JOINTS_0`, `WEIGHTS_0`, and `COLOR_0` as normalised bytes: R = kind number / 255, G = baked shading (255 = open), B = position along a circuit line (0 at the chest device to 255 at the far end; 0 elsewhere), A = 255.

| Kind | Part |
| --- | --- |
| 0 | Undersuit, gloves, boots, neck |
| 1 | Armour plates, helmet shell |
| 2 | Circuit lines |
| 3 | Visor |
| 4 | Chest device's glowing lens |
| 5 | Trim: device ring, ear discs, plate bolts |

**Shape, from the turnaround** (scaled to 1.75 m, sole to crown):

- Slim athletic adult. Shoulders with pads 0.46 wide, chest 0.23 deep, waist about 0.26 wide, hips 0.33, thigh 0.17, calf 0.12, forearm 0.09.
- Helmet about 0.17 wide, 0.23 deep and 0.25 high: an egg shape with a large smooth dark visor covering the whole face, a shell round the back and under the chin, and a disc at each ear.
- Plates: collar and chest halves with the round device (0.09 across) between them at the breastbone, abdomen plates, belt with hip and groin plates, shoulder pads, upper-arm plate, forearm guard, long outer thigh plate, knee cap, shin guard, boots with a visible sole. Back: a spine of seven hexagonal plates, a tail-bone plate, collar.
- Circuit lines, 6 to 8 mm wide and slightly raised, with the angular kinks of the drawing: device to collar bones and down the breastbone, waist sides, shoulder pads, forearms, hip to thigh, outer thighs, shins, two on the back.
- Plates stand 8 to 15 mm off the undersuit with one-segment chamfers. Bolts only where the drawing has them, and only if the budget allows. Hands: a simple glove with fingers together and a separate thumb is enough.

- [ ] **Step 1: Failing tests** (`tests/echoModel.test.js`, `GLTFLoader.parse` on the real file, helpers as in `tests/kitViews.test.js`):
  - One skinned mesh, at most 8,600 triangles, every kind 0 to 5 present, kinds are whole numbers.
  - The skeleton has the same 32 joint names, and each of the four clips the same track names, times and values as the old file. Store a small fixture of hashes made from the old file.
  - Every vertex has weights summing to 1 (within 0.01); none is weighted to `Bone`, `ChronoRing` or a `PoleTarget`.
  - Standing in the first idle frame: lowest vertex within 0.02 m of the floor, height 1.72 to 1.80 m, visor (kind 3) and device (kind 4) on the side the toes point.
  - In 8 evenly spaced frames of every clip, no edge that is under 0.10 m at rest grows past 2.5 times its length or 0.08 m, whichever is larger.
- [ ] **Step 2: Model.** Suggested method: each body segment is a loft of rounded cross-sections along its bone with a table of sizes, so any point has an address (angle, distance along). Plates, lines and bolts are outlines in that address space, projected on the surface and raised. Closed shapes may overlap inside each other: only the outer surface is ever visible in the game. Weights come from the same address: smooth blends across elbow, knee, shoulder, hip, waist, neck and ankle for the undersuit; plates follow one bone, except abdomen and collar plates. Bake shading as `build_lab_kit.py` does; share its helpers by import if that is clean.
- [ ] **Step 3: Splice.** Do not export through Blender's glTF exporter: it would resample the clips. Read `public/models/echo.glb`, keep nodes, skin, inverse bind matrices and animations unchanged, drop the two old meshes and their data, add the new one. Running the script twice gives the same file, so it must not need the old meshes. Exit non-zero when over budget.
- [ ] **Step 4: Preview.** `--preview DIR` renders `echo_turnaround.png` (front, side, back in the drawing's arms-down pose, suit in off-white, charcoal, brass and blue like the drawing, so shapes can be compared side by side) and `echo_poses.png` (idle, two walk frames, two run frames, jump, from the front three-quarter and back). Refine until the turnaround matches at a glance and no pose shows gaps, spikes or plates cutting deep into each other.
- [ ] **Step 5:** `npm test`, **commit** `feat: Echo suit modelled from the turnaround`. The game must still run at this commit: adapt `EchoModel.js` (constant scale, keep `cloneEchoModel()` returning `{ rig, clips }`) and read `aKind` and `aShade` in the simplest way the current material allows.
- [ ] **Step 6: Stop and report** with both previews. The main session reviews the shape before Task 2.

### Task 2: The hologram

**Files:** `src/echo/EchoMaterial.js`, `EchoView.js`, `EchoFx.js`, `src/render/EchoModel.js`; tests `tests/echoView.test.js`.

**Produces:** `createEchoMaterials(look): { body, depth, outline }` sharing one set of uniforms; `echoLook(serial): { hue, base, edge, line }`; `EchoModel` geometry with `aKind` (float), `aShade`, `aLine`.

Screen colours to aim for in a bright room, sampled from the concept (first Echo):

| Part | On screen |
| --- | --- |
| Plates, helmet | `#2f59cb` |
| Undersuit, gloves | `#254bb7`, darker in the creases |
| Visor | `#03165a` with a soft pale reflection near the top |
| Circuit lines | `#35aef1`, hottest near the device |
| Device lens | `#6bf4fc` |
| Edge | a thin bright blue line inside the silhouette, then a darker saturated blue rim |

- [ ] **Step 1: Failing tests.**
  - No material in an Echo view (rig or procedural body, preview or not) uses `AdditiveBlending`.
  - `echoLook` for serials 1 to 4: hues at least 0.04 apart, all between cyan-blue and violet (0.55 to 0.74), repeating from serial 5.
  - A view built before the model loads swaps to the rig in place and keeps its state; with no model it still updates in every state (spawning, replaying, holding, frozen, corrupted, collapsing).
  - The badge stays readable: dark plate, bright text, normal blending.
- [ ] **Step 2: Body.** Normal blending, about 85% opaque facing the viewer and more at the edge. Depth pass first (`colorWrite: false`, same vertex code, same dissolve, marked transparent so the ambient-occlusion pre-pass skips it), then colour, so layers inside the figure never show. Shade by a fixed soft top light and the baked shading: it must look modelled, not flat. Faint scan lines (barely visible, no shimmer at a distance: fade them by screen size as `LineWiden` does for seams), a slow pulse of light along `aLine`, a swirling lens.
- [ ] **Step 3: Outline.** Keep the inflated back-face shell in saturated blue, normal blending, its width roughly constant on screen between 2 and 12 m.
- [ ] **Step 4: States.** All keep working and stay distinct from each other on white:
  - **Spawn, collapse:** noise dissolve with a bright cyan edge.
  - **Frozen:** pale ice body with dark-blue edge and crack lines; scan lines and pulse stop.
  - **Swap flash, corruption** (magenta and red slices with jitter), **holding, near-camera fade, timeline preview** (see-through ghost, clearly weaker than a live Echo).
- [ ] **Step 5: Floor and badge.** One floor quad replaces the ring and the pulse ring: a soft blue glow under the feet with a thin ring in it, normal blending. It also grounds the figure on Low. Motes use normal blending.
- [ ] **Step 6: Clean up.** Remove what the new model makes useless: the circuit texture and its loader, the bolted-on visor, the spinning ring bone, the vertex-colour conversions. Keep the procedural body, wearing the same materials.
- [ ] **Step 7:** `npm test`, **commit** `feat: blue hologram look for the Echo`.

### Task 3: Afterimages

**Files:** create `src/echo/EchoAfterimages.js`; modify `EchoView.js`, `EchoFx.js`; test `tests/echoAfterimages.test.js`.

**Produces:** `class EchoAfterimages { constructor(rig, look, { count }); record(dt, { speed, swapped, frozen }); update(dissolve); clear(); dispose() }`.

- [ ] **Step 1: Failing tests:** an Echo walking at 4.2 m/s shows the images behind it, in order, further ones fainter; they fade out within 0.4 s of stopping; a swap, a freeze, a rewind or `clear()` removes them at once; the preview has none; count is 2, and 1 on Low; two updates with the same time step allocate nothing.
- [ ] **Step 2: Build.** Remember the bone matrices (world space) at a fixed rate into a ring buffer, and give each image a skinned mesh that shares the body's geometry with its own bone texture filled from 0.12 s and 0.24 s ago (one image on Low: 0.14 s). Attach them in world space, so they stay where the Echo was. About 35% and 18% opaque, pale blue as in the concept, circuit lines still faintly visible, thin horizontal streaks at their trailing side. They write no depth, cast no shadow, are left out of the floor mirror, and draw behind the body.
- [ ] **Step 3:** Remove the old ribbon trail and its budget entry; update `tests/echoFx.test.js` to match, with the reason in the commit.
- [ ] **Step 4:** `npm test`, **commit** `feat: Echo afterimages`.

### Task 4: Check, tune and speed

- [ ] **Step 1: Effects around Echoes.** Look at the spawn, collapse, swap, freeze and blink bursts against pale walls. The swap trail and the spawn burst must be visible. If they are not, give `Particles` bursts a blending that shows on both pale and dark backgrounds without changing the dust, and check the red and green bursts still look right.
- [ ] **Step 2: Picture check** at High: an Echo walking past a pale wall, seen as in `echo-in-game.webp`; compare the screen colours in the table above (within about 15 per channel).
- [ ] **Step 3: States and places.** Screenshots: walking, running, jumping, holding a plate, spawning, collapsing, frozen, corrupted, swap flash, timeline preview; four Echoes together in room 7; an Echo behind and in front of room 6's laser wall, and behind glass in room 4; the ending's blackout; Low, Medium and Ultra. No console errors or shader warnings on any tier, booted or switched live.
- [ ] **Step 4: Speed** as in Global Constraints. If over, drop work by tier through shader defines and fewer draws, not with branches.
- [ ] **Step 5:** `npm test`, `npm run build`, update the README (credits, the `tools/build_echo.py` command, Low tier row if it changed), **commit** `polish: tune the Echo and its effects`.
