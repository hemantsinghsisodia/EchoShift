# Bright Lab, Step 2: Doors, Plates, Lasers and Props - Implementation Plan

> **For agentic workers:** implement task by task, in order. Steps use checkbox (`- [ ]`) syntax for tracking. One subagent implements; the main session reviews twice: after Task 2 (the look of the models) and at the end.

**Goal:** Replace the plain-box puzzle objects and props with models that match `docs/concepts/props-sheet.webp`, and bring the walls closer to `docs/concepts/room-main.webp`.

**Architecture:** A Blender script builds one file, `public/models/lab_kit.glb`, holding the wall props (same node names as today) and the parts of every puzzle object. In the game, all solid kit parts share one material that reads its colour, roughness and metalness from a per-vertex kind, so each object draws in very few calls. Parts that show a state are separate meshes using the existing glow materials. Views are built from primitives at once, and rebuilt with kit parts when the file arrives, so the game still runs without it.

**Tech Stack:** Three.js 0.186, Vitest; Blender 5.2 in background mode (developer tool only).

**Spec:** `docs/superpowers/specs/2026-12-23-bright-lab-overhaul-design.md` (sections "Step 2" and "Colour language")

## Global Constraints

- Branch `feat/bright-lab-overhaul`. One commit or more per task. Never push.
- No new npm dependencies.
- No change in `src/puzzle`, `src/physics`, `src/player`, `src/hunter`, `src/objects`, `src/rooms` or `src/core`, except wiring in `src/core/Game.js` if unavoidable. Collision boxes, triggers and timings stay as they are.
- `npm test` passes after every task. A test that pins an old look may be updated in the same commit, with the reason in the commit body. Never delete or loosen a test to get a pass.
- State colours: inactive blue `0x2a6cff`, activated green `0x27ff8a`, danger red `0xff2a3a`, objective amber `0xffb020`. The kit's own orange (lever) and brass must not be mistaken for the amber objective: they never glow.
- Nothing a player must read uses additive blending. Glowing parts sit in or against charcoal.
- `public/models` + `public/textures` stay under 3 MB; `lab_kit.glb` under 1.2 MB.
- Speed, room 6, 1280 x 720, median of at least five alternating runs against `main`: High at most +10% GPU time, **Low and Medium at most +5%** (Low is about +20% after step 1, from one run each).
- All four tiers work, and the game works with `lab_kit.glb` missing.
- Existing comments explain past rendering bugs (dashing thin lines, torn reflections, bloom haze). Do not bring those back.

## Review Focus

1. **State at a glance:** from across the largest room, and from behind or the side, a player can still tell a door, plate, console or node's state (Task 3 checks).
2. **Shape versus collision:** a model that looks solid where the player can walk, or blocks nothing where it looks open (Task 3 tests).
3. **Round plate, square trigger:** standing fully on the lit disc must always press it (Task 3 test).
4. **Doors of other sizes:** room 7 has a 2.2 m door, and some doors run along z (Task 3 test).
5. **Kit arriving late, or never:** mid-play swap keeps every state; a missing file or node falls back to primitives (Task 3 test).

## File Structure

| File | Responsibility |
| --- | --- |
| Create `tools/build_lab_kit.py` | Models the kit in Blender, bakes vertex shading, exports the file, renders a preview sheet |
| Replace `public/models/lab_kit.glb` | The kit |
| Create `src/render/PropKit.js` | Finds kit parts, turns them into geometry, the shared kit material |
| Create `src/render/RoomTrim.js` | Brass rail studs, wall roundels, bench corner brackets (instanced) |
| Split `src/render/ObjectViews.js` | Laser and node/furnace views move to their own files; it is over 670 lines |
| Modify `src/render/LabDecor.js`, `SceneView.js`, `Materials.js`, `RoomBuilder.js`, `LabMap.js`, `README.md` | Loading, placement, wall panels, speed |
| Create `tests/propKit.test.js` | Tests for this step |

---

