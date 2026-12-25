import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial, KIT_KINDS } from '../src/render/PropKit.js';
import { createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { DOCK, BAY, dockPlace, dockBox, dockOpening } from '../src/render/HunterDock.js';
import {
  HunterDockView,
  DOCK_PARTS,
  LIGHT,
  SLEEP,
  SLEEPER_REFLECTION,
  SLEEPER_RIM,
  breathAt,
  glowAt,
  openAt,
  shiverAt,
  stirAt,
  turnAt,
} from '../src/render/HunterDockView.js';
import { splitWall, windowOpening } from '../src/render/ControlWindow.js';
import { SceneView } from '../src/render/SceneView.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { createMaterials, RAIL, SKIRTING } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials, energyShared } from '../src/render/EnergyMaterials.js';
import { createHunterMaterial } from '../src/render/HunterMaterial.js';
import { HunterView } from '../src/render/HunterView.js';
import { CORE_HEIGHT, hunterModelReady, loadHunterModel } from '../src/render/HunterModel.js';
import { reachAt } from '../src/render/HunterPose.js';
import { applyGlow } from '../src/render/GlowMap.js';
import { createLabUniforms } from '../src/render/LabMap.js';
import { KIT_CATALOG, planRoom, decorFootprint, mulberry32 } from '../src/render/LabDecor.js';
import { buildRunGeometry } from '../src/render/FittingRuns.js';
import { TRIM_PARTS, roomArea, roomTrim } from '../src/render/RoomTrim.js';
import { wallSteel } from '../src/render/WallSteel.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { lightFingerprint } from '../src/render/LightFile.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { COLORS, PLAYER, TICK_RATE, WALL_THICKNESS } from '../src/core/config.js';

const FRAME = 1 / TICK_RATE;
/** Room 6, and its middle in the world. */
const SIX = 5;

let kit;

beforeAll(async () => {
  const data = fs.readFileSync('public/models/lab_kit.glb');
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(buffer, '', resolve, reject));
  kit = createPropKit(gltf);
});

/** The real file through the model's own loader, as hunterView.test.js does. */
async function loadModel() {
  const load = vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation(function (url, onLoad, _progress, onError) {
    const file = fs.readFileSync('public/models/hunter.glb');
    this.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), '', onLoad, onError);
  });
  expect(await loadHunterModel()).toBe(true);
  load.mockRestore();
}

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

/** Room 6 of a fresh game with the player in it, its dock and a stand-in for the plug. */
function stage() {
  const sim = new Simulation();
  sim.roomManager.begin(SIX);
  const room = sim.rooms[SIX];
  const ctx = { ...baseCtx(), kit, kitMaterial: createKitMaterial() };
  const plug = new THREE.Object3D();
  const view = new HunterDockView(sim, room, ctx, plug);
  view.group.updateMatrixWorld(true);
  const set = { sim, room, ctx, plug, view };
  stand(set, BAY.x, 9);
  return set;
}

/** Puts the player on the floor at (x, z) in the dock's space. */
function stand({ sim, view }, x, z) {
  const at = view.group.localToWorld(new THREE.Vector3(x, 0, z));
  for (const v of [sim.player.pos, sim.player.prevPos]) Object.assign(v, { x: at.x, y: 0, z: at.z });
}

/** `seconds` of frames. */
function run(view, seconds, each, step = FRAME) {
  const steps = Math.round(seconds / step);
  for (let i = 0; i < steps; i++) {
    each?.(i);
    view.update(i * step, 1, step);
  }
}

const box3 = ({ min, max }) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));
/** Whether two boxes share some space: touching faces do not. */
const meets = (a, b, eps = 1e-4) => ['x', 'y', 'z'].every((k) => a.min[k] < b.max[k] - eps && a.max[k] > b.min[k] + eps);
const holds = (b, p) => p.every((v, i) => v > b.min[i] && v < b.max[i]);
const volume = ({ min, max }) => [0, 1, 2].reduce((v, i) => v * Math.max(0, max[i] - min[i]), 1);

/** Room 6 without its dock. */
const plainGame = () => new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 6 ? { ...cfg, decor: { theme: cfg.decor.theme } } : cfg)) });

/** The east wall of room 6: the one the dock is cut in. */
const eastWall = (room) => room.geometry.walls.find((b) => Math.abs(b.min[0] - (room.origin.x + 9.8)) < 1e-6 && b.max[2] - b.min[2] > 15);

const fakeCanvasDocument = { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }) }) };
const buildStubbedLab = (sim, mats = createMaterials(TIERS.high)) => {
  vi.stubGlobal('document', fakeCanvasDocument);
  try {
    return buildLabGeometry(sim, mats, createGeometries());
  } finally {
    vi.unstubAllGlobals();
  }
};

const instanceBoxes = (mesh) => {
  const m = new THREE.Matrix4();
  return Array.from({ length: mesh.count }, (_, i) => {
    mesh.getMatrixAt(i, m);
    const e = m.elements;
    const size = [e[0], e[5], e[10]];
    const at = [e[12], e[13], e[14]];
    return { min: at.map((v, k) => v - size[k] / 2), max: at.map((v, k) => v + size[k] / 2) };
  });
};

/** A run of wall steel as a world box. */
function runBox({ n, at, from, to, y0, y1, depth }) {
  const out = at + (n[0] || n[1]) * depth;
  const [lo, hi] = [Math.min(at, out), Math.max(at, out)];
  return n[0] ? box3({ min: [lo, y0, from], max: [hi, y1, to] }) : box3({ min: [from, y0, lo], max: [to, y1, hi] });
}

