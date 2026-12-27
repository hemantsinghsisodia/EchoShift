# ECHO SHIFT

A first-person puzzle game built with Three.js. Everything you do is recorded, and every 15 seconds an **Echo** of you appears and repeats those exact actions. Cooperate with your past selves to get through 8 laboratory rooms and escape.

No backend. The geometry, shaders, music and sound effects are generated in code; the Echo, the Hunter and the lab props are GLB models, and the floor, wall and ceiling textures are baked WebP maps, all in `public/` (see Assets and build scripts).

## The look

A bright laboratory, after the pictures in `docs/concepts/`: walls of big warm off-white ceramic plates of mixed widths, with bevelled edges and bolted corners, set between raised steel rails and posts held by brass clamps; a light grey floor, large soft ceiling light panels, charcoal frames and small brass details. Proper laboratory equipment stands along the walls, fed by pipe runs under the ceiling and cable trays between the lamps. An Echo is a nearly solid armoured hologram, in a shade of blue or violet, with its number over its head. The Hunter is a charcoal bladed bud that opens when it has something. Menus and HUD sit on dark panels, so their text stays readable over the pale rooms.

Because the rooms are pale, colour carries meaning, and nothing you have to read is drawn with additive light, which washes out on white:

| Colour | Means |
| --- | --- |
| Blue | Inactive |
| Green | Activated |
| Red | Danger |
| Amber | Objective |

## Requirements

- Node.js 18 or newer (tested on Node 26)
- A modern browser with WebGL2 (Chrome, Edge, Firefox), including mobile browsers in landscape

## Install, run, build

```powershell
npm install        # installs three, vite, vitest
npm run dev        # dev server at http://localhost:5173
npm test           # run the Vitest suite (headless simulation tests)
npm run build      # production build into dist/
npm run preview    # serve the production build locally
```

In Windows PowerShell 5.1, chain commands with `;` instead of `&&` (for example `npm install; npm run dev`).

## Loading

The loading screen stays up, with a progress bar, until the game can draw without freezing. It waits for the files (models, textures, baked light), then has the browser build every shader program side by side (`KHR_parallel_shader_compile`, `render/Warmup.js`), draws the whole lab once behind the screen so that the rooms still to come are on the graphics card, and only then shows the menu and starts the game. An Echo that is never shown keeps the Echo's programs built, so that spawning one does not freeze the game. The first visit takes the longest: later ones are quicker when the browser has cached the files and compiled shaders. If nothing more arrives from a file for 20 seconds the game starts without it and applies it when it comes.

On Windows the main menu also says how to put the browser on the fast graphics card (Settings > System > Display > Graphics), and which card it is running on now.

## Controls

| Key | Action |
| --- | --- |
| W A S D | Move |
| Mouse | Look (click the game to capture the mouse) |
| Shift | Sprint |
| Space | Jump |
| E (or left click) | Interact |
| Q | Echo Swap (from room 3) |
| F | Echo Freeze (from room 4) |
| T | Edit the newest Echo's timeline (rooms that allow it) |
| A / D | Move the timeline cursor while editing |
| 1-4 / Enter | Select and apply a timeline edit |
| R | Restart the current room |
| Esc | Pause |
| F3 | Toggle the FPS / render-resolution overlay (also in Settings > Show FPS) |

## Graphics settings

Open Settings and pick a **Graphics** option. The choice is saved in `localStorage` (`echoShift.settings`).

**Sharpness** 1.5x renders the game at 1.5 times the normal resolution and lets the browser scale it down, which smooths thin lines and edges for a little over twice the GPU time (the default is Normal). It never raises the pixel ratio above 2, so Ultra on a screen at 200% scaling looks the same either way. Auto ignores it but keeps your choice for when you pick a fixed option, and touch devices do not show it.

