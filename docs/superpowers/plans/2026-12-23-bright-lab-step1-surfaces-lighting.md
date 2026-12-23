# Bright Lab, Step 1: Surfaces and Lighting - Implementation Plan

> **For agentic workers:** implement task by task, in order. Steps use checkbox (`- [ ]`) syntax for tracking. One subagent implements all five tasks; the main session reviews.

**Goal:** Turn every room from dark neon to the bright laboratory in `docs/concepts/room-main.webp`, with hazards and objectives still easy to read.

**Architecture:** Rooms stay generated in code by `RoomBuilder`. New textures are baked from the concept images by a Python tool; materials, lights, the reflection environment, fog and post-processing are retuned for a bright scene. Skirting, rail and contact shading are drawn in the wall shader, so they need no extra geometry and work on Low.

**Tech Stack:** Three.js 0.186, postprocessing 6.39.5, Vite, Vitest; Python 3 with Pillow and NumPy for the bake (developer tool only, not a game dependency).

**Spec:** `docs/superpowers/specs/2026-12-23-bright-lab-overhaul-design.md` (section "Step 1")

## Global Constraints

- Branch `feat/bright-lab-overhaul`. One commit per task. Never push.
- No new npm dependencies.
- Do not change anything in `src/puzzle`, `src/physics`, `src/player`, `src/hunter`, `src/objects`, `src/rooms`, or simulation code in `src/core`. `src/core/config.js` may gain colours only.
- `npm test` passes after every task. A test that pins an old look may be updated in the same commit; list each one and why in the commit body. Never delete or loosen a test to get a pass.
- Colours: inactive blue `0x2a6cff`, activated green `0x27ff8a`, danger red `0xff2a3a`, objective amber `0xffb020`.
- Nothing a player must read may use `AdditiveBlending`.
- `public/models` + `public/textures` stay under 3 MB in total.
- All four tiers (low, medium, high, ultra) must work. Shader edits must keep working with and without surface maps, and with `LAB_REFL_TILT` on the floor.
- Match the existing code style: comments explain why, not what.

## Review Focus

1. **The ending in a bright lab:** at power 0.02 the room must be near black, not a dim grey box. Reflections and fog have to follow the power (Task 3 test).
2. **Low tier on a phone:** no ambient occlusion, so walls must not melt into the floor. Contact shading and skirting come from the wall shader (Task 2 test).
3. **Rooms of very different sizes:** 8 x 8 m to 34 x 28 m. Lamps must fit inside every room and never overlap (Task 2 test).
4. **Texture files failing to load:** the flat fallback materials must also be bright, not the old near-black (Task 2 test).
5. **Lit white walls triggering bloom:** the whole screen would haze over. Lit surfaces must stay under the bloom threshold (Task 3 check).

## File Structure

| File | Responsibility |
| --- | --- |
| Create `tools/bake_surfaces.py` | Concept images to tiling albedo, normal and ORM maps |
| Create `src/render/CeilingPanels.js` | Pure layout of the lamps in a room |
| Create `tests/brightLab.test.js` | Tests for this step |
| Modify `src/render/LabSurfaces.js`, `Materials.js`, `RoomBuilder.js`, `LabDecor.js` | Surfaces, materials, lamps, prop paint |
| Modify `src/render/LightRig.js`, `LabEnvironment.js`, `Renderer.js`, `EndingFX.js`, `SceneView.js`, `PostFX.js`, `PostEffects.js` | Lighting, reflections, fog, power, post-processing |
| Modify `src/render/ObjectViews.js`, `EnergyMaterials.js`, `src/core/config.js`, `src/ui/Tutorial.js`, `index.html`, `src/styles/main.css`, `README.md` | Hazard and objective readability |

---

### Task 1: Bake the surface textures

**Files:** Create `tools/bake_surfaces.py`. Replace `public/textures/{floor,wall,ceiling}_{albedo,normal,orm}_{1k,512}.webp`. Delete `public/textures/{floor,wall}_emissive_*.webp`. Modify `src/render/LabSurfaces.js`. Test: `tests/brightLab.test.js`.

**Interfaces - Produces:** `KINDS` exported from `LabSurfaces.js`, each kind being `['albedo', 'normal', 'orm']`. Albedo is the true surface colour (the old maps were neutral grey multipliers around 0.5).

