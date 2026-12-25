import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial, kitMotion, KIT_MOTION } from '../src/render/PropKit.js';
import { createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { WINDOW, windowPlace, windowBox, windowOpening, splitWall } from '../src/render/ControlWindow.js';
import { ControlRoomView, WINDOW_PARTS, SWING, chairYaw } from '../src/render/ControlRoomView.js';
import { SceneView } from '../src/render/SceneView.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials, energyShared } from '../src/render/EnergyMaterials.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { KIT_CATALOG, planRoom, decorFootprint, mulberry32 } from '../src/render/LabDecor.js';
import { buildRunGeometry } from '../src/render/FittingRuns.js';
import { TRIM_PARTS, roomArea, roomTrim } from '../src/render/RoomTrim.js';
import { wallSteel } from '../src/render/WallSteel.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { COLORS, CYCLE_TICKS, PLAYER, TICK_RATE } from '../src/core/config.js';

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

/** Room 1 of a fresh game, with its window and a stand-in for the plug. */
const stage = () => {
  const sim = new Simulation();
  sim.roomManager.begin(0);
  const room = sim.rooms[0];
  const ctx = { ...baseCtx(), kit, kitMaterial: createKitMaterial() };
  const plug = new THREE.Object3D();
  const view = new ControlRoomView(sim, room, ctx, plug);
  view.update(0, 1, FRAME);
  view.group.updateMatrixWorld(true);
  return { sim, room, ctx, plug, view };
};

/** A fresh game whose room 1 has no window, and that room. */
const plainGame = () => new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 1 ? { ...cfg, decor: { theme: cfg.decor.theme } } : cfg)) });
const bare = () => plainGame().rooms[0];

const box3 = ({ min, max }) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));
/** Whether two boxes share some space: touching faces do not. */
const meets = (a, b, eps = 1e-4) => ['x', 'y', 'z'].every((k) => a.min[k] < b.max[k] - eps && a.max[k] > b.min[k] + eps);
const volume = ({ min, max }) => [0, 1, 2].reduce((v, i) => v * Math.max(0, max[i] - min[i]), 1);
const overlap = (a, b) => volume({ min: a.min.map((v, i) => Math.max(v, b.min[i])), max: a.max.map((v, i) => Math.min(v, b.max[i])) });
const holds = (b, p) => p.every((v, i) => v > b.min[i] && v < b.max[i]);

/** The room-local window box, in world metres (room 1 sits at the origin, but say it anyway). */
const worldWindow = (room) => box3(windowBox(room)).translate(new THREE.Vector3(room.origin.x, 0, room.origin.z));

/** The west wall of room 1: the one the window is cut in. */
const westWall = (room) => room.geometry.walls.find((b) => Math.abs(b.max[0] - (room.origin.x - 6.8)) < 1e-6 && b.max[2] - b.min[2] > 11);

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

/** A part's triangles as a mesh that only front faces can be hit on, placed as the view places it. */
const solidMesh = (source) => {
  const mesh = new THREE.Mesh(source.geometry, new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
  source.updateWorldMatrix(true, false);
  mesh.matrixAutoUpdate = false;
  mesh.matrix.copy(source.matrixWorld);
  mesh.matrixWorld.copy(source.matrixWorld);
  return mesh;
};

const worldTriangles = (mesh) => {
  mesh.updateWorldMatrix(true, false);
  const position = mesh.geometry.getAttribute('position');
  const index = mesh.geometry.getIndex();
  const at = (i) => new THREE.Vector3().fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(mesh.matrixWorld);
  const count = (index ? index.count : position.count) / 3;
  return Array.from({ length: count }, (_, t) => [at(3 * t), at(3 * t + 1), at(3 * t + 2)]);
};

/** The distance in plan (x, z) from a point to a triangle seen from above: 0 inside it. */
const planDistance = ([x, z], tri) => {
  const p = tri.map((v) => [v.x, v.z]);
  const side = (a, b) => (b[0] - a[0]) * (z - a[1]) - (b[1] - a[1]) * (x - a[0]);
  const sides = [side(p[0], p[1]), side(p[1], p[2]), side(p[2], p[0])];
  const area = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[2][0] - p[0][0]);
  if (Math.abs(area) > 1e-9 && (sides.every((s) => s >= 0) || sides.every((s) => s <= 0))) return 0;
  return Math.min(
    ...[0, 1, 2].map((i) => {
      const [a, b] = [p[i], p[(i + 1) % 3]];
      const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
      const k = THREE.MathUtils.clamp(((x - a[0]) * dx + (z - a[1]) * dz) / Math.max(1e-12, dx * dx + dz * dz), 0, 1);
      return Math.hypot(x - a[0] - k * dx, z - a[1] - k * dz);
    }),
  );
};

