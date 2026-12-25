import { describe, it, expect, beforeAll, vi } from 'vitest';
import * as THREE from 'three';
import { wallSteel, buildWallSteel, STEEL_DEPTH } from '../src/render/WallSteel.js';
import { roomArea, corridorArea, labAreas, roomTrim, corridorTrim } from '../src/render/RoomTrim.js';
import { windowBox } from '../src/render/ControlWindow.js';
import { fixedKeepOuts } from '../src/render/RoomKeepOuts.js';
import { conduitRoutes } from '../src/render/Conduits.js';
import { KIT_CATALOG, planDecor, mulberry32, decorFootprint } from '../src/render/LabDecor.js';
import { createMaterials } from '../src/render/Materials.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { createGeometries } from '../src/render/Geometries.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { CORRIDOR_HEIGHT } from '../src/puzzle/LabLayout.js';
import { DOOR_WIDTH } from '../src/core/config.js';

let sim;
/** Per room and per corridor: what the steel is laid out in, and its runs. */
let rooms;
let corridors;

beforeAll(() => {
  sim = new Simulation();
  rooms = sim.rooms.map((room) => ({ room, name: room.cfg.name, runs: wallSteel(roomArea(room)) }));
  corridors = sim.corridors.map((corridor, i) => ({ corridor, name: `corridor ${i + 1}`, runs: wallSteel(corridorArea(corridor, sim.rooms)) }));
});

const box = (x0, y0, z0, x1, y1, z1) => ({ min: [x0, y0, z0], max: [x1, y1, z1] });
const hits = (a, b) => [0, 1, 2].every((i) => a.min[i] < b.max[i] - 1e-4 && a.max[i] > b.min[i] + 1e-4);
const inside = (b, x, y, z) => x > b.min[0] && x < b.max[0] && y > b.min[1] && y < b.max[1] && z > b.min[2] && z < b.max[2];
const solidsOf = (room) => [...room.geometry.walls, ...room.geometry.blocks, ...room.geometry.glass];

/** The box a run fills: from its wall plane out to its depth. */
function runBox({ n: [nx, nz], at, from, to, y0, y1, depth }) {
  const out = at + (nx + nz) * depth;
  const [a, b] = [Math.min(at, out), Math.max(at, out)];
  return nx ? box(a, y0, from, b, y1, to) : box(from, y0, a, to, y1, b);
}

/** A point `off` metres out from a run's wall plane (negative: into the wall), `along` the face at height `y`. */
function point({ n: [nx, nz], at }, along, y, off) {
  return nx ? [at + nx * off, y, along] : [along, y, at + nz * off];
}

/** Places along a run clear of its closed corners, where it reaches past the end of its wall. */
function samples(run) {
  const from = run.from + (run.miter?.[0] ? run.depth : 0) + 0.005;
  const to = run.to - (run.miter?.[1] ? run.depth : 0) - 0.005;
  const count = Math.max(1, Math.ceil((to - from) / 0.05));
  return Array.from({ length: count + 1 }, (_, i) => from + ((to - from) * i) / count);
}

