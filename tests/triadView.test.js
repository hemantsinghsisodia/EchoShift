import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial, KIT_KINDS } from '../src/render/PropKit.js';
import { createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { TRIAD, TRIAD_MOVE, TRIAD_PARTS, TriadView, triadPlace, triadBox, triadLit } from '../src/render/TriadView.js';
import { SceneView } from '../src/render/SceneView.js';
import { wallPlace } from '../src/render/WallPlace.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials, energyShared } from '../src/render/EnergyMaterials.js';
import { KIT_CATALOG, planRoom, mulberry32 } from '../src/render/LabDecor.js';
import { TRIM_PARTS, roomArea, roomTrim } from '../src/render/RoomTrim.js';
import { wallSteel } from '../src/render/WallSteel.js';
import { lightFingerprint } from '../src/render/LightFile.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { EchoRecorder } from '../src/echo/EchoRecorder.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { COLORS, TICK_RATE } from '../src/core/config.js';

const FRAME = 1 / TICK_RATE;
/** Room 7. */
const SEVEN = 6;
/** The face of the inner wall the emblem hangs on, and the emblem's middle, room-local. */
const FACE = -6.8;
const AT = { x: 3.6, y: 2.25 };
/** The rings, by the plate each shows: left, right and top. */
const RINGS = [0, 1, 2];
const BUDGETS = { triad_plate: 320, triad_rings: 800, triad_strip_state: 200 };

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

/** Room 7 of a fresh game, the player in it. */
function game() {
  const sim = new Simulation();
  sim.roomManager.begin(SEVEN);
  const room = sim.rooms[SEVEN];
  return { sim, room, plates: ['pA', 'pB', 'pC'].map((id) => room.byId[id]), door: room.byId.d1 };
}

function viewOf({ sim, room }) {
  const ctx = { ...baseCtx(), kit, kitMaterial: createKitMaterial() };
  return { ctx, view: new TriadView(sim, room, ctx) };
}

function stage() {
  const set = game();
  return { ...set, ...viewOf(set) };
}

/** `seconds` of frames; `look` sees the time after each. */
function run(view, seconds, step = FRAME, look = () => {}) {
  const steps = Math.round(seconds / step);
  for (let i = 1; i <= steps; i++) {
    view.update(i * step, 1, step);
    look(i * step);
  }
}

const uniforms = (view) => view.strip.material.userData.uniforms;
const fills = (view) => uniforms(view).uFill.value.toArray();
const lens = (view) => uniforms(view).uLens.value;
const base = (ctx, name) => ctx.mats[name].userData.baseColor;

/** An Echo that just stands at a room-local place. */
function staticEcho(sim, x, z) {
  const room = sim.room;
  const fake = { pos: { ...room.toWorld(x, 0, z) }, yaw: 0, pitch: 0, flags: 1, platform: null };
  const rec = new EchoRecorder();
  rec.start(fake);
  return sim.echoes.spawn(rec.finish(2, fake), 4, room.platforms);
}

const teleport = (sim, x, z) => {
  const at = sim.room.toWorld(x, 0, z);
  sim.player.teleport(at.x, at.y, at.z, 0);
};

/**
 * The vertices of `geometry` as connected pieces (joined where they share a place), each with its middle: per vertex the
 * piece's number.
 */
function pieces(geometry) {
  const position = geometry.getAttribute('position');
  const index = geometry.index;
  const parent = [];
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const places = new Map();
  const slot = Array.from({ length: position.count }, (_, i) => {
    const key = [position.getX(i), position.getY(i), position.getZ(i)].map((v) => Math.round(v * 1e4)).join();
    if (!places.has(key)) {
      places.set(key, parent.length);
      parent.push(parent.length);
    }
    return places.get(key);
  });
  for (let i = 0; i < index.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => find(slot[index.getX(i + k)]));
    parent[b] = a;
    parent[find(c)] = a;
  }
  const sums = new Map();
  slot.forEach((s, i) => {
    const root = find(s);
    if (!sums.has(root)) sums.set(root, { x: 0, y: 0, n: 0, seen: new Set() });
    const sum = sums.get(root);
    if (sum.seen.has(s)) return;
    sum.seen.add(s);
    sum.x += position.getX(i);
    sum.y += position.getY(i);
    sum.n++;
  });
  return {
    of: slot.map((s) => find(s)),
    middle: new Map([...sums].map(([root, { x, y, n }]) => [root, { x: x / n, y: y / n }])),
  };
}

