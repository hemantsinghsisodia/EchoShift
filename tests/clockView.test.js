import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial, KIT_KINDS } from '../src/render/PropKit.js';
import { createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { CLOCK, CLOCK_PARTS, ClockView, clockBox, clockPlace, clockState, ringLit } from '../src/render/ClockView.js';
import { SceneView } from '../src/render/SceneView.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials, energyShared } from '../src/render/EnergyMaterials.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { KIT_CATALOG, planRoom, decorFootprint, mulberry32 } from '../src/render/LabDecor.js';
import { buildRunGeometry } from '../src/render/FittingRuns.js';
import { fixedKeepOuts } from '../src/render/RoomKeepOuts.js';
import { TRIM_PARTS, roomArea, roomTrim } from '../src/render/RoomTrim.js';
import { wallSteel } from '../src/render/WallSteel.js';
import { TIERS } from '../src/render/Quality.js';
import { UI } from '../src/ui/UI.js';
import { Simulation } from '../src/core/Simulation.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { COLORS, CYCLE_SECONDS, CYCLE_TICKS, PLAYER, TICK_RATE, WALL_THICKNESS } from '../src/core/config.js';

const TAU = 2 * Math.PI;
const FRAME = 1 / TICK_RATE;

let kit;

beforeAll(async () => {
  const data = fs.readFileSync('public/models/lab_kit.glb');
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(buffer, '', resolve, reject));
  kit = createPropKit(gltf);
});

const baseCtx = () => ({
  mats: createMaterials(TIERS.high),
  geos: createGeometries(),
  energy: createEnergyMaterials(COLORS),
  ...createNodeConeMaterials(),
});

/** A kit that lacks `name`, as an older or damaged file would. */
const without = (name) => ({
  has: (n) => n !== name && kit.has(n),
  geometry: (n) => (n === name ? null : kit.geometry(n)),
  anchor: (n) => (n === name ? null : kit.anchor(n)),
  merged: (key, build) => kit.merged(key, build),
});

/** Room 4 of a fresh game, with its clock. */
const stage = (ctx = { ...baseCtx(), kit, kitMaterial: createKitMaterial() }) => {
  const sim = new Simulation();
  sim.roomManager.begin(3);
  const room = sim.rooms[3];
  const view = new ClockView(sim, room, ctx);
  view.update(0, 1, FRAME);
  return { sim, room, ctx, view };
};

const run = (sim, ticks) => {
  for (let i = 0; i < ticks; i++) sim.step();
};

/** Frames at 60 Hz with the simulation running. */
const play = ({ sim, view }, ticks) => {
  for (let i = 0; i < ticks; i++) {
    sim.step();
    view.update(0, 1, FRAME);
  }
};

/** How far one angle is from another, the short way round. */
const apart = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

/** The HUD's own update, writing into stand-ins for its elements. */
function hud() {
  const ui = Object.create(UI.prototype);
  const el = () => ({ style: {} });
  const names = ['cycle', 'ring', 'time', 'echoCount', 'pips', 'prompt', 'promptText', 'crosshair'];
  Object.assign(ui, { cache: {}, el: Object.fromEntries(names.map((name) => [name, el()])) });
  ui.updateAbilities = ui.updateParadox = () => {};
  return (sim) => {
    vi.stubGlobal('document', { body: { classList: { contains: () => false } } });
    try {
      ui.update(sim);
    } finally {
      vi.unstubAllGlobals();
    }
    const ringLength = 2 * Math.PI * 42;
    return {
      classes: ui.el.cycle.className.split(' '),
      seconds: parseFloat(ui.el.time.innerHTML),
      /** The share of the HUD's ring that is used up. */
      used: parseFloat(ui.el.ring.style.strokeDashoffset) / ringLength,
    };
  };
}