| Tier | What you get |
| --- | --- |
| Low | The mobile default. SMAA, half-res bloom, 512px textures, panels without surface relief (and no wall bolts), the big equipment and its pipes but no small props or cable trays, and no rail studs (the brass clamps on the posts stay), no ambient occlusion, shadows or atmosphere, one afterimage behind a moving Echo (two from Medium up), and a CSS filter for corruption glitches. |
| Medium | SMAA, half-res SSAO, bloom, 1k textures, soft volumetric light shafts, lit dust and height fog, the GPU corruption effect and the per-room colour grade. |
| High | The desktop default. Half-res SSAO, one shadow-casting key light per room, god rays in the escape chamber and the reactor, lens dirt, film grain, and clear-coated (physical) metal, floor and block materials. |
| Ultra | Everything in High plus 4x MSAA on the scene (thin vent slats and lamp frames stay whole), two shadow-casting key lights with 1024px maps, a 2x pixel-ratio cap, refractive (transmissive) glass, and a half-resolution **planar reflection** of the room on the floors, drawn out into a soft upright streak, blurred by roughness and rippled by the panel normal map (panel grooves fade toward flat as they narrow below a few pixels, from Medium up, so they do not break into dashes). The white of the mirror image is held back and its colour is not, so pale walls stay soft while lasers and strips read clearly. |
| Auto | Starts on Low for touch devices and High for everything else, then watches the frame rate and steps down one tier at a time when it stays under 50 fps. Stepping down from Ultra switches the floor reflection off. It goes back up only if even Low turns out less than about 10% faster than where it began (the frame rate is capped, for example by an energy saver or a 48 Hz display, not by the GPU), and then stays there. |

Notes:

