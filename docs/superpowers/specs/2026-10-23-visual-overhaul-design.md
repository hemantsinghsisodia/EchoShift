# ECHO SHIFT — Cinematic Visual Overhaul

## Context
The user wants ECHO SHIFT to look "visually stunning and impressive". Agreed direction (from Q&A):
- **Style:** sci-fi lab cinematic — builds on the existing lab/neon look: strong bloom on emissives & lasers, reflective metals/floors, light shafts, real shadows, rich colour grading, Echoes as glowing holograms.
- **Performance:** quality tiers (Low/Medium/High/Ultra) with auto-detect (Low on touch) and automatic step-down when FPS drops; user-selectable in the pause menu.
- **Dependency:** adding the pmndrs `postprocessing` library is OK.
- **Implementation:** every implementation phase runs in a subagent on **Sonnet 5.5 (`model: "sonnet"`, `effort: "high"`)**; I review each phase's diff and screenshots before moving on.

Current state (explored): `src/render/Renderer.js` uses three r0.186 `EffectComposer` → `RenderPass` + `UnrealBloomPass(0.7, 0.35, thr 0.9)` + `OutputPass`, ACES, MSAA×4 target. No shadows at all. Lighting = 1 hemisphere + pooled 5 `PointLight`s (`LightRig.js`), generic `RoomEnvironment` PMREM at 0.3 intensity, `FogExp2`. Materials are `MeshStandardMaterial` with baked WebP surfaces + panel shader (`Materials.js`, `LabSurfaces.js`); emissives are HDR `MeshBasicMaterial`s. Fake volumetric cones (`LightCones.js`), dust (`Particles.js`). Quality is a hard-coded `'low'|'high'` string in `Game.js:33`. Settings (`src/ui/Settings.js`) only stores numbers. Corruption look is a CSS filter (`main.css` ~L528, toggled `Game.js` ~L406).

## Approach — 6 phases, each shippable and committed separately

### Phase 0 — Baseline capture
- Run the dev server, capture screenshots of rooms 1, 3, 5, 8 and escape (use `?debug` + existing `debug/DebugHooks.js` / `runSolution.js` to jump rooms) and record FPS/draw calls from `Game.updateDebug`. Saved to scratchpad for before/after comparison.

### Phase 1 — Quality tier system (foundation)
- New `src/render/Quality.js` (pure, testable):
  - `TIERS` presets: `pixelRatioCap`, `msaa/smaa`, `bloom` (res scale, mipmap levels), `ao` (off/half/full), `shadows` (off / 1 spot 1024 / 2 spots 2048), `godRays`, `filmFx`, `textureSize` ('512'|'1k'), `decorDensity`, `fxBudget`, `planarFloor` (ultra only).
  - `pickInitialTier({ touch, gpuHint })` → touch ⇒ `low`, else `high`.
  - `AdaptiveQuality` class: rolling frame-time window; steps down one tier after ~3 s sustained < 50 fps, never auto-steps up beyond the user's choice; hysteresis/cooldown to avoid thrash. Disabled when user picks a fixed tier.
- `Settings.js`: add `graphics: 'auto'|'low'|'medium'|'high'|'ultra'` (extend `loadSettings` to validate string enums, keep numeric validation as-is).
- Pause-menu control in `src/ui/UI.js` (match existing slider markup/styles in `main.css`).
- `Game.js`: replace `quality` string with tier object; pass tier to `Renderer`, `SceneView`, `loadLabSurfaces`, `buildDecor`, `EchoView`. Live-switchable: pixel ratio, post effects, shadows, god rays. Boot-only (applied next load): texture size, decor density — note it in the UI.
- Keep backward compat: existing `'low'|'high'` consumers map from `tier.legacy`.

### Phase 2 — Post-processing pipeline (`postprocessing` lib)
- Add `postprocessing` (pin exact version compatible with three 0.186 — verify peerDependency before installing).
- Rewrite composer in `Renderer.js` (or new `src/render/PostFX.js` owned by `Renderer`): `RenderPass` → one merged `EffectPass` containing, per tier:
  - `BloomEffect` (mipmapBlur, luminanceThreshold ≈0.85, smoothing) — preserves today's "HDR colour > 1 blooms" contract.
  - **Lens dirt**: procedurally generated canvas texture (no new assets) modulating bloom on High+.
  - SSAO: `N8AO`-style via `postprocessing`'s `SSAOEffect` + `NormalPass` on Medium (half-res)/High+ — grounds props/blocks in the lab.
  - `SMAAEffect` (replaces MSAA on Low/Medium; keep MSAA×4 on High+).
  - `ToneMappingEffect` AgX (or keep ACES — pick by A/B screenshots), `VignetteEffect`, subtle `ChromaticAberrationEffect` + `NoiseEffect` film grain (High+).
  - Colour grade: procedural 3D LUT via `LookupTexture` (cool shadows / warm-cyan highlights), with per-room accent tint lerped on room change (`SceneView.onRoomChange`).