/** Everything a room is dressed with, as named world boxes. */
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
  for (const r of wallSteel(roomArea(room))) out.push([r.kind, runBox(r)]);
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

const partBounds = (name) => {
  const g = kit.geometry(name);
  g.computeBoundingBox();
  return g.boundingBox;
};
const triangles = (name) => kit.geometry(name).getIndex().count / 3;

/** A part's triangles as `{ a, b, c, kind, box }`, in the part's own space. */
function partTriangles(name) {
  const g = kit.geometry(name);
  const [position, kind] = [g.getAttribute('position'), g.getAttribute('aKind')];
  const index = g.getIndex();
  return Array.from({ length: index.count / 3 }, (_, t) => {
    const [a, b, c] = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(position, index.getX(3 * t + k)));
    return { a, b, c, kind: kind.getX(index.getX(3 * t)), box: new THREE.Box3().setFromPoints([a, b, c]) };
  });
}

/** Where every vertex of the sleeper's rig is now, in the dock's space. */
function skinned(view) {
  const { mesh } = view.rig;
  view.group.updateMatrixWorld(true);
  mesh.skeleton.update();
  const toDock = view.group.matrixWorld.clone().invert();
  const position = mesh.geometry.getAttribute('position');
  const out = [];
  for (let i = 0; i < position.count; i++) {
    const v = new THREE.Vector3().fromBufferAttribute(position, i);
    mesh.applyBoneTransform(i, v);
    out.push(v.applyMatrix4(mesh.matrixWorld).applyMatrix4(toDock));
  }
  return out;
}

/** The nearest any of the Hunter's vertices comes to the shell's triangles (m), looked for within `reach`. */
function clearance(vertices, shell, reach = 0.05) {
  const hunter = new THREE.Box3().setFromPoints(vertices).expandByScalar(reach);
  const near = shell.filter((t) => t.box.intersectsBox(hunter));
  const closest = new THREE.Vector3();
  const triangle = new THREE.Triangle();
  const around = new THREE.Box3();
  let least = reach;
  for (const t of near) {
    around.copy(t.box).expandByScalar(least);
    triangle.set(t.a, t.b, t.c);
    for (const v of vertices) {
      if (!around.containsPoint(v)) continue;
      least = Math.min(least, triangle.closestPointToPoint(v, closest).distanceTo(v));
    }
  }
  return least;
}

/** Checks the sleeper in its pose now against its bay: the glass, the walls and everything in the shell. */
function expectClear(view, shell, when) {
  const vertices = skinned(view);
  const box = new THREE.Box3().setFromPoints(vertices);
  expect(box.max.z, when).toBeLessThan(BAY.glass - 0.1);
  expect(box.min.z, when).toBeGreaterThan(BAY.back + 0.1);
  expect(box.min.x, when).toBeGreaterThan(BAY.x - BAY.half + 0.1);
  expect(box.max.x, when).toBeLessThan(BAY.x + BAY.half - 0.1);
  expect(clearance(vertices, shell), when).toBeGreaterThan(0.015);
}

describe('before the Hunter’s model is there', () => {
  it('leaves the bay empty of it, and takes it in when it arrives', async () => {
    expect(hunterModelReady()).toBe(false);
    const set = stage();
    const { view } = set;
    expect(view.rig).toBeNull();
    const skins = () => {
      let count = 0;
      view.group.traverse((o) => (count += o.isSkinnedMesh ? 1 : 0));
      return count;
    };
    expect(() => run(view, 1)).not.toThrow();
    expect(skins()).toBe(0);
    expect(view.plug.visible).toBe(false);
    await loadModel();
    view.update(0, 1, 0);
    expect(skins()).toBe(1);
    expect(view.rig.mesh.material).toBe(view.material);
    expect(view.rig.mesh.castShadow).toBe(false);
    expect(view.rig.mesh.receiveShadow).toBe(true);
    // Posed at once, not left in the model's own pose until a step of time comes.
    expect(view.figure.rotation.y).toBeCloseTo(Math.PI, 6);
    view.dispose();
  });
});

describe('the dock’s place', () => {
  it('is in room 6 alone, on the east wall', () => {
    const sim = new Simulation();
    expect(sim.rooms.filter((room) => dockBox(room)).map((room) => room.index)).toEqual([SIX]);
    const room = sim.rooms[SIX];
    const place = dockPlace(room);
    expect([place.x, place.y, place.z].map((v) => Number(v.toFixed(6)))).toEqual([9.8, 1.3, -2.4]);
    expect(place.rotY).toBeCloseTo(-Math.PI / 2, 9);
    const plain = plainGame().rooms[SIX];
    expect([dockPlace(plain), dockBox(plain), dockOpening(plain)]).toEqual([null, null, null]);
  });

  it('takes the frame’s box off the wall, and opens through the whole thickness of it', () => {
    const room = new Simulation().rooms[SIX];
    expect([DOCK.width, DOCK.height, DOCK.frame, DOCK.depth]).toEqual([2.9, 1.94, 0.13, 0.08]);
    const close = (a, b) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));
    const frame = dockBox(room);
    close(frame.min, [9.72, 0.2, -3.98]);
    close(frame.max, [9.8, 2.4, -0.82]);
    const hole = dockOpening(room);
    const { x, z } = room.origin;
    close(hole.min, [9.8 + x, 0.33, -3.85 + z]);
    close(hole.max, [9.8 + WALL_THICKNESS + x, 2.27, -0.95 + z]);
    // Through: it goes past both faces of the wall it is in.
    const wall = eastWall(room);
    expect(hole.min[0]).toBeLessThanOrEqual(wall.min[0] + 1e-9);
    expect(hole.max[0]).toBeGreaterThanOrEqual(wall.max[0] - 1e-9);
    // Between the skirting and the rail.
    expect(frame.min[1]).toBeGreaterThan(SKIRTING + 0.04);
    expect(frame.max[1]).toBeLessThan(RAIL.lo - 0.02);
  });

  it('sets the sleeper’s bay toward the entrance and the empty one further from it', () => {
    const { view, room } = stage();
    const at = (x) => view.group.localToWorld(new THREE.Vector3(x, 0, 0)).z - room.origin.z;
    // The entrance is at +z.
    expect(at(BAY.x)).toBeCloseTo(-1.64, 6);
    expect(at(-BAY.x)).toBeCloseTo(-3.16, 6);
    const into = new THREE.Vector3(0, 0, 1).applyQuaternion(view.group.quaternion);
    expect(into.x).toBeCloseTo(-1, 6);
  });
});