/** Which ring a piece with this middle is: 0..2, or 3 for what is in the middle of them. */
const ringAt = ({ x, y }) => {
  const k = TRIAD.rings.findIndex((c) => Math.hypot(c.x - x, c.y - y) < 0.05);
  return k < 0 ? 3 : k;
};

/** A part of the kit split by ring: one mesh per ring and one for the middle. */
function byRing(name) {
  const geometry = kit.geometry(name);
  const { of, middle } = pieces(geometry);
  const lists = [[], [], [], []];
  for (let i = 0; i < geometry.index.count; i += 3) {
    const corners = [0, 1, 2].map((k) => geometry.index.getX(i + k));
    lists[ringAt(middle.get(of[corners[0]]))].push(...corners);
  }
  return lists.map((list) => {
    const out = geometry.clone();
    out.setIndex(list);
    return new THREE.Mesh(out, new THREE.MeshBasicMaterial());
  });
}

/** Looking straight into the wall at (x, y): the z of the nearest of `meshes` there, or -Infinity. */
function topAt(meshes, x, y) {
  const ray = new THREE.Raycaster(new THREE.Vector3(x, y, 1), new THREE.Vector3(0, 0, -1));
  const hit = ray.intersectObjects(meshes, false)[0];
  return hit ? hit.point.z : -Infinity;
}

/** Where the middle lines of rings `a` and `b` cross: two places. */
function crossings(a, b) {
  const [p, q] = [TRIAD.rings[a], TRIAD.rings[b]];
  const d = Math.hypot(q.x - p.x, q.y - p.y);
  const h = Math.sqrt(TRIAD.ring.radius ** 2 - (d / 2) ** 2);
  return [-1, 1].map((side) => ({
    x: (p.x + q.x) / 2 - (side * h * (q.y - p.y)) / d,
    y: (p.y + q.y) / 2 + (side * h * (q.x - p.x)) / d,
  }));
}

const inBand = (ring, x, y, inset = 0) => {
  const r = Math.hypot(x - TRIAD.rings[ring].x, y - TRIAD.rings[ring].y);
  return Math.abs(r - TRIAD.ring.radius) <= TRIAD.ring.width / 2 - inset;
};

const box = (min, max) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));