- Tier changes apply live to pixel ratio, post-processing, shadows, god rays and the floor reflection. Texture size, decor density, the number of Echo afterimages, the shadow-light count and the material model (standard vs physical, glass transmission) are fixed at load, so reload after changing the tier to get them.
- Thin glowing strips (block and glass edges, floor conduits, platform rails) keep a minimum on-screen width of about a pixel with their energy preserved (`render/LineWiden.js`), so they fade out with distance instead of breaking into dashes, also below Ultra, where SMAA is the only anti-aliasing.
- The walls are drawn two ways. The plates, their bevels, seams and bolts are in the wall shader, in world metres (`render/WallPlates.js`): one plate per 2.5 m up to the rail and 1.25 m rows above it, each 2.5 m cell either one plate or two halves, all box-filtered so they fade with distance instead of dashing; High and Ultra also tilt the shading across the bevels. The rails, posts (every 5 m), skirting and cornice are real geometry on every tier (`render/WallSteel.js`), one mesh and one draw call, cut round doors, signs, props and anything else against the wall; the shader paints the same steel underneath. Nothing about it collides. With `?debug=1` the look can be tuned live in `__echoDebug.game.view.mats.wall.userData.look`: `edge` is the bevel's top, bottom and side strength and the seam darkness; `finish` is the tone variation between plates, bolt strength, bevel tilt and the shade under the rail.
- The rooms are fitted out with equipment banks, twin vessels, wall displays, cabinets, server racks and bench units (`render/RoomFittings.js`, seeded per room and themed by room in `THEMES`). Every wall face that reaches the ceiling is used, the inner walls included: each stretch between two posts is a bay, about six in ten of them hold one group (never the same as next door, `MAX_GROUPS` at most per room), and the rest stay calm but for the odd console, vent, placard, crate or column. A pair of pipes runs high on one or two side walls and along the wall you face on entering, and drops into the banks and vessels; up to two cable trays hang between the lamps (`render/FittingRuns.js` turns both into one mesh per room). Their screens and dials move: graph lines travel, bar graphs and the vessels' sight glass rise and fall, needles swing and a few small lamps blink slowly. The kit material's vertex shader does it all from data stored per vertex in the model (`KIT_MOTION` in `render/PropKit.js`), with no extra draw calls, and it stops when the lab loses power. Nothing collides with any of it, so nothing a player can reach stands more than 0.3 m off its wall, and it keeps clear of doors, puzzle objects, lasers, pits, ledges, glass, the room signs and the exit door's brass roundels (`tests/roomFittings.test.js`). Crates, columns and everything bigger shade the floor round them.
- On every tier, lasers, plates, energy nodes, furnaces and lit bench edges colour the floor, walls, door frames and props around them. It is a top-down glow map (`render/GlowMap.js`) that the surface shaders read, with walls and benches casting shadows in it, worked out at the height of the floor, bench top or deck under each point, so no extra lights are drawn.
- The node in room 8 is a reactor (`render/ReactorView.js`): three rings turning like a gyroscope round a column of light that rises from the orb to a machine hung from the ceiling, lighting their metal as it goes. Starting it spins the rings up and flares the column, green across the room, while the lab's power fails; the column collapses as the blackout lands and the rings coast down in the red light.
- Room 4 has a wall clock over its laser cage (`render/ClockView.js`), 2.2 m across, whose single hand goes round once per 15 s Echo cycle, in step with the HUD timer. The ring round its dial is lit for the time left, blue, then red in the last three seconds, and green once the room is cleared; on a restart the hand flies back to the top. It is drawing only: nothing collides with it, it shows nothing the HUD does not, and the room's steel, trim, equipment, pipes and trays keep clear of it. A room gets one from `decor.clock: { wall, at, y }` in its config.
- Room 1 has an observation window in its left wall, by the pressure plate (`render/ControlRoomView.js`), with a small dim control room behind it: a desk with a warm lamp left on, a wall of screens and an empty chair that now and then swings a little, as if someone had just left. The big screen shows a live plan of the room, up being toward the window, with a white dot for you and a blue-violet one for each Echo; it shows nothing you cannot see. The control room has its own small shader (no lights, no shadows) and the pane is faint glass that reflects the ceiling lamps. It is drawing only: the wall a player meets is whole, and only what is drawn of it has the hole, which a plug of the same wall fills until the model has loaded. A room gets one from `decor.window: { wall, at, y }` in its config.
- Room 5 has a big ventilation fan high in its gate wall, straight ahead of the shuttle (`render/WallFanView.js`): a 2.2 m round opening in a square steel housing, a wire guard, and five blades going slowly round in front of a lit duct, their soft shadows turning in the faint light on the floor under it. It turns with the game's time, so it stands still while paused; its lamp fails with the lab's power and the blades turn on. It is drawing only: the hole is in what is drawn alone, filled by a plug till the model has loaded, the room's dressing keeps clear of it, and the steel post behind it stops at the housing and starts again above it. A room gets one from `decor.fan: { wall, at, y }` in its config.
- Room 6 has a Hunter dock in its right-hand wall as you come in (`render/HunterDockView.js`): two lit bays behind glass. In one a second Hunter hangs asleep in its clamps, frost on the pane; the other stands empty, its clamps open, its cables cut and the glass scratched, which is where the one on patrol came from. The sleeper breathes, shivers now and then, and stirs in its sleep when you stand at its glass, turning a little your way; it cannot wake or reach you, and it takes no notice of Echoes. It is drawing only, made like the window above: nothing collides or changes, nothing in the game reads it, and the room's dressing keeps clear of it. A room gets one from `decor.dock: { wall, at, y }` in its config.
- Room 2 has a crane under its ceiling (`render/CraneView.js`): a trolley on an I-beam that runs from the gate wall to the entrance wall, with a pallet and one of the lab's crates slung under it. Every so often it carries the load a few metres along the beam, a small amber lamp pulsing, and the load swings and settles. It starts when you first come in, so you see it move, and stops with a paused game. It is drawing only: nothing collides with it, nothing that hangs comes lower than 3.25 m (over the head of any jump there), and it tells you nothing. A room gets one from `decor.crane: { axis: 'z', at, from, to, stops }` in its config.
- Room 3's laser doorway has a vault door's surround on both faces of the wall (`render/VaultView.js`): a heavy charcoal frame with three toothed steel jaws and their locking bolts. While the laser is on the jaws are shut round the opening under a red line; when someone on the plate switches it off they slide back into the frame, their bolts running out through brass collars, over a channel lit in the green of an open door, and they slam shut again when it comes back. It only repeats what the laser shows: nothing collides with it and nothing of it comes into the opening. A room gets one from `decor.vault: { laser }` in its config, the laser in a 2.4 x 3.2 m doorway.
- Room 7 has an emblem of three woven rings on the wall right of its gate (`render/TriadView.js`), one ring for each of the three plates the gate wants held: left, right, and the top one for the plate behind the wall. A ring lights green from its foot up while its plate is held, by you or an Echo, and drains when it is let go, and the three-sided lens in the middle lights while all three are held. It only repeats what the plates, their wires and the gate show. It is drawing only: nothing collides with it, and it stands no more than 0.16 m off the wall, with the wall's rail running in behind it. A room gets one from `decor.triad: { wall, face, at, y, plates, door }` in its config (`face` for an inner wall).
- The escape chamber has a round skylight (`render/SkylightView.js`), the only daylight in the game: a pale shaft up from the ceiling, a steel frame with glazing bars, blue sky with drifting clouds past it, a beam down through it and a soft patch of sun, with the shadows of the bars, on the floor. The day is not the lab's power, so it goes on shining through the blackout and the red emergency, and you see it from the corridor. When you reach the middle of the room and the screen fades to white, the view tips up to the sky and rises through the shaft and out (`render/EscapeLook.js`), so that the sky fills the screen behind the results, the clouds still drifting. It is drawing only: your own look and the simulation are left alone, and nothing collides. A room gets one from `decor.skylight: { x, z, radius }` in its config.
- The pits in rooms 5 and 8 hold coolant, a dark liquid lit red from below, at the depth where a fall kills (`render/Coolant.js`). Its ripples are a sum of six waves (four on Low), and everything follows from them: the slope bends the reflections of the lamps, and the net of light in the liquid, on the pit walls and on the platforms below floor level is worked out by following the light back to the ripple that bent it. It reaches those surfaces through the same shader function as the glow map, so there are no extra lights or passes.
- The floors are unevenly worn (`render/FloorWear.js`): a 256px texture made at load holds dull patches and fine scuffs, read at two sizes so no repeat shows (one on Low). It changes the roughness and how brightly the floor mirrors the lamps, and on Ultra the room, but hardly the colour. Tune it live with `?debug=1` in `__echoDebug.game.view.mats.floor.userData.wear.uWearLook.value` (roughness, lamps, scuffs, tone).
- The light of the ceiling lamps, with three bounces, is worked out in advance and kept in one small file, `public/light/lab_light.bin` (`tools/bake_light.mjs`): soft pools under the lamps, walls that fall off toward corners and floor, shade under and beside the benches. It is a top-down map of the whole lab at 0.25 m with four 16-bit values per texel (the light on the surface facing up there, and on an upright one at three heights), and every lit surface of the lab reads it once per pixel (`render/LabLight.js`); the Echo, lamps, neon, lasers and glass do not. It only multiplies the light that is already there, never what a surface gives off, so the blackout and the emergency lighting work as before. Each room is scaled to the same average, so it moves light about rather than taking it away. Until the file has loaded, or if it cannot (offline, a browser without `DecompressionStream`, a file baked from other rooms), the lab looks as it would without it. The darker lower half of the walls and the other painted shade step back where the baked light does their work. With `?debug=1` all of it is live in `__echoDebug.game.view.mats.lab`: `uLightLook.value` is strength (0 off, 1 as baked; the game uses 1.8, so the pools read clearly), the share put on the lamps' direct light, warmth of the shaded parts and the darkest value; `uLightPaint.value` is the share kept of the lower half, the shade toward the floor, the cornice shade and the corner shade; `uLightPaint2.value` is that of the soft floor contact and the foot of the benches.
- All lit surfaces share a baked, per-room environment map for reflections. The lab is bright (white walls, pale floor, ceiling lamps), so colour carries meaning: lasers, plates and objectives are saturated HDR colours drawn with normal blending, and their emissives drive the bloom. A live laser is red with a thin, nearly white core down the middle of each wire and beam, which shows only where it is wide enough on screen to keep red on both sides.
- Debug overlay (`?debug`) shows the active tier, FPS and draw calls.