describe('the room keeps clear of the dock', () => {
  it.each([1, 0.6])('has nothing planned, lit or screwed on where the dock is, at density %s', (density) => {
    const room = new Simulation().rooms[SIX];
    const taken = box3(dockBox(room)).translate(new THREE.Vector3(room.origin.x, 0, room.origin.z));
    for (const [name, box] of dressing(room, density)) expect(meets(taken, box), name).toBe(false);
  });

  it('and nothing of its dressing moves or goes for it', () => {
    const [room, plain] = [new Simulation().rooms[SIX], plainGame().rooms[SIX]];
    for (const density of [1, 0.6]) {
      const plan = (r) => planRoom(r, KIT_CATALOG, mulberry32(6), { density });
      expect(plan(room)).toEqual(plan(plain));
    }
    expect(wallSteel(roomArea(room))).toEqual(wallSteel(roomArea(plain)));
    expect(roomTrim(room)).toEqual(roomTrim(plain));
  });

  it('is only drawing: the walls a player meets and the baked light’s fingerprint are as ever', () => {
    const [sim, plain] = [new Simulation(), plainGame()];
    const geometry = (s) => JSON.stringify(s.rooms.map((r) => r.geometry));
    expect(geometry(sim)).toBe(geometry(plain));
    expect(lightFingerprint(sim.rooms, sim.corridors)).toBe(lightFingerprint(plain.rooms, plain.corridors));
    const before = geometry(sim);
    buildStubbedLab(sim);
    expect(geometry(sim)).toBe(before);
    const room = sim.rooms[SIX];
    const solid = room.geometry.walls.some((b) => holds(b, [room.origin.x + 10, 1.3, room.origin.z - 2.4]));
    expect(solid).toBe(true);
  });
});

describe('the wall with the dock in it', () => {
  it('is drawn with the hole open, and a plug of the same wall in it', () => {
    const sim = new Simulation();
    const mats = createMaterials(TIERS.high);
    const lab = buildStubbedLab(sim, mats);
    const room = sim.rooms[SIX];
    const hole = dockOpening(room);
    const drawn = instanceBoxes(lab.meshes.walls);
    const plug = lab.plugs[SIX];
    expect(plug.count).toBe(1);
    expect(plug.material).toBe(mats.wall);
    expect(plug.castShadow && plug.receiveShadow).toBe(true);
    expect(plug.visible).toBe(true);
    // Room 1's window, room 5's fan and room 6's dock, and no other holes.
    expect(lab.plugs.map((p, i) => (p ? i : null)).filter((i) => i !== null)).toEqual([0, 4, SIX]);
    expect(windowOpening(room)).toBeNull();
    const [filling] = instanceBoxes(plug);
    const { x, z } = room.origin;
    for (const dx of [9.81, 10, 10.19]) {
      for (let y = 0.36; y < 2.27; y += 0.2) {
        for (let dz = -3.82; dz < -0.95; dz += 0.2) {
          const p = [dx + x, y, dz + z];
          expect(drawn.some((b) => holds(b, p)), `${p}`).toBe(false);
          expect(holds(filling, p)).toBe(true);
        }
      }
    }
    expect(filling.min[1]).toBeCloseTo(hole.min[1], 6);
    expect(filling.max[1]).toBeCloseTo(eastWall(room).max[1], 9);
    const whole = buildStubbedLab(plainGame(), mats);
    const before = instanceBoxes(whole.meshes.walls).map((b) => JSON.stringify(b));
    const after = drawn.map((b) => JSON.stringify(b));
    const pieces = splitWall(eastWall(room), hole);
    expect(before.filter((b) => !after.includes(b))).toHaveLength(1);
    expect(after.filter((b) => !before.includes(b))).toHaveLength(pieces.length);
    expect(pieces.reduce((sum, p) => sum + volume(p), 0)).toBeCloseTo(
      volume(eastWall(room)) - WALL_THICKNESS * DOCK.width * DOCK.height,
      6,
    );
  });

  it('has the plug till the view is there, and again when it goes', () => {
    const { plug, view } = stage();
    expect(plug.visible).toBe(false);
    view.dispose();
    expect(plug.visible).toBe(true);
  });
});