describe('where the emblem is', () => {
  it('is on the south face of the wall right of room 7’s gate, and in no other room', () => {
    expect(ROOM_CONFIGS[SEVEN].decor).toEqual({
      theme: 'data',
      triad: { wall: 'north', face: FACE, at: AT.x, y: AT.y, plates: ['pA', 'pB', 'pC'], door: 'd1' },
    });
    const sim = new Simulation();
    for (const room of sim.rooms) {
      if (room.index === SEVEN) continue;
      expect(triadPlace(room)).toBeNull();
      expect(triadBox(room)).toBeNull();
    }
    const room = sim.rooms[SEVEN];
    expect(triadPlace(room)).toEqual({ x: AT.x, y: AT.y, z: FACE, rotY: 0 });
    // Its face is the inner wall's, which the gate is in.
    expect(room.geometry.walls.some((w) => Math.abs(w.max[2] - room.origin.z - FACE) < 1e-6)).toBe(true);
    expect(TRIAD.width).toBeGreaterThan(2.3);
    expect(TRIAD.width).toBeLessThan(2.6);
    expect(TRIAD.height).toBeGreaterThan(2.2);
    expect(TRIAD.height).toBeLessThan(2.5);
    expect(TRIAD.depth).toBeLessThanOrEqual(0.16);
    const { min, max } = triadBox(room);
    expect(min).toEqual([expect.closeTo(AT.x - TRIAD.width / 2, 6), expect.closeTo(AT.y - TRIAD.height / 2, 6), expect.closeTo(FACE, 6)]);
    expect(max).toEqual([expect.closeTo(AT.x + TRIAD.width / 2, 6), expect.closeTo(AT.y + TRIAD.height / 2, 6), expect.closeTo(FACE + TRIAD.depth, 6)]);
  });

  it('leaves the places on the outer walls as they were', () => {
    const size = { w: 24, d: 20 };
    expect(wallPlace(size, { wall: 'west', at: 1.5, y: 3 })).toEqual({ x: -11.8, y: 3, z: 1.5, rotY: Math.PI / 2 });
    expect(wallPlace(size, { wall: 'north', at: -2, y: 3 })).toEqual({ x: -2, y: 3, z: -9.8, rotY: 0 });
    expect(wallPlace(size, { wall: 'north', face: -6.8, at: -2, y: 3 })).toEqual({ x: -2, y: 3, z: -6.8, rotY: 0 });
    expect(wallPlace(size, { wall: 'east', face: 2, at: -2, y: 3 })).toEqual({ x: 2, y: 3, z: -2, rotY: -Math.PI / 2 });
  });

  it('changes no collision and no baked light', () => {
    const sim = new Simulation();
    const plain = new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 7 ? { ...cfg, decor: { theme: cfg.decor.theme } } : cfg)) });
    expect(sim.rooms[SEVEN].geometry).toEqual(plain.rooms[SEVEN].geometry);
    expect(lightFingerprint(sim.rooms, sim.corridors)).toBe(lightFingerprint(plain.rooms, plain.corridors));
    expect(lightFingerprint(sim.rooms, sim.corridors)).toBe('806e5fe909d4bc33');
  });

  it('is clear of the gate’s frame, the posts, the pipes, the trim and the equipment', () => {
    const sim = new Simulation();
    const room = sim.rooms[SEVEN];
    const { x: ox, z: oz } = room.origin;
    const local = triadBox(room);
    const mine = box([local.min[0] + ox, local.min[1], local.min[2] + oz], [local.max[0] + ox, local.max[1], local.max[2] + oz]);
    // The gate's frame reaches 1.5 m from the middle, and the racks start about 5.75.
    expect(local.min[0]).toBeGreaterThan(1.5 + 0.5);
    expect(local.max[0]).toBeLessThan(5.75);

    let posts = 0;
    for (const s of wallSteel(roomArea(room))) {
      if (s.kind !== 'post' || s.n[1] !== 1 || Math.abs(s.at - oz - FACE) > 1e-3) continue;
      expect(s.to <= mine.min.x || s.from >= mine.max.x, `post at ${(s.from - ox).toFixed(2)}`).toBe(true);
      posts++;
    }
    expect(posts).toBeGreaterThan(0);

    for (const item of roomTrim(room)) {
      const { w, h, d } = TRIM_PARTS[item.name];
      const k = item.scale ?? 1;
      const [nx, nz] = item.n;
      const c = new THREE.Vector3(item.x + (nx * d) / 2, item.y, item.z + (nz * d) / 2);
      const size = new THREE.Vector3(nx ? d : w * k, h * k, nz ? d : w * k);
      expect(mine.intersectsBox(new THREE.Box3().setFromCenterAndSize(c, size)), `${item.name} at ${(item.x - ox).toFixed(2)} ${item.y}`).toBe(false);
    }

    for (const density of [1, 0.6]) {
      const plan = planRoom(room, KIT_CATALOG, mulberry32(room.cfg.id), { density });
      for (const p of plan.pieces) {
        const spec = KIT_CATALOG[p.name];
        if (spec.slot !== 'wall' || Math.abs(p.z - FACE) > 0.05) continue;
        expect(p.x + spec.width / 2 <= local.min[0] || p.x - spec.width / 2 >= local.max[0] || p.y + spec.top <= local.min[1], `${p.name} at ${p.x.toFixed(2)}`).toBe(true);
      }
      // The twin pipes pass over it.
      let over = 0;
      for (const e of plan.elements) {
        if (e.kind !== 'pipe' || Math.abs(e.from[2] - (FACE + 0.15)) > 0.05) continue;
        if (Math.max(e.from[0], e.to[0]) < local.min[0] || Math.min(e.from[0], e.to[0]) > local.max[0]) continue;
        expect(Math.min(e.from[1], e.to[1]) - e.r).toBeGreaterThan(local.max[1] + 0.5);
        over++;
      }
      expect(over).toBeGreaterThan(0);
    }
  });

  it('keeps its place clear for the trim and the equipment, the rail running in behind it', () => {
    const sim = new Simulation();
    const room = sim.rooms[SEVEN];
    const local = triadBox(room);
    const [left, right] = [local.min[0] + room.origin.x, local.max[0] + room.origin.x];
    // Nothing but the trim's stud on the rail had to give way.
    const plain = new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 7 ? { ...cfg, decor: { theme: 'data' } } : cfg)) }).rooms[SEVEN];
    for (const density of [1, 0.6]) {
      expect(planRoom(room, KIT_CATALOG, mulberry32(7), { density })).toEqual(planRoom(plain, KIT_CATALOG, mulberry32(7), { density }));
    }
    expect(roomTrim(plain).length - roomTrim(room).length).toBe(1);
    expect(wallSteel(roomArea(room))).toEqual(wallSteel(roomArea(plain)));
    const behind = wallSteel(roomArea(room)).filter(
      (s) => s.kind === 'rail' && s.n[1] === 1 && Math.abs(s.at - room.origin.z - FACE) < 1e-3 && s.from < left && s.to > right,
    );
    expect(behind).toHaveLength(1);
    expect(behind[0].depth).toBeLessThan(TRIAD.back);
  });
});

