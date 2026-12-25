import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial } from '../src/render/PropKit.js';
import { createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { FAN, fanPlace, fanBox, fanOpening } from '../src/render/WallFan.js';
import { WallFanView, FAN_PARTS, FAN_MOVE, FAN_PATCH, fanAngle, patchLight } from '../src/render/WallFanView.js';
import { splitWall } from '../src/render/ControlWindow.js';
import { NO_REFLECTION_LAYER } from '../src/render/FloorReflector.js';
import { SceneView } from '../src/render/SceneView.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials, energyShared } from '../src/render/EnergyMaterials.js';
import { KIT_CATALOG, planRoom, decorFootprint, mulberry32 } from '../src/render/LabDecor.js';
import { buildRunGeometry } from '../src/render/FittingRuns.js';
import { TRIM_PARTS, roomArea, roomTrim } from '../src/render/RoomTrim.js';
import { signAt } from '../src/render/RoomKeepOuts.js';
import { wallSteel } from '../src/render/WallSteel.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { lightFingerprint } from '../src/render/LightFile.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { COLORS, TICK_RATE, WALL_THICKNESS } from '../src/core/config.js';

const FRAME = 1 / TICK_RATE;
/** Room 5. */
const FIVE = 4;
const DEG = Math.PI / 180;
const TURN = 2 * Math.PI;
/** The blades' mean speed (rad/s). */
const SPEED = (FAN_MOVE.rpm * TURN) / 60;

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

/** Room 5 of a fresh game with the player in it, its fan and a stand-in for the plug. */
function stage() {
  const sim = new Simulation();
  sim.roomManager.begin(FIVE);
  const room = sim.rooms[FIVE];
  const ctx = { ...baseCtx(), kit, kitMaterial: createKitMaterial() };
  const plug = new THREE.Object3D();
  const view = new WallFanView(sim, room, ctx, plug);
  view.group.updateMatrixWorld(true);
  return { sim, room, ctx, plug, view };
}

/** `seconds` of frames. */
function run(view, seconds, step = FRAME) {
  const steps = Math.round(seconds / step);
  for (let i = 0; i < steps; i++) view.update(i * step, 1, step);
}

const meshes = (view) => {
  const out = [];
  view.group.traverse((o) => o.isMesh && out.push(o));
  return out;
};

/** How far `to` is past `from`, the short way round. */
const turned = (from, to) => THREE.MathUtils.euclideanModulo(to - from + Math.PI, TURN) - Math.PI;

const box3 = ({ min, max }) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));
/** Whether two boxes share some space: touching faces do not. */
const meets = (a, b, eps = 1e-4) => ['x', 'y', 'z'].every((k) => a.min[k] < b.max[k] - eps && a.max[k] > b.min[k] + eps);
const holds = (b, p) => p.every((v, i) => v > b.min[i] && v < b.max[i]);
const volume = ({ min, max }) => [0, 1, 2].reduce((v, i) => v * Math.max(0, max[i] - min[i]), 1);
const worldBox = (room) => box3(fanBox(room)).translate(new THREE.Vector3(room.origin.x, 0, room.origin.z));

/** Room 5 without its fan. */
const plainGame = () => new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 5 ? { ...cfg, decor: { theme: cfg.decor.theme } } : cfg)) });

/** The north wall's piece the fan is cut in: the one east of the exit door. */
const northWall = (room) =>
  room.geometry.walls.find((b) => Math.abs(b.max[2] - (room.origin.z - 11.8)) < 1e-6 && holds(b, [room.origin.x, 4.75, room.origin.z - 12]));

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

const triangles = (name) => kit.geometry(name).getIndex().count / 3;

/** Points spread over every triangle of the named parts, `n` to a side. */
function surface(names, n = 12) {
  const out = [];
  for (const name of names) {
    const g = kit.geometry(name);
    const position = g.getAttribute('position');
    const index = g.getIndex();
    for (let t = 0; t < index.count / 3; t++) {
      const [a, b, c] = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(position, index.getX(3 * t + k)));
      for (let i = 0; i <= n; i++) {
        for (let j = 0; i + j <= n; j++) {
          out.push(a.clone().multiplyScalar(1 - (i + j) / n).addScaledVector(b, i / n).addScaledVector(c, j / n));
        }
      }
    }
  }
  return out;
}