describe('the dock in the scene', () => {
  /** A SceneView's object views, without a renderer. */
  const scene = () => {
    const sim = new Simulation();
    const view = Object.create(SceneView.prototype);
    const bound = [];
    Object.assign(view, {
      sim,
      viewCtx: baseCtx(),
      renderer: { labEnv: { bind: (m) => bound.push(...m) } },
      lab: { roomInfo: sim.rooms.map(() => ({ cones: [] })), plugs: sim.rooms.map(() => new THREE.Object3D()) },
      visibleRoom: SIX,
      kit: null,
    });
    view.roomGroups = sim.rooms.map(() => new THREE.Group());
    view.views = sim.rooms.map(() => []);
    view.bound = bound;
    return view;
  };
  const docks = (view) => view.views.flatMap((views, room) => views.filter((v) => v instanceof HunterDockView).map((dock) => ({ room, dock })));

  const compile = (material) => {
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
    material.onBeforeCompile(shader, null);
    return shader;
  };

  it('is put in room 6 when the kit arrives, hidden and shown with its room, and takes the plug out', () => {
    const view = scene();
    view.setKit(kit);
    const [{ room, dock }, ...more] = docks(view);
    expect(more).toEqual([]);
    expect(room).toBe(SIX);
    expect(view.roomGroups[SIX].children).toContain(dock.group);
    expect(view.lab.plugs[SIX].visible).toBe(false);
    view.setKit(kit);
    expect(docks(view)).toHaveLength(1);
  });

  it('gives the sleeper the lab’s reflections and glow, so it compiles the real Hunter’s program', () => {
    const view = scene();
    view.setKit(kit);
    const [{ dock }] = docks(view);
    expect(view.bound).toContain(dock.material);
    const sim = new Simulation();
    const real = new HunterView(sim.rooms[SIX].hunter, baseCtx());
    const lab = createLabUniforms();
    applyGlow(real.material, lab);
    expect(dock.material).not.toBe(real.material);
    expect(dock.material.customProgramCacheKey()).toBe(real.material.customProgramCacheKey());
    const [a, b] = [compile(dock.material), compile(real.material)];
    expect(a.vertexShader).toBe(b.vertexShader);
    expect(a.fragmentShader).toBe(b.fragmentShader);
    expect(a.uniforms.uLightMap).toBe(view.viewCtx.mats.lab.uLightMap);
    expect(a.uniforms.uAwake).not.toBe(b.uniforms.uAwake);
    expect(dock.material.envMapIntensity).toBe(SLEEPER_REFLECTION);
    for (const key of ['color', 'roughness', 'metalness', 'side', 'shadowSide']) {
      expect(dock.material[key], key).toEqual(real.material[key]);
    }
  });

  it.each(['dock_frame', 'dock_shell'])('leaves the plug in, and says nothing, with a kit that lacks %s', (name) => {
    const view = scene();
    expect(() => view.setKit(without(name))).not.toThrow();
    expect(docks(view)).toEqual([]);
    expect(view.lab.plugs[SIX].visible).toBe(true);
  });

  it('moves it by simulated time: not at all while the game is paused', () => {
    const view = scene();
    const steps = [];
    const dock = { simTimed: true, update: (time, alpha, dt) => steps.push(dt) };
    const other = [];
    Object.assign(view, {
      views: view.sim.rooms.map((_, i) => (i === SIX ? [dock, { update: (time, alpha, dt) => other.push(dt) }] : [])),
      hunterViews: [],
      visibleRoom: SIX,
      updateCamera: () => {},
      syncEchoes: () => {},
      lightRig: { update: () => {}, power: 1, emergency: 0 },
      mats: { glass: { transmission: 0 } },
      particles: { setCones: () => {}, update: () => {} },
      glowMap: { update: () => {} },
      endingFx: { update: () => {} },
      renderer: { post: {}, render: () => {} },
      dustCones: [],
    });
    view.lab = { meshes: {} };
    view.render(1, 0.02, 1, {});
    view.render(1, 0.02, 1.02, {});
    view.sim.tick += 3;
    view.render(1, 0.02, 1.04, {});
    expect(steps).toEqual([0, 0, 3 / TICK_RATE]);
    expect(other).toEqual([0.02, 0.02, 0.02]);
    expect(stage().view.simTimed).toBe(true);
  });
});