### Task 1: Model the kit in Blender

**Interfaces - Produces:** `lab_kit.glb` with the nodes below. Material names decide the kind: `Kit_Metal` (charcoal), `Kit_Paint` (off-white), `Kit_Brass`, `Kit_Steel` (brushed), `Kit_Orange`, `Kit_Emissive` (room accent), `Kit_State` (glow in the state colour; exported as its own node named `<part>_state`). Metres, +Y up in the file, +Z is the front, origin on the floor at the centre unless noted. Vertex colour red channel is baked shading (1 = open).

Puzzle parts:

| Node | Shape, from the sheet | Size limits (m) |
| --- | --- | --- |
| `door_post` | Charcoal, chamfered, brass bolts top and bottom, recessed vertical slot front and back | 0.3 x 3.5 x 0.65; must not enter the doorway |
| `door_header` | Charcoal, chamfered ends, recessed light bar front and back | 2.4 wide between posts, 0.3 x 0.65 |
| `door_leaf` | Off-white, raised outline panel, charcoal edge strip where the leaves meet, small charcoal grip | 1.2 x 3.2 x 0.35, origin at floor centre |
| `door_post_state`, `door_header_state` | The slot and bar, filling the recesses on both faces | |
| `plate_base` | Round charcoal ring, brass bolts and a brass inner lip | outer radius 1.0, at most 0.1 high |
| `plate_disc_state`, `plate_line_state` | Glowing disc; thin brighter ring near its rim | disc radius 0.7 |
| `console_body` | Charcoal foot with brass bolts, tapered off-white pedestal with side vents, tilted off-white head with charcoal face | foot 0.6 square, head 0.75 x 0.55, top about 1.25 |
| `console_screen_state` | The screen | |
| `console_back_state` | Slim light bar on the back of the head, so the state shows from behind | |
| `console_lever` | Orange lever; origin at its hinge | |
| `console_button_state`, `console_segment` | Round push button; one of the ten countdown segments | button radius 0.13 |
| `laser_post_low` | Charcoal post, vents, brass bolts, the lens head on top with its brass ring facing +X | 0.18 deep body, foot 0.32, 0.43 high, lens centre at the low beam (0.30) |
| `laser_post_tall`, `laser_header` | The same style for sheets: a slim frame post with a recessed inner face, and a top beam 1 m long that can be stretched | post 0.2 x 0.2, 3.35 high |
| `laser_lens_state` | Domed lens | |
| `node_base` | Charcoal base, off-white drum with panel lines, brass collar | inside radius 0.45, up to 0.9 high |
| `node_ring` | Brass split ring with inner tick marks and two side hinges; origin at the orb centre | outer radius 0.5 |
| `node_orb` | Glass ball | radius 0.3 |
| `furnace_base`, `furnace_grate` | Charcoal square ring with brass corner bolts; dark grate | for a 2.4 m field, at most 0.1 high |
| `platform_deck` | Off-white top with panel lines, charcoal rim, brass corner bolts; origin at the top centre | 3 x 0.4 x 3 |
| `trim_roundel`, `trim_stud`, `trim_bracket` | Brass wall roundel (0.45 across), rail stud (0.08), bench corner bracket (0.12) | at most 0.05 deep |

Props keep their names and the footprints in `KIT_CATALOG` (nothing deeper or wider, because props have no collision): `decor_pipe`, `decor_elbow`, `decor_cable`, `decor_rack`, `decor_console` (now the wall switch cabinet of the sheet, with a screen instead of a lever so nobody tries to use it), `decor_vent` and `decor_vent_fan`, `decor_conduit`, `decor_placard`, `decor_crate`, `decor_canister`, `decor_pillar`, `decor_duct`, `decor_truss`; plus a new `decor_ceiling_vent` (0.9 x 0.9 grille, 0.04 deep).