describe('clock and HUD', () => {
  it('agree at every tick of a whole cycle and across the wrap', () => {
    const set = stage();
    const { sim, room, view } = set;
    const show = hud();
    let warned = 0;
    for (let i = 0; i < CYCLE_TICKS + 200; i++) {
      play(set, 1);
      const left = sim.cycleRemaining / CYCLE_SECONDS;
      const state = clockState(sim, room);
      expect(state.left, `tick ${i}`).toBeCloseTo(left, 12);
      expect(state.turn).toBeCloseTo(1 - left, 12);
      expect(view.ring.material.userData.left.value, `tick ${i}`).toBeCloseTo(left, 12);
      // No lag ever starts, the wrap included, so the hand is exactly where the cycle is.
      expect(view.lag, `tick ${i}`).toBe(0);
      expect(apart(view.hand.rotation.z, -(1 - left) * TAU), `tick ${i}`).toBeLessThan(1e-9);
      const shown = show(sim);
      expect(shown.used).toBeCloseTo(state.turn, 3);
      expect(Math.abs(shown.seconds - state.left * CYCLE_SECONDS)).toBeLessThan(0.051);
      expect(state.mode === 'warn', `tick ${i}`).toBe(shown.classes.includes('warn'));
      expect(state.mode).not.toBe('done');
      warned += state.mode === 'warn';
    }
    // The last three seconds of the one full cycle.
    expect(warned).toBe(3 * TICK_RATE);
    expect(sim.stats.echoesCreated).toBe(1);
  });

  it('starts no lag at the wrap however many ticks a frame covers', () => {
    for (const ticks of [2, 3, 8]) {
      const { sim, view } = stage();
      run(sim, CYCLE_TICKS - 20);
      view.update(0, 1, 20 * FRAME);
      for (let i = 0; i < 20; i++) {
        run(sim, ticks);
        view.update(0, 1, ticks * FRAME);
        expect(view.lag).toBe(0);
        expect(apart(view.hand.rotation.z, -(sim.cycleTick / CYCLE_TICKS) * TAU)).toBeLessThan(1e-9);
      }
      expect(sim.stats.echoesCreated).toBe(1);
    }
  });

  it('turns red exactly three seconds from the end', () => {
    const { sim, room } = stage();
    run(sim, CYCLE_TICKS - 3 * TICK_RATE - 1);
    expect(clockState(sim, room).mode).toBe('run');
    sim.step();
    expect(sim.cycleRemaining).toBe(3);
    expect(clockState(sim, room).mode).toBe('warn');
  });

  it('writes into what it is given', () => {
    const { sim, room } = stage();
    const out = {};
    expect(clockState(sim, room, out)).toBe(out);
    expect(out).toEqual({ turn: 0, left: 1, mode: 'run' });
  });
});

describe('clock outside a running cycle', () => {
  const settle = (view) => {
    for (let i = 0; i < 30; i++) view.update(0, 1, FRAME);
  };
  const atTop = ({ view }) => {
    expect(view.lag).toBe(0);
    expect(apart(view.hand.rotation.z, 0)).toBeLessThan(1e-9);
    expect(view.ring.material.userData.left.value).toBe(1);
  };
  const colour = ({ view }) => view.ring.material.color.getHex();
  const strip = ({ ctx }, name) => ctx.mats[name].userData.baseColor.getHex();

  it('stands at the top in green once the room is cleared', () => {
    const set = stage();
    const { sim, room, view } = set;
    play(set, 400);
    expect(colour(set)).toBe(strip(set, 'blue'));
    sim.roomManager.complete(room);
    expect(clockState(sim, room)).toEqual({ turn: 0, left: 1, mode: 'done' });
    view.update(0, 1, FRAME);
    // The light is full at once; the hand is still on its way back.
    expect(view.ring.material.userData.left.value).toBe(1);
    expect(colour(set)).toBe(strip(set, 'green'));
    expect(view.lag).toBeGreaterThan(0.1);
    settle(view);
    atTop(set);
  });

  it('stands at the top while another room is current, green if it is cleared', () => {
    const set = stage();
    const { sim, room, view } = set;
    play(set, 400);
    sim.roomManager.begin(2);
    settle(view);
    atTop(set);
    expect(clockState(sim, room).mode).toBe('run');
    expect(colour(set)).toBe(strip(set, 'blue'));
    room.complete = true;
    expect(clockState(sim, room)).toEqual({ turn: 0, left: 1, mode: 'done' });
    view.update(0, 1, FRAME);
    expect(colour(set)).toBe(strip(set, 'green'));
  });

  it('wears the red of the lab’s strips in the last seconds', () => {
    const set = stage();
    play(set, CYCLE_TICKS - 60);
    expect(colour(set)).toBe(strip(set, 'red'));
  });
});