describe('the view', () => {
  const meshes = (view) => {
    const out = [];
    view.group.traverse((o) => o.isMesh && out.push(o));
    return out;
  };

  it('costs four draw calls, adds no light, and its bays take no shadow pass', () => {
    const { view } = stage();
    expect(meshes(view)).toEqual(expect.arrayContaining([view.frame, view.shell, view.pane, view.rig.mesh]));
    expect(meshes(view)).toHaveLength(4);
    let lights = 0;
    view.group.traverse((o) => (lights += o.isLight ? 1 : 0));
    expect(lights).toBe(0);
    for (const m of [view.shell, view.pane]) {
      expect(m.castShadow || m.receiveShadow).toBe(false);
      expect(m.material.isShaderMaterial).toBe(true);
      expect(m.material.lights).toBe(false);
      expect(m.material.fog).toBe(true);
      expect(m.material.uniforms.uPower).toBe(energyShared.uPower);
      expect(m.material.uniforms.uTime).toBe(energyShared.uTime);
      expect(m.material.vertexShader).toContain('#include <fog_vertex>');
      expect(m.material.fragmentShader).toContain('#include <fog_fragment>');
      expect(m.material.fragmentShader).toMatch(/uPower \* uPower/);
    }
    expect([view.shell.material.transparent, view.shell.material.depthWrite]).toEqual([false, true]);
  });

  it('asks only for uniforms it has', () => {
    const { view } = stage();
    for (const { material } of [view.shell, view.pane]) {
      const source = `${material.vertexShader}\n${material.fragmentShader}`;
      const names = [...source.matchAll(/^\s*uniform\s+\w+\s+(\w+)/gm)].map((m) => m[1]);
      expect(names.length).toBeGreaterThan(2);
      for (const name of names) expect(material.uniforms[name], name).toBeDefined();
    }
  });

  it('frames the dock in the kit’s own material, casting as the walls do', () => {
    const { view, ctx } = stage();
    expect(view.frame.material).toBe(ctx.kitMaterial);
    expect(view.frame.castShadow && view.frame.receiveShadow).toBe(true);
  });

  it('glazes both bays with one pane, drawn like the window’s', () => {
    const { view } = stage();
    const { material, geometry } = view.pane;
    expect([material.transparent, material.depthWrite, material.premultipliedAlpha]).toEqual([true, false, true]);
    expect(view.pane.renderOrder).toBe(-3);
    expect(view.pane.position.z).toBeCloseTo(BAY.glass, 9);
    expect(geometry.getIndex().count).toBe(12);
    geometry.computeBoundingBox();
    const { min, max } = geometry.boundingBox;
    expect([min.x, max.x]).toEqual([expect.closeTo(-BAY.x - BAY.half, 5), expect.closeTo(BAY.x + BAY.half, 5)]);
    expect([min.y, max.y]).toEqual([expect.closeTo(-DOCK.height / 2 + DOCK.lining, 5), expect.closeTo(DOCK.height / 2 - DOCK.lining, 5)]);
    // The window's own glass, with the frost and the scratches put on.
    expect(material.fragmentShader).toContain('fresnel');
    expect(material.fragmentShader).toContain('frost');
    expect(material.fragmentShader).toContain('scratch');
  });

  it('lights the bays without red or green, the empty one dimmer and warmer, its lamp amber', () => {
    const [r, g, b] = LIGHT.status.calm;
    expect(b).toBeGreaterThan(g);
    expect(g).toBeGreaterThan(r);
    const [ar, ag, ab] = LIGHT.status.amber;
    expect(ar).toBeGreaterThan(ag);
    expect(ag).toBeGreaterThan(ab);
    expect(ag).toBeGreaterThan(ar * 0.4);
    const sum = (c) => c.reduce((a, v) => a + v, 0);
    expect(sum(LIGHT.empty.bar)).toBeLessThan(sum(LIGHT.asleep.bar));
    expect(LIGHT.empty.bar[0]).toBeGreaterThan(LIGHT.empty.bar[2]);
    expect(LIGHT.asleep.bar[2]).toBeGreaterThan(LIGHT.asleep.bar[0]);
    expect(sum(LIGHT.empty.ring)).toBeLessThan(sum(LIGHT.asleep.ring) * 0.2);
    expect(LIGHT.status.hz).toBeCloseTo(0.5, 6);
  });
});