/** Everything the steel must not cover, worked out from the config alone. */
function coverables(room) {
  const { cfg, origin } = room;
  const out = [];
  const add = (what, x0, y0, z0, x1, y1, z1) => out.push({ what, ...box(x0 + origin.x, y0, z0 + origin.z, x1 + origin.x, y1, z1 + origin.z) });
  const hd = cfg.d / 2;
  const hw = DOOR_WIDTH / 2 + 0.3;
  add('entrance', (cfg.entranceX ?? 0) - hw, 0, hd - 0.4, (cfg.entranceX ?? 0) + hw, 3.5, hd + 0.4);
  if (room.kind !== 'escape') add('exit', (cfg.exitX ?? 0) - hw, 0, -hd - 0.4, (cfg.exitX ?? 0) + hw, 3.5, -hd + 0.4);
  const signX = room.kind === 'escape' ? 0 : cfg.exitX ?? 0;
  const signY = room.kind === 'escape' ? 4.2 : Math.min(room.h - 0.5, 4);
  add('sign', signX - 1.2, signY - 0.3, -hd + 0.2, signX + 1.2, signY + 0.3, -hd + 0.25);
  for (const o of cfg.objects ?? []) {
    if (o.type === 'laser') add('laser', o.min[0] - 0.16, 0, o.min[2] - 0.16, o.max[0] + 0.16, Math.max(o.max[1], 0.43), o.max[2] + 0.16);
    if (!o.pos) continue;
    const [x, y, z] = o.pos;
    if (o.type === 'door') {
      const half = (o.width ?? DOOR_WIDTH) / 2 + 0.3;
      if (o.axis === 'z') add('door', x - 0.33, y, z - half, x + 0.33, y + 3.5, z + half);
      else add('door', x - half, y, z - 0.33, x + half, y + 3.5, z + 0.33);
    }
    if (o.type === 'switch' || o.type === 'button') add(o.type, x - 0.38, y, z - 0.38, x + 0.38, y + 1.26, z + 0.38);
    if (o.type === 'node') add('node', x - 0.45, y, z - 0.45, x + 0.45, y + 0.9, z + 0.45);
    if (o.type === 'plate' || o.type === 'furnace') {
      const [sx, sz] = Array.isArray(o.size) ? o.size : [o.size ?? 2.4, o.size ?? 2.4];
      add(o.type, x - sx / 2, y - 0.09, z - sz / 2, x + sx / 2, y + 0.09, z + sz / 2);
    }
    if (o.type === 'platform') {
      const [sx, sz] = o.size ?? [3, 3];
      const to = o.to ?? o.pos;
      add('platform path', Math.min(x, to[0]) - sx / 2, Math.min(y, to[1]) - 0.3, Math.min(z, to[2]) - sz / 2,
        Math.max(x, to[0]) + sx / 2, Math.max(y, to[1]) + 0.2, Math.max(z, to[2]) + sz / 2);
    }
  }
  for (const p of planDecor(room, KIT_CATALOG, mulberry32(cfg.id))) {
    const spec = KIT_CATALOG[p.name];
    if (spec.slot === 'ceiling') continue;
    const f = decorFootprint(p, spec);
    add(p.name, f.minX, p.y + (spec.bottom ?? 0), f.minZ, f.maxX, p.y + spec.top, f.maxZ);
  }
  return out;
}

const every = () => [
  ...rooms.map((r) => ({ ...r, solids: solidsOf(r.room), bounds: r.room.bounds, floors: r.room.geometry.floors, height: r.room.h })),
  ...corridors.map((c) => ({
    ...c,
    solids: c.corridor.walls,
    bounds: { minX: c.corridor.x - DOOR_WIDTH / 2, maxX: c.corridor.x + DOOR_WIDTH / 2, minZ: c.corridor.z1, maxZ: c.corridor.z0 },
    floors: [c.corridor.floor],
    height: CORRIDOR_HEIGHT,
  })),
];
const ofKind = (runs, kind) => runs.filter((r) => r.kind === kind);
const describeRun = (name, r) => `${name}: ${r.kind} at ${r.at} facing ${r.n} from ${r.from.toFixed(3)} to ${r.to.toFixed(3)} y ${r.y0}-${r.y1}`;