const partBounds = (name) => {
  const g = kit.geometry(name);
  g.computeBoundingBox();
  return g.boundingBox;
};
const triangles = (name) => kit.geometry(name).getIndex().count / 3;

describe('the window’s place', () => {
  it('is in room 1 alone, level with the plate', () => {
    const sim = new Simulation();
    expect(sim.rooms.filter((room) => windowBox(room)).map((room) => room.index)).toEqual([0]);
    const room = sim.rooms[0];
    const place = windowPlace(room);
    expect(place.x).toBeCloseTo(-6.8, 9);
    expect(place.y).toBe(3.05);
    expect(place.z).toBe(2.5);
    expect(place.rotY).toBeCloseTo(Math.PI / 2, 9);
    expect(room.byId.pA.pos.z - room.origin.z).toBe(place.z);
    expect(windowPlace(bare())).toBeNull();
    expect(windowOpening(bare())).toBeNull();
  });

  it('takes the frame’s box off the wall, and opens through the whole thickness of it', () => {
    const room = new Simulation().rooms[0];
    const close = (a, b) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));
    const frame = windowBox(room);
    close(frame.min, [-6.8, 1.76, 0.36]);
    close(frame.max, [-6.72, 4.34, 4.64]);
    const hole = windowOpening(room);
    close(hole.min, [-7.2, 1.9, 0.5]);
    close(hole.max, [-6.8, 4.2, 4.5]);
  });
});