describe('the sleeping Hunter', () => {
  it('breathes about every five seconds, barely opening', () => {
    expect(SLEEP.breath).toBeCloseTo(5, 0);
    expect(SLEEP.open).toBeLessThanOrEqual(0.02);
    expect(breathAt(0)).toBeCloseTo(0, 9);
    expect(breathAt(SLEEP.breath / 2)).toBeCloseTo(1, 9);
    expect(breathAt(SLEEP.breath)).toBeCloseTo(0, 9);
    expect(glowAt(0, 0)).toBeCloseTo(SLEEP.dim, 6);
    expect(glowAt(SLEEP.breath / 2, 0)).toBeCloseTo(SLEEP.bright, 6);
    expect(glowAt(SLEEP.breath / 2, 1)).toBeCloseTo(SLEEP.stir.bright, 6);
    expect(glowAt(0, 1)).toBeCloseTo(SLEEP.dim, 6);
    expect(SLEEP.heat).toBeLessThanOrEqual(0.15);
  });

  it('shivers once every half minute or so, briefly and only a little', () => {
    const step = 0.005;
    const bursts = [];
    let most = 0;
    for (let t = 0; t < 180; t += step) {
      const s = shiverAt(t);
      expect(s).toBeGreaterThanOrEqual(0);
      most = Math.max(most, s);
      if (s <= 0) continue;
      const last = bursts.at(-1);
      // Gaps within a shiver are its own trembling.
      if (last && t - last[1] < 1) last[1] = t;
      else bursts.push([t, t]);
    }
    expect(most).toBeGreaterThan(0.015);
    expect(most).toBeLessThan(0.03);
    expect(bursts.length).toBeGreaterThanOrEqual(5);
    for (const [from, to] of bursts) expect(to - from).toBeLessThan(0.6);
    for (let i = 1; i < bursts.length; i++) expect(bursts[i][0] - bursts[i - 1][0]).toBeCloseTo(SLEEP.shiver.every, 1);
    expect(SLEEP.shiver.every).toBeCloseTo(29, 0);
    for (let t = 0; t < 180; t += step) expect(openAt(t)).toBeLessThanOrEqual(SLEEP.most);
    expect(SLEEP.most).toBeLessThanOrEqual(0.06);
  });

  it('stirs fully with the player by 1.5 m of its glass, and not at all beyond 4 m', () => {
    for (const d of [0, 0.5, 1.5]) expect(stirAt(d)).toBe(1);
    for (const d of [4, 6, 30]) expect(stirAt(d)).toBe(0);
    let last = 1;
    for (let d = 1.5; d <= 4; d += 0.1) {
      expect(stirAt(d)).toBeLessThanOrEqual(last);
      last = stirAt(d);
    }
    expect(SLEEP.turn).toBeCloseTo(THREE.MathUtils.degToRad(12), 6);
    expect(turnAt(5, 1)).toBeCloseTo(SLEEP.turn, 9);
    expect(turnAt(-5, 1)).toBeCloseTo(-SLEEP.turn, 9);
    expect(turnAt(0, 2)).toBe(0);
    expect(turnAt(0.1, 2)).toBeCloseTo(Math.atan2(0.1, 2), 9);
  });

  it('hangs in the bay nearer the entrance, facing the room, its core a little under the player’s eye', () => {
    const { view, room } = stage();
    view.group.updateMatrixWorld(true);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(view.rig.mesh.getWorldQuaternion(new THREE.Quaternion()));
    expect(forward.x).toBeCloseTo(-1, 6);
    const core = view.rig.mesh.skeleton.bones.find((b) => b.name === 'core').getWorldPosition(new THREE.Vector3());
    const height = dockPlace(room).y + BAY.core;
    expect(core.y).toBeCloseTo(height, 3);
    expect(height).toBeCloseTo(1.36, 6);
    expect(height).toBeLessThan(PLAYER.eye);
    expect(core.z - room.origin.z).toBeCloseTo(-1.64, 3);
    expect(core.x - room.origin.x).toBeCloseTo(9.8 - BAY.axis, 3);
    const local = skinned(view);
    const low = Math.min(...local.map((v) => v.y)) + 1.3;
    const high = Math.max(...local.map((v) => v.y)) + 1.3;
    expect(low).toBeCloseTo(0.44, 2);
    expect(high).toBeCloseTo(1.94, 2);
    expect(CORE_HEIGHT).toBeCloseTo(1.17, 6);
  });

  it('stays in its clamps wherever on the wall the dock is hung', () => {
    const roomConfigs = ROOM_CONFIGS.map((cfg) => (cfg.id === 6 ? { ...cfg, decor: { ...cfg.decor, dock: { wall: 'west', at: 3, y: 1.6 } } } : cfg));
    const sim = new Simulation({ roomConfigs });
    const view = new HunterDockView(sim, sim.rooms[SIX], { ...baseCtx(), kit, kitMaterial: createKitMaterial() });
    expectClear(view, partTriangles('dock_shell'), 'hung west and higher');
    const core = view.rig.mesh.skeleton.bones.find((b) => b.name === 'core').getWorldPosition(new THREE.Vector3());
    expect(view.group.worldToLocal(core).y).toBeCloseTo(BAY.core, 3);
    view.dispose();
  });

  it('never opens past a hair, turns past its few degrees, or touches anything of its bay, however long it sleeps', () => {
    const set = stage();
    const { view } = set;
    const shell = partTriangles('dock_shell');
    // Where the player is: far off, close to either side of its glass, straight in front, and hard against it.
    const places = [[BAY.x, 9], [BAY.x + 1.6, 0.7], [BAY.x - 1.6, 0.7], [BAY.x, 0.6], [BAY.x + 3, 0.4], [-3, 0.4], [BAY.x, 0.35]];
    const step = 1 / 20;
    let [opened, brightest, turned] = [0, 0, 0];
    run(
      view,
      200,
      (i) => {
        stand(set, ...places[Math.floor((i * step) / 7) % places.length]);
        if (i === 0) return;
        const open = view.uniforms.uOpen.value;
        const glow = view.uniforms.uAwake.value;
        const turn = view.figure.rotation.y - Math.PI;
        expect(open).toBeGreaterThanOrEqual(0);
        expect(open).toBeLessThanOrEqual(0.06);
        expect(glow).toBeGreaterThanOrEqual(SLEEP.dim - 1e-9);
        expect(glow).toBeLessThanOrEqual(SLEEP.stir.bright + 1e-9);
        expect(Math.abs(turn)).toBeLessThanOrEqual(SLEEP.turn + 1e-9);
        expect(view.uniforms.uHeat.value).toBeLessThanOrEqual(0.15);
        opened = Math.max(opened, open);
        brightest = Math.max(brightest, glow);
        turned = Math.max(turned, Math.abs(turn));
        if (i % 97 === 0) expectClear(view, shell, `at ${(i * step).toFixed(2)} s`);
      },
      step,
    );
    expect(opened).toBeGreaterThan(0.02);
    expect(brightest).toBeGreaterThan(0.38);
    expect(turned).toBeGreaterThan(SLEEP.turn * 0.8);
  });

  it('is clear of its bay at the worst: fully open and turned either way', () => {
    const { view } = stage();
    const shell = partTriangles('dock_shell');
    for (const turn of [-SLEEP.turn, -SLEEP.turn / 2, 0, SLEEP.turn / 2, SLEEP.turn]) {
      for (const open of [0, 0.02, 0.046, SLEEP.most]) {
        view.pose(open, 0.2, turn);
        expectClear(view, shell, `open ${open}, turned ${turn.toFixed(2)}`);
      }
    }
  });

  it('is held by clamp pads two to four centimetres clear of it', () => {
    const { view } = stage();
    let widest = 0;
    for (const turn of [-SLEEP.turn, 0, SLEEP.turn]) {
      view.pose(SLEEP.most, 0.2, turn);
      for (const v of skinned(view)) if (Math.abs(v.y - BAY.core) < 0.11) widest = Math.max(widest, Math.abs(v.x - BAY.x));
    }
    // The pads' inner faces: the shell's nearest to the axis beside the core.
    const position = kit.geometry('dock_shell').getAttribute('position');
    const sides = [[], []];
    for (let i = 0; i < position.count; i++) {
      const [x, y, z] = [position.getX(i) - BAY.x, position.getY(i), position.getZ(i)];
      if (Math.abs(y - BAY.core) > 0.11 || Math.abs(z - BAY.axis) > 0.08 || Math.abs(x) > 0.36) continue;
      sides[x < 0 ? 0 : 1].push(Math.abs(x));
    }
    for (const side of sides) {
      const inner = Math.min(...side);
      expect(inner - widest).toBeGreaterThanOrEqual(0.02);
      expect(inner - widest).toBeLessThanOrEqual(0.04);
    }
    expect(widest).toBeLessThanOrEqual(reachAt(SLEEP.most) + 1e-6);
  });

  it('stirs when the player comes near: brighter, and turning slowly their way', () => {
    const set = stage();
    const { view } = set;
    const peak = (seconds) => {
      let most = 0;
      run(view, seconds, () => (most = Math.max(most, view.uniforms.uAwake.value)));
      return most;
    };
    expect(peak(10)).toBeCloseTo(SLEEP.bright, 3);
    expect(view.figure.rotation.y).toBeCloseTo(Math.PI, 9);
    stand(set, BAY.x + 1.5, 1);
    run(view, 1);
    // A time constant of about a second: well on its way, not there.
    const early = view.figure.rotation.y - Math.PI;
    expect(early).toBeGreaterThan(SLEEP.turn * 0.4);
    expect(early).toBeLessThan(SLEEP.turn * 0.8);
    run(view, 6);
    expect(view.figure.rotation.y - Math.PI).toBeCloseTo(SLEEP.turn, 2);
    expect(peak(10)).toBeGreaterThan(0.4);
    // To the player's side: a step toward the room, then to the dock's right, is where it faces.
    const forward = new THREE.Vector3(0, 0, -1).applyAxisAngle(new THREE.Vector3(0, 1, 0), view.figure.rotation.y);
    expect(forward.z).toBeGreaterThan(0.9);
    expect(forward.x).toBeGreaterThan(0.1);
    stand(set, BAY.x, 9);
    run(view, 8);
    expect(view.figure.rotation.y - Math.PI).toBeCloseTo(0, 2);
    expect(peak(10)).toBeCloseTo(SLEEP.bright, 2);
  });

  it('does not stir for an Echo, nor for a player in another room', () => {
    const set = stage();
    const { view, sim } = set;
    const at = view.group.localToWorld(new THREE.Vector3(BAY.x + 0.5, 0, 0.8));
    const pos = { x: at.x, y: 0, z: at.z };
    sim.echoes.echoes.push({ pos, prevPos: { ...pos }, dead: false, isActivator: true });
    run(view, 6);
    expect(view.stir).toBe(0);
    expect(view.figure.rotation.y).toBeCloseTo(Math.PI, 9);
    stand(set, BAY.x + 0.5, 0.8);
    run(view, 3);
    expect(view.stir).toBeGreaterThan(0.8);
    // The player is at the same spot, but the game is in another room.
    sim.roomManager.begin(SIX - 1);
    stand(set, BAY.x + 0.5, 0.8);
    run(view, 8);
    expect(view.stir).toBeLessThan(0.02);
    expect(Math.abs(view.figure.rotation.y - Math.PI)).toBeLessThan(0.01);
  });

  it('is stock still while no time passes', () => {
    const set = stage();
    const { view } = set;
    run(view, 2.3);
    const still = () => [view.uniforms.uOpen.value, view.uniforms.uAwake.value, view.uniforms.uTime.value, view.figure.rotation.y, view.stir];
    const before = still();
    const bones = view.rig.mesh.skeleton.bones.map((b) => b.quaternion.toArray().join());
    stand(set, BAY.x, 0.5);
    for (let i = 0; i < 100; i++) view.update(10 + i, 1, 0);
    expect(still()).toEqual(before);
    expect(view.rig.mesh.skeleton.bones.map((b) => b.quaternion.toArray().join())).toEqual(bones);
    expect(() => view.update(0, 1)).not.toThrow();
    expect(still()).toEqual(before);
  });

  it('has a rim of its own, broader and stronger, and leaves the real Hunter’s awake', () => {
    const { view } = stage();
    const real = createHunterMaterial();
    // Broader (a lower power) and stronger than the real one's, and nearer even top to bottom.
    expect(SLEEPER_RIM.strength).toBeGreaterThan(real.uniforms.uRim.value.x);
    expect(SLEEPER_RIM.power).toBeLessThan(real.uniforms.uRim.value.y);
    expect(SLEEPER_RIM.above).toBeLessThan(real.uniforms.uRim.value.z);
    expect(view.uniforms.uRim.value.toArray()).toEqual([SLEEPER_RIM.strength, SLEEPER_RIM.power, SLEEPER_RIM.above]);
    expect(real.uniforms.uAwake.value).toBe(1);
    expect(real.uniforms.uRim.value.toArray()).toEqual([1, 8, 0.65]);
    const sim = new Simulation();
    const hunter = new HunterView(sim.rooms[SIX].hunter, baseCtx());
    run(hunter, 1);
    expect(hunter.uniforms.uAwake.value).toBe(1);
    run(view, 1);
    expect(view.uniforms.uAwake.value).toBeLessThan(0.3);
  });

  it('dims only the red it gives off', () => {
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
    const { material, uniforms } = createHunterMaterial();
    material.onBeforeCompile(shader, null);
    expect(shader.uniforms.uAwake).toBe(uniforms.uAwake);
    const code = shader.fragmentShader;
    expect(code).toContain('uniform float uAwake;');
    // The glow parts, the lens and the light baked beside the edges, and nothing else.
    const lines = code.split('\n').filter((l) => l.includes('uAwake') && !l.includes('uniform'));
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toContain('totalEmissiveRadiance');
    expect(code.split('\n').find((l) => l.includes('rimColour * rim'))).not.toContain('uAwake');
    expect(material.customProgramCacheKey()).not.toBe('hunter-v2');
  });
});