describe('wall steel layout', () => {
  it('gives every room a rail, skirting and cornice, nearly every one posts, and every corridor rails on both sides', () => {
    // The little escape chamber is lined with props, which leave no clear spot for a post.
    expect(rooms.filter((r) => ofKind(r.runs, 'post').length).length).toBeGreaterThanOrEqual(8);
    for (const { name, runs, room } of rooms) {
      for (const kind of ['rail', 'skirt', 'cornice']) expect(ofKind(runs, kind).length, `${name} ${kind}`).toBeGreaterThan(0);
      for (const r of runs) expect(r.depth, describeRun(name, r)).toBe(STEEL_DEPTH[r.kind]);
      for (const r of ofKind(runs, 'rail')) expect([r.y0, r.y1], name).toEqual([2.43, 2.57]);
      for (const r of ofKind(runs, 'skirt')) expect([r.y0, r.y1], name).toEqual([0, 0.14]);
      for (const r of ofKind(runs, 'cornice')) {
        expect(r.y1, name).toBeCloseTo(room.h);
        expect(r.y0, name).toBeCloseTo(room.h - 0.12);
      }
    }
    for (const { name, runs, corridor } of corridors) {
      const sides = new Set(ofKind(runs, 'rail').map((r) => (r.n[0] > 0 ? 'west' : 'east')));
      expect([...sides].sort(), name).toEqual(['east', 'west']);
      for (const r of runs) expect(Math.abs(Math.abs(r.at - corridor.x) - DOOR_WIDTH / 2), describeRun(name, r)).toBeLessThan(1e-6);
    }
    expect(STEEL_DEPTH).toEqual({ rail: 0.045, skirt: 0.03, cornice: 0.05, post: 0.065 });
  });

  it('never covers a door, sign, prop, laser post, switch, plate or platform path', () => {
    for (const { name, runs, room } of rooms) {
      const keep = coverables(room);
      for (const r of runs) for (const k of keep) expect(hits(runBox(r), k), `${describeRun(name, r)} over ${k.what}`).toBe(false);
    }
  });

  it('never stands inside another solid', () => {
    for (const { name, runs, solids } of every()) {
      for (const r of runs) for (const s of solids) expect(hits(runBox(r), s), describeRun(name, r)).toBe(false);
    }
  });

  it('never floats: a wall is behind every part of every run', () => {
    for (const { name, runs, solids } of every()) {
      for (const r of runs) {
        const y = r.kind === 'post' ? 1 : (r.y0 + r.y1) / 2;
        for (const along of samples(r)) {
          expect(solids.some((s) => inside(s, ...point(r, along, y, -0.01))), `${describeRun(name, r)} at ${along}`).toBe(true);
        }
      }
    }
  });

  it('is always visible from inside its room or corridor', () => {
    for (const { name, runs, solids, bounds: b } of every()) {
      for (const r of runs) {
        const y = r.kind === 'post' ? 1 : (r.y0 + r.y1) / 2;
        for (const along of samples(r)) {
          const [x, , z] = point(r, along, y, r.depth + 0.002);
          const where = `${describeRun(name, r)} at ${along}`;
          expect(x > b.minX && x < b.maxX && z > b.minZ && z < b.maxZ, `${where} outside`).toBe(true);
          expect(solids.some((s) => inside(s, x, y, z)), `${where} buried`).toBe(false);
        }
      }
    }
  });

  it('lays skirting only where there is floor, never over a pit or a conduit running along the wall', () => {
    for (const { name, runs, floors, room } of every()) {
      const pits = (room?.geometry.pits ?? []).map((p) => box(p.min[0], -20, p.min[2], p.max[0], 20, p.max[2]));
      for (const r of ofKind(runs, 'skirt')) {
        for (const pit of pits) expect(hits(runBox(r), pit), `${describeRun(name, r)} over a pit`).toBe(false);
        for (const along of samples(r)) {
          const [x, , z] = point(r, along, 0, r.depth / 2);
          // Edges count: a floor is often two slabs that meet.
          const floored = floors.some((f) => x >= f.min[0] && x <= f.max[0] && z >= f.min[2] && z <= f.max[2]);
          expect(floored, `${describeRun(name, r)} at ${along}`).toBe(true);
        }
      }
    }
    let legs = 0;
    for (const { name, runs, room } of rooms) {
      for (const [x0, z0, x1, z1] of conduitRoutes(room).flatMap((route) => route.legs)) {
        legs++;
        const wire = box(Math.min(x0, x1) - 0.035, 0, Math.min(z0, z1) - 0.035, Math.max(x0, x1) + 0.035, 0.017, Math.max(z0, z1) + 0.035);
        for (const r of runs) expect(hits(runBox(r), wire), `${describeRun(name, r)} over a conduit`).toBe(false);
      }
    }
    expect(legs).toBeGreaterThan(10);
  });

  it('cuts runs round what is in the way rather than dropping them, and keeps no stub', () => {
    let split = 0;
    for (const { name, runs } of every()) {
      for (const r of runs) if (r.kind !== 'post') expect(r.to - r.from, describeRun(name, r)).toBeGreaterThanOrEqual(0.15 - 1e-9);
      const rails = ofKind(runs, 'rail');
      split += rails.length - new Set(rails.map((r) => `${r.n}:${r.at}`)).size;
    }
    expect(split).toBeGreaterThan(10);
  });

  it('stands posts 0.14 wide on multiples of 5, half a metre or more from a wall end or an inner corner', () => {
    let posts = 0;
    for (const { name, runs, solids, height, room } of every()) {
      // Where a snug object hides the cut (a fan's housing), a post stops short of it and starts again past it.
      const snug = room ? fixedKeepOuts(room).filter((k) => k.snug) : [];
      for (const r of ofKind(runs, 'post')) {
        posts++;
        const where = describeRun(name, r);
        const centre = (r.from + r.to) / 2;
        expect(r.to - r.from, where).toBeCloseTo(0.14);
        expect(Math.abs(centre / 5 - Math.round(centre / 5)), where).toBeLessThan(1e-9);
        expect([0, 0.14, ...snug.map((k) => k.max[1])], where).toContain(r.y0);
        expect([height, ...snug.map((k) => k.min[1])], where).toContain(r.y1);
        for (const along of [centre - 0.49, centre + 0.49]) {
          expect(solids.some((s) => inside(s, ...point(r, along, 1, -0.01))), `${where} wall ends by ${along}`).toBe(true);
          expect(solids.some((s) => inside(s, ...point(r, along, height - 0.5, 0.01))), `${where} corner by ${along}`).toBe(false);
        }
      }
    }
    expect(posts).toBeGreaterThan(40);
  });

  it('closes every free outer corner with two runs that reach past it by their depth', () => {
    let corners = 0;
    for (const { name, runs } of every()) {
      for (const r of runs) {
        r.miter?.forEach((mitred, end) => {
          if (!mitred) return;
          corners++;
          // The corner itself lies `depth` in from the run's end; the other run lies in the end face there.
          const corner = end ? r.to - r.depth : r.from + r.depth;
          const axis = r.n[0] ? 0 : 1;
          const partner = runs.find(
            (o) =>
              o.kind === r.kind &&
              o.n[axis] === 0 &&
              o.n[1 - axis] === (end ? 1 : -1) &&
              Math.abs(o.at - corner) < 1e-6 &&
              [o.from + o.depth, o.to - o.depth].some((c, e) => o.miter[e] && Math.abs(c - r.at) < 1e-6),
          );
          expect(partner, `${describeRun(name, r)} end ${end}`).toBeTruthy();
        });
      }
    }
    expect(corners).toBeGreaterThan(20);
  });

  it('slants a loose end back to the wall, and only a loose one', () => {
    let loose = 0;
    for (const { room, name, runs } of rooms) {
      // The observation window's frame is not in the collision geometry, but it stands proud of the rail and hides its cut.
      const glazed = windowBox(room);
      const { x, z } = room.origin;
      const frames = glazed ? [box(glazed.min[0] + x, glazed.min[1], glazed.min[2] + z, glazed.max[0] + x, glazed.max[1], glazed.max[2] + z)] : [];
      const solids = [...solidsOf(room), ...frames];
      const roundels = roomTrim(room).filter((i) => i.name === 'trim_roundel');
      for (const r of runs.filter((o) => o.kind !== 'post')) {
        r.taper.forEach((tapered, end) => {
          const beyond = point(r, end ? r.to + 0.01 : r.from - 0.01, (r.y0 + r.y1) / 2, r.depth / 2);
          const atRoundel = r.kind === 'rail' && roundels.some((o) => Math.hypot(o.x - beyond[0], o.z - beyond[2]) < 0.24);
          expect(tapered, `${name}: ${r.kind} ending at ${beyond}`).toBe(!r.miter[end] && !atRoundel && !solids.some((s) => inside(s, ...beyond)));
          if (tapered) loose++;
        });
      }
    }
    expect(loose).toBeGreaterThan(20);
  });

  it('runs the rail up to the roundels from both sides', () => {
    let count = 0;
    for (const { name, runs, room } of rooms) {
      for (const roundel of roomTrim(room).filter((i) => i.name === 'trim_roundel')) {
        count++;
        const rails = ofKind(runs, 'rail').filter((r) => r.n[1] === 1 && Math.abs(r.at - roundel.z) < 1e-6);
        const left = rails.some((r) => r.to <= roundel.x && r.to > roundel.x - 0.23);
        const right = rails.some((r) => r.from >= roundel.x && r.from < roundel.x + 0.23);
        expect([left, right], `${name} roundel at ${roundel.x}`).toEqual([true, true]);
        expect(rails.some((r) => r.from < roundel.x && r.to > roundel.x), `${name} rail behind the roundel`).toBe(false);
      }
    }
    expect(count).toBeGreaterThanOrEqual(10);
  });
});