const radiusOf = (p) => Math.hypot(p.x, p.y);
const boundsOf = (name) => {
  const g = kit.geometry(name);
  g.computeBoundingBox();
  return g.boundingBox;
};

describe('the fan’s place', () => {
  it('is in room 5 alone, high in its north wall, in line with the shuttle', () => {
    const sim = new Simulation();
    expect(sim.rooms.filter((room) => fanBox(room)).map((room) => room.index)).toEqual([FIVE]);
    const room = sim.rooms[FIVE];
    const place = fanPlace(room);
    expect([place.x, place.y, place.z].map((v) => Number(v.toFixed(6)))).toEqual([0, 4.75, -11.8]);
    expect(place.rotY).toBeCloseTo(0, 9);
    const plain = plainGame().rooms[FIVE];
    expect([fanPlace(plain), fanBox(plain), fanOpening(plain)]).toEqual([null, null, null]);
  });

  it('takes a 2.7 m square off the wall, and cuts a hole through it that its housing covers', () => {
    expect(FAN.radius).toBe(1.12);
    expect(2 * FAN.half).toBeLessThanOrEqual(2.7 + 1e-9);
    expect(FAN.depth).toBeLessThanOrEqual(0.2);
    const room = new Simulation().rooms[FIVE];
    const close = (a, b) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));
    const frame = fanBox(room);
    close(frame.min, [-FAN.half, 4.75 - FAN.half, -11.8]);
    close(frame.max, [FAN.half, 4.75 + FAN.half, -11.8 + FAN.depth]);
    const hole = fanOpening(room);
    const { x, z } = room.origin;
    close(hole.min, [x - FAN.hole, 4.75 - FAN.hole, z - 11.8 - WALL_THICKNESS]);
    close(hole.max, [x + FAN.hole, 4.75 + FAN.hole, z - 11.8]);
    // Room for the orifice, and every corner of it under the housing's face, inside the cut-off corners.
    expect(FAN.hole).toBeGreaterThan(FAN.duct.radius);
    expect(2 * FAN.hole).toBeLessThan(2 * FAN.half - FAN.chamfer - 0.04);
    const wall = northWall(room);
    expect(hole.min[2]).toBeLessThanOrEqual(wall.min[2] + 1e-9);
    expect(hole.max[2]).toBeGreaterThanOrEqual(wall.max[2] - 1e-9);
  });

  it('clears the exit door and its sign, the pipes under the ceiling, the tank risers and the cable tray', () => {
    const room = new Simulation().rooms[FIVE];
    const box = worldBox(room);
    const at = (x) => room.origin.x + x;
    // The exit door and its sign.
    expect(box.min.x).toBeGreaterThan(at(room.cfg.exitX + 2));
    expect(box.min.x).toBeGreaterThan(at(signAt(room).x + 1.2 + 1));
    const roundels = roomTrim(room).filter((t) => t.name === 'trim_roundel' && t.n[1] === 1 && t.x < at(0));
    for (const roundel of roundels) expect(roundel.x).toBeLessThan(box.min.x - 0.5);
    // Everything up by the ceiling on this wall passes over it.
    const above = dressing(room, 1).filter(
      ([, b]) => b.min.z < box.max.z && b.max.x > box.min.x && b.min.x < box.max.x && b.max.y > box.max.y,
    );
    expect(above.map(([name]) => name)).toEqual(expect.arrayContaining(['run:0', 'tray:1']));
    for (const [name, b] of above) if (name !== 'post') expect(b.min.y, name).toBeGreaterThan(box.max.y + 0.03);
    // The risers stand well to its side.
    const risers = dressing(room, 1).filter(([name, b]) => name.startsWith('run:0/') && b.min.z < box.max.z && b.min.y < box.max.y);
    expect(risers.length).toBeGreaterThan(0);
    for (const [name, b] of risers) expect(b.min.x, name).toBeGreaterThan(box.max.x + 0.5);
  });

  it.each([1, 0.6])('has nothing planned, lit or screwed on where the fan is, at density %s', (density) => {
    const room = new Simulation().rooms[FIVE];
    const taken = worldBox(room);
    for (const [name, box] of dressing(room, density)) expect(meets(taken, box), name).toBe(false);
  });

  it('cuts the post behind it, whose ends its housing hides, and nothing else of the steel', () => {
    const [room, plain] = [new Simulation().rooms[FIVE], plainGame().rooms[FIVE]];
    const key = (r) => JSON.stringify([r.kind, r.n, r.at, r.from, r.to, r.y0, r.y1]);
    const steel = wallSteel(roomArea(room)).map(key);
    const before = wallSteel(roomArea(plain)).map(key);
    const gone = before.filter((k) => !steel.includes(k)).map((k) => JSON.parse(k));
    const come = steel.filter((k) => !before.includes(k)).map((k) => JSON.parse(k));
    const box = worldBox(room);
    expect(gone).toHaveLength(1);
    expect([gone[0][0], gone[0][6]]).toEqual(['post', room.h]);
    expect(come.map((r) => r.slice(0, 5))).toEqual([gone[0].slice(0, 5), gone[0].slice(0, 5)]);
    expect(come[0].slice(5)).toEqual([gone[0][5], expect.closeTo(box.min.y, 9)]);
    expect(come[1].slice(5)).toEqual([expect.closeTo(box.max.y, 9), room.h]);
    // The post's place along the wall is under a flat of the housing, clear of its cut-off corners.
    expect(gone[0][3] - room.origin.x).toBeGreaterThanOrEqual(-(FAN.half - FAN.chamfer) - 1e-9);
  });

  it('takes only the trim behind it, and doubles none', () => {
    const [room, plain] = [new Simulation().rooms[FIVE], plainGame().rooms[FIVE]];
    const key = (t) => JSON.stringify(t);
    const [now, before] = [roomTrim(room).map(key), roomTrim(plain).map(key)];
    expect(now.filter((k) => !before.includes(k))).toEqual([]);
    expect(new Set(now).size).toBe(now.length);
    const box = worldBox(room).expandByScalar(0.15);
    const gone = before.filter((k) => !now.includes(k)).map((k) => JSON.parse(k));
    expect(gone.length).toBeGreaterThan(0);
    for (const t of gone) expect(box.containsPoint(new THREE.Vector3(t.x, t.y, t.z)), key(t)).toBe(true);
  });

  it('moves none of the room’s plan, and is only drawing', () => {
    const [sim, plain] = [new Simulation(), plainGame()];
    for (const density of [1, 0.6]) {
      const plan = (s) => planRoom(s.rooms[FIVE], KIT_CATALOG, mulberry32(5), { density });
      expect(plan(sim)).toEqual(plan(plain));
    }
    const geometry = (s) => JSON.stringify(s.rooms.map((r) => r.geometry));
    expect(geometry(sim)).toBe(geometry(plain));
    expect(lightFingerprint(sim.rooms, sim.corridors)).toBe(lightFingerprint(plain.rooms, plain.corridors));
    const before = geometry(sim);
    buildStubbedLab(sim);
    expect(geometry(sim)).toBe(before);
    const room = sim.rooms[FIVE];
    expect(room.geometry.walls.some((b) => holds(b, [room.origin.x, 4.75, room.origin.z - 12]))).toBe(true);
  });
});