describe('the hand after a jump', () => {
  it('flies back within 0.4 s of a restart and ends exactly', () => {
    const set = stage();
    const { sim, view } = set;
    play(set, 420);
    const before = view.hand.rotation.z;
    expect(sim.restartRoom()).toBe(true);
    let last = 420 / CYCLE_TICKS;
    let frames = 0;
    do {
      view.update(0, 1, FRAME);
      // Always backwards, never past the top.
      expect(view.lag).toBeLessThan(last);
      expect(view.lag).toBeGreaterThanOrEqual(0);
      expect(view.hand.rotation.z).toBeCloseTo(-view.lag * TAU, 9);
      if (frames === 0) expect(view.hand.rotation.z - before).toBeLessThan(0.5 * -before);
      // The light does not wait for the hand.
      expect(view.ring.material.userData.left.value).toBe(1);
      last = view.lag;
      frames++;
    } while (view.lag !== 0 && frames < 60);
    expect(view.lag).toBe(0);
    expect(frames * FRAME).toBeLessThanOrEqual(0.4);
    expect(frames * FRAME).toBeGreaterThan(0.15);
    expect(view.hand.rotation.z).toBeCloseTo(0, 12);
  });

  it('rides on the new cycle while it catches up', () => {
    const set = stage();
    const { sim, view } = set;
    play(set, 800);
    sim.restartRoom();
    play(set, 30);
    expect(view.lag).toBe(0);
    expect(view.hand.rotation.z).toBeCloseTo(-(30 / CYCLE_TICKS) * TAU, 12);
  });

  it('flies back from late in a cycle as well, and leaves a hair’s breadth to snap', () => {
    const late = stage();
    play(late, CYCLE_TICKS - 60);
    late.sim.restartRoom();
    late.view.update(0, 1, FRAME);
    expect(late.view.lag).toBeGreaterThan(0.6);
    const barely = stage();
    play(barely, 6);
    barely.sim.restartRoom();
    barely.view.update(0, 1, FRAME);
    expect(barely.view.lag).toBe(0);
  });

  it('holds still while no time passes', () => {
    const set = stage();
    const { sim, view } = set;
    play(set, 420);
    const held = view.hand.rotation.z;
    for (let i = 0; i < 5; i++) view.update(0, 1, 0);
    expect(view.hand.rotation.z).toBe(held);
    sim.restartRoom();
    for (let i = 0; i < 50; i++) {
      view.update(0, 1, 0);
      expect(apart(view.hand.rotation.z, held)).toBeLessThan(1e-9);
    }
    view.update(0, 1, FRAME);
    expect(apart(view.hand.rotation.z, held)).toBeGreaterThan(0.1);
  });
});

/** Where the far end of the hand is, in the world. */
function tipOf(view) {
  view.group.updateMatrixWorld(true);
  const position = view.hand.geometry.getAttribute('position');
  let tip = new THREE.Vector3(0, -Infinity, 0);
  for (let i = 0; i < position.count; i++) {
    const p = new THREE.Vector3().fromBufferAttribute(position, i);
    if (p.y > tip.y) tip = p;
  }
  return tip.applyMatrix4(view.hand.matrixWorld);
}