- Replace CSS corruption filter with a shader `GlitchEffect`/custom effect driven by the same corrupt flag in `Game.js` (keep CSS fallback for Low).
- Remove renderer `toneMapping` (handled by effect) — careful: `MeshBasicMaterial` HDR emissives must still exceed threshold; verify bloom parity in screenshots.

### Phase 3 — Lighting & shadows
- `LightRig.js`: add a pooled shadow-casting `SpotLight` (1 on High, 2 on Ultra) re-anchored to the current room's primary ceiling anchor, pointing down; `PCFSoftShadowMap`. Pool size fixed per tier so shaders compile once.
- `castShadow`/`receiveShadow` on: blocks, decor InstancedMeshes, doors, platforms, Echo (`EchoView.js` currently forces false — enable on High+), Hunter. Floors/walls receive only.
- Custom lab environment for reflections: new `src/render/LabEnvironment.js` — small procedural scene (dark box + emissive neon strips in room accent colours + ceiling panels) → `PMREMGenerator.fromScene`. Regenerate on room change (cheap, ~once per room); raise `environmentIntensity` to ~0.6–0.8 and tune.
- Tune hemisphere down / point lights up for more contrast (cinematic low-key).

### Phase 4 — Atmosphere
- `LightCones.js`: soft-particle depth fade (needs depth texture from composer) + animated noise so shafts look volumetric, not geometric.
- `GodRaysEffect` on the escape beam & reactor themes (High+).
- `Particles.js`: dust density/brightness boosted inside light cones (sample cone list in shader uniform), slow drift; Low keeps current count.
- Fog: switch to height-aware fog via `onBeforeCompile` chunk on shared materials (thicker near floor), Medium+.

### Phase 5 — Surface & object polish
- `Materials.js`: metals/blocks → `MeshPhysicalMaterial` with clearcoat on High+; glass → physical with `transmission` on Ultra (fallback to current on lower tiers); floors slightly lower roughness for neon reflections.
- **Ultra only:** planar reflection on floors of the current room (new `src/render/FloorReflector.js`, half-res, blurred by roughness) — skipped automatically by AdaptiveQuality if it costs too much.
- `ObjectViews.js`: lasers get a heat-shimmer halo + spark particles at emitter/impact; doors get animated emissive sweep on open; energy nodes/furnaces get brighter HDR cores so they bloom.
- Echo already rich (d6c81f6) — only ensure it reads well under new AO/grade (exclude from SSAO if it looks dirty).

## Critical files
- Modify: `src/render/Renderer.js`, `src/render/LightRig.js`, `src/render/Materials.js`, `src/render/LightCones.js`, `src/render/Particles.js`, `src/render/SceneView.js`, `src/render/ObjectViews.js`, `src/render/LabSurfaces.js`, `src/render/LabDecor.js`, `src/echo/EchoView.js`, `src/core/Game.js`, `src/ui/Settings.js`, `src/ui/UI.js`, `src/styles/main.css`, `package.json`.
- New: `src/render/Quality.js`, `src/render/PostFX.js`, `src/render/LabEnvironment.js`, `src/render/FloorReflector.js`.
- Reuse: `isTouchDevice` (`core/device.js`), `Game.updateDebug` FPS/draw stats, `debug/DebugHooks.js` + `runSolution.js` for room jumping, room `accent` colours from `rooms/*.js`, `COLORS` in `core/config.js`, existing `InstanceBatch` in `RoomBuilder.js`.
- Also update `README.md` (graphics settings; note the outdated "no external assets" line).

## Execution
- After approval: save this plan as `docs/superpowers/specs/2026-10-23-visual-overhaul-design.md`, commit it.
- Phases run **sequentially** (they share `Renderer.js`/`Game.js`), each dispatched to a Sonnet 5.5 subagent (`model: "sonnet"`, `effort: "high"`) with this plan + the exploration map. One commit per phase on `main` (or a `feat/visual-overhaul` branch — default to branch).
- After each phase I review the diff, run tests, and compare screenshots before starting the next.

## Verification
- `npm test` — existing 22 suites stay green; new tests: `tests/quality.test.js` (tier pick, adaptive step-down/hysteresis, no auto step-up) and settings enum persistence in the existing settings test style.
- `npm run build` succeeds; check bundle size delta from `postprocessing`.
- Visual: dev server in the browser pane, `?debug`, screenshot the same rooms as Phase 0 at every tier; before/after side-by-side.
- Performance: FPS/draw calls via `?debug` per tier on desktop; mobile preset (375×812, touch) must default to Low and hold ~60 fps-equivalent where it did before; force a slow frame loop to confirm AdaptiveQuality steps down.
- Gameplay readability: lasers, doors, plates, Echoes and the Hunter must remain clearly visible — play through rooms 1–3 with `runSolution` autopilot to check nothing breaks.