describe('the wall with the fan in it', () => {
  it('is drawn with the hole open, and a plug of the same wall in it', () => {
    const sim = new Simulation();
    const mats = createMaterials(TIERS.high);
    const lab = buildStubbedLab(sim, mats);
    const room = sim.rooms[FIVE];
    const hole = fanOpening(room);
    const drawn = instanceBoxes(lab.meshes.walls);
    const plug = lab.plugs[FIVE];
    expect(plug.count).toBe(1);
    expect(plug.material).toBe(mats.wall);
    expect(plug.visible).toBe(true);
    const [filling] = instanceBoxes(plug);
    for (let dx = -1.15; dx < 1.18; dx += 0.23) {
      for (let y = 3.6; y < 5.93; y += 0.23) {
        for (const dz of [-12.19, -12, -11.81]) {
          const p = [room.origin.x + dx, y, room.origin.z + dz];
          expect(drawn.some((b) => holds(b, p)), `${p}`).toBe(false);
          expect(holds(filling, p), `${p}`).toBe(true);
        }
      }
    }
    const wall = northWall(room);
    const before = instanceBoxes(buildStubbedLab(plainGame(), mats).meshes.walls).map((b) => JSON.stringify(b));
    const after = drawn.map((b) => JSON.stringify(b));
    const pieces = splitWall(wall, hole);
    expect(before.filter((b) => !after.includes(b))).toHaveLength(1);
    expect(after.filter((b) => !before.includes(b))).toHaveLength(pieces.length);
    expect(pieces.reduce((sum, p) => sum + volume(p), 0)).toBeCloseTo(volume(wall) - WALL_THICKNESS * (2 * FAN.hole) ** 2, 6);
  });

  it('has the plug till the view is there, and again when it goes', () => {
    const { plug, view } = stage();
    expect(plug.visible).toBe(false);
    view.dispose();
    expect(plug.visible).toBe(true);
  });
});

