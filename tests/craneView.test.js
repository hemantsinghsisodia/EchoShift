import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial, KIT_KINDS } from '../src/render/PropKit.js';
import { createNodeConeMaterials } from '../src/render/ObjectViews.js';
import {
  CRANE,
  CRANE_MOVE,
  CRANE_PARTS,
  CraneView,
  beaconAt,
  craneBox,
  cranePlace,
  phaseAt,
  swingAt,
  swingTable,
  travelAt,
} from '../src/render/CraneView.js';
import { SceneView } from '../src/render/SceneView.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials, energyShared } from '../src/render/EnergyMaterials.js';
import { KIT_CATALOG, planRoom, mulberry32 } from '../src/render/LabDecor.js';
import { buildRunGeometry } from '../src/render/FittingRuns.js';
import { TRIM_PARTS, roomArea, roomTrim } from '../src/render/RoomTrim.js';
import { wallSteel } from '../src/render/WallSteel.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { lightFingerprint } from '../src/render/LightFile.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { COLORS, PLAYER, TICK_RATE } from '../src/core/config.js';

const FRAME = 1 / TICK_RATE;
/** Room 2. */
const TWO = 1;
const DEG = Math.PI / 180;
const SPEC = ROOM_CONFIGS[TWO].decor.crane;
const { rest, travel, cycle, start } = CRANE_MOVE;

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

/** Room 2 of a fresh game, the player in `at`, and its crane. */
function stage(at = TWO) {
  const sim = new Simulation();
  sim.roomManager.begin(at);
  const room = sim.rooms[TWO];
  const ctx = { ...baseCtx(), kit, kitMaterial: createKitMaterial() };
  const view = new CraneView(sim, room, ctx);
  return { sim, room, ctx, view };
}

/** `seconds` of frames. */
function run(view, seconds, step = FRAME) {
  const steps = Math.round(seconds / step);
  for (let i = 0; i < steps; i++) view.update(i * step, 1, step);
}

/** Holds the crane as it is `time` seconds into its own clock. */
function at(view, time) {
  view.clock = time;
  view.pose();
  view.group.updateMatrixWorld(true);
}

/** The clock time that puts the cycle at `phase`. */
const timeOf = (phase) => THREE.MathUtils.euclideanModulo(phase - start, cycle);

/** The corners of every triangle of `meshes`, room-local. */
function triangles(room, meshes) {
  const origin = new THREE.Vector3(room.origin.x, 0, room.origin.z);
  const out = [];
  for (const mesh of meshes) {
    const position = mesh.geometry.getAttribute('position');
    const index = mesh.geometry.index;
    const corners = Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld).sub(origin));
    for (let i = 0; i < (index ? index.count : position.count); i += 3) {
      out.push([0, 1, 2].map((k) => corners[index ? index.getX(i + k) : i + k]));
    }
  }
  return out;
}

const solids = (view) => [view.rail, view.body, view.slung, view.crate];
const moving = (view) => [view.body, view.beacon, view.slung, view.crate];
const everything = (view) => [view.rail, ...moving(view)];
const boundsOf = (tris) => new THREE.Box3().setFromPoints(tris.flat());

/** The times a clearance is looked at: all round the cycle, finely while it travels. */
const TIMES = Array.from({ length: Math.ceil(cycle / 0.25) }, (_, i) => i * 0.25);