## Play on mobile

The game is landscape-only on a phone. Open it in Chrome or Safari, tap PLAY, and turn the phone sideways. In portrait a rotate screen covers the game and time stops.

| Touch | Action |
| --- | --- |
| Left stick | Move (push it to the edge to sprint) |
| Drag the right side | Look |
| Tap the right side | Interact |
| JUMP / USE / SPRINT | Jump, interact, sprint toggle |
| SWAP / FREEZE / EDIT | Echo abilities, when the room allows them |
| PAUSE / RESTART | Pause menu, restart the room |

In the timeline editor, tap the track to move the cursor, tap an edit, then APPLY. CLOSE returns to the game.

Deploy on Vercel by importing this repo. Use the Vite preset: build command `npm run build`, output directory `dist`. Open the Vercel URL on your phone and turn it sideways.

## How the Echo works

- The game records your position, view direction, movement state and every button press at 30 samples per second.
- When the 15 s cycle ends, an Echo spawns where you stood when that cycle began. It replays the cycle with interpolated movement and fires your button presses on the exact same tick.
- When the replay ends, the Echo **holds its final position**, so it keeps plates pressed for you.
- Each room has an Echo limit. When a new Echo would go over the limit, the oldest one dissolves.
- Echoes can't be hurt by lasers, but a door closing on one collapses it (a paradox).