describe('brass and steel together', () => {
  it('put studs, clamps and brackets on the steel or the wall, never through it', () => {
    const lists = [
      ...rooms.map((r) => ({ ...r, items: roomTrim(r.room) })),
      ...corridors.map((c) => ({ ...c, items: corridorTrim(c.corridor, sim.rooms) })),
    ];
    let raised = 0;
    for (const { name, runs, items } of lists) {
      // A roundel is the exception: the rail ends just inside its ring.
      for (const item of items.filter((i) => i.name !== 'trim_roundel')) {
        const [nx, nz] = item.n;
        const w = 0.11 * (item.scale ?? 1) * (item.name === 'trim_bracket' ? 0.12 / 0.11 : 1);
        const d = item.name === 'trim_bracket' ? 0.028 : 0.034;
        const cx = item.x + (nx * d) / 2;
        const cz = item.z + (nz * d) / 2;
        const space = box(cx - (nx ? d : w) / 2, item.y - w / 2, cz - (nz ? d : w) / 2, cx + (nx ? d : w) / 2, item.y + w / 2, cz + (nz ? d : w) / 2);
        for (const r of runs) expect(hits(space, runBox(r)), `${describeRun(name, r)} through ${item.name} at ${item.x},${item.y},${item.z}`).toBe(false);
        const at = nx ? item.x : item.z;
        if (item.name === 'trim_stud' && !item.clamp && runs.some((r) => r.kind === 'rail' && Math.abs(r.at + (nx + nz) * r.depth - at) < 1e-6)) raised++;
      }
    }
    expect(raised).toBeGreaterThan(50);
  });
});

