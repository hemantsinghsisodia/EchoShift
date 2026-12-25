# Coolant Pools, Worn Floors, Hunter Rim Light Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the pits' red grid with lit coolant, wear the floors unevenly, and give the Hunter a rim light.

**Architecture:** Three independent shader changes in separate files, so they can be built at the same time. Coolant light reaches surfaces through the existing `labGlow`; floor wear is a small texture generated at load; the rim is a term in the Hunter's emission.

**Tech Stack:** Three.js 0.186 (WebGL2, `onBeforeCompile` patches), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-25-coolant-wear-rim-design.md`

## Global Constraints

- Tasks 1 to 3 run at the same time in one checkout: touch only your task's files, do not commit, switch branch, stash or start a dev server.
- Run only your own test file and the ones your task names; the whole suite runs at the end, in two shards at once.
- No new downloads or dependencies. `src/` outside `render/` does not change.
- Comments follow the repo: short, present tense, say why.
- Shared GLSL names start with `lab`, `cool` or `wear`, so that patched chunks do not collide.

## Review Focus

- Blackout and red emergency: nothing new glows at full strength (Tasks 1 and 3 scale by power).
- Changing the graphics tier live: no stale shader or missing uniform (Tasks 1 and 2).
- Looking straight down, and along the surface at a grazing angle: no NaN, no white-out (Task 1 clamps).
- Far floors: wear must not shimmer or show a repeating tile (Task 2: mipmaps, two scales).
- The fallback platform without the model kit uses the panel material: it must be lit too (Task 1).

---

### Task 1: Coolant pools

**Files:**
- Create: `src/render/Coolant.js`, `tests/coolant.test.js`
- Modify: `src/render/GlowMap.js` (`createGlowUniforms`, `GLOW_PARS`, `LIT_UNIFORMS`), `src/render/RoomBuilder.js` (`pitMaterial` and its use), `src/render/SceneView.js` (the `pitMat` time line, `applyTier`)
- Also run: `tests/glowMap.test.js`, `tests/labLight.test.js`, `tests/brightLab.test.js`

**Interfaces (produces):**
- `COOLANT_Y = KILL_Y` (from `core/config.js`, -3)
- `COOLANT_WAVES`: 6 frozen `{ x, z, k, amp, speed, phase }`; `(x, z)` a unit direction, `k` 1.6 to 7 rad/m, directions spread round the circle and not mirrored, summed slope at most 0.35
- `coolantSlope(x, z, t) -> { x, z }` and `causticAt(x, z, t) -> number`: the JS mirror of the GLSL
- `COOLANT_PARS`: GLSL with `vec2 coolSlope(vec2 p, float t)`, `float coolCaustic(vec2 p, float t)`, `vec3 coolLight(vec3 p, vec3 n, float t)`
- `createCoolantMaterial(lab) -> ShaderMaterial`, `setCoolantDetail(material, tier)` (defines `COOL_LOW` on Low; no recompile when unchanged)
- a uniform `uGlowTime` in `createGlowUniforms()` that IS `energyShared.uTime` (same object)

**Decisions:**
- Caustic = how much the waves focus light. With height `sum(amp * sin(phase_i))`, `H` its 2x2 Hessian and focus depth `D`: `det = (1 - D*Hxx)*(1 - D*Hzz) - (D*Hxz)^2`, result `min(0.12 / (abs(det) + 0.06), 2.0)`. Warp `p` by a slow small offset first, so that the pattern is not a regular lattice. `COOL_LOW` uses the first 4 waves.
- `coolLight`: zero for `n.y > 0.5`. Upright faces use `vec2(p.x + p.z, p.y * 0.55)`, down-facing ones `p.xz`. Red `vec3(1.0, 0.07, 0.10)` x (steady 0.25 + caustic) x a strength constant x `exp(-(p.y - COOLANT_Y) / 1.1)`, height clamped at 0.
- `labGlow`: below -0.05 return `coolLight(p, n, uGlowTime) * uGlowLook.z` in place of zero.
- Material: opaque, fogged like the floor marks in `HunterMaterial.js`, uniforms shared by reference with `lab` (`uLabMap`, `uLabXform`, `uLabRoom`, `uLabRoomH`, `uGlowTime`, `uGlowLook`). Normal from `coolSlope`. Body `vec3(0.055, 0.003, 0.008)` plus red caustic sampled 1.2 m down the refracted ray, so that the light seems to lie in the depth. Schlick sheen, F0 0.04. The mirrored ray (y clamped to at least 0.05) first meets the pit's opening at y = 0: outside the pit's rectangle it shows a dark red wall, inside it the ceiling, `labMapAt`-style, with the lamp channel. The rectangle comes from `modelMatrix` (a unit plane scaled into place), as a flat varying. Everything scales by `uGlowLook.z`, lamps by its square. Clamp the output to 0..4.
- The surface mesh is one plane per pit at `COOLANT_Y`, on `NO_REFLECTION_LAYER`; the old plane at -5.8 goes. `buildLabGeometry` still returns `pitMat`.

- [ ] Write failing tests in `tests/coolant.test.js`:
  - `COOLANT_Y` equals `KILL_Y`; every wave direction has length 1 within 1e-6; `sum(amp * k) <= 0.35`
  - `coolantSlope` matches a finite difference of the height at 5 points within 1e-3
  - over a 200 x 200 grid of 12 m x 12 m at t = 0 and t = 7, `causticAt` is finite, in [0, 2], its mean is 0.1 to 0.6 and its 98th percentile is over 2.5 x the median (bright threads on a dim ground)
  - it moves: mean absolute change between t = 0 and t = 0.5 is over 0.01
  - `createLabUniforms().uGlowTime` is `energyShared.uTime`; `GLOW_PARS` calls `coolLight(`; `applyGlow` passes `uGlowTime` on
  - the built lab (reuse the stub in `brightLab.test.js`) has exactly 2 coolant planes, at y = -3, each covering its pit's rectangle, and nothing at y = -5.8
  - `setCoolantDetail` sets and clears `COOL_LOW` and raises `material.version` only on a change
- [ ] Run `npx vitest run tests/coolant.test.js`; expect failure on the missing module
- [ ] Implement, then run the four named files; expect all to pass

### Task 2: Worn floors

**Files:**
- Create: `src/render/FloorWear.js`, `tests/floorWear.test.js`
- Modify: `src/render/Materials.js` (`applyPanels` gets a `wear` option, used by `floor` only)
- Also run: `tests/surfaces.test.js`, `tests/brightLab.test.js`, `tests/floorReflector.test.js`, `tests/labLight.test.js`

**Interfaces (produces):**
- `WEAR_SIZE = 256`, `wearData(size = WEAR_SIZE, seed = 7) -> Uint8Array` (RG: R = mottled polish, 0.5 = average, G = scuffs, 0 = none)
- `WEAR_LOOK = { rough: 0.3, lamp: 0.55, scuff: 0.35, tone: 0.05 }`, live in the uniform `uWearLook`
- `createWearUniforms() -> { uWearMap, uWearLook }`; `WEAR_PARS`: GLSL with `vec2 wearAt(vec2 xz)`, giving x = polish in -1..1 and y = scuffs in 0..1

**Decisions:**
- R: three octaves of tileable value noise, stretched so that it uses most of 0..1, then shifted to a mean of 0.5. G: about 90 short scuffs per tile, thin arcs and straight strokes 3 to 25 cm long with soft ends, wrapped at the borders, faint and of mixed strength.
- `DataTexture`, `RGFormat`, repeat wrapping, trilinear mipmaps, anisotropy 4.
- `wearAt` takes two samples, one tile per 5.3 m and one per 2.1 m turned by 37 degrees, so that no repeat shows. Under `LAB_LOW`, only the first.
- Floor tops only (`vWNorm.y > 0.5 && vWPos.y < 0.05`), before lighting: `roughnessFactor` moves by `rough * polish * roughnessFactor + 0.18 * scuff`, clamped to 0.04..1; `diffuseColor` by `1 - tone * polish - 0.06 * scuff`. The lamp reflection in `LAMP_REFLECTION` is multiplied by `clamp(1 - lamp * polish - scuff * uWearLook.z, 0.2, 1.8)`.
- Keep a single wear variable, declared once at the top of the fragment `main` code that needs it. The cache key gains `wear-`.

- [ ] Write failing tests in `tests/floorWear.test.js`:
  - `wearData()` has length 256 * 256 * 2, is the same twice, and differs with another seed
  - R: mean 0.5 within 0.01, standard deviation 0.12 to 0.3; G: mean under 0.12, maximum over 0.5
  - it tiles: the mean step across each wrapped border is at most 1.5 x the mean step inside, for R
  - the made texture repeats, has mipmaps and `RGFormat`
  - only the floor's shader has `wearAt(`, with maps and without; it has one definition; the lamp reflection uses the wear
  - the average gloss holds: over the tile, the mean of the roughness change is within 0.02
- [ ] Run it; expect failure on the missing module
- [ ] Implement, then run the five named files; expect all to pass

### Task 3: Hunter rim light

**Files:**
- Create: `tests/hunterRim.test.js`
- Modify: `src/render/HunterMaterial.js`
- Also run: `tests/hunterView.test.js`, `tests/hunterModel.test.js`, `tests/glowMap.test.js`

**Interfaces (produces):**
- `HUNTER_RIM = { strength: 0.5, power: 3.0, above: 0.65, cool: [0.8, 0.88, 1.0] }`; a uniform `uRim` (vec3: strength, power, above) in the returned `uniforms`; `uPower` that IS `energyShared.uPower`
- `rimAt(facing, up, { strength, power, above }) -> number`, the JS mirror

**Decisions:**
- Rim = `strength * pow(1 - facing, power) * mix(1 - above, 1, clamp(up * 0.5 + 0.5, 0, 1))`, `facing = abs(dot(normal, viewDir))`, `up` the world height of the normal. Colour goes from `cool` to `RED_GLSL` with `0.75 * uHeat`. Times the baked shade `vPaint.r` and `uPower * uPower`.
- Plates, edges and steel only: never the glow or lens parts. Added to `totalEmissiveRadiance`, so that the glow's tint leaves it alone. The cache key becomes `hunter-v2`.

- [ ] Write failing tests in `tests/hunterRim.test.js`:
  - `rimAt(1, 1)` is 0; it grows as `facing` falls; at `facing` 0 it is `strength` facing up and `strength * 0.35` facing down
  - `uniforms.uPower` is `energyShared.uPower`
  - the compiled fragment (patch `THREE.ShaderLib.physical`) has the rim once, inside the branch that is neither glow nor lens, and scales it by `uPower`
  - the cache key is not `hunter-v1`
- [ ] Run it; expect failure
- [ ] Implement, then run the four named files; expect all to pass

### Task 4: Tune, measure, describe (main session)

- [ ] Look at rooms 5, 8, 6 and 1 on Ultra, High and Low; check the shader console for errors; tune the constants; look at the ending in room 8
- [ ] Compare GPU time with the last commit, `devicePixelRatio` locked to 1 and equal canvas sizes: under 1 ms more on High in rooms 5 and 8
- [ ] Update `README.md` (graphics notes, project structure)
- [ ] Run the whole suite in two shards at once and `npm run build`; expect all to pass