describe('the wall with the hole in it', () => {
  it('is cut into boxes that tile it exactly, all but the opening', () => {
    const room = new Simulation().rooms[0];
    const wall = westWall(room);
    const hole = windowOpening(room);
    const pieces = splitWall(wall, hole);
    expect(pieces.length).toBeGreaterThanOrEqual(4);
    expect(pieces.reduce((sum, p) => sum + volume(p), 0)).toBeCloseTo(volume(wall) - overlap(wall, hole), 9);
    pieces.forEach((p, i) => {
      expect(volume(p)).toBeGreaterThan(0);
      expect(overlap(p, wall)).toBeCloseTo(volume(p), 9);
      expect(overlap(p, hole)).toBeCloseTo(0, 9);
      for (const q of pieces.slice(i + 1)) expect(overlap(p, q)).toBeCloseTo(0, 9);
    });
  });

  it('keeps the pieces beside the opening at full height, so the cornice stays where it was', () => {
    const room = new Simulation().rooms[0];
    const wall = westWall(room);
    const hole = windowOpening(room);
    const beside = splitWall(wall, hole).filter((p) => p.max[2] <= hole.min[2] + 1e-9 || p.min[2] >= hole.max[2] - 1e-9);
    expect(beside).toHaveLength(2);
    for (const p of beside) expect([p.min[1], p.max[1]]).toEqual([wall.min[1], wall.max[1]]);
  });

  it('leaves a wall clear of the hole, or with no hole, as it was', () => {
    const room = new Simulation().rooms[0];
    const hole = windowOpening(room);
    for (const wall of room.geometry.walls) {
      if (wall !== westWall(room)) expect(splitWall(wall, hole)).toEqual([wall]);
      expect(splitWall(wall, null)).toEqual([wall]);
    }
  });

  it('is only drawn so: the walls a player meets are the same as ever', () => {
    const sim = new Simulation();
    const before = JSON.stringify(sim.rooms.map((r) => r.geometry));
    buildStubbedLab(sim);
    expect(JSON.stringify(sim.rooms.map((r) => r.geometry))).toBe(before);
    const solid = sim.rooms[0].geometry.walls.some((b) => holds(b, [-7, 3, 2.5]));
    expect(solid).toBe(true);
  });

  it('is drawn with the hole open, and a plug of the same wall in it', () => {
    const sim = new Simulation();
    const mats = createMaterials(TIERS.high);
    const lab = buildStubbedLab(sim, mats);
    const hole = windowOpening(sim.rooms[0]);
    const drawn = instanceBoxes(lab.meshes.walls);
    const plug = lab.plugs[0];
    expect(plug.isInstancedMesh).toBe(true);
    expect(plug.count).toBe(1);
    expect(plug.material).toBe(mats.wall);
    expect(plug.castShadow && plug.receiveShadow).toBe(true);
    expect(plug.visible).toBe(true);
    expect(plug.parent).toBe(lab.group);
    // The only others in the lab are for room 5's fan and room 6's Hunter dock.
    expect(Object.keys(lab.plugs)).toEqual(['0', '4', '5']);
    const [filling] = instanceBoxes(plug);
    for (const x of [-7.19, -7, -6.81]) {
      for (let y = 1.95; y < 4.2; y += 0.25) {
        for (let z = 0.55; z < 4.5; z += 0.25) {
          expect(drawn.some((b) => holds(b, [x, y, z])), `${x} ${y} ${z}`).toBe(false);
          expect(holds(filling, [x, y, z])).toBe(true);
        }
      }
    }
    // Over the opening's own stretch, and no further along the wall. It reaches the wall's top, as the cornice hangs there.
    expect([filling.min[2], filling.max[2], filling.min[1]].map((v) => Number(v.toFixed(3)))).toEqual([0.5, 4.5, 1.9]);
    expect(filling.max[1]).toBeCloseTo(westWall(sim.rooms[0]).max[1], 9);
    // Every other wall is drawn as it was without a window: only the one box is now several.
    const whole = buildStubbedLab(plainGame(), mats);
    expect(Object.keys(whole.plugs)).toEqual(['4', '5']);
    const before = instanceBoxes(whole.meshes.walls).map((b) => JSON.stringify(b));
    const after = drawn.map((b) => JSON.stringify(b));
    expect(before.filter((b) => !after.includes(b))).toHaveLength(1);
    expect(after.filter((b) => !before.includes(b))).toHaveLength(splitWall(westWall(sim.rooms[0]), hole).length);
    expect(after.length).toBe(before.length + splitWall(westWall(sim.rooms[0]), hole).length - 1);
  });
});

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

/** A run of wall steel as a world box. */
function runBox({ n: [nx], at, from, to, y0, y1, depth, n }) {
  const out = at + (n[0] || n[1]) * depth;
  const [lo, hi] = [Math.min(at, out), Math.max(at, out)];
  return nx ? box3({ min: [lo, y0, from], max: [hi, y1, to] }) : box3({ min: [from, y0, lo], max: [to, y1, hi] });
}

/** The runs of one kind on room 1's west wall, in order along it. */
const westRuns = (room, kind) =>
  wallSteel(roomArea(room))
    .filter((r) => r.kind === kind && r.n[0] === 1 && Math.abs(r.at - (room.origin.x - 6.8)) < 1e-6)
    .sort((a, b) => a.from - b.from);