- [ ] **Step 1: Failing test.** `it('ships every surface map it loads, and no unused ones')`: for each kind and map in `KINDS`, and sizes `1k` and `512`, `fs.existsSync('public/textures/<kind>_<map>_<size>.webp')` is true; no file in `public/textures` contains `emissive`; the size of `public/textures` plus `public/models` is under `3 * 1024 * 1024`.
- [ ] **Step 2:** Run `npx vitest run tests/brightLab.test.js`. Expected: FAIL (`KINDS` is not exported).
- [ ] **Step 3: Write the tool.** Run as `python tools/bake_surfaces.py`. For each of `docs/concepts/{wall,floor,ceiling}-surface.webp`:
  - Shift by half in both axes (`np.roll`) so the seam cross lands on the tile edges. One image is then exactly one panel, with a bolt in each corner of the wall panel.
  - Ceiling only: first paint out the light slots and vents with clean ceiling from the same half of the image, and even out the brightness step between the top and bottom halves (means 235 and 230).
  - Flatten slow brightness drift (divide by a wrapped wide blur, keep the mean) and cross-fade 32 px where the old image edges now meet in the middle, so no line shows there.
  - Resize to 1024 and 512.
  - Normal: from a height map in which seams and bolt recesses are low; OpenGL convention (+G up), strength similar to the current maps (channel range about 80-175). The main seam groove must be at least 6 texels wide at 1k, because `LAB_GROOVE_TEXELS` in `Materials.js` assumes 6.
  - ORM: R is occlusion (1, darker in seams), G is a roughness multiplier (0.85-1.0, rougher in seams and scratches), B is a metalness multiplier (1.0 everywhere).
  - Self-check, exiting non-zero on failure: for every map, the mean difference between opposite edges is no more than 1.5 x the mean difference between neighbouring pixels plus 1.
- [ ] **Step 4:** In `LabSurfaces.js` export `KINDS` without `emissive`; keep `blackEmissive()` so the shader contract is unchanged. Delete the four emissive files.
- [ ] **Step 5:** Run the tool, look at a 2 x 2 tiling of each albedo saved to a temp folder (not the repo), then run `npm test`. Expected: PASS.
- [ ] **Step 6: Commit** `feat: bright wall, floor and ceiling textures from the concept images`. Include `docs/concepts/` in this commit.

### Task 2: Bright materials, lamps and wall trim

**Files:** Create `src/render/CeilingPanels.js`. Modify `Materials.js`, `RoomBuilder.js`, `LabDecor.js`. Test: `tests/brightLab.test.js`.

**Interfaces - Produces:** `ceilingPanels(bounds): Array<{ x, z, w, d }>` with `bounds = { minX, maxX, minZ, maxZ }`, `w` along x and `d` along z, in metres.

- [ ] **Step 1: Failing tests.**
  - `it('fits lamps inside every room without overlaps')`: for every room of `buildLab(ROOM_CONFIGS)` (check the actual export names), `ceilingPanels(room.bounds)` returns at least 1 lamp; each lamp is at least 0.6 m inside the bounds; no two lamps overlap; a 20 x 16 room returns at least 6.
  - `it('is bright even without textures')`: for `createMaterials(null)` and `createMaterials(TIERS.ultra)`, `wall`, `floor` and `ceiling` colours have every linear channel above 0.3, and `metalDark` has every channel below 0.08.
  - `it('draws skirting, rail and contact shading in the wall shader only')`: compiling `wall` as in `surfaces.test.js`, with and without maps, gives a fragment shader containing `LAB_WALL_TRIM`; the `floor` shader does not contain it.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3: `ceilingPanels`.** Lamps 2.4 x 1.2 m, long side along x, on an even centred grid with about 5 m between centres in x and 4 m in z; at least one row and column; shrink the lamp to fit small rooms.
- [ ] **Step 4: Materials.** Starting values, tuned in Task 5:

  | Material | Colour with maps | Metalness | Roughness | Panel size |
  | --- | --- | --- | --- | --- |
  | wall | white x albedo | 0 | 0.6 | 2.5 x 2.5 |
  | floor | `0xd6d6d6` x albedo | 0.05 | 0.32 | 2 x 2 |
  | ceiling | white x albedo | 0 | 0.85 | 2.5 x 2.5 |
  | block | `0xb4b8bd` x wall albedo | 0.35 | 0.45 | 1.1 x 1.1 |
  | door | `0xc3c5c8` | 0.4 | 0.42 | keep |
  | metal | `0x8d929b` | 0.8 | 0.38 | - |
  | metalDark (charcoal) | `0x2b2f36` | 0.5 | 0.5 | - |

  The map branch multiplies by the albedo itself, not `albedo * 2`, and panel-to-panel brightness varies by at most 3%. The colour that stands in while maps are missing must look like the textured surface (wall about `0xeee7db`, floor `0xa3a19d`, ceiling `0xedeae4`): switch it when maps are applied, or put the flat colour in the no-maps shader branch. Reduce clearcoats: a pale floor with a strong coat mirrors the lamps harshly.