describe('the emblem’s parts', () => {
  const count = (name) => kit.geometry(name).index.count / 3;
  const kinds = (name) => new Set(kit.geometry(name).getAttribute('aKind').array);
  const points = (name) => {
    const position = kit.geometry(name).getAttribute('position');
    return Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, i));
  };

  it('come from the kit within their budgets, 1300 triangles together', () => {
    expect(TRIAD_PARTS).toEqual(Object.keys(BUDGETS));
    let all = 0;
    for (const [name, most] of Object.entries(BUDGETS)) {
      expect(kit.has(name), name).toBe(true);
      expect(count(name), name).toBeLessThanOrEqual(most);
      all += count(name);
    }
    expect(all).toBeLessThanOrEqual(1300);
  });

  it('are a charcoal plate with a pale panel and brass, steel rings, and the lights', () => {
    const { Kit_Metal, Kit_Paint, Kit_Brass, Kit_Steel, Kit_State } = KIT_KINDS;
    expect(kinds('triad_plate')).toEqual(new Set([Kit_Metal, Kit_Paint, Kit_Brass]));
    expect(kinds('triad_rings').has(Kit_Steel)).toBe(true);
    expect(kinds('triad_rings').has(Kit_State)).toBe(false);
    expect(kinds('triad_strip_state')).toEqual(new Set([Kit_State]));
  });

  it('stay within their size and 0.16 m of the wall, nothing in the rail’s way behind them', () => {
    const rail = wallSteel(roomArea(new Simulation().rooms[SEVEN])).find((s) => s.kind === 'rail');
    for (const name of TRIAD_PARTS) {
      for (const p of points(name)) {
        expect(Math.abs(p.x), name).toBeLessThanOrEqual(TRIAD.width / 2 + 1e-4);
        expect(Math.abs(p.y), name).toBeLessThanOrEqual(TRIAD.height / 2 + 1e-4);
        expect(p.z, name).toBeGreaterThanOrEqual(-1e-4);
        expect(p.z, name).toBeLessThanOrEqual(TRIAD.depth + 1e-4);
        if (p.z < TRIAD.back - 1e-4) expect(p.y + AT.y < rail.y0 || p.y + AT.y > rail.y1, `${name} at ${p.y.toFixed(2)}`).toBe(true);
      }
    }
    const all = new THREE.Box3().setFromPoints(TRIAD_PARTS.flatMap(points));
    const size = all.getSize(new THREE.Vector3());
    expect(size.x).toBeGreaterThan(TRIAD.width - 0.02);
    expect(size.y).toBeGreaterThan(TRIAD.height - 0.02);
  });

  it('are three rings of the right size, about the middle of the emblem', () => {
    const solids = byRing('triad_rings');
    const lights = byRing('triad_strip_state');
    for (const k of RINGS) {
      for (const [mesh, from, to] of [[solids[k], TRIAD.ring.radius - TRIAD.ring.width / 2, TRIAD.ring.radius + TRIAD.ring.width / 2], [lights[k], 0.63, 0.72]]) {
        const position = mesh.geometry.getAttribute('position');
        const radii = [...mesh.geometry.index.array].map((i) => Math.hypot(position.getX(i) - TRIAD.rings[k].x, position.getY(i) - TRIAD.rings[k].y));
        expect(radii.length).toBeGreaterThan(90);
        expect(Math.min(...radii)).toBeGreaterThan(from - 1e-3);
        expect(Math.max(...radii)).toBeLessThan(to + 1e-3);
      }
    }
    expect(TRIAD.ring.radius + TRIAD.ring.width / 2).toBeCloseTo(0.74, 2);
    expect(TRIAD.ring.width).toBeCloseTo(0.13, 2);
    // Left and right are each other's mirror, and the third is on top.
    const [l, r, t] = TRIAD.rings;
    expect(l.x).toBeCloseTo(-r.x, 6);
    expect(l.y).toBeCloseTo(r.y, 6);
    expect(t.x).toBeCloseTo(0, 6);
    expect(t.y).toBeGreaterThan(l.y);
    // The lens is in the middle, three-sided.
    const lensMesh = lights[3].geometry;
    expect(lensMesh.index.count / 3).toBe(3);
  });

  it('weave: each ring passes over one neighbour and under the other, turn and turn about', () => {
    const lights = byRing('triad_strip_state');
    const over = [[], [], []];
    const under = [[], [], []];
    const along = [[], [], []];
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
      const tops = crossings(a, b).map((c) => {
        const [za, zb] = [a, b].map((k) => topAt([lights[k]], c.x, c.y));
        expect(Math.min(za, zb)).toBeGreaterThan(-Infinity);
        for (const [k, high] of [[a, za > zb], [b, zb > za]]) {
          along[k].push({ angle: Math.atan2(c.y - TRIAD.rings[k].y, c.x - TRIAD.rings[k].x), high });
        }
        return za > zb;
      });
      // The same one is on top at both of a pair's crossings.
      expect(tops[0]).toBe(tops[1]);
      const [hi, lo] = tops[0] ? [a, b] : [b, a];
      over[hi].push(lo);
      under[lo].push(hi);
    }
    for (const k of RINGS) {
      expect(over[k], `ring ${k}`).toHaveLength(1);
      expect(under[k], `ring ${k}`).toHaveLength(1);
      const turns = along[k].sort((p, q) => p.angle - q.angle).map((p) => p.high);
      expect(turns).toHaveLength(4);
      turns.forEach((high, i) => expect(high).not.toBe(turns[(i + 1) % 4]));
    }
  });

  it('let no light or steel of a ring poke through the one that crosses over it', () => {
    const solids = byRing('triad_rings');
    const lights = byRing('triad_strip_state');
    let sampled = 0;
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
      for (const c of crossings(a, b)) {
        for (let x = c.x - 0.14; x <= c.x + 0.14; x += 0.0093) {
          for (let y = c.y - 0.14; y <= c.y + 0.14; y += 0.0093) {
            if (!inBand(a, x, y, 0.006) || !inBand(b, x, y, 0.006)) continue;
            const [za, zb] = [a, b].map((k) => topAt([solids[k], lights[k]], x, y));
            // Clear of one another: the upper one's lower edge is above the lower one's face.
            expect(Math.abs(za - zb), `${a}/${b} at ${x.toFixed(2)} ${y.toFixed(2)}`).toBeGreaterThan(TRIAD.ring.thick);
            sampled++;
          }
        }
      }
    }
    expect(sampled).toBeGreaterThan(600);
    // Their heights stay within the depth, on the panel.
    for (const k of RINGS) {
      const position = solids[k].geometry.getAttribute('position');
      const zs = [...solids[k].geometry.index.array].map((i) => position.getZ(i));
      expect(Math.min(...zs)).toBeGreaterThan(TRIAD.back);
      expect(Math.max(...zs)).toBeLessThanOrEqual(TRIAD.depth);
    }
  });

  it('show each light all the way round its ring, but where the other ring crosses over', () => {
    const plate = new THREE.Mesh(kit.geometry('triad_plate'), new THREE.MeshBasicMaterial());
    const solids = byRing('triad_rings');
    const lights = byRing('triad_strip_state');
    const all = [plate, ...solids, ...lights];
    for (const k of RINGS) {
      let seen = 0;
      let hidden = 0;
      for (let deg = 0.7; deg < 360; deg += 3) {
        const x = TRIAD.rings[k].x + TRIAD.ring.radius * Math.cos((deg * Math.PI) / 180);
        const y = TRIAD.rings[k].y + TRIAD.ring.radius * Math.sin((deg * Math.PI) / 180);
        const front = topAt(all, x, y);
        if (front <= topAt([lights[k]], x, y) + 1e-5) seen++;
        else {
          hidden++;
          expect(RINGS.some((j) => j !== k && inBand(j, x, y, -0.005)), `ring ${k} at ${deg}`).toBe(true);
        }
      }
      expect(seen).toBeGreaterThan(105);
      expect(hidden).toBeGreaterThan(3);
    }
  });
});