describe('the parts', () => {
  it('are both there, and within their budgets', () => {
    expect(DOCK_PARTS).toEqual(['dock_frame', 'dock_shell']);
    for (const name of DOCK_PARTS) expect(kit.has(name), name).toBe(true);
    expect(triangles('dock_frame')).toBeLessThanOrEqual(320);
    expect(triangles('dock_shell')).toBeLessThanOrEqual(1150);
    for (const name of DOCK_PARTS) expect(kit.geometry(name).getAttribute('aMotion'), name).toBeUndefined();
  });

  it('make a frame that reaches past the hole all round, and no further off the wall than a body can come', () => {
    const { min, max } = partBounds('dock_frame');
    expect(max.x).toBeCloseTo(DOCK.width / 2 + DOCK.frame, 4);
    expect(min.x).toBeCloseTo(-max.x, 4);
    expect(max.y).toBeCloseTo(DOCK.height / 2 + DOCK.frame, 4);
    expect(min.y).toBeCloseTo(-max.y, 4);
    expect(max.z).toBeLessThanOrEqual(DOCK.depth + 1e-4);
    expect(DOCK.depth).toBeLessThan(PLAYER.radius);
    expect(min.z).toBeLessThanOrEqual(-WALL_THICKNESS);
  });

  it('keep the bays behind the wall, within the places given to them', () => {
    const { min, max } = partBounds('dock_shell');
    expect(min.x).toBeGreaterThanOrEqual(-BAY.x - BAY.half - 1e-4);
    expect(max.x).toBeLessThanOrEqual(BAY.x + BAY.half + 1e-4);
    expect(min.z).toBeCloseTo(BAY.back, 4);
    expect(max.z).toBeLessThanOrEqual(-WALL_THICKNESS + 1e-4);
    expect(min.y).toBeCloseTo(-BAY.tall, 4);
    expect(max.y).toBeCloseTo(BAY.tall, 4);
    // Nothing crosses the mullion from one bay to the other.
    for (const t of partTriangles('dock_shell')) {
      expect(t.box.min.x >= BAY.x - BAY.half - 1e-4 || t.box.max.x <= -(BAY.x - BAY.half) + 1e-4).toBe(true);
    }
  });

  it('let no one in room 6 see out past them', () => {
    const { view, room } = stage();
    const solid = (source) => {
      const mesh = new THREE.Mesh(source.geometry, new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
      source.updateWorldMatrix(true, false);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(source.matrixWorld);
      mesh.matrixWorld.copy(source.matrixWorld);
      return mesh;
    };
    const solids = [solid(view.frame), solid(view.shell)];
    const ray = new THREE.Raycaster();
    const targets = [];
    const [hw, hh] = [DOCK.width / 2 - 0.004, DOCK.height / 2 - 0.004];
    for (let i = 0; i < 9; i++) {
      for (let j = 0; j < 17; j++) targets.push(view.group.localToWorld(new THREE.Vector3(-hw + (j * hw) / 8, -hh + (i * hh) / 4, 0)));
    }
    const eyes = [];
    for (const y of [PLAYER.eye, 2.9]) {
      for (const x of [9.4, 8.6, 7, 4, -4, -9]) {
        for (const z of [-4.6, -3.2, -2.4, -1.6, -0.6, 1, 4, 7.5]) eyes.push(new THREE.Vector3(x + room.origin.x, y, z + room.origin.z));
      }
    }
    let leaks = 0;
    for (const eye of eyes) {
      for (const target of targets) {
        ray.set(eye, target.clone().sub(eye).normalize());
        if (!ray.intersectObjects(solids, false).length) leaks++;
      }
    }
    expect(leaks).toBe(0);
  });

  it('number the bays so that they read from the room: 01 on the empty one, 02 on the sleeper’s', () => {
    const lit = partTriangles('dock_shell').filter((t) => t.kind === KIT_KINDS.Kit_State);
    const triangle = new THREE.Triangle();
    const on = (x, y) => lit.some((t) => triangle.set(t.a, t.b, t.c).containsPoint(new THREE.Vector3(x, y, t.a.z)));
    const read = (side) => {
      const mine = lit.filter((t) => t.box.getCenter(new THREE.Vector3()).x * side > 0).sort((a, b) => a.box.min.x - b.box.min.x);
      // The lamp, then the two digits, each a run of touching pieces.
      const groups = [];
      for (const t of mine) {
        const last = groups.at(-1);
        if (last && t.box.min.x <= last.max.x + 0.008) last.union(t.box);
        else groups.push(t.box.clone());
      }
      expect(groups).toHaveLength(3);
      const digits = { abcdef: '0', bc: '1', abdeg: '2' };
      return groups.slice(1).map((g) => {
        const [h, w] = [g.max.y - g.min.y, 0.056];
        expect(h).toBeGreaterThan(0.08);
        expect(h).toBeLessThan(0.12);
        const [x0, y0] = [g.max.x - w, g.min.y];
        const at = { a: [0.5, 0.95], b: [0.86, 0.73], c: [0.86, 0.27], d: [0.5, 0.05], e: [0.14, 0.27], f: [0.14, 0.73], g: [0.5, 0.5] };
        const segments = Object.keys(at).filter((k) => on(x0 + at[k][0] * w, y0 + at[k][1] * h));
        return digits[segments.join('')] ?? segments.join('');
      });
    };
    expect(read(-1)).toEqual(['0', '1']);
    expect(read(1)).toEqual(['0', '2']);
  });
});