describe('where the crane hangs', () => {
  it('is room 2’s alone: a beam along z from the inner wall to the south wall', () => {
    expect(SPEC).toEqual({ axis: 'z', at: 1.85, from: -2.8, to: 7.8, stops: [0, 3.4] });
    const sim = new Simulation();
    for (const room of sim.rooms) {
      if (room.index === TWO) continue;
      expect(cranePlace(room)).toBeNull();
      expect(craneBox(room)).toBeNull();
    }
    const room = sim.rooms[TWO];
    expect(cranePlace(room)).toEqual({ x: 1.85, y: CRANE.pivot, z: 2.5 });
    expect(SPEC.to - SPEC.from).toBeCloseTo(CRANE.beam.length, 6);
    const box = craneBox(room);
    expect(box.min[1]).toBe(CRANE.clear);
    expect(box.max[1]).toBe(room.h);
    expect([box.min[2], box.max[2]]).toEqual([SPEC.from, SPEC.to]);
    expect((box.min[0] + box.max[0]) / 2).toBeCloseTo(SPEC.at, 6);
  });

  it('changes no collision and no baked light', () => {
    const sim = new Simulation();
    const plain = new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 2 ? { ...cfg, decor: { theme: cfg.decor.theme } } : cfg)) });
    expect(sim.rooms[TWO].geometry).toEqual(plain.rooms[TWO].geometry);
    expect(lightFingerprint(sim.rooms, sim.corridors)).toBe(lightFingerprint(plain.rooms, plain.corridors));
  });

  it('hangs clear over a head at the top of any jump there', () => {
    const jump = PLAYER.jumpVelocity ** 2 / (2 * PLAYER.gravity) + PLAYER.height;
    expect(jump).toBeLessThan(CRANE.clear - 0.15);
  });
});

describe('the crane’s parts', () => {
  const count = (name) => {
    const geo = kit.geometry(name);
    return (geo.index ?? geo.getAttribute('position')).count / 3;
  };
  const kinds = (name) => new Set(kit.geometry(name).getAttribute('aKind').array);

  it('come from the kit within their budgets', () => {
    expect(CRANE_PARTS).toEqual(['crane_rail', 'crane_trolley', 'crane_load', 'crane_beacon_state', 'decor_crate']);
    for (const name of CRANE_PARTS) expect(kit.has(name), name).toBe(true);
    for (const [name, most] of [['crane_rail', 260], ['crane_trolley', 520], ['crane_load', 420], ['crane_beacon_state', 60]]) {
      expect(count(name), name).toBeLessThanOrEqual(most);
      expect(count(name), name).toBeGreaterThan(most / 4);
    }
  });

  it('are charcoal and steel with brass bolts, an orange hook block and one lamp of state', () => {
    const { Kit_Metal, Kit_Brass, Kit_Steel, Kit_Orange, Kit_State, Kit_Emissive } = KIT_KINDS;
    expect(kinds('crane_beacon_state')).toEqual(new Set([Kit_State]));
    for (const name of ['crane_rail', 'crane_trolley', 'crane_load']) {
      const used = kinds(name);
      expect(used.has(Kit_Metal), name).toBe(true);
      expect(used.has(Kit_Brass), name).toBe(true);
      expect(used.has(Kit_State) || used.has(Kit_Emissive), name).toBe(false);
    }
    expect(kinds('crane_trolley').has(Kit_Steel)).toBe(true);
    expect(kinds('crane_load').has(Kit_Orange)).toBe(true);
  });
});