describe('the view', () => {
  it('is two meshes, the solid and the lights, on the wall beside the gate', () => {
    const { view, ctx, room } = stage();
    const meshes = [];
    view.group.traverse((o) => o.isMesh && meshes.push(o));
    expect(meshes).toEqual([view.solid, view.strip]);
    expect(view.solid.material).toBe(ctx.kitMaterial);
    expect(view.solid.castShadow && view.solid.receiveShadow).toBe(true);
    expect(view.strip.castShadow).toBe(false);
    expect(view.solid.geometry.index.count / 3).toBe((kit.geometry('triad_plate').index.count + kit.geometry('triad_rings').index.count) / 3);
    expect(view.simTimed).toBe(true);
    expect(view.group.position.toArray()).toEqual([room.origin.x + AT.x, AT.y, room.origin.z + FACE]);
    expect(view.group.rotation.y).toBe(0);
    for (const mesh of meshes) {
      expect(mesh.position.length()).toBe(0);
    }
  });

  it('tells the shader which ring each light vertex is, and how far round from the ring’s foot', () => {
    const { view } = stage();
    const geometry = view.strip.geometry;
    const position = geometry.getAttribute('position');
    const tag = geometry.getAttribute('aTriad');
    expect(tag.itemSize).toBe(2);
    expect(tag.count).toBe(position.count);
    const seen = [0, 0, 0, 0];
    const feet = [[], [], []];
    for (let i = 0; i < position.count; i++) {
      const id = tag.getX(i);
      const u = tag.getY(i);
      seen[id]++;
      if (id === 3) continue;
      const dx = position.getX(i) - TRIAD.rings[id].x;
      const dy = position.getY(i) - TRIAD.rings[id].y;
      expect(Math.abs(Math.hypot(dx, dy) - TRIAD.ring.radius)).toBeLessThan(0.045);
      // 0 at the foot, 1 at the top, the same both ways round.
      expect(u).toBeCloseTo(Math.acos(-dy / Math.hypot(dx, dy)) / Math.PI, 3);
      feet[id].push(u);
    }
    expect(seen.every((n) => n > 0)).toBe(true);
    for (const us of feet) {
      expect(Math.min(...us)).toBeCloseTo(0, 4);
      expect(Math.max(...us)).toBeCloseTo(1, 4);
    }
  });

  it('lights with the lab’s own colours: the plates’ pressed green over their dim blue', () => {
    const { view, ctx } = stage();
    view.update(0, 1, 0);
    expect(uniforms(view).uLit.value.equals(base(ctx, 'green'))).toBe(true);
    expect(uniforms(view).uDim.value.equals(base(ctx, 'blueDim'))).toBe(true);
    expect(lens(view).equals(base(ctx, 'off'))).toBe(true);
    // The shared materials are only read.
    for (const name of ['green', 'blueDim', 'off']) expect(ctx.mats[name].color.equals(base(ctx, name))).toBe(true);
  });

  it('is unlit like the lab’s strips, soft at the leading edge, and fails with the lab’s power', () => {
    const { view } = stage();
    const material = view.strip.material;
    expect(material.isMeshBasicMaterial).toBe(true);
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: THREE.ShaderLib.basic.fragmentShader };
    material.onBeforeCompile(shader, null);
    expect(shader.uniforms.uPower).toBe(energyShared.uPower);
    for (const name of ['uFill', 'uLit', 'uDim', 'uLens', 'uSoft']) expect(shader.uniforms[name]).toBe(uniforms(view)[name]);
    expect(shader.vertexShader).toContain('attribute vec2 aTriad;');
    expect(shader.vertexShader).toContain('vTriad = aTriad;');
    expect(shader.fragmentShader).toContain('* uPower');
    expect(shader.fragmentShader).toContain('fwidth(vTriad.y)');
    // The soft edge is about 1.5 cm of the half circle from the foot to the top.
    expect(shader.uniforms.uSoft.value * Math.PI * TRIAD.ring.radius).toBeCloseTo(0.015, 3);
  });

  it('counts a ring as lit from its foot up both sides, with a soft edge', () => {
    for (const width of [0.007, 0.05]) {
      for (let u = 0; u <= 1; u += 0.01) {
        expect(triadLit(u, 0, width)).toBe(0);
        expect(triadLit(u, 1, width)).toBe(1);
      }
      expect(triadLit(0.2, 0.5, width)).toBe(1);
      expect(triadLit(0.8, 0.5, width)).toBe(0);
    }
    const half = [0.46, 0.48, 0.5, 0.52, 0.54].map((u) => triadLit(u, 0.5, 0.05));
    half.slice(1).forEach((v, i) => expect(v).toBeLessThanOrEqual(half[i]));
    expect(half.some((v) => v > 0.1 && v < 0.9)).toBe(true);
  });
});