- [ ] **Step 1:** Write the script so it runs as `blender --background --factory-startup --python tools/build_lab_kit.py -- [--preview DIR]`. Build from chamfered boxes, lathes and arrays through small helper functions. One-segment bevels on every edge a player sees, with normals that keep flat faces flat.
- [ ] **Step 2: Vertex shading.** After joining each part, cast 48 fixed-seed hemisphere rays per vertex against the part (plus a floor plane for standing parts), store occlusion to the vertex colour. Add a loop cut near recesses and feet where the shading would otherwise smear.
- [ ] **Step 3: Budgets,** checked by the script, which exits non-zero when over: door (all parts) 1200 triangles, console 1000, node 2200, plate 700, laser posts 400 each, rack 1000, crate 600, pipe 700, elbow 600, canister 500, roundel 480, every other part 350.
- [ ] **Step 4: Preview.** With `--preview`, render `kit_objects.png` and `kit_props.png` (1600 px wide, warm soft light, mid-grey background, three-quarter view like the sheet, state parts in blue). Compare with `props-sheet.webp` and refine until proportions, chamfers, bolts and colour split clearly match.
- [ ] **Step 5: Commit** `feat: lab kit modelled from the concept sheet`.

### Task 2: Kit loading and material

**Interfaces - Produces, in `PropKit.js`:**
- `createPropKit(gltf): PropKit | null`, with `kit.geometry(name): BufferGeometry | null` (cached, `aKind` and shading attributes included) and `kit.has(name): boolean`.
- `createKitMaterial({ instancedAccent = false }): MeshStandardMaterial`, used by `LabDecor` and by the object views.

- [ ] **Step 1: Failing tests** (`tests/propKit.test.js`, parsing the real file with `GLTFLoader.parse`): every node in Task 1 exists; every `KIT_CATALOG` prop fits its width, depth and top or hang within 0.02 m; `door_post` never crosses x = 0.15 toward the opening; `plate_base` is at most 0.1 high; `createPropKit(null)` is null and `kit.geometry('nope')` is null.
- [ ] **Step 2: Material.** Kinds in linear colour: charcoal and paint as in today's `decorMaterial`; brass about (0.60, 0.40, 0.14), metalness 0.85, roughness 0.35; steel about (0.42, 0.43, 0.45), metalness 0.7, roughness 0.4; orange about (0.85, 0.22, 0.02), metalness 0, roughness 0.45. Multiply diffuse and ambient by the baked shading. `Kit_Emissive` follows `energyShared.uPower`, so screens fail in the ending's blackout. Bind the material to the lab environment so reflections follow the power as well, also when the kit arrives late.
- [ ] **Step 3:** `LabDecor` uses it. Add `decor_ceiling_vent` to the catalogue and to the lab, security and data themes (these have bare ceilings now). Keep ceiling props sparse: at most one per 40 square metres (12 looked cluttered in the large rooms).
- [ ] **Step 4:** `npm test`, **commit** `feat: shared kit material and new lab props`.
- [ ] **Step 5: Stop and report** with the previews and one in-game screenshot. The main session reviews the look before Task 3.

### Task 3: Puzzle objects from the kit

**Interfaces - Consumes:** `kit.geometry(name)`, `createKitMaterial`. **Produces:** `createObjectView(obj, { ...ctx, kit })`; `SceneView.setKit(kit)`, which rebuilds every object view in place.

- [ ] **Step 1: Failing tests.**
  - For every object of every room, a view built with the kit and one without both exist, `update()` runs on both, and both use the same state material for the same simulation state (inactive, active, locked, sealed, objective).
  - Plate: the lit disc lies fully inside the square trigger (`size / 2 + 0.1`); `plate_base` stays clear of walls, blocks and doors in every room.
  - Door: for widths 2.4 and 2.2 and both axes, the open doorway is clear between the posts at `openAmount` 1, apart from the 0.05 m leaf edge that shows today, and the closed leaves meet with a gap under 0.01.
  - Console and node solid parts below 0.9 m stay within 0.1 m of their collision box.
  - `setKit` during play keeps the pressed, open and charged look; a kit missing one node falls back to primitives for that object only.
  - A laser whose box is over 0.5 m in both directions is drawn on all four sides of the box, and its beams disappear when it is off.