describe('the view', () => {
  it('builds beam, trolley and slung load, the lab’s own crate on the pallet', () => {
    const { view, ctx } = stage();
    const meshes = [];
    view.group.traverse((o) => o.isMesh && meshes.push(o));
    expect(meshes).toHaveLength(5);
    expect(meshes).toEqual(expect.arrayContaining(everything(view)));
    for (const mesh of solids(view)) {
      expect(mesh.material).toBe(ctx.kitMaterial);
      expect(mesh.castShadow && mesh.receiveShadow).toBe(true);
    }
    expect(view.beacon.castShadow).toBe(false);
    expect(view.crate.geometry).toBe(kit.geometry('decor_crate'));
    expect(view.crate.scale.toArray()).toEqual([1.4, 1.4, 1.4]);
    expect(view.crate.rotation.y).toBeCloseTo(12 * DEG, 6);
    // The whole load swings as one about the pivot, which travels with the trolley.
    expect(view.load.children).toEqual(expect.arrayContaining([view.slung, view.crate]));
    expect(view.load.parent).toBe(view.trolley);
    expect(view.trolley.position.y).toBe(CRANE.pivot);
    expect(view.simTimed).toBe(true);
  });

  it('stands the crate square over the pivot, on the pallet, about 0.92 x 0.64 x 0.70 m', () => {
    const { view, room } = stage();
    view.load.rotation.x = 0;
    view.group.updateMatrixWorld(true);
    const box = boundsOf(triangles(room, [view.crate]));
    expect(box.min.y).toBeCloseTo(CRANE.pallet.top, 3);
    expect(box.max.y).toBeCloseTo(4.0, 1);
    const middle = box.getCenter(new THREE.Vector3());
    expect(middle.x).toBeCloseTo(SPEC.at, 2);
    expect(middle.z).toBeCloseTo(view.trolley.position.z, 2);
    const size = kit.geometry('decor_crate').boundingBox.getSize(new THREE.Vector3()).multiplyScalar(CRANE.crate.scale);
    expect(size.x).toBeCloseTo(0.92, 1);
    expect(size.y).toBeCloseTo(0.64, 1);
    expect(size.z).toBeCloseTo(0.7, 1);
    // Inside the pallet, however it is turned.
    expect(box.max.x - SPEC.at).toBeLessThan(CRANE.pallet.halfX);
    expect(box.max.z - view.trolley.position.z).toBeLessThan(CRANE.pallet.halfZ);
  });

  it('keeps the slings and everything else of the load out of the crate', () => {
    const { view, room } = stage();
    view.load.rotation.x = 0;
    view.group.updateMatrixWorld(true);
    const toCrate = view.crate.matrixWorld.clone().invert();
    const own = kit.geometry('decor_crate').boundingBox;
    // Inside by more than a hair, in the crate's own space.
    const inside = own.clone().expandByScalar(-0.004);
    const origin = new THREE.Vector3(room.origin.x, 0, room.origin.z);
    const point = new THREE.Vector3();
    const buried = [];
    for (const [a, b, c] of triangles(room, [view.slung])) {
      for (let i = 0; i <= 24; i++) {
        for (let j = 0; i + j <= 24; j++) {
          point.copy(a).addScaledVector(b.clone().sub(a), i / 24).addScaledVector(c.clone().sub(a), j / 24).add(origin).applyMatrix4(toCrate);
          if (inside.containsPoint(point)) buried.push(point.clone());
        }
      }
    }
    expect(buried).toEqual([]);
  });

  it('has its pallet’s underside about 3.29 m up at rest, and nothing that hangs ever under 3.25 m', () => {
    const { view, room } = stage();
    view.load.rotation.x = 0;
    view.group.updateMatrixWorld(true);
    const resting = boundsOf(triangles(room, moving(view))).min.y;
    expect(resting).toBeGreaterThan(3.27);
    expect(resting).toBeLessThan(3.3);

    const box = craneBox(room);
    const allowed = new THREE.Box3(new THREE.Vector3(...box.min), new THREE.Vector3(...box.max)).expandByScalar(1e-4);
    let lowest = Infinity;
    const look = (label) => {
      view.group.updateMatrixWorld(true);
      const bounds = boundsOf(triangles(room, everything(view)));
      lowest = Math.min(lowest, boundsOf(triangles(room, moving(view))).min.y);
      expect(allowed.containsBox(bounds), label).toBe(true);
    };
    for (const time of TIMES) {
      at(view, time);
      look(`at ${time} s`);
    }
    // And swung as far as it ever could, either way, wherever the trolley is.
    const table = swingTable(SPEC.stops[1] - SPEC.stops[0]);
    const most = Math.max(...table.angles.map(Math.abs)) + CRANE_MOVE.idle.angle;
    for (const z of [...SPEC.stops, 1.7]) {
      for (const angle of [-most, most]) {
        view.trolley.position.z = z;
        view.load.rotation.x = angle;
        look(`swung at ${z}`);
      }
    }
    expect(lowest).toBeGreaterThanOrEqual(CRANE.clear);
  });

  it('runs from wall to wall and bolts to both, under the cornice', () => {
    const { view, room } = stage();
    view.group.updateMatrixWorld(true);
    const rail = boundsOf(triangles(room, [view.rail]));
    expect(rail.min.z).toBeCloseTo(SPEC.from, 3);
    expect(rail.max.z).toBeCloseTo(SPEC.to, 3);
    expect(rail.max.y).toBeCloseTo(room.h, 3);
    expect((rail.min.x + rail.max.x) / 2).toBeCloseTo(SPEC.at, 3);
  });

  it.each([1, 0.6])('touches no lamp, tray, vent, pipe, fitting, trim or wall (density %d)', (density) => {
    const { view, room } = stage();
    const origin = new THREE.Vector3(room.origin.x, 0, room.origin.z);
    const local = (min, max) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max)).translate(origin.clone().negate());
    const box = craneBox(room);
    const around = new THREE.Box3(new THREE.Vector3(...box.min), new THREE.Vector3(...box.max)).expandByScalar(0.05);
    const obstacles = [];
    const add = (name, b) => b.intersectsBox(around) && obstacles.push({ name, box: b });

    for (const l of ceilingPanels(room.bounds)) {
      add('lamp', local([l.x - l.w / 2 - 0.04, room.h - 0.056, l.z - l.d / 2 - 0.04], [l.x + l.w / 2 + 0.04, room.h, l.z + l.d / 2 + 0.04]));
    }
    for (const s of wallSteel(roomArea(room))) {
      const [nx, nz] = s.n;
      const out = s.at + (nx || nz) * s.depth;
      const near = Math.min(s.at, out);
      const far = Math.max(s.at, out);
      add(s.kind, nx ? local([near, s.y0, s.from], [far, s.y1, s.to]) : local([s.from, s.y0, near], [s.to, s.y1, far]));
    }
    for (const t of roomTrim(room)) {
      const { w, h, d } = TRIM_PARTS[t.name];
      const [nx, nz] = t.n;
      const half = new THREE.Vector3(nx ? d : w / 2, h / 2, nz ? d : w / 2);
      add(t.name, local([t.x - half.x, t.y - half.y, t.z - half.z], [t.x + half.x, t.y + half.y, t.z + half.z]));
    }
    for (const b of [...room.geometry.walls, ...room.geometry.blocks, ...room.geometry.glass]) add('wall', local(b.min, b.max));

    const plan = planRoom(room, KIT_CATALOG, mulberry32(room.cfg.id), { density });
    const up = new THREE.Vector3(0, 1, 0);
    for (const p of plan.pieces) {
      const geo = kit.geometry(p.name);
      geo.computeBoundingBox();
      const turn = new THREE.Quaternion().setFromAxisAngle(up, p.rotY);
      add(p.name, geo.boundingBox.clone().applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(p.x, p.y, p.z), turn, new THREE.Vector3(1, 1, 1))));
    }
    // The pipes, trays, their hangers and fittings, triangle by triangle.
    const runs = buildRunGeometry(kit, plan.elements);
    const position = runs.getAttribute('position');
    const index = runs.index;
    for (let i = 0; i < (index ? index.count : position.count); i += 3) {
      const corners = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(position, index ? index.getX(i + k) : i + k));
      add('run', new THREE.Box3().setFromPoints(corners));
    }
    runs.dispose();
    expect(obstacles.length).toBeGreaterThan(0);

    /** Overlap by more than a hair: the end plates rest on the walls. */
    const overlaps = (a, b) => ['x', 'y', 'z'].every((k) => a.min[k] < b.max[k] - 1e-3 && a.max[k] > b.min[k] + 1e-3);
    const tri = new THREE.Box3();
    const hit = new Set();
    for (const time of TIMES) {
      at(view, time);
      for (const corners of triangles(room, everything(view))) {
        tri.setFromPoints(corners);
        for (const o of obstacles) if (overlaps(tri, o.box)) hit.add(`${o.name} at ${time} s`);
      }
    }
    expect([...hit]).toEqual([]);
  });

  it('goes back and forth: a rest at A, a soft run to B, a rest there and back', () => {
    expect(cycle).toBeCloseTo(44, 6);
    expect(2 * (rest + travel)).toBeCloseTo(cycle, 6);
    expect(rest).toBeGreaterThan(14);
    expect(travel).toBeGreaterThan(5.5);
    expect(travel).toBeLessThan(7);
    const stops = [[0, rest, 0], [rest + travel, 2 * rest + travel, 1]];
    for (const [from, to, where] of stops) {
      for (let p = from; p < to; p += 0.1) expect(travelAt(p), `${p}`).toBeCloseTo(where, 9);
    }
    // Soft: it creeps off and creeps in, and nowhere runs as fast as 1 m/s.
    const metres = (p) => travelAt(p) * (SPEC.stops[1] - SPEC.stops[0]);
    let fastest = 0;
    for (let p = 0; p < cycle; p += 0.05) fastest = Math.max(fastest, Math.abs(metres(p + 0.05) - metres(p)) / 0.05);
    expect(fastest).toBeGreaterThan(0.6);
    expect(fastest).toBeLessThan(0.95);
    for (const edge of [rest, rest + travel, 2 * rest + travel, cycle]) {
      expect(Math.abs(metres(edge + 0.1) - metres(edge - 0.1))).toBeLessThan(0.01);
    }
    const { view } = stage();
    for (const [phase, z] of [[1, SPEC.stops[0]], [rest - 0.1, SPEC.stops[0]], [rest + travel + 1, SPEC.stops[1]], [2 * rest + travel - 0.1, SPEC.stops[1]]]) {
      at(view, timeOf(phase));
      expect(view.trolley.position.z).toBeCloseTo(z, 6);
    }
    at(view, timeOf(rest + travel / 2));
    expect(view.trolley.position.z).toBeCloseTo((SPEC.stops[0] + SPEC.stops[1]) / 2, 3);
  });

  it('swings as a load on 1 m of cable would: behind the trolley, a few degrees, settled within 8 s', () => {
    const table = swingTable(SPEC.stops[1] - SPEC.stops[0]);
    expect(table.angles.length * table.step).toBeCloseTo(cycle, 6);
    const driven = (p) => table.angles[Math.round(p / table.step) % table.angles.length];
    const peak = Math.max(...table.angles.map(Math.abs));
    expect(peak).toBeGreaterThan(2 * DEG);
    expect(peak + CRANE_MOVE.idle.angle).toBeLessThan(4 * DEG);
    for (const arrival of [rest + travel, cycle]) {
      // Still going 3 s on, gone by 8 s.
      let early = 0;
      for (let p = 0; p < 3; p += 0.05) early = Math.max(early, Math.abs(driven(arrival + p)));
      expect(early).toBeGreaterThan(0.4 * DEG);
      for (let p = 8; p < rest; p += 0.05) expect(Math.abs(driven(arrival + p)), `${p} s after`).toBeLessThan(0.3 * DEG);
    }
    // Setting off toward +z, the load trails toward -z; setting off back, the other way.
    const { view, room } = stage();
    for (const [phase, way] of [[rest + 1.4, -1], [2 * rest + travel + 1.4, 1]]) {
      at(view, timeOf(phase));
      const crate = boundsOf(triangles(room, [view.crate])).getCenter(new THREE.Vector3());
      expect((crate.z - view.trolley.position.z) * way).toBeGreaterThan(0.01);
    }
    // At rest it hardly moves at all, but it does.
    const idle = CRANE_MOVE.idle;
    expect(idle.angle).toBeCloseTo(0.25 * DEG, 9);
    expect((cycle / idle.period) % 1).toBeGreaterThan(0.05);
    expect(swingAt(table, timeOf(rest - 1) + idle.period / 4)).not.toBeCloseTo(swingAt(table, timeOf(rest - 1)), 4);
  });

  it('runs on smoothly, across the cycle’s seam too', () => {
    const table = swingTable(SPEC.stops[1] - SPEC.stops[0]);
    const seam = timeOf(0) + cycle;
    for (const time of [seam, seam + cycle, ...TIMES.map((t) => t + 0.1)]) {
      expect(Math.abs(travelAt(phaseAt(time + 0.002)) - travelAt(phaseAt(time - 0.002))), `${time}`).toBeLessThan(0.002);
      expect(Math.abs(swingAt(table, time + 0.002) - swingAt(table, time - 0.002)), `${time}`).toBeLessThan(0.06 * DEG);
      expect(Math.abs(beaconAt(phaseAt(time + 0.002)) - beaconAt(phaseAt(time - 0.002))), `${time}`).toBeLessThan(0.03);
    }
  });

  it('rests at A for the first 8 s the player is there, then travels where they can see it', () => {
    expect(rest - start).toBeCloseTo(8, 6);
    const { view } = stage();
    run(view, 7.9);
    expect(view.trolley.position.z).toBeCloseTo(SPEC.stops[0], 6);
    run(view, 1.5);
    expect(view.trolley.position.z).toBeGreaterThan(SPEC.stops[0] + 0.02);
    run(view, travel);
    expect(view.trolley.position.z).toBeCloseTo(SPEC.stops[1], 6);
  });

  it('waits for the player before it starts, and then keeps going', () => {
    const { sim, view } = stage(0);
    run(view, 30, 0.1);
    expect(view.clock).toBe(0);
    expect(view.trolley.position.z).toBeCloseTo(SPEC.stops[0], 6);
    sim.roomManager.enter(TWO);
    run(view, 2, 0.1);
    expect(view.clock).toBeCloseTo(2, 6);
    sim.roomManager.enter(2);
    run(view, 3, 0.1);
    expect(view.clock).toBeCloseTo(5, 6);
  });

  it('holds still while the game is paused', () => {
    const { view } = stage();
    at(view, timeOf(rest + 2.5));
    const pose = () => [view.trolley.position.z, view.load.rotation.x, view.beacon.material.color.r, view.clock];
    const before = pose();
    for (let i = 0; i < 50; i++) view.update(100 + i, 1, 0);
    expect(pose()).toEqual(before);
    view.update(200, 1, FRAME);
    expect(pose()).not.toEqual(before);
  });

  it('starts over with a new game', () => {
    const { sim, view } = stage();
    for (let i = 0; i < 10; i++) sim.step();
    run(view, 12, 0.1);
    expect(view.trolley.position.z).toBeGreaterThan(0.5);
    sim.newGame();
    view.update(0, 1, FRAME);
    expect(view.started).toBe(false);
    expect(view.clock).toBe(0);
    expect(view.trolley.position.z).toBeCloseTo(SPEC.stops[0], 6);
  });

  it('shows a dim amber lamp at rest and soft pulses while it travels, half a second either side too', () => {
    const { rest: dim, lead, hz } = CRANE_MOVE.beacon;
    for (const from of [rest, 2 * rest + travel]) {
      for (let p = from + travel + lead + 0.05; p < from + travel + 8; p += 0.1) expect(beaconAt(phaseAt(p - start))).toBe(dim);
      let high = 0;
      let turns = 0;
      let last = 0;
      let rising = false;
      for (let p = from - lead; p <= from + travel + lead; p += 0.01) {
        const level = beaconAt(THREE.MathUtils.euclideanModulo(p, cycle));
        high = Math.max(high, level);
        expect(level).toBeGreaterThanOrEqual(dim - 1e-9);
        if (rising && level < last - 1e-9) turns++;
        rising = level > last + 1e-9;
        last = level;
      }
      expect(high).toBeCloseTo(1, 3);
      expect(turns / (travel + 2 * lead)).toBeCloseTo(hz, 0);
      // Already lit up just before it sets off, and just after it has come in.
      for (const p of [from - lead / 2, from + travel + lead / 2]) expect(beaconAt(THREE.MathUtils.euclideanModulo(p, cycle))).toBeGreaterThan(dim + 0.1);
    }

    const { view } = stage();
    const colour = view.beacon.material.color;
    at(view, timeOf(2));
    const calm = colour.clone();
    expect(calm.r).toBeGreaterThan(calm.g);
    expect(calm.g).toBeGreaterThan(calm.b * 3);
    // Amber: neither the red of danger nor the green of done.
    expect(calm.g / calm.r).toBeGreaterThan(0.4);
    expect(calm.g / calm.r).toBeLessThan(0.75);
    expect(calm.r).toBeLessThan(0.45);
    at(view, timeOf(rest - lead + 0.5 / hz));
    expect(colour.r).toBeGreaterThan(calm.r * 3);
    expect(colour.g / colour.r).toBeCloseTo(calm.g / calm.r, 6);

    // It runs on the lab's power, like the clock's ring.
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: THREE.ShaderLib.basic.fragmentShader };
    view.beacon.material.onBeforeCompile(shader, null);
    expect(shader.uniforms.uPower).toBe(energyShared.uPower);
    expect(shader.fragmentShader).toContain('diffuseColor.rgb *= uPower');
  });

  it('disposes its own lamp material and nothing shared', () => {
    const { view, ctx } = stage();
    const own = vi.spyOn(view.beacon.material, 'dispose');
    const shared = [ctx.kitMaterial, ...everything(view).map((m) => m.geometry)].map((s) => vi.spyOn(s, 'dispose'));
    view.dispose();
    expect(own).toHaveBeenCalledOnce();
    for (const spy of shared) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe('the crane in the scene', () => {
  /** A SceneView's object views, without a renderer. */
  const scene = () => {
    const sim = new Simulation();
    const view = Object.create(SceneView.prototype);
    Object.assign(view, {
      sim,
      viewCtx: baseCtx(),
      renderer: { labEnv: { bind: () => {} } },
      lab: { roomInfo: sim.rooms.map(() => ({ cones: [] })), plugs: sim.rooms.map(() => new THREE.Object3D()) },
      visibleRoom: TWO,
      kit: null,
    });
    view.roomGroups = sim.rooms.map(() => new THREE.Group());
    view.views = sim.rooms.map(() => []);
    return view;
  };
  const cranes = (view) => view.views.flatMap((views, room) => views.filter((v) => v instanceof CraneView).map((crane) => ({ room, crane })));

  it('is put in room 2 when the kit arrives, and nowhere else', () => {
    const view = scene();
    view.setKit(kit);
    const [{ room, crane }, ...more] = cranes(view);
    expect(more).toEqual([]);
    expect(room).toBe(TWO);
    expect(view.roomGroups[TWO].children).toContain(crane.group);
    view.setKit(kit);
    expect(cranes(view)).toHaveLength(1);
  });

  it('is left out of a kit that lacks its parts', () => {
    const view = scene();
    view.setKit({
      has: (n) => n !== 'crane_load' && kit.has(n),
      geometry: (n) => (n === 'crane_load' ? null : kit.geometry(n)),
      anchor: (n) => kit.anchor(n),
      merged: (key, build) => kit.merged(key, build),
    });
    expect(cranes(view)).toEqual([]);
  });
});