describe('the rings', () => {
  it('each follow their own plate and no other', () => {
    for (const k of RINGS) {
      const { view, plates } = stage();
      expect(fills(view)).toEqual([0, 0, 0]);
      plates[k].signal = true;
      run(view, 1);
      expect(fills(view)).toEqual(RINGS.map((j) => (j === k ? 1 : 0)));
    }
    // Left shows the plate on the left, right the one on the right, and the top the one behind the wall.
    const { plates, room } = game();
    expect(plates.map((p) => p.pos.x - room.origin.x)).toEqual([-9, 9, 10.2].map((x) => expect.closeTo(x, 6)));
  });

  it('light while an Echo holds the plate', () => {
    for (const [k, [x, z]] of [[-9, 4], [9, 4], [10.2, -5.6]].entries()) {
      const set = game();
      staticEcho(set.sim, x, z);
      const { view } = viewOf(set);
      for (let i = 0; i < TICK_RATE; i++) {
        set.sim.step();
        view.update(i * FRAME, 1, FRAME);
      }
      expect(set.plates[k].signal).toBe(true);
      expect(fills(view), `plate ${k}`).toEqual(RINGS.map((j) => (j === k ? 1 : 0)));
    }
  });

  it('fill from the foot in 0.35 s and drain the same way in 0.25 s', () => {
    expect(TRIAD_MOVE.fill).toBeCloseTo(0.35, 9);
    expect(TRIAD_MOVE.drain).toBeCloseTo(0.25, 9);
    for (const step of [1 / 30, 1 / 60, 1 / 144]) {
      const { view, plates } = stage();
      plates[0].signal = true;
      let full = null;
      let last = 0;
      run(view, 0.6, step, (t) => {
        const [f] = fills(view);
        expect(f).toBeGreaterThanOrEqual(last);
        expect(f - last).toBeLessThanOrEqual(step / TRIAD_MOVE.fill + 1e-9);
        last = f;
        if (f === 1 && full === null) full = t;
      });
      expect(Math.abs(full - TRIAD_MOVE.fill)).toBeLessThanOrEqual(step + 1e-9);
      plates[0].signal = false;
      let empty = null;
      run(view, 0.6, step, (t) => {
        if (fills(view)[0] === 0 && empty === null) empty = t;
      });
      expect(Math.abs(empty - TRIAD_MOVE.drain)).toBeLessThanOrEqual(step + 1e-9);
    }
  });

  it('turn back from where they are when the plate is let go or taken half way', () => {
    const { view, plates } = stage();
    plates[1].signal = true;
    run(view, TRIAD_MOVE.fill / 2);
    const half = fills(view)[1];
    expect(half).toBeGreaterThan(0.4);
    expect(half).toBeLessThan(0.6);
    plates[1].signal = false;
    view.update(1, 1, FRAME);
    expect(fills(view)[1]).toBeCloseTo(half - FRAME / TRIAD_MOVE.drain, 9);
    const low = fills(view)[1];
    plates[1].signal = true;
    view.update(1, 1, FRAME);
    expect(fills(view)[1]).toBeCloseTo(low + FRAME / TRIAD_MOVE.fill, 9);
  });

  it('are where the plates say at once when the kit arrives', () => {
    const set = game();
    set.plates[2].signal = true;
    const { view } = viewOf(set);
    expect(fills(view)).toEqual([0, 0, 1]);
  });

  it('hold still while the game is paused', () => {
    const { view, plates, door } = stage();
    plates[0].signal = true;
    door.wantOpen = true;
    run(view, 0.1);
    const was = [fills(view), lens(view).clone()];
    plates[0].signal = false;
    for (let i = 0; i < 30; i++) view.update(5 + i, 1, 0);
    expect(fills(view)).toEqual(was[0]);
    expect(lens(view).equals(was[1])).toBe(true);
  });

  it('are dark again at once after a restart', () => {
    const { sim, view, plates, door } = stage();
    const tick = () => {
      sim.step();
      view.update(sim.tick * FRAME, 1, FRAME);
    };
    teleport(sim, -9, 4);
    for (let i = 0; i < 60; i++) tick();
    expect(plates[0].signal).toBe(true);
    expect(fills(view)).toEqual([1, 0, 0]);
    door.wantOpen = true;
    view.update(2, 1, FRAME);
    teleport(sim, 0, 8);
    expect(sim.restartRoom()).toBe(true);
    tick();
    expect(plates[0].signal).toBe(false);
    expect(fills(view)).toEqual([0, 0, 0]);
    expect(lens(view).r).toBeCloseTo(view.mats.off.userData.baseColor.r, 9);
  });
});