describe('the clock in room 4', () => {
  it('hangs on the west wall where the room says, facing into the room', () => {
    const { room, view } = stage();
    expect(room.cfg.decor.clock).toEqual({ wall: 'west', at: 1.5, y: 3.72 });
    const face = -(room.w / 2 - WALL_THICKNESS / 2);
    expect(view.group.position.toArray()).toEqual([room.origin.x + face, 3.72, room.origin.z + 1.5]);
    view.group.updateMatrixWorld(true);
    const out = new THREE.Vector3(0, 0, 1).transformDirection(view.group.matrixWorld);
    expect(out.x).toBeCloseTo(1, 12);
    expect(out.z).toBeCloseTo(0, 12);
  });

  it('can hang on any wall, always facing into the room', () => {
    for (const wall of ['west', 'east', 'north', 'south']) {
      const room = { w: 12, d: 20, cfg: { decor: { clock: { wall, at: 2, y: 3 } } } };
      const { x, y, z, rotY } = clockPlace(room);
      const [nx, nz] = [Math.sin(rotY), Math.cos(rotY)];
      expect(y).toBe(3);
      expect(Math.abs(nx) > 0.5 ? z : x, wall).toBe(2);
      // On the wall's inner face, with the room's middle ahead of it.
      expect(Math.abs(Math.abs(nx) > 0.5 ? x : z), wall).toBeCloseTo((Math.abs(nx) > 0.5 ? 12 : 20) / 2 - WALL_THICKNESS / 2, 12);
      expect(-x * nx - z * nz, wall).toBeGreaterThan(0);
      const { min, max } = clockBox(room);
      for (const [i, half] of [[0, 6], [2, 10]]) {
        expect(min[i]).toBeGreaterThanOrEqual(-half);
        expect(max[i]).toBeLessThanOrEqual(half);
      }
      expect([max[0] - min[0], max[2] - min[2]].sort()[0]).toBeCloseTo(CLOCK.depth, 12);
    }
    expect(clockPlace({ w: 12, d: 20, cfg: {} })).toBeNull();
    expect(clockBox({ w: 12, d: 20, cfg: {} })).toBeNull();
  });

  it('goes clockwise as seen from inside the room, three o’clock a quarter of the way', () => {
    const set = stage();
    const { view } = set;
    const centre = view.group.position;
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 50);
    camera.position.set(centre.x + 5, centre.y, centre.z);
    camera.lookAt(centre);
    camera.updateMatrixWorld(true);
    const seen = [];
    for (let quarter = 0; quarter < 4; quarter++) {
      const p = tipOf(view).project(camera);
      seen.push([Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100].map((v) => Math.sign(v) + 0));
      play(set, CYCLE_TICKS / 4);
    }
    // Up, right, down, left.
    expect(seen).toEqual([[0, 1], [1, 0], [0, -1], [-1, 0]]);
  });

  it('points to the viewer’s right, world -z, a quarter of the way round', () => {
    const set = stage();
    play(set, CYCLE_TICKS / 4);
    const tip = tipOf(set.view).sub(set.view.group.position);
    expect(tip.z).toBeLessThan(-0.5);
    expect(Math.abs(tip.y)).toBeLessThan(0.02);
  });

  it('draws three meshes: the solid two in the kit material, casting shadows, and the ring in its own', () => {
    const { ctx, view } = stage();
    const meshes = [];
    view.group.traverse((o) => o.isMesh && meshes.push(o));
    expect(meshes).toHaveLength(3);
    const solid = meshes.filter((m) => m.material === ctx.kitMaterial);
    expect(solid).toEqual([view.case, view.hand]);
    for (const m of solid) expect([m.castShadow, m.receiveShadow]).toEqual([true, true]);
    expect([view.ring.castShadow, view.ring.receiveShadow]).toEqual([false, false]);
    expect(view.ring.material.isMeshBasicMaterial).toBe(true);
    expect(view.ring.geometry).toBe(kit.geometry('clock_ring_state'));
  });

  it('disposes of its own material and leaves the kit’s geometry', () => {
    const { view } = stage();
    const gone = vi.fn();
    view.ring.material.addEventListener('dispose', gone);
    const kept = vi.fn();
    for (const m of [view.case, view.hand, view.ring]) m.geometry.addEventListener('dispose', kept);
    view.dispose();
    expect(gone).toHaveBeenCalledTimes(1);
    expect(kept).not.toHaveBeenCalled();
  });
});

describe('the ring of light', () => {
  const WIDTH = 0.004;

  it('is whole at the start and gone at the end, with no hairline left at the top', () => {
    for (const s of [-0.5, -0.25, -WIDTH / 4, 0, WIDTH / 4, 0.3, 0.5, 0.999, 1]) {
      expect(ringLit(s, WIDTH, 1), `${s}`).toBeCloseTo(1, 9);
      expect(ringLit(s, WIDTH, 0), `${s}`).toBeCloseTo(0, 9);
    }
  });

  it('lights the arc from the hand on to the top, its edges antialiased', () => {
    // A quarter left: lit from nine o'clock to twelve. s runs clockwise from the top, either way round.
    for (const s of [0.8, 0.9, -0.1, -0.2]) expect(ringLit(s, WIDTH, 0.25)).toBeCloseTo(1, 9);
    for (const s of [0.1, 0.5, 0.7, -0.5, -0.3]) expect(ringLit(s, WIDTH, 0.25)).toBeCloseTo(0, 9);
    // Half a pixel on each edge: at the hand and at the top.
    for (const s of [0.75, -0.25, 0, 1]) expect(ringLit(s, WIDTH, 0.25)).toBeCloseTo(0.5, 9);
  });

  it('lights as much of the circle as there is time left', () => {
    for (const left of [0, 0.001, 0.2, 0.5, 0.77, 0.999, 1]) {
      let sum = 0;
      for (let i = 0; i < 1000; i++) sum += ringLit(i / 1000 - 0.5, 0.001, left);
      expect(sum / 1000).toBeCloseTo(left, 3);
    }
  });

  it('is worked out that way in the shader, in the lab’s power, the spent part a dim trace', () => {
    const { view } = stage();
    const { material } = view.ring;
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: THREE.ShaderLib.basic.fragmentShader };
    material.onBeforeCompile(shader, null);
    expect(shader.uniforms.uLeft).toBe(material.userData.left);
    expect(shader.uniforms.uPower).toBe(energyShared.uPower);
    expect(shader.vertexShader).toContain('vClock = position.xy;');
    expect(shader.fragmentShader).toContain('floor(u) * uLeft + max(fract(u) - (1.0 - uLeft), 0.0)');
    // The width of a pixel comes from the position, which has no seam, not from the angle.
    expect(shader.fragmentShader).toContain('fwidth(vClock)');
    expect(shader.fragmentShader).toContain('mix(0.025, 1.0, lit) * uPower');
    expect(material.customProgramCacheKey()).toBe('clock-ring');
    // Fogged like the lab's strips.
    expect(material.fog).toBe(true);
    expect(shader.fragmentShader).toContain('#include <fog_fragment>');
  });
});