- [ ] **Step 2: Views.** State logic exists once per object; only the parts differ between kit and primitives. Solid parts of one object that move together are merged into one mesh.
  - **Door:** header bar and post slots on both faces carry the state. Stretch the header for other widths and keep the posts unstretched. The sweep effect stays.
  - **Plate:** scale to `size / 1.6`. Disc in the state colour, dimmer than its rim line; pressing sinks the disc 0.03.
  - **Console:** switches get the lever: up when off, down when on, a quick throw on each press; pulse switches spring back. Timed buttons get the round button and the countdown ring of ten segments. Screen and back bar carry the state. The floating ring is removed.
  - **Laser:** posts and lenses from the kit; the low beam leaves the lens centre. Sheets sit in a slim charcoal frame (posts and header) that is dark on the inside, so the grid glows against it. Edge-on markers stay.
  - **Volume laser** (room 4's `field`, 2.8 x 2.8 m, today one sheet through its middle although the whole box kills): draw the grid on all four faces, posts at the four corners, and a red outline with faint hatching on the floor over the whole deadly area. While it is off, the outline stays in dim red, so a player knows where not to stand.
  - **Node:** the split ring turns slowly, faster when charged; the orb shows a swirling core in the state colour (blue locked, amber ready, green charged) with enough opacity to read on white.
  - **Furnace and platform:** kit base, grate and deck; flames, core, cones and purple platform edges stay.
- [ ] **Step 3:** `npm test`, **commit** `feat: doors, plates, consoles, lasers and nodes from the lab kit`.

### Task 4: Walls and trim

- [ ] **Step 1: Failing tests.** Wall seams at 1.25 m still include the rail height of 2.5 m; `roomTrim(room)` never places a roundel, stud or bracket over a door, sign, prop, laser post or pit, and mirrors roundels about the exit door.
- [ ] **Step 2: Panels.** Wall panels 1.25 x 1.25 m (from 2.5), seam width reduced to suit, so walls have the concept's scale. Avoid visible repetition: vary flips and brightness per panel, and keep bolts subtle. Make the rail darker (about 84 sRGB in the picture). Warm the bench tint until red minus blue is about 20.
- [ ] **Step 3: Trim.** Brass studs on the rail at every second seam, two roundels on the rail either side of the exit door where at least 1 m is free, brackets at the lower corners of benches. Instanced: three draw calls in total. On Low, keep roundels and brackets, drop studs.
- [ ] **Step 4:** Slimmer lamp frames (0.04 m border).
- [ ] **Step 5:** `npm test`, **commit** `feat: concept-sized wall panels and brass trim`.

### Task 5: Speed and tuning

- [ ] **Step 1: Measure** Low, Medium and High in rooms 6 and 8 with `await __echoDebug.profile()`, alternating with `main`, at least five runs each, before optimising. Report the numbers per pass.
- [ ] **Step 2: Bring Low and Medium within +5%.** Likely savings: the floor's lamp reflection takes 27 texture reads per pixel (nine for each of three rooms): use fewer taps and only the room the pixel is in; skip work by tier through shader defines, not branches; drop per-pixel terms that cannot be seen on Low. Compare before and after screenshots: the look must not change visibly.
- [ ] **Step 3: Picture check** at High, room 6 entrance view, against `room-main.webp` and the brightness table in the step 1 plan (still valid).
- [ ] **Step 4: Rooms and states.** Screenshots of rooms 1 to 8, the escape chamber and the ending; a door, plate, switch, timed button and node each in every state; a check from behind a console and across room 8. No console errors or shader warnings on any tier. Load once with the kit file blocked.
- [ ] **Step 5:** `npm test`, `npm run build`, update the README's asset paragraph and mention both tools, **commit** `polish: tune the lab kit and speed up the lower tiers`.