describe('brass clamps', () => {
  /** A clamp is a stud scaled to about 0.21 m. */
  const clamps = (items) => items.filter((i) => i.clamp);

  it('sit on the front of the posts where the rail and the 3.75 m seam cross them', () => {
    let count = 0;
    const lists = [
      ...rooms.map((r) => ({ ...r, items: roomTrim(r.room) })),
      ...corridors.map((c) => ({ ...c, items: corridorTrim(c.corridor, sim.rooms) })),
    ];
    for (const { name, runs, items } of lists) {
      const posts = ofKind(runs, 'post');
      for (const item of clamps(items)) {
        count++;
        expect(item.name, name).toBe('trim_stud');
        expect(item.scale * 0.11, name).toBeCloseTo(0.21);
        expect([2.5, 3.75], name).toContain(item.y);
        const along = item.n[0] ? item.z : item.x;
        const at = item.n[0] ? item.x : item.z;
        const post = posts.find(
          (p) => String(p.n) === String(item.n) && Math.abs((p.from + p.to) / 2 - along) < 1e-6 && Math.abs(p.at + (p.n[0] + p.n[1]) * p.depth - at) < 1e-6,
        );
        expect(post, `${name} clamp at ${item.x},${item.y},${item.z}`).toBeTruthy();
      }
      // No plain stud is left where a post stands.
      for (const stud of items.filter((i) => i.name === 'trim_stud' && !i.clamp)) {
        const along = stud.n[0] ? stud.z : stud.x;
        const at = stud.n[0] ? stud.x : stud.z;
        const through = posts.some((p) => String(p.n) === String(stud.n) && Math.abs((p.from + p.to) / 2 - along) < 0.12 && Math.abs(p.at - at) < p.depth + 1e-6);
        expect(through, `${name} stud at ${stud.x},${stud.y},${stud.z}`).toBe(false);
      }
    }
    expect(count).toBeGreaterThan(50);
  });
});

/** Enough of a canvas for the room signs. */
const fakeDocument = { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }) }) };