describe('the kit’s fan', () => {
  it('is three parts in at most 1200 triangles', () => {
    for (const name of FAN_PARTS) expect(kit.has(name), name).toBe(true);
    expect(FAN_PARTS).toEqual(['fan_housing', 'fan_guard', 'fan_rotor']);
    expect(FAN_PARTS.reduce((sum, name) => sum + triangles(name), 0)).toBeLessThanOrEqual(1200);
  });

  it('stands no further than 0.2 off the wall, within its square', () => {
    for (const name of ['fan_housing', 'fan_guard']) {
      const { min, max } = boundsOf(name);
      expect(max.z, name).toBeLessThanOrEqual(FAN.depth + 1e-4);
      expect(Math.max(-min.x, max.x, -min.y, max.y), name).toBeLessThanOrEqual(FAN.half + 1e-4);
      expect(min.z, name).toBeGreaterThanOrEqual(-FAN.duct.depth);
    }
    const { max } = boundsOf('fan_housing');
    expect([max.x, max.y]).toEqual([expect.closeTo(FAN.half, 3), expect.closeTo(FAN.half, 3)]);
  });

  it('turns five blades inside the orifice, touching neither guard, mouth, struts nor duct all the way round', () => {
    const rotor = surface(['fan_rotor']);
    // Turning, a point of the rotor keeps its radius and its place along the axis: the sweep is its section.
    const CELL = 0.01;
    const swept = new Set(rotor.map((p) => `${Math.floor(radiusOf(p) / CELL)},${Math.floor(p.z / CELL)}`));
    let near = null;
    for (const p of surface(['fan_housing', 'fan_guard'])) {
      const [r, z] = [Math.floor(radiusOf(p) / CELL), Math.floor(p.z / CELL)];
      for (let i = -1; i <= 1 && !near; i++) for (let j = -1; j <= 1; j++) if (swept.has(`${r + i},${z + j}`)) near = p;
      if (near) break;
    }
    expect(near).toBeNull();
    expect(Math.max(...rotor.map(radiusOf))).toBeLessThan(FAN.radius - 0.03);
    expect(Math.min(...rotor.map((p) => p.z))).toBeGreaterThan(-FAN.duct.depth + 0.5);
    expect(boundsOf('fan_guard').min.z).toBeGreaterThan(boundsOf('fan_rotor').max.z + 0.05);
    // Five alike: a fifth of a turn lays it on itself.
    const tips = rotor.filter((p) => radiusOf(p) > 0.85);
    const lean = (k) => tips.reduce((sum, p) => sum + Math[k](5 * Math.atan2(p.y, p.x)), 0) / tips.length;
    expect(Math.hypot(lean('cos'), lean('sin'))).toBeGreaterThan(0.3);
    for (const k of [1, 2, 3, 4]) {
      const fold = tips.reduce((sum, p) => sum + Math.cos(k * Math.atan2(p.y, p.x)), 0) / tips.length;
      expect(Math.abs(fold), `${k}`).toBeLessThan(0.05);
    }
  });

  it('pitches its blades: each climbs toward its leading edge', () => {
    const points = surface(['fan_rotor'], 6).filter((p) => Math.abs(radiusOf(p) - 0.68) < 0.02);
    /** How far round from the blade it is on a point is, -36..36 degrees. */
    const about = (p) => THREE.MathUtils.euclideanModulo(Math.atan2(p.y, p.x) - FAN_PATCH.blade + TURN / 10, TURN / 5) - TURN / 10;
    const ahead = points.filter((p) => about(p) > 0.15);
    const behind = points.filter((p) => about(p) < -0.15);
    const mean = (list) => list.reduce((sum, p) => sum + p.z, 0) / list.length;
    expect(ahead.length * behind.length).toBeGreaterThan(0);
    expect(mean(ahead)).toBeGreaterThan(mean(behind) + 0.06);
  });

  it('guards them with three wires or four, none thinner than 14 mm', () => {
    const position = kit.geometry('fan_guard').getAttribute('position');
    const radii = Array.from({ length: position.count }, (_, i) => Math.hypot(position.getX(i), position.getY(i)));
    const rings = [0.43, 0.73, 1.02];
    for (const ring of rings) {
      const of = radii.filter((r) => Math.abs(r - ring) < 0.03);
      expect(Math.max(...of) - Math.min(...of), `${ring}`).toBeGreaterThanOrEqual(0.014);
    }
    expect(rings.length).toBeLessThanOrEqual(4);
  });
});