## Echo abilities

- **Echo Swap (Q), from room 3:** aim at an Echo within 10 m and trade places with it. The Echo's whole remaining path, and every button press still to come, shifts by the distance you swapped. Walls and closed doors block line of sight, but glass and lasers don't. You can't swap into a laser, over a pit or into a wall. 3 s cooldown.
- **Echo Freeze (F), from room 4:** aim at an Echo within 12 m to stop it for 5 s. It keeps holding whatever it stands on, and everything it does afterwards happens 5 s later. One frozen Echo at a time, 8 s cooldown.
- **Echo Furnace, from room 5:** a floor device that is harmless to you but permanently destroys any Echo that walks into it, which switches the furnace on for good.
- **PARADOX:** a meter that appears once you start bending the timeline. Swaps, freezes, sacrifices and Echoes collapsed by doors all raise it. It never goes down during a run.

Rooms opt into abilities with `abilities: ['swap', 'freeze']` in their config. New objects: `furnace` (`pos`, `size`), `glass` boxes (block movement but not line of sight) and pulsing lasers (`pulse: { period, on, offset }`, with periods that divide 15 s). Glowing floor lines show which plate or switch powers which door.

## Phase 2 mechanics

- **Echo Hunter (room 6):** a slow sentinel that hunts moving Echoes. Sprinting, jumping and retracing an older Echo's route make a recording louder. A still or frozen Echo is silent. The Hunter can destroy Echoes and resets the room if it catches you. Its edges catch the light, pale at rest and red when it is roused. It looks like what it is doing: on patrol it is a closed black bud with one red slit, and the rings that close in on the floor around it mark how near you can come on foot (3 m) before it hears you; sprinting carries further (8 m). When it has something, the rings go and its eight blades snap open around a white-hot lens, turned toward its prey. If the noise stops, the blades fall part of the way shut and twitch while it searches. The blades fold in where a wall, door or laser is too close.
- **Timeline editing (room 7):** press T to pause and edit the newest Echo. Delete skips 2 seconds, Freeze holds it for 2 seconds, Reverse runs a 2-second section backward, and Restart jumps back to the selected timestamp. Rooms limit which edits exist and how many times they can be used.
- **Echo corruption (room 8):** rare authored and deterministic Paradox-driven visual glitches. Some authored glitches can briefly pause an Echo or repeat a press; random glitches never change puzzle outcomes.

Rooms opt into these with:

```js
hunter: { pos: [5.5, 5], patrol: [[5.5, 5], [5.5, -2.5]] },
edits: { delete: 1, freeze: 0, reverse: 0, restart: 1 },
corruption: [{ cycle: 2, at: 18.5, echo: 1, type: 'stare' }],
```

## Assets and build scripts