describe('wall steel mesh', () => {
  it('is one mesh in one draw call, with a modest triangle count, lit like the other metals', () => {
    const mats = createMaterials(TIERS.high);
    const mesh = buildWallSteel(labAreas(sim.rooms, sim.corridors), mats.steel);
    expect(mesh.isMesh).toBe(true);
    expect(mesh.isInstancedMesh).toBeFalsy();
    expect(mesh.material).toBe(mats.steel);
    expect(mesh.geometry.groups).toHaveLength(0);
    expect(mesh.receiveShadow).toBe(true);
    expect(mesh.castShadow).toBe(false);
    // It stands off the walls, so it takes part in the ambient occlusion pre-pass.
    expect(mesh.userData.noAO).toBeFalsy();
    const triangles = mesh.geometry.getAttribute('position').count / 3;
    expect(triangles).toBeGreaterThan(1000);
    expect(triangles).toBeLessThan(15000);
    expect(mats.steel.metalness).toBeCloseTo(0.6);
    expect(mats.steel.roughness).toBeCloseTo(0.45);
    expect(mats.steel.vertexColors).toBe(true);
    expect(mats.steel.color.getHex()).toBe(0x6e6a65);
    expect(mats.steel.customProgramCacheKey()).toContain('glow');
  });

  it('has flat outward faces, its chamfers brighter on top and darker underneath', () => {
    const { geometry } = buildWallSteel(labAreas(sim.rooms, sim.corridors), createMaterials(TIERS.low).steel);
    const position = geometry.getAttribute('position');
    const normal = geometry.getAttribute('normal');
    const color = geometry.getAttribute('color');
    const [a, b, c, n] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const shades = new Map();
    for (let i = 0; i < position.count; i += 3) {
      a.fromBufferAttribute(position, i);
      b.fromBufferAttribute(position, i + 1).sub(a);
      c.fromBufferAttribute(position, i + 2).sub(a);
      const face = b.cross(c);
      expect(face.length()).toBeGreaterThan(1e-9);
      face.normalize();
      for (let v = i; v < i + 3; v++) expect(n.fromBufferAttribute(normal, v).dot(face)).toBeGreaterThan(0.999);
      // Only chamfers lean both up or down and out from the wall.
      const lean = Math.abs(n.y) > 0.3 && Math.abs(n.y) < 0.9 ? Math.sign(n.y) : 0;
      shades.set(lean, color.getX(i));
    }
    expect(shades.get(1)).toBeGreaterThan(1.1);
    expect(shades.get(-1)).toBeLessThan(0.9);
  });

  it('turns box profiles with no back and 12 mm chamfers outward from the wall', () => {
    // One wall face across a narrow space with a post position in it: the wall's face at z = 0, looking +z.
    const wall = box(-20, 0, -0.4, 20, 5, 0);
    const area = { bounds: { minX: 4, maxX: 6, minZ: -0.2, maxZ: 3 }, height: 5, walls: [wall], solids: [wall], floors: [box(4, -0.5, -0.2, 6, 0, 3)], keep: [] };
    expect(wallSteel(area).map((r) => r.kind).sort()).toEqual(['cornice', 'post', 'rail', 'skirt']);
    const { geometry } = buildWallSteel([area], createMaterials(TIERS.high).steel);
    const position = geometry.getAttribute('position');
    const normal = geometry.getAttribute('normal');
    const n = new THREE.Vector3();
    const centre = new THREE.Vector3();
    const p = new THREE.Vector3();
    const front = new Set();
    let checked = 0;
    for (let i = 0; i < position.count; i += 3) {
      n.fromBufferAttribute(normal, i);
      expect(n.z).toBeGreaterThan(-0.5);
      centre.set(0, 0, 0);
      for (let v = i; v < i + 3; v++) {
        centre.addScaledVector(p.fromBufferAttribute(position, v), 1 / 3);
        if (p.y > 2.4 && p.y < 2.6 && Math.abs(p.z - 0.045) < 1e-6 && Math.abs(p.x - 5) > 0.2) front.add(p.y.toFixed(3));
      }
      const band = [[2.43, 2.57], [0, 0.14], [4.88, 5]].find(([y0, y1]) => centre.y >= y0 - 1e-6 && centre.y <= y1 + 1e-6);
      const isPost = Math.abs(centre.x - 5) < 0.071 && !band;
      if (!isPost && !band) continue;
      // Each run is a convex bar: a face looks outward when it looks away from the middle of its own bar.
      const middle = isPost ? new THREE.Vector3(5, centre.y, 0.03) : new THREE.Vector3(5, (band[0] + band[1]) / 2, 0.01);
      expect(n.dot(centre.clone().sub(middle))).toBeGreaterThan(0);
      checked++;
    }
    expect(checked).toBeGreaterThan(30);
    expect([...front].sort()).toEqual(['2.442', '2.558']);
  });

  it('is built with the static lab, on every tier, and changes no collision', () => {
    vi.stubGlobal('document', fakeDocument);
    try {
      const fresh = new Simulation();
      const before = JSON.stringify(fresh.rooms.map((r) => r.staticBoxes));
      for (const tier of [TIERS.low, TIERS.ultra]) {
        const mats = createMaterials(tier);
        const lab = buildLabGeometry(fresh, mats, createGeometries());
        expect(lab.meshes.steel.material).toBe(mats.steel);
        expect(lab.group.children).toContain(lab.meshes.steel);
        expect(lab.meshes.steel.castShadow).toBe(false);
      }
      expect(JSON.stringify(fresh.rooms.map((r) => r.staticBoxes))).toBe(before);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