/** The faces of a part, each with its corners and the look they wear. */
function faces(name) {
  const g = kit.geometry(name);
  const position = g.getAttribute('position');
  const kind = g.getAttribute('aKind');
  return Array.from({ length: g.index.count / 3 }, (_, f) => {
    const corners = [0, 1, 2].map((k) => g.index.getX(3 * f + k));
    return { kind: kind.getX(corners[0]), points: corners.map((i) => new THREE.Vector3().fromBufferAttribute(position, i)) };
  });
}

const points = (name) => faces(name).flatMap((f) => f.points);

/** Seconds into the cycle at a point of the dial: clockwise from the top, as seen from the front. */
const secondAt = (p) => ((Math.atan2(p.x, p.y) / TAU + 1) % 1) * CYCLE_SECONDS;
const spot = (second, r) => [Math.sin((second / CYCLE_SECONDS) * TAU) * r, Math.cos((second / CYCLE_SECONDS) * TAU) * r];

/** What is seen looking straight at the clock at `(x, y)`: the nearest face's look and depth. */
function look(names, x, y) {
  const material = new THREE.MeshBasicMaterial();
  const meshes = names.map((name) => new THREE.Mesh(kit.geometry(name), material));
  const ray = new THREE.Raycaster(new THREE.Vector3(x, y, 1), new THREE.Vector3(0, 0, -1));
  const [hit] = ray.intersectObjects(meshes, false);
  return hit ? { kind: hit.object.geometry.getAttribute('aKind').getX(hit.face.a), z: hit.point.z } : null;
}