| Folder | What is in it |
| --- | --- |
| `public/models/` | `lab_kit.glb` (doors, plates, consoles, laser posts, energy nodes, the reactor's rings and crown, room 4's wall clock, room 5's ventilation fan, room 1's observation window and the control room behind it, room 6's Hunter dock, room 2's crane, room 3's vault door, room 7's rings, room 9's skylight, wall trim, the rooms' equipment with the joints of its pipes and trays, and small props), `echo.glb` (the Echo's suit, skeleton and animations) and `hunter.glb` |
| `public/textures/` | Baked floor, wall and ceiling maps (albedo, normal and occlusion-roughness-metal; the wall set is now worn by the benches), and the wall plates' albedo (`plate_albedo`, the one texture the walls read), each at 1k and 512px |
| `public/light/` | `lab_light.bin`, the baked light of the lab: a small header (size, origin, texel size, a fingerprint of what it was baked from), then the map, row-differenced and deflated |
| `docs/concepts/` | The concept pictures the look is built from |
| `tools/` | The scripts that make the models, textures and baked light |

Everything in `public/` is made by those scripts, so it can be rebuilt after a change:

```bash
blender --background --factory-startup --python tools/build_lab_kit.py   # Blender 5.2; writes the kit and checks the triangle budgets
blender --background --factory-startup --python tools/build_echo.py      # rebuilds the Echo's suit on its skeleton and animations; add -- --preview DIR for renders
blender --background --factory-startup --python tools/build_hunter.py    # the Hunter; also takes -- --preview DIR
python tools/bake_surfaces.py                                            # needs Pillow and NumPy; writes the textures (or name kinds: floor wall ceiling plate)
node tools/bake_light.mjs                                                # about half a minute; writes public/light/lab_light.bin (--verbose for the steps)
```

Bake the light again after any change to a room's walls, blocks, floors or ceiling lamps, or to the bake itself: `tests/lightData.test.js` compares the file's fingerprint and a fresh bake of one room with the file, and fails until it is redone.

## Project structure

```
src/
  main.js                 entry point
  core/                   Game (state machine), loadSequence + LoadProgress (the order and the bar of the load), gpu (which card it runs on), Simulation (headless 60 Hz), FixedLoop, Input, EventBus, Stats, config
  physics/                AABB collision (circle vs box, ground/ceiling probes), PhysicsWorld
  player/                 Player controller, interaction targeting
  echo/                   EchoRecorder, EchoTrack (interpolation), Echo (replay), EchoManager, EchoView + EchoMaterial (hologram shader)
  puzzle/                 Logic expressions (all/any/not/count/sync/latch), Puzzle, Room, RoomManager, LabLayout
  objects/                PressurePlate, Switch, TimedButton, Door, MovingPlatform, Laser, EnergyNode, Trigger
  rooms/                  room01..room08 + escape chamber (declarative configs) and helpers
  render/                 Renderer, Quality (graphics tiers), PostFX + PostEffects (bloom, SSAO, tone map, grade), Warmup (builds the shader programs while loading), SceneView, Materials, LabSurfaces (texture maps), LabMap (contact shading and lamp reflections), LabLight (loads the baked light and reads it in the shaders), LightFile (the baked light's file and the maths shared with the baker), LightBake (the baker itself, used by the tool and the tests and not shipped with the game), GlowMap (coloured light around lasers, plates and nodes), Coolant (the liquid in the pits and the light it throws), FloorWear (dull patches and scuffs), FloorReflector (Ultra planar reflection), LineWiden (sub-pixel line fade), EnergyMaterials, EchoModel (rigged character), HunterView (HunterModel, HunterPose, HunterMaterial), RoomBuilder (instanced geometry), CeilingPanels, WallPlates (the walls' plate layout and shader), WallSteel (rails, posts, skirting, cornice), RoomTrim (brass studs, clamps, roundels, brackets), Conduits (where the floor wires run), RoomKeepOuts (what every room leaves clear), RoomFittings (where the equipment, pipes and trays go), FittingRuns (the pipes' and trays' geometry), LabDecor, PropKit (the lab kit's shared material), ObjectViews + LaserViews + EnergyViews, ReactorView (room 8's machine), ClockView (room 4's wall clock), ControlRoomView (room 1's window and the control room behind it), HunterDockView (room 6's Hunter dock; HunterDock is its sizes), CraneView (room 2's crane), WallFanView (room 5's ventilation fan; WallFan is its sizes and the hole), VaultView (room 3's vault door), TriadView (room 7's emblem of rings), SkylightView (room 9's skylight; Skylight is its sizes and the hole in the ceiling), EscapeLook (the look up at it), LightRig, LabEnvironment, LightCones, HeightFog, GodRaySources, Particles, CameraShake, EndingFX
  audio/                  AudioManager, MusicSequencer, Synth (procedural Web Audio)
  ui/                     UI (menus, HUD), LoadingScreen, Settings (localStorage), Tutorial
  debug/                  Autopilot, scripted solutions, DebugHooks
tests/                    Vitest suites
public/                   models, baked textures and baked light
tools/                    the scripts that build them (bake_light.mjs bakes the light)
docs/concepts/            concept pictures
```

The simulation never imports Three.js. Rendering, audio and UI subscribe to simulation events, so the game logic runs identically in Node, which is how the tests play through every room.

### Adding a room

1. Create `src/rooms/roomNN.js` exporting a config: size, `entranceX`/`exitX`, walls built with `wallX`/`wallZ`/`block`, objects, and logic such as `opensWhen: all(['plateA', 'plateB'])`.
2. Insert it into `ROOM_CONFIGS` in `src/rooms/index.js`. The layout, corridor, exit door, entry trigger and visuals are generated automatically.
3. Optionally add a scripted solution to `src/debug/solutions.js` so the tests prove the room can be solved.

## Tests

`npm test` covers Echo Swap (path offset, blink frames, line of sight, hazards, cooldown), Echo Freeze (exact event delay, plate holding, one-at-a-time), the furnace, Paradox, collision, movement, echo recording, echo replay (interpolation, yaw wrap-around, exactly-once events), interaction replay, paradox collapse, logic (including `sync` window edges), puzzle objects, room reset and death, room transitions and the ending. It also runs a **headless playthrough of every room** using the scripted solutions, checks that rooms 1, 3 and 4 can't be solved alone, and plays the whole game from start to escape. It also checks the parts of the rendering that need no GPU (model and door geometry, the Echo and Hunter views, the ending), the baked light (the physics of the bake, its file, that the file matches the rooms, how the shaders read it) and the style rules that keep the title card and the title buttons readable.

## Debug hooks

On the dev server, or on any build with `?debug=1` in the URL, `window.__echoDebug` is available in the browser console:

- `goto(n)` jumps to room n.
- `skip()` skips the current room.
- `solve(n)` watches the scripted solution play live.
- `reset()` restarts the current room.
- `state()` returns a snapshot of the game state.
- `timeScale(x)` speeds up or slows down the simulation.
- `god(true)` makes lasers harmless.
- `spawnEcho()` ends the current cycle immediately.
- `bench(opts?)` and `profile(opts?)` are the GPU profiler (below).

`?debug=1` also shows an FPS and draw-call overlay.

### GPU profiler (`__echoDebug.bench()`)

Open the game with `?debug` in the URL, open the browser devtools console and run:

```js
await __echoDebug.bench()                      // current room: every tier + each feature switched off in turn (~2 min)
await __echoDebug.bench({ rooms: [1, 5, 8] })  // several rooms (slower)
await __echoDebug.profile()                    // just a per-pass breakdown of the current settings (~5 s)
```

It prints `console.table`s and returns the numbers as JSON (also in `window.__echoBenchResult`; `copy(JSON.stringify(__echoBenchResult))` puts it on the clipboard). It times every composer pass, the post effects, the shadow-map render and the floor reflection with `EXT_disjoint_timer_query_webgl2` (real GPU time); without that extension it falls back to `performance.now()` around `gl.finish()` and says so. Leave the tab in the foreground while it runs. Tiers higher than the one the page booted with are approximate (materials and shadow lights are fixed at boot), so for exact numbers choose the tier in Settings and reload first. Your tier, pixel ratio and room are restored afterwards.

## Credits

The models, textures and baked light are made by the scripts in this repo (see Assets and build scripts); the Hunter is modelled from the pictures in `docs/concepts/`.

The Echo's skeleton and animations are those of the CC0 Animated Men character by [Quaternius](https://quaternius.com/packs/animatedmen.html); the suit on them is this repo's own. CC0 does not require credit; this line is here so the source of the model is clear.