- [ ] **Step 5: Wall trim.** `applyPanels` takes an option, used by `wall` only, that emits `#define LAB_WALL_TRIM` and, for faces with `|normal.y| < 0.5`: a charcoal skirting for `0 <= y < 0.14`; a brushed-grey rail for `2.46 <= y < 2.54`; and a soft darkening from 0.8 at the floor to 1.0 at 0.7 m. Edges are widened by `fwidth` so they stay clean at a distance. Nothing below `y = 0` changes (pit walls). Add the option to `customProgramCacheKey`.
- [ ] **Step 6: RoomBuilder.** Replace the fixtures and lamp strips with `ceilingPanels`: a charcoal frame (0.06 m border, 0.05 m deep) in the `fixtures` batch and a lamp face in the `neon` batch, neutral white, starting at intensity 1.2. Remove the wall strips, floor strips and long ceiling strips. Keep block edge strips (accent colour), glass edges and red pit edges. Corridors get one lamp instead of three strips. Create light cones only in the escape chamber; puzzle rooms have `cones: []`. Lamp anchors in `info.lights` keep their positions but use `0xfff6ea`; the escape chamber keeps its gain, reduced to suit. Signs become a charcoal plate with off-white text and an accent line, no glow.
- [ ] **Step 7: Prop paint.** In `decorMaterial`, paint becomes off-white (linear about 0.80, 0.77, 0.70) with 10% accent, metal charcoal; change the cache key.
- [ ] **Step 8:** Run `npm test`. Expected: PASS.
- [ ] **Step 9: Commit** `feat: bright lab materials, ceiling lamps and wall trim`.

### Task 3: Light, reflections, fog, power and post-processing

**Files:** Modify `LightRig.js`, `LabEnvironment.js`, `Renderer.js`, `EndingFX.js`, `SceneView.js`, `PostFX.js`, `PostEffects.js`. Test: `tests/brightLab.test.js`, `tests/ending.test.js`.

**Interfaces - Produces:** `LabEnvironment.prototype.setPower(k: number): void`, scaling `scene.environmentIntensity` and every bound material's `envMapIntensity` from their boot values. `EndingFX` takes an optional `labEnv`.

- [ ] **Step 1: Failing tests.**
  - `it('dims reflections with the power and restores them exactly')`: on an object built with `Object.create(LabEnvironment.prototype)` holding a stub scene and two bound materials, `setPower(0.02)` gives 2% of each base value and `setPower(1)` gives the exact originals, also after several calls in a row.
  - `it('blacks out fog and reflections when the power fails')` in `ending.test.js`: with the existing stubs plus a `labEnv` recording `setPower`, 2 s into the ending every fog channel is under 0.03 and the last power is under 0.05; after relief the fog is `FOG_COLOR` and the power is 1.
- [ ] **Step 2:** Run both files. Expected: FAIL.
- [ ] **Step 3: Reflections.** `buildEnvScene` becomes a bright room: off-white walls, light grey floor, pale ceiling with white panels, at most 10% accent. Implement `setPower`. `bind` records each material's base `envMapIntensity` once.
- [ ] **Step 4: Power.** `EndingFX.apply` calls `labEnv?.setPower(...)` with the same factor the ambient light uses, `Math.max(0.02, power) * (1 - 0.6 * emergency)`, and multiplies the base fog colour by the power before blending to red. `LightRig` lowers its ambient floor from 0.12 to 0.02 so the blackout is really dark.
- [ ] **Step 5: Lights and fog.** Starting values: ambient sky `0xffffff`, ground `0xcfc8bc`, base 1.0; `baseIntensity` 14; `FOG_COLOR` `0xd9dad8` with density 0.008.
- [ ] **Step 6: Post-processing.** Starting values: `BLOOM_THRESHOLD` 1.25, bloom intensity 0.6, lens dirt 0.6, SSAO `luminanceInfluence` 0.2 (at 0.75 it switches itself off on bright surfaces) and intensity 2, `AccentGradeEffect` amount 0.04, vignette darkness 0.3, film grain 0.04. Update comments that explain values by the old dark look.
- [ ] **Step 7:** Run `npm test`. Expected: PASS.
- [ ] **Step 8: Commit** `feat: bright neutral lighting that still blacks out for the ending`.