describe('the lens', () => {
  const green = (view, ctx) => lens(view).g / base(ctx, 'green').g;

  it('lights only with the gate’s own condition, not by counting plates', () => {
    const { view, ctx, plates, door } = stage();
    for (const plate of plates) plate.signal = true;
    run(view, 1);
    expect(fills(view)).toEqual([1, 1, 1]);
    expect(lens(view).equals(base(ctx, 'off'))).toBe(true);
    door.wantOpen = true;
    run(view, 1);
    expect(lens(view).equals(base(ctx, 'green'))).toBe(true);
    door.wantOpen = false;
    view.update(3, 1, FRAME);
    expect(lens(view).equals(base(ctx, 'off'))).toBe(true);
  });

  it('gives one soft pulse as it comes on', () => {
    const { view, ctx, door } = stage();
    door.wantOpen = true;
    const seen = [];
    run(view, 1.5, FRAME, () => seen.push(green(view, ctx)));
    const peak = Math.max(...seen);
    expect(peak).toBeGreaterThan(1.3);
    expect(peak).toBeLessThan(2.2);
    // Up once and down once, without a step, then steady.
    const at = seen.indexOf(peak);
    seen.forEach((v, i) => {
      expect(v).toBeGreaterThanOrEqual(1 - 1e-9);
      if (i && i <= at) expect(v).toBeGreaterThanOrEqual(seen[i - 1]);
      if (i > at) expect(v).toBeLessThanOrEqual(seen[i - 1] + 1e-9);
      if (i) expect(Math.abs(v - seen[i - 1])).toBeLessThan(0.15);
    });
    expect(seen.at(-1)).toBeCloseTo(1, 9);
    expect(TRIAD_MOVE.pulse.time).toBeLessThanOrEqual(0.8);
  });

  it('is simply on when the kit arrives with the gate already open', () => {
    const set = game();
    set.door.wantOpen = true;
    const { view, ctx } = viewOf(set);
    for (let i = 1; i < 40; i++) {
      view.update(i * FRAME, 1, FRAME);
      expect(lens(view).equals(base(ctx, 'green'))).toBe(true);
    }
  });

  it('comes on as the gate opens, with two Echoes and the player on the plates', () => {
    const set = game();
    const { sim, door } = set;
    staticEcho(sim, -9, 4);
    staticEcho(sim, 9, 4);
    const { view, ctx } = viewOf(set);
    const tick = () => {
      sim.step();
      view.update(sim.tick * FRAME, 1, FRAME);
    };
    for (let i = 0; i < 60; i++) tick();
    expect(fills(view)).toEqual([1, 1, 0]);
    expect(lens(view).equals(base(ctx, 'off'))).toBe(true);
    teleport(sim, 10.2, -5.6);
    for (let i = 0; i < 60; i++) tick();
    expect(door.isOpen).toBe(true);
    expect(fills(view)).toEqual([1, 1, 1]);
    expect(lens(view).equals(base(ctx, 'green'))).toBe(true);
  });

  it('disposes its own light material and nothing shared', () => {
    const { view, ctx } = stage();
    const own = vi.spyOn(view.strip.material, 'dispose');
    const shared = [ctx.kitMaterial, ctx.mats.green, ctx.mats.blueDim, view.solid.geometry, view.strip.geometry].map((s) => vi.spyOn(s, 'dispose'));
    view.dispose();
    expect(own).toHaveBeenCalledOnce();
    for (const spy of shared) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe('the emblem in the scene', () => {
  /** A SceneView's object views, without a renderer. */
  const scene = () => {
    const sim = new Simulation();
    const view = Object.create(SceneView.prototype);
    Object.assign(view, {
      sim,
      viewCtx: baseCtx(),
      renderer: { labEnv: { bind: () => {} }, tier: TIERS.low },
      lab: { roomInfo: sim.rooms.map(() => ({ cones: [] })), plugs: sim.rooms.map(() => new THREE.Object3D()), lids: sim.rooms.map(() => new THREE.Object3D()) },
      visibleRoom: SEVEN,
      kit: null,
    });
    view.roomGroups = sim.rooms.map(() => new THREE.Group());
    view.views = sim.rooms.map(() => []);
    return view;
  };
  const emblems = (view) => view.views.flatMap((views, room) => views.filter((v) => v instanceof TriadView).map((triad) => ({ room, triad })));

  it('is put in room 7 when the kit arrives, and nowhere else', () => {
    const view = scene();
    view.setKit(kit);
    const [{ room, triad }, ...more] = emblems(view);
    expect(more).toEqual([]);
    expect(room).toBe(SEVEN);
    expect(view.roomGroups[SEVEN].children).toContain(triad.group);
    view.setKit(kit);
    expect(emblems(view)).toHaveLength(1);
  });

  it('is left out of a kit that lacks its parts', () => {
    const view = scene();
    view.setKit({
      has: (n) => n !== 'triad_rings' && kit.has(n),
      geometry: (n) => (n === 'triad_rings' ? null : kit.geometry(n)),
      anchor: (n) => kit.anchor(n),
      merged: (key, build) => kit.merged(key, build),
    });
    expect(emblems(view)).toEqual([]);
  });
});