describe('the clock model', () => {
  const { Kit_Metal: METAL, Kit_Paint: PAINT, Kit_Brass: BRASS, Kit_Orange: ORANGE, Kit_State: STATE } = KIT_KINDS;

  it('has its three parts within their triangle budgets', () => {
    expect(CLOCK_PARTS).toEqual(['clock_case', 'clock_hand', 'clock_ring_state']);
    for (const [i, budget] of [1100, 200, 200].entries()) {
      const name = CLOCK_PARTS[i];
      expect(kit.has(name), name).toBe(true);
      expect(kit.geometry(name).index.count / 3, name).toBeLessThanOrEqual(budget);
    }
  });

  it('stays within its radius and depth, standing on the wall', () => {
    expect(CLOCK).toEqual({ radius: 1.1, depth: 0.16 });
    for (const name of CLOCK_PARTS) {
      for (const p of points(name)) {
        expect(Math.hypot(p.x, p.y), name).toBeLessThanOrEqual(CLOCK.radius + 1e-5);
        expect(p.z, name).toBeGreaterThanOrEqual(-1e-5);
        expect(p.z, name).toBeLessThanOrEqual(CLOCK.depth + 1e-5);
      }
    }
    expect(Math.max(...points('clock_case').map((p) => Math.hypot(p.x, p.y)))).toBeCloseTo(CLOCK.radius, 3);
  });

  it('is a charcoal body, a brass bezel, a recessed channel and a pale dial, from the outside in', () => {
    const at = (r) => look(['clock_case'], ...spot(1.6, r));
    expect(at(1.05).kind).toBe(METAL);
    expect(at(0.97).kind).toBe(BRASS);
    expect(at(0.86).kind).toBe(METAL);
    expect(at(0.4).kind).toBe(PAINT);
    // The channel lies deeper than the bezel outside it and the lip inside it, the dial under that lip.
    expect(at(0.86).z).toBeLessThan(at(0.97).z - 0.04);
    expect(at(0.86).z).toBeLessThan(at(0.4).z);
    expect(at(0.4).z).toBeLessThan(at(0.79).z);
  });

  it('lays the glowing ring in the channel, proud of its floor and dark on both sides', () => {
    const ring = points('clock_ring_state');
    const radii = ring.map((p) => Math.hypot(p.x, p.y));
    const [inner, outer] = [Math.min(...radii), Math.max(...radii)];
    expect(outer - inner).toBeGreaterThan(0.04);
    expect(new Set(ring.map((p) => p.z.toFixed(4))).size).toBe(1);
    for (let second = 0.1; second < CYCLE_SECONDS; second += 0.7) {
      const seen = (r) => look(['clock_case', 'clock_ring_state'], ...spot(second, r));
      const lit = seen((inner + outer) / 2);
      expect(lit.kind, `${second}`).toBe(STATE);
      for (const r of [inner - 0.006, outer + 0.006]) {
        expect(seen(r).kind, `${second} at ${r}`).toBe(METAL);
        expect(seen(r).z).toBeLessThan(lit.z - 0.004);
      }
    }
  });

  it('marks fifteen seconds, the fives long', () => {
    const at = (second, r) => look(['clock_case'], ...spot(second, r)).kind;
    for (let second = 0; second < CYCLE_SECONDS; second++) {
      expect(at(second, 0.66), `${second} s`).toBe(METAL);
      expect(at(second + 0.5, 0.66), `after ${second} s`).toBe(PAINT);
      expect(at(second, 0.58), `inward at ${second} s`).toBe(second % 5 === 0 ? METAL : PAINT);
    }
  });

  it('bands the last three seconds in orange, on the left of the top', () => {
    const orange = faces('clock_case').filter((f) => f.kind === ORANGE);
    expect(orange.length).toBeGreaterThan(4);
    for (const { points: corners } of orange) {
      for (const p of corners) {
        // The top is both 0 and 15 s.
        const second = secondAt(p) < 1 ? secondAt(p) + CYCLE_SECONDS : secondAt(p);
        expect(second).toBeGreaterThanOrEqual(12 - 1e-3);
        expect(second).toBeLessThanOrEqual(CYCLE_SECONDS + 1e-3);
      }
    }
    const at = (second) => look(['clock_case'], ...spot(second, 0.74)).kind;
    for (let second = 0.25; second < CYCLE_SECONDS; second += 0.5) expect(at(second), `${second} s`).toBe(second > 12 ? ORANGE : PAINT);
    expect(spot(13.5, 1)[0]).toBeLessThan(0);
  });

  it('has a bold hand pointing up, long enough to reach the marks, with a short tail', () => {
    const hand = points('clock_hand');
    const ys = hand.map((p) => p.y);
    expect(Math.max(...ys)).toBeGreaterThan(0.62);
    expect(Math.min(...ys)).toBeLessThan(-0.12);
    expect(Math.min(...ys)).toBeGreaterThan(-0.3);
    // Charcoal, under a brass cap.
    expect(look(['clock_hand'], 0, 0.3).kind).toBe(METAL);
    expect(look(['clock_hand'], 0, 0).kind).toBe(BRASS);
    // About 11 cm across near the root, to read from the gates 15 m away.
    let width = 0;
    while (look(['clock_hand'], width / 2 + 0.001, 0.09)) width += 0.002;
    expect(width).toBeGreaterThan(0.09);
    expect(width).toBeLessThan(0.13);
  });

  it('turns the hand just in front of everything on the dial', () => {
    const hand = points('clock_hand');
    const back = Math.min(...hand.map((p) => p.z));
    const reach = Math.max(...hand.map((p) => Math.hypot(p.x, p.y)));
    const under = points('clock_case').filter((p) => Math.hypot(p.x, p.y) <= reach);
    expect(under.length).toBeGreaterThan(20);
    for (const p of under) expect(p.z).toBeLessThan(back - 0.002);
    expect(back - look(['clock_case'], ...spot(2.5, 0.4)).z).toBeLessThan(0.03);
  });
});