describe('the fan turning', () => {
  it('goes round at about 9 rpm, a tenth faster and slower in turn', () => {
    expect(FAN_MOVE.rpm).toBe(9);
    let [low, high] = [Infinity, 0];
    for (let t = 0; t < FAN_MOVE.period; t += 0.05) {
      const speed = (fanAngle(t + 0.001) - fanAngle(t)) / 0.001;
      low = Math.min(low, speed);
      high = Math.max(high, speed);
    }
    expect(low).toBeGreaterThan(SPEED * 0.89);
    expect(low).toBeLessThan(SPEED * 0.93);
    expect(high).toBeLessThan(SPEED * 1.11);
    expect(high).toBeGreaterThan(SPEED * 1.07);
    // A whole swell is a whole number of turns, so the time can start over unseen.
    const turns = fanAngle(FAN_MOVE.period) / TURN;
    expect(turns).toBeCloseTo(Math.round(turns), 9);
  });

  it('goes by the simulation’s time: still while the game is paused', () => {
    const { view } = stage();
    expect(view.simTimed).toBe(true);
    run(view, 3);
    const held = view.rotor.rotation.z;
    expect(held).toBeCloseTo(fanAngle(3) % TURN, 6);
    for (let i = 0; i < 100; i++) view.update(100 + i, 1, 0);
    expect(view.rotor.rotation.z).toBe(held);
    expect(view.rotor.position.toArray()).toEqual([0, 0, 0]);
  });

  it('keeps its angle small and unbroken over hours', () => {
    const { view } = stage();
    const step = 0.25;
    let last = view.rotor.rotation.z;
    for (let i = 0; i < 40000; i++) {
      view.update(i * step, 1, step);
      const angle = view.rotor.rotation.z;
      const moved = turned(last, angle);
      if (moved < SPEED * 0.89 * step || moved > SPEED * 1.11 * step) expect.fail(`jumped ${moved} after ${i * step} s`);
      if (angle < 0 || angle >= TURN) expect.fail(`angle ${angle}`);
      last = angle;
    }
    expect(view.clock).toBeLessThan(FAN_MOVE.period);
  });

  it('turns on in a blackout, while its light fails', () => {
    const { view } = stage();
    const lit = [view.duct, view.patch];
    for (const mesh of lit) {
      expect(mesh.material.uniforms.uPower).toBe(energyShared.uPower);
      expect(mesh.material.fragmentShader).toContain('* uPower');
    }
    const before = view.rotor.rotation.z;
    energyShared.uPower.value = 0;
    try {
      run(view, 1);
      expect(view.rotor.rotation.z).not.toBe(before);
    } finally {
      energyShared.uPower.value = 1;
    }
  });
});