describe('the room keeps clear of the window', () => {
  it.each([1, 0.6])('has nothing planned, lit or screwed on where the window is, at density %s', (density) => {
    const room = new Simulation().rooms[0];
    const glazed = worldWindow(room);
    for (const [name, taken] of dressing(room, density)) expect(meets(glazed, taken), name).toBe(false);
  });

  it('keeps the posts, the cornice and the console under the window', () => {
    const room = new Simulation().rooms[0];
    const posts = westRuns(room, 'post').map((r) => Number(((r.from + r.to) / 2).toFixed(1)));
    expect(posts).toEqual(expect.arrayContaining([0, 5]));
    for (const post of westRuns(room, 'post')) expect([post.y0, post.y1]).toEqual([expect.any(Number), room.h]);
    const cornice = westRuns(room, 'cornice');
    expect(cornice.some((r) => r.from < 2.5 && r.to > 2.5)).toBe(true);
    const plan = planRoom(room, KIT_CATALOG, mulberry32(1));
    expect(plan.pieces.some((p) => p.name === 'decor_console' && Math.abs(p.x + 6.8) < 1e-6 && Math.abs(p.z - 1.25) < 1e-6)).toBe(true);
  });

  it('butts the rail on the frame from both sides', () => {
    const room = new Simulation().rooms[0];
    const rail = westRuns(room, 'rail');
    const before = rail.find((r) => Math.abs(r.to - 0.36) < 1e-6);
    const after = rail.find((r) => Math.abs(r.from - 4.64) < 1e-6);
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(before.taper[1]).toBe(false);
    expect(after.taper[0]).toBe(false);
    expect(rail.some((r) => r.from < 2.5 && r.to > 2.5)).toBe(false);
    // Without a window the rail runs straight through, with a brass stud where the window now is.
    const plain = bare();
    expect(westRuns(plain, 'rail').some((r) => r.from < 2.5 && r.to > 2.5)).toBe(true);
    const stud = (r) => roomTrim(r).some((t) => t.name === 'trim_stud' && Math.abs(t.x + 6.8) < 0.1 && Math.abs(t.z - 2.5) < 1e-6);
    expect(stud(plain)).toBe(true);
    expect(stud(room)).toBe(false);
  });
});