### Task 4: Keep hazards and objectives readable

**Files:** Modify `src/core/config.js`, `Materials.js`, `ObjectViews.js`, `EnergyMaterials.js`, `src/ui/Tutorial.js`, `index.html`, `src/styles/main.css`, `README.md`. Test: `tests/brightLab.test.js`.

**Interfaces - Produces:** `COLORS.amber = 0xffb020`; `mats.amber`; `stateMaterial(mats, 'objective') === mats.amber`.

- [ ] **Step 1: Failing tests.**
  - `it('marks objectives in amber')`: `stateMaterial` returns `mats.amber` for `'objective'`, and `COLORS.amber` is `0xffb020`.
  - `it('never draws lasers with additive blending')`: build a sheet laser and a beam laser through `createObjectView` (see `objectFx.test.js` for the pattern), walk the group, and expect no material with `blending === THREE.AdditiveBlending`.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3: Lasers.** Sheet, halo, beam core and beam halo use normal blending with real alpha and un-multiplied colour. Lines and beam core are near-opaque saturated red with a hot centre; halos are soft red at low alpha. Keep them above the bloom threshold so they glow.
- [ ] **Step 4: Amber.** Exit doors, the ready energy node (ring, cages, core, cone, god-ray colour if it uses the white core) and door sweep use amber. Search for every other use of white as "objective". Add `amber` to the keys `EndingFX` dims, and to the stub list in `ending.test.js`. Tutorial text says "amber energy node"; the How to Play legend and README say amber; `.c-white` becomes `.c-amber` with `--amber: #ffb020`.
- [ ] **Step 5:** The energy node and furnace cores, and the cones on them, must read against pale walls: use normal blending where they are additive.
- [ ] **Step 6:** Run `npm test` and `npm run build`. Expected: both succeed.
- [ ] **Step 7: Commit** `feat: amber objectives and lasers that read on pale walls`.

### Task 5: Tune against the concept image

**Files:** values in the files above.

- [ ] **Step 1:** Start the preview (`preview_start` with name `dev`), open `http://localhost:5173/?debug=1`, run `__echoDebug.goto(6)` and `__echoDebug.god(true)`, and compare the view from the entrance with `docs/concepts/room-main.webp`.
- [ ] **Step 2: Tune to these targets**, measured on a screenshot at High with the HUD hidden:

  | Region | Mean sRGB |
| --- | --- |
| Back wall, above the rail | 185-200; no wall region more than 10 brighter than the rest |
| Back wall, below the rail | about 10 darker than above |
| Side walls | up to 205 |
| Ceiling between lamps | 140-155 |
| Lamp faces | 250 or more |
| Floor | 140-170, darker close to the camera than in the middle distance |
| Bench sides | about 146 |
| Cornice where wall meets ceiling | about 92 |
| Wall seams (seam pixels) | about 130 |
| Red minus blue | 28-35 on walls and ceiling, 15-25 on the floor |

These are measured from `docs/concepts/room-main.webp`, with the room 6 entrance view at High and the HUD hidden. They replaced a first, brighter table that did not match the concept.

Fewer than 1% of pixels outside the lamps and glows may be pure white (all channels 254 or more). The floor shows soft reflections. Corners and the floor line are visibly darker than open wall.
- [ ] **Step 3:** Check rooms 1, 5 (tallest), 8 (largest), a corridor and the escape chamber at High, and room 6 at Low, Medium and Ultra (set `graphics` in Settings and reload). No console errors or shader warnings.
- [ ] **Step 4:** Watch the ending with `__echoDebug.solve(8)`: bright, black, red, then bright again in the escape chamber.
- [ ] **Step 5:** Run `await __echoDebug.profile()` in room 6 at High, here and on `main` (use `git stash` or a second worktree, never discard work). The total GPU time must be no more than 10% above `main`; if it is, say so with the numbers.
- [ ] **Step 6:** Run `npm test` and `npm run build`, then **commit** `polish: tune the bright lab against the concept image`.