describe('the light through it', () => {
  it('lays its blades’ shadows on the floor in step with them', () => {
    // Where a blade stands in the part, against what the floor's pattern takes a blade to stand at.
    const points = surface(['fan_rotor'], 6).filter((p) => Math.abs(radiusOf(p) - 0.68) < 0.01);
    const aside = points.map((p) => turned(0, 5 * (Math.atan2(p.y, p.x) - FAN_PATCH.blade)) / 5);
    expect((Math.min(...aside) + Math.max(...aside)) / 2).toBeCloseTo(0, 1);
    const at = (angle, r) => [r * Math.cos(angle), r * Math.sin(angle)];
    for (const angle of [0, 0.4, 2, 5]) {
      const blade = angle + FAN_PATCH.blade;
      for (let k = 0; k < 5; k++) {
        const here = blade + (k * TURN) / 5;
        const dark = patchLight(...at(here, 0.55), angle);
        const clear = patchLight(...at(here + TURN / 10, 0.55), angle);
        expect(dark).toBeLessThan(clear * 0.6);
      }
    }
    // A hub in the middle, and nothing at all past the ellipse.
    expect(patchLight(0, 0, 0)).toBeLessThan(patchLight(...at(FAN_PATCH.blade + TURN / 10, 0.5), 0) * 0.6);
    for (let a = 0; a < TURN; a += 0.3) expect(patchLight(...at(a, 1.001), 1)).toBe(0);

    const { view } = stage();
    run(view, 4.2);
    expect(view.patch.material.uniforms.uAngle.value).toBe(view.rotor.rotation.z);
  });

  it('falls as a soft faint ellipse under the plate, on the island’s floor and short of the pit', () => {
    const { view, room } = stage();
    const { patch } = view;
    patch.geometry.computeBoundingBox();
    const box = patch.geometry.boundingBox.clone().applyMatrix4(patch.matrixWorld);
    const local = box.clone().translate(new THREE.Vector3(-room.origin.x, 0, -room.origin.z));
    expect([local.max.x - local.min.x, local.max.z - local.min.z]).toEqual([expect.closeTo(6.2, 5), expect.closeTo(4.8, 5)]);
    expect([(local.min.x + local.max.x) / 2, (local.min.z + local.max.z) / 2]).toEqual([expect.closeTo(0, 5), expect.closeTo(-8.85, 5)]);
    // The plate's disc is 5 cm up: this lies under all of it.
    expect(local.max.y).toBeGreaterThan(0);
    expect(local.max.y).toBeLessThan(0.01);
    expect(room.geometry.floors.some((f) => holds({ min: f.min, max: [f.max[0], 1, f.max[2]] }, [box.min.x, 0.004, box.min.z]) && box.max.z < f.max[2] && box.max.x < f.max[0])).toBe(true);
    expect(local.max.z).toBeLessThan(-6.4);

    const { material } = patch;
    expect([material.transparent, material.depthWrite, material.blending]).toEqual([true, false, THREE.AdditiveBlending]);
    expect([material.polygonOffset, material.polygonOffsetFactor, material.polygonOffsetUnits]).toEqual([true, -2, -2]);
    expect(patch.layers.mask).toBe(1 << NO_REFLECTION_LAYER);
    expect(material.uniforms.uStrength.value).toBe(FAN_PATCH.strength);
    expect(FAN_PATCH.strength).toBeGreaterThan(0.03);
    expect(FAN_PATCH.strength).toBeLessThanOrEqual(0.2);
    // Cool white: no channel stands out, as a sign's would.
    const [r, g, b] = FAN_PATCH.colour;
    expect(Math.min(r, g, b)).toBeGreaterThan(0.85);
    expect(b).toBeGreaterThanOrEqual(r);
  });

  it('comes out of a short round duct behind the wall, its far end bright enough to bloom a little', () => {
    const { view } = stage();
    const { duct } = view;
    duct.geometry.computeBoundingBox();
    const { min, max } = duct.geometry.boundingBox;
    expect(min.z).toBeCloseTo(-FAN.duct.depth, 6);
    expect(max.z).toBeCloseTo(0, 6);
    expect(max.x).toBeCloseTo(FAN.duct.radius, 6);
    expect(FAN.duct.depth).toBeCloseTo(1.3, 6);
    // Seen from inside: every face of it looks into the duct, or out of its end.
    const [position, index] = [duct.geometry.getAttribute('position'), duct.geometry.getIndex()];
    for (let t = 0; t < index.count / 3; t++) {
      const [a, b, c] = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(position, index.getX(3 * t + k)));
      const middle = a.clone().add(b).add(c).divideScalar(3);
      const face = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
      const inward = new THREE.Vector3(-middle.x, -middle.y, 0).normalize();
      const towards = middle.z < -FAN.duct.depth + 1e-6 ? face.z : face.dot(inward);
      expect(towards).toBeGreaterThan(0.9);
    }
  });
});