describe('the parts', () => {
  it('are all there, and within their budgets', () => {
    for (const name of WINDOW_PARTS) expect(kit.has(name), name).toBe(true);
    expect(triangles('window_frame')).toBeLessThanOrEqual(450);
    expect(triangles('control_room')).toBeLessThanOrEqual(2400);
    expect(triangles('control_chair')).toBeLessThanOrEqual(450);
    expect(triangles('control_plan_state')).toBeLessThanOrEqual(4);
  });

  it('make a frame that reaches past the hole all round, and no further off the wall than a body can come', () => {
    const { min, max } = partBounds('window_frame');
    expect(max.x).toBeCloseTo(WINDOW.width / 2 + WINDOW.frame, 4);
    expect(min.x).toBeCloseTo(-max.x, 4);
    expect(max.y).toBeCloseTo(WINDOW.height / 2 + WINDOW.frame, 4);
    expect(min.y).toBeCloseTo(-max.y, 4);
    expect(max.z).toBeLessThanOrEqual(WINDOW.depth + 1e-4);
    expect(WINDOW.depth).toBeLessThan(PLAYER.radius);
    // Right through the wall.
    expect(min.z).toBeLessThanOrEqual(-0.4);
  });

  it('line the hole, so its raw edge never shows', () => {
    const { view } = stage();
    const frame = solidMesh(view.frame);
    const ray = new THREE.Raycaster();
    const local = new THREE.Vector3();
    const toLocal = view.group.matrixWorld.clone().invert();
    const hit = (from, way) => {
      const origin = from.clone().applyMatrix4(view.group.matrixWorld);
      const direction = way.clone().transformDirection(view.group.matrixWorld);
      ray.set(origin, direction);
      const [first] = ray.intersectObject(frame, false);
      return first ? local.copy(first.point).applyMatrix4(toLocal) : null;
    };
    const [hw, hh] = [WINDOW.width / 2, WINDOW.height / 2];
    for (const z of [-0.39, -0.3, -0.2, -0.05, -0.01]) {
      for (const u of [-0.8, -0.35, 0.02, 0.45, 0.85]) {
        // Toward the sill and the head, then toward the two jambs.
        expect(hit(new THREE.Vector3(u * hw, -hh + 0.06, z), new THREE.Vector3(0, -1, 0))?.y).toBeGreaterThan(-hh);
        expect(hit(new THREE.Vector3(u * hw, hh - 0.06, z), new THREE.Vector3(0, 1, 0))?.y).toBeLessThan(hh);
        expect(hit(new THREE.Vector3(-hw + 0.06, u * hh, z), new THREE.Vector3(-1, 0, 0))?.x).toBeGreaterThan(-hw);
        expect(hit(new THREE.Vector3(hw - 0.06, u * hh, z), new THREE.Vector3(1, 0, 0))?.x).toBeLessThan(hw);
      }
    }
    // The wall face round the hole, seen from the room.
    for (const u of [-0.95, -0.5, 0, 0.5, 0.95]) {
      for (const s of [-1, 1]) {
        for (const at of [new THREE.Vector3(u * hw, s * (hh + 0.07), 0.3), new THREE.Vector3(s * (hw + 0.07), u * hh, 0.3)]) {
          expect(hit(at, new THREE.Vector3(0, 0, -1))?.z, `${at.x} ${at.y}`).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it('close the room behind, so nowhere in room 1 can anyone see out of it', () => {
    const { view, room } = stage();
    const solids = [solidMesh(view.frame), solidMesh(view.shell)];
    const ray = new THREE.Raycaster();
    const hole = windowOpening(room);
    const inside = (lo, hi, i, n) => lo + 0.004 + ((hi - lo - 0.008) * i) / (n - 1);
    const targets = [];
    for (let i = 0; i < 9; i++) {
      for (let j = 0; j < 13; j++) targets.push(new THREE.Vector3(hole.max[0], inside(hole.min[1], hole.max[1], i, 9), inside(hole.min[2], hole.max[2], j, 13)));
    }
    // Eyes standing and at the top of a jump, over the whole floor and hard against the window's wall.
    const eyes = [];
    for (const y of [PLAYER.eye, 2.9]) {
      for (const x of [-6.45, -5.6, -4.5, -2, 1, 4, 6.45]) {
        for (const z of [-5.65, -3, -0.6, 0.4, 1.5, 2.5, 3.5, 4.6, 5.65]) eyes.push(new THREE.Vector3(x, y, z));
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

  it('keep the room behind within the place given to it', () => {
    const { min, max } = partBounds('control_room');
    expect(min.x).toBeGreaterThanOrEqual(-2.61);
    expect(max.x).toBeLessThanOrEqual(2.61);
    expect(min.z).toBeGreaterThanOrEqual(-3.41);
    expect(max.z).toBeLessThanOrEqual(-0.39);
    expect(min.y).toBeCloseTo(-1.75, 3);
    expect(max.y).toBeCloseTo(1.45, 3);
  });

  it('stand the chair’s head rest up against the screens', () => {
    const { view } = stage();
    const top = new THREE.Box3().setFromObject(view.chair).max.y;
    expect(top).toBeGreaterThanOrEqual(2.75);
    expect(top).toBeLessThanOrEqual(2.8);
  });

  it('give the chair room to swing, clear of the desk and the walls', () => {
    const { view } = stage();
    const axis = view.chair.getWorldPosition(new THREE.Vector3());
    const position = view.chair.geometry.getAttribute('position');
    const reach = Math.max(...Array.from({ length: position.count }, (_, i) => Math.hypot(position.getX(i), position.getZ(i))));
    const chair = new THREE.Box3().setFromObject(view.chair);
    // All it turns through is inside this circle, whatever the angle. Only the floor it stands on may come into it.
    const near = worldTriangles(view.shell).filter(
      (tri) => Math.max(...tri.map((v) => v.y)) > chair.min.y + 0.01 && Math.min(...tri.map((v) => v.y)) < chair.max.y,
    );
    expect(near.length).toBeGreaterThan(100);
    expect(Math.min(...near.map((tri) => planDistance([axis.x, axis.z], tri)))).toBeGreaterThan(reach + 0.03);
  });
});

describe('the chair', () => {
  const seconds = Array.from({ length: 600 * 60 }, (_, i) => i / 60);
  const off = seconds.map((t) => chairYaw(t) - SWING.turn);
  const degrees = THREE.MathUtils.radToDeg;

  it('stands turned about 35 degrees aside, and swings a few degrees now and then', () => {
    expect(Math.abs(degrees(SWING.turn))).toBeCloseTo(35, 0);
    const most = Math.max(...off.map(Math.abs));
    expect(degrees(most)).toBeGreaterThan(2);
    expect(degrees(most)).toBeLessThan(8);
  });

  it('is still far longer than it moves, and never quick', () => {
    const still = off.filter((v) => Math.abs(degrees(v)) < 0.15).length;
    expect(still / off.length).toBeGreaterThan(0.7);
    expect(SWING.hz).toBeLessThanOrEqual(0.3);
    const speed = Math.max(...off.slice(1).map((v, i) => Math.abs(v - off[i]) * 60));
    expect(speed).toBeLessThan(SWING.amplitude * 2 * Math.PI * 0.3);
  });

  it('is turned by the time alone, so the same moment always finds it the same', () => {
    const { view } = stage();
    for (const t of [0, 4.2, 100.7]) {
      view.update(t, 1, 0);
      expect(view.chair.rotation.y).toBe(chairYaw(t));
      view.update(t, 0.3, 0.2);
      expect(view.chair.rotation.y).toBe(chairYaw(t));
    }
  });
});

describe('the plan on the big screen', () => {
  const uniforms = (view) => view.plan.material.uniforms;
  const stand = (sim, x, z) => {
    for (const v of [sim.player.pos, sim.player.prevPos]) Object.assign(v, { x, y: 0, z });
  };
  const dot = (stageSet, x, z) => {
    stand(stageSet.sim, x, z);
    stageSet.view.update(0, 1, 0);
    return uniforms(stageSet.view).uPlayer.value.clone();
  };

  it('puts the player’s dot in the plate’s ring when they stand on the plate', () => {
    const set = stage();
    const { pos } = set.room.byId.pA;
    const at = dot(set, pos.x, pos.z);
    const [ring] = uniforms(set.view).uPlates.value;
    expect(at.z).toBe(1);
    expect(ring.z).toBeGreaterThan(0);
    expect(Math.hypot(at.x - ring.x, at.y - ring.y)).toBeLessThan(ring.z);
  });

  it('is turned as the window’s watcher faces: up is west, toward the window, and right is north, toward the exit', () => {
    const set = stage();
    const middle = dot(set, 0, 0);
    const west = dot(set, -3, 0);
    const north = dot(set, 0, -3);
    expect(Math.hypot(middle.x, middle.y)).toBe(0);
    expect(west.y).toBeGreaterThan(0.1);
    expect(west.x).toBeCloseTo(0, 9);
    expect(north.x).toBeGreaterThan(0.1);
    expect(north.y).toBeCloseTo(0, 9);
  });

  it('fits the whole room on the screen, outline, inner wall and gate gap and node', () => {
    const set = stage();
    const u = uniforms(set.view);
    set.view.plan.geometry.computeBoundingBox();
    const screen = set.view.plan.geometry.boundingBox.max;
    expect(u.uOutline.value.x).toBeLessThan(screen.x);
    expect(u.uOutline.value.y).toBeLessThan(screen.y);
    // 12 m of room across the screen, 14 m up it.
    expect(u.uOutline.value.x / u.uOutline.value.y).toBeCloseTo(12 / 14, 6);
    expect(u.uWalls.value).toHaveLength(set.room.cfg.walls.filter((b) => b[6] !== 'lintel').length);
    const inWall = (x, z) => {
      const at = dot(set, x, z);
      return u.uWalls.value.some((w) => Math.abs(at.x - w.x) <= w.z && Math.abs(at.y - w.y) <= w.w);
    };
    expect(inWall(-4, -1)).toBe(true);
    expect(inWall(4, -1)).toBe(true);
    expect(inWall(0, -1)).toBe(false);
    const node = dot(set, set.room.byId.core.pos.x, set.room.byId.core.pos.z);
    expect(u.uNodes.value).toHaveLength(1);
    expect([u.uNodes.value[0].x, u.uNodes.value[0].y]).toEqual([node.x, node.y]);
  });

  it('follows the player between steps as the camera does', () => {
    const set = stage();
    stand(set.sim, 2, 0);
    set.sim.player.prevPos.x = 0;
    set.view.update(0, 0.5, FRAME);
    const half = uniforms(set.view).uPlayer.value.clone();
    const whole = dot(set, 1, 0);
    expect(half.y).toBeCloseTo(whole.y, 9);
  });

  it('shows an Echo for each one in the room, and drops it when it goes', () => {
    const set = stage();
    const { sim, view } = set;
    const echoes = () => uniforms(view).uEchoes.value;
    expect(echoes()).toHaveLength(set.room.cfg.maxEchoes);
    expect(echoes().filter((e) => e.z > 0)).toHaveLength(0);
    for (let i = 0; i < CYCLE_TICKS + 5 && !sim.echoes.echoes.length; i++) sim.step();
    view.update(0, 1, FRAME);
    expect(sim.echoes.echoes).toHaveLength(1);
    const shown = echoes().filter((e) => e.z > 0);
    expect(shown).toHaveLength(1);
    const [echo] = sim.echoes.echoes;
    const there = dot(set, echo.pos.x, echo.pos.z);
    view.update(0, 1, 0);
    expect(echoes()[0].x).toBeCloseTo(there.x, 9);
    expect(echoes()[0].y).toBeCloseTo(there.y, 9);
    sim.echoes.clear();
    view.update(0, 1, FRAME);
    expect(echoes().filter((e) => e.z > 0)).toHaveLength(0);
  });

  it('shows no dot when the player is in another room', () => {
    const { sim, view } = stage();
    for (let i = 0; i < CYCLE_TICKS + 5 && !sim.echoes.echoes.length; i++) sim.step();
    sim.roomManager.begin(1);
    view.update(0, 1, FRAME);
    expect(uniforms(view).uPlayer.value.z).toBe(0);
    expect(uniforms(view).uEchoes.value.filter((e) => e.z > 0)).toHaveLength(0);
  });
});

describe('the view', () => {
  const meshes = (view) => {
    const out = [];
    view.group.traverse((o) => o.isMesh && out.push(o));
    return out;
  };

  it('costs fewer than ten draw calls, with no light and no shadow from the room behind', () => {
    const { view } = stage();
    expect(meshes(view).length).toBeLessThan(10);
    let lights = 0;
    view.group.traverse((o) => (lights += o.isLight ? 1 : 0));
    expect(lights).toBe(0);
    for (const m of [view.shell, view.chair, view.plan, view.pane]) {
      expect(m.castShadow || m.receiveShadow).toBe(false);
      expect(m.material.isShaderMaterial).toBe(true);
      expect(m.material.lights).toBe(false);
      expect(m.material.transmission).toBeUndefined();
      expect(m.material.fog).toBe(true);
      expect(m.frustumCulled).toBe(true);
    }
    for (const m of [view.shell, view.chair, view.plan]) expect([m.material.transparent, m.material.depthWrite]).toEqual([false, true]);
    expect(view.chair.material).toBe(view.shell.material);
  });

  it('frames the window in the kit’s own material, casting as the walls do', () => {
    const { view, ctx } = stage();
    expect(view.frame.material).toBe(ctx.kitMaterial);
    expect(view.frame.castShadow && view.frame.receiveShadow).toBe(true);
  });

  it('glazes it with a pane that hides nothing, drawn before the Echoes and whatever floats in the room', () => {
    const { view } = stage();
    const { material } = view.pane;
    expect(material.transparent).toBe(true);
    expect(material.depthWrite).toBe(false);
    // The Echo's depth pass is drawn at -2: the pane, behind it, has to be down first.
    expect(view.pane.renderOrder).toBeLessThan(-2);
    expect(view.pane.position.z).toBeCloseTo(-0.12, 9);
    const lamps = material.uniforms.uLamps.value;
    expect(lamps).toHaveLength(ceilingPanels(new Simulation().rooms[0].bounds).length);
  });

  it('moves the room’s details with the kit’s own motion code, and dims all that glows with the lab’s power', () => {
    const { view } = stage();
    expect(view.shell.material.vertexShader).toContain(kitMotion(KIT_MOTION));
    for (const m of [view.shell, view.plan, view.pane]) {
      expect(m.material.uniforms.uPower).toBe(energyShared.uPower);
      expect(m.material.vertexShader).toContain('#include <fog_vertex>');
      expect(m.material.fragmentShader).toContain('#include <fog_fragment>');
      expect(m.material.fragmentShader).toMatch(/uPower \* uPower/);
    }
    expect(view.shell.material.uniforms.uTime).toBe(energyShared.uTime);
  });

  it('fills the hole only until it is there', () => {
    const { plug, view } = stage();
    expect(plug.visible).toBe(false);
    view.dispose();
    expect(plug.visible).toBe(true);
  });

  it('takes a step of no time, and needs no plug', () => {
    const sim = new Simulation();
    const view = new ControlRoomView(sim, sim.rooms[0], { ...baseCtx(), kit, kitMaterial: createKitMaterial() });
    expect(() => view.update(0, 1, 0)).not.toThrow();
    expect(() => view.update(0, 0)).not.toThrow();
  });
});

describe('the window in the scene', () => {
  /** A SceneView's object views, without a renderer. */
  const scene = () => {
    const sim = new Simulation();
    const view = Object.create(SceneView.prototype);
    Object.assign(view, {
      sim,
      viewCtx: baseCtx(),
      renderer: { labEnv: { bind: () => {} } },
      lab: { roomInfo: sim.rooms.map(() => ({ cones: [] })), plugs: [new THREE.Object3D()] },
      visibleRoom: 0,
      kit: null,
    });
    view.roomGroups = sim.rooms.map(() => new THREE.Group());
    view.views = sim.rooms.map(() => []);
    return view;
  };
  const windows = (view) =>
    view.views.flatMap((views, room) => views.filter((v) => v instanceof ControlRoomView).map((control) => ({ room, control })));

  it('is put in room 1 when the kit arrives, hidden and shown with its room, and takes the plug out', () => {
    const view = scene();
    view.setKit(kit);
    const [{ room, control }, ...more] = windows(view);
    expect(more).toEqual([]);
    expect(room).toBe(0);
    expect(view.roomGroups[0].children).toEqual([control.group]);
    expect(view.lab.plugs[0].visible).toBe(false);
    for (const v of view.views[0]) v.update(0, 1, FRAME);
    expect(view.conesIn(0)).toEqual([]);
    view.setKit(kit);
    expect(windows(view)).toHaveLength(1);
  });

  it.each(['window_frame', 'control_room', 'control_chair', 'control_plan_state'])(
    'leaves the plug in, and says nothing, with a kit that lacks %s',
    (name) => {
      const view = scene();
      expect(() => view.setKit(without(name))).not.toThrow();
      expect(windows(view)).toEqual([]);
      expect(view.roomGroups[0].children).toEqual([]);
      expect(view.lab.plugs[0].visible).toBe(true);
    },
  );
});