const box3 = ({ min, max }) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));
/** Whether two boxes overlap by more than a touch. */
const meets = (a, b) => ['x', 'y', 'z'].every((k) => a.min[k] < b.max[k] - 1e-4 && a.max[k] > b.min[k] + 1e-4);

/** The clock's box of a room in world metres. */
const worldBox = (room) => box3(clockBox(room)).translate(new THREE.Vector3(room.origin.x, 0, room.origin.z));

function runBox({ n: [nx, nz], at, from, to, y0, y1, depth }) {
  const out = at + (nx + nz) * depth;
  const [a, b] = [Math.min(at, out), Math.max(at, out)];
  return box3(nx ? { min: [a, y0, from], max: [b, y1, to] } : { min: [from, y0, a], max: [to, y1, b] });
}

/** Everything a room is dressed with, as boxes in world metres with a name each. */
function dressing(room, density) {
  const { origin, h, cfg } = room;
  const shift = new THREE.Vector3(origin.x, 0, origin.z);
  const out = [];
  const plan = planRoom(room, KIT_CATALOG, mulberry32(cfg.id), { density });
  for (const piece of plan.pieces) {
    const spec = KIT_CATALOG[piece.name];
    const { minX, maxX, minZ, maxZ } = decorFootprint(piece, spec);
    const [y0, y1] = spec.slot === 'ceiling' ? [h - spec.hang, h] : [piece.y + (spec.bottom ?? 0), piece.y + spec.top];
    out.push([piece.name, box3({ min: [minX, y0, minZ], max: [maxX, y1, maxZ] }).translate(shift)]);
  }
  for (const element of plan.elements) {
    const geometry = buildRunGeometry(kit, [element]);
    geometry.computeBoundingBox();
    out.push([element.group, geometry.boundingBox.clone().translate(shift)]);
  }
  for (const lamp of ceilingPanels(room.bounds)) {
    const [hw, hd] = [lamp.w / 2, lamp.d / 2];
    out.push(['lamp', box3({ min: [lamp.x - hw, h - 0.06, lamp.z - hd], max: [lamp.x + hw, h, lamp.z + hd] })]);
  }
  for (const run of wallSteel(roomArea(room))) out.push([run.kind, runBox(run)]);
  for (const item of roomTrim(room)) {
    const { w, h: tall, d } = TRIM_PARTS[item.name];
    const k = item.scale ?? 1;
    const [nx, nz] = item.n;
    const half = new THREE.Vector3(nx ? d / 2 : (w * k) / 2, (tall * k) / 2, nz ? d / 2 : (w * k) / 2);
    const middle = new THREE.Vector3(item.x + (nx * d) / 2, item.y, item.z + (nz * d) / 2);
    out.push([item.name, new THREE.Box3(middle.clone().sub(half), middle.clone().add(half))]);
  }
  return out;
}

/** A fresh game whose room 4 hangs its clock somewhere else. */
const moved = (clock) =>
  new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 4 ? { ...cfg, decor: { ...cfg.decor, clock } } : cfg)) }).rooms[3];