describe('the view', () => {
  it('costs four draw calls, adds no light, and its rotor takes no shadow pass', () => {
    const { view, ctx } = stage();
    expect(meshes(view)).toEqual(expect.arrayContaining([view.housing, view.rotor, view.duct, view.patch]));
    expect(meshes(view)).toHaveLength(4);
    let lights = 0;
    view.group.traverse((o) => (lights += o.isLight ? 1 : 0));
    expect(lights).toBe(0);
    expect([view.housing.material, view.rotor.material]).toEqual([ctx.kitMaterial, ctx.kitMaterial]);
    expect(view.rotor.castShadow).toBe(false);
    expect(view.housing.receiveShadow).toBe(true);
    for (const mesh of [view.duct, view.patch]) {
      expect(mesh.castShadow || mesh.receiveShadow).toBe(false);
      expect(mesh.userData.noAO).toBe(true);
    }
  });

  it('asks only for uniforms it has', () => {
    const { view } = stage();
    for (const { material } of [view.duct, view.patch]) {
      const source = `${material.vertexShader}\n${material.fragmentShader}`;
      const names = [...source.matchAll(/^\s*uniform\s+\w+\s+(\w+)/gm)].map((m) => m[1]);
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) expect(material.uniforms[name], name).toBeDefined();
    }
  });

  it('gives back all it made and nothing of the kit’s', () => {
    const { view } = stage();
    const made = [view.duct.geometry, view.duct.material, view.patch.geometry, view.patch.material];
    const shared = [view.housing.geometry, view.rotor.geometry, view.housing.material];
    let [freed, kept] = [0, 0];
    for (const thing of made) thing.addEventListener('dispose', () => freed++);
    for (const thing of shared) thing.addEventListener('dispose', () => kept++);
    view.dispose();
    expect([freed, kept]).toEqual([made.length, 0]);
  });
});

describe('the fan in the scene', () => {
  /** A SceneView's object views, without a renderer. */
  const scene = () => {
    const sim = new Simulation();
    const view = Object.create(SceneView.prototype);
    Object.assign(view, {
      sim,
      viewCtx: baseCtx(),
      renderer: { labEnv: { bind: () => {} } },
      lab: { roomInfo: sim.rooms.map(() => ({ cones: [] })), plugs: sim.rooms.map(() => new THREE.Object3D()) },
      visibleRoom: FIVE,
      kit: null,
    });
    view.roomGroups = sim.rooms.map(() => new THREE.Group());
    view.views = sim.rooms.map(() => []);
    return view;
  };
  const fans = (view) => view.views.flatMap((views, room) => views.filter((v) => v instanceof WallFanView).map((fan) => ({ room, fan })));

  it('is put in room 5 when the kit arrives, and takes the plug out', () => {
    const view = scene();
    view.setKit(kit);
    const [{ room, fan }, ...more] = fans(view);
    expect(more).toEqual([]);
    expect(room).toBe(FIVE);
    expect(view.roomGroups[FIVE].children).toContain(fan.group);
    expect(view.lab.plugs[FIVE].visible).toBe(false);
    view.setKit(kit);
    expect(fans(view)).toHaveLength(1);
  });

  it.each(['fan_housing', 'fan_guard', 'fan_rotor'])('leaves the plug in, and says nothing, with a kit that lacks %s', (name) => {
    const view = scene();
    expect(() => view.setKit(without(name))).not.toThrow();
    expect(fans(view)).toEqual([]);
    expect(view.lab.plugs[FIVE].visible).toBe(true);
  });
});