describe('the clock’s place', () => {
  it('is in room 4 alone', () => {
    expect(new Simulation().rooms.filter((room) => clockBox(room)).map((room) => room.index)).toEqual([3]);
  });

  it('holds the whole clock', () => {
    const { room, view } = stage();
    const box = worldBox(room).expandByScalar(1e-5);
    view.group.updateMatrixWorld(true);
    for (const turn of [0, 0.25, 0.5, 0.75]) {
      view.hand.rotation.z = -turn * TAU;
      view.group.updateMatrixWorld(true);
      expect(box.containsBox(new THREE.Box3().setFromObject(view.group, true))).toBe(true);
    }
  });

  it.each([1, 0.6])('has nothing planned, no lamp, post, rail or cornice in it (density %s)', (density) => {
    const { room } = stage();
    const box = worldBox(room);
    const all = dressing(room, density);
    // Low hangs no trays (see planFittings).
    for (const kind of ['decor_cabinet', 'run:0', 'lamp', 'post', 'rail', 'cornice', 'trim_stud', ...(density < 1 ? [] : ['tray:0'])]) {
      expect(all.some(([name]) => name === kind), kind).toBe(true);
    }
    for (const [name, taken] of all) expect(meets(box, taken), name).toBe(false);
  });

  it('is kept clear by the posts and the trim, wherever it is hung', () => {
    const plain = new Simulation().rooms[3];
    const room = moved({ wall: 'west', at: 4, y: 3.72 });
    const box = worldBox(room);
    // Without the clock a post stands here.
    expect(wallSteel(roomArea(plain)).some((r) => r.kind === 'post' && meets(runBox(r), box))).toBe(true);
    expect(fixedKeepOuts(room).some((k) => box3(k).equals(box))).toBe(true);
    for (const [name, taken] of dressing(room, 1)) expect(meets(box, taken), name).toBe(false);
  });

  it('is kept clear by the equipment, wherever it is hung', () => {
    const plain = new Simulation().rooms[3];
    const room = moved({ wall: 'west', at: 5.2, y: 1.2 });
    const box = worldBox(room);
    // Without the clock cabinets stand here.
    expect(dressing(plain, 1).some(([name, taken]) => name === 'decor_cabinet' && meets(taken, box))).toBe(true);
    for (const [name, taken] of dressing(room, 1)) expect(meets(box, taken), name).toBe(false);
  });

  it('is kept clear by the pipe runs, wherever it is hung', () => {
    const plain = new Simulation().rooms[3];
    // The pipes of room 4 run high along its east wall.
    const room = moved({ wall: 'east', at: 4, y: 4.2 });
    const box = worldBox(room);
    const pipes = (r) => dressing(r, 1).filter(([name]) => name.startsWith('run:'));
    expect(pipes(plain).some(([, taken]) => meets(taken, box))).toBe(true);
    expect(pipes(room).some(([, taken]) => meets(taken, box))).toBe(false);
  });

  it('is kept clear by the cable trays, hung high enough to meet them', () => {
    const plain = new Simulation().rooms[3];
    // A tray of room 4 runs across from wall to wall at its middle.
    const room = moved({ wall: 'west', at: 0, y: 4 });
    const box = worldBox(room);
    const trays = (r) => dressing(r, 1).filter(([name]) => name.startsWith('tray:'));
    expect(trays(plain).some(([, taken]) => meets(taken, box))).toBe(true);
    expect(trays(room).length).toBeGreaterThan(0);
    expect(trays(room).some(([, taken]) => meets(taken, box))).toBe(false);
  });

  it('is over a standing head, and nearer the wall than a player’s body can come', () => {
    const { room } = stage();
    const { min } = worldBox(room);
    expect(min.y).toBeCloseTo(3.72 - CLOCK.radius, 9);
    expect(min.y).toBeGreaterThan(PLAYER.height + 0.8);
    expect(CLOCK.depth).toBeLessThan(PLAYER.radius);
  });
});

describe('the clock in the scene', () => {
  /** A SceneView's object views, without a renderer. */
  const scene = () => {
    const sim = new Simulation();
    const view = Object.create(SceneView.prototype);
    Object.assign(view, {
      sim,
      viewCtx: baseCtx(),
      renderer: { labEnv: { bind: () => {} } },
      lab: { roomInfo: sim.rooms.map(() => ({ cones: [] })) },
      visibleRoom: 3,
      kit: null,
    });
    view.roomGroups = sim.rooms.map(() => new THREE.Group());
    view.views = sim.rooms.map(() => []);
    return view;
  };
  const clocks = (view) =>
    view.views.flatMap((views, room) => views.filter((v) => v instanceof ClockView).map((clock) => ({ room, clock })));

  it('hangs one in room 4 when the kit arrives, hidden and shown with its room', () => {
    const view = scene();
    view.setKit(kit);
    const [{ room, clock }, ...more] = clocks(view);
    expect(more).toEqual([]);
    expect(room).toBe(3);
    expect(view.roomGroups[3].children).toContain(clock.group);
    expect(clock.case.material).toBe(view.kitMaterial);
    for (const v of view.views[3]) v.update(0, 1, FRAME);
    expect(view.conesIn(3)).toEqual([]);
    view.setKit(kit);
    view.setKit(null);
    expect(clocks(view)).toHaveLength(1);
    expect(view.roomGroups[3].children).toEqual([clock.group]);
  });

  it.each(['clock_case', 'clock_hand', 'clock_ring_state'])('has none, and says nothing, with a kit that lacks %s', (name) => {
    const view = scene();
    expect(() => view.setKit(without(name))).not.toThrow();
    expect(clocks(view)).toEqual([]);
    expect(view.roomGroups[3].children).toEqual([]);
  });
});
