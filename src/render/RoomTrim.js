import * as THREE from 'three';
import { KIT_CATALOG, planDecor, mulberry32, decorFootprint } from './LabDecor.js';
import { WALL_PANEL, RAIL } from './Materials.js';
import { DOOR_WIDTH, WALL_THICKNESS } from '../core/config.js';

/**
 * The brass trim of the concept rooms: studs on the mid-height rail at every second panel seam, a roundel on the rail
 * each side of the exit door, and brackets at the lower corners of the benches. `roomTrim` is pure layout;
 * `buildTrim` draws the whole lab's trim as one instanced mesh per part.
 */

/** Width, height and depth (m) of each part. Its origin is the middle of its back, its front faces +z. */
export const TRIM_PARTS = {
  trim_roundel: { w: 0.45, h: 0.45, d: 0.046 },
  trim_stud: { w: 0.11, h: 0.11, d: 0.034 },
  trim_bracket: { w: 0.12, h: 0.12, d: 0.028 },
};

const RAIL_Y = (RAIL.lo + RAIL.hi) / 2;
const STUD_PITCH = WALL_PANEL * 2;
/** A door's posts stand this far outside its opening. */
const FRAME = 0.3;
const DOOR_HEIGHT = 3.5;
/** Clear wall a roundel wants beside the door frame, and the most it uses: further out it looks unrelated. */
const ROUNDEL_ROOM = 1;
const ROUNDEL_REACH = 3;
/** Bracket centre in from the corner, and above the floor. */
const BRACKET_IN = 0.08;
const BRACKET_Y = 0.07;

/** The four upright faces of a box: the way each looks, the plane it lies in and the stretch it covers. */
function faces({ min: [x0, , z0], max: [x1, , z1] }) {
  return [
    { n: [1, 0], at: x1, from: z0, to: z1, rotY: Math.PI / 2 },
    { n: [-1, 0], at: x0, from: z0, to: z1, rotY: -Math.PI / 2 },
    { n: [0, 1], at: z1, from: x0, to: x1, rotY: 0 },
    { n: [0, -1], at: z0, from: x0, to: x1, rotY: Math.PI },
  ];
}

/** A part placed on a face, `along` metres along it. */
function piece(name, face, along, y) {
  const [nx, nz] = face.n;
  return { name, x: nx ? face.at : along, y, z: nx ? along : face.at, rotY: face.rotY, n: face.n };
}

/** The space a piece takes up. */
function spaceOf(item) {
  const { w, h, d } = TRIM_PARTS[item.name];
  const [nx, nz] = item.n;
  const cx = item.x + (nx * d) / 2;
  const cz = item.z + (nz * d) / 2;
  const hx = nx ? d / 2 : w / 2;
  const hz = nz ? d / 2 : w / 2;
  return { x0: cx - hx, x1: cx + hx, y0: item.y - h / 2, y1: item.y + h / 2, z0: cz - hz, z1: cz + hz };
}

const meets = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0 && a.z0 < b.z1 && a.z1 > b.z0;

/** Everything in a room that trim must not cover: doors, the sign, props, laser posts, puzzle objects and pits. */
function keepOuts(room) {
  const { cfg, origin } = room;
  const out = [];
  const add = (x0, y0, z0, x1, y1, z1) =>
    out.push({ x0: x0 + origin.x, x1: x1 + origin.x, y0, y1, z0: z0 + origin.z, z1: z1 + origin.z });
  const hd = cfg.d / 2;

  const opening = DOOR_WIDTH / 2 + FRAME;
  add((cfg.entranceX ?? 0) - opening, 0, hd - 0.45, (cfg.entranceX ?? 0) + opening, DOOR_HEIGHT, hd + 0.45);
  const exitX = cfg.exitX ?? 0;
  if (room.kind !== 'escape') add(exitX - opening, 0, -hd - 0.45, exitX + opening, DOOR_HEIGHT, -hd + 0.45);
  const signX = room.kind === 'escape' ? 0 : exitX;
  const signY = room.kind === 'escape' ? 4.2 : Math.min(room.h - 0.5, 4);
  add(signX - 1.2, signY - 0.3, -hd + 0.2, signX + 1.2, signY + 0.3, -hd + 0.25);

  for (const o of cfg.objects ?? []) {
    if (o.min && o.max) {
      add(o.min[0] - 0.35, 0, o.min[2] - 0.35, o.max[0] + 0.35, Math.max(o.max[1], 0.5) + 0.15, o.max[2] + 0.35);
      continue;
    }
    const [x, y, z] = o.pos;
    if (o.type === 'door') {
      const half = (o.width ?? DOOR_WIDTH) / 2 + FRAME;
      const deep = (o.thickness ?? 0.35) / 2 + 0.2;
      if (o.axis === 'z') add(x - deep, y, z - half, x + deep, y + DOOR_HEIGHT, z + half);
      else add(x - half, y, z - deep, x + half, y + DOOR_HEIGHT, z + deep);
    } else if (o.type === 'switch' || o.type === 'button') {
      add(x - 0.45, y, z - 0.45, x + 0.45, y + 1.7, z + 0.45);
    } else if (o.type === 'node') {
      add(x - 0.6, y, z - 0.6, x + 0.6, y + 2.2, z + 0.6);
    } else if (o.type === 'plate' || o.type === 'furnace') {
      const hx = (Array.isArray(o.size) ? o.size[0] : o.size ?? 2.4) / 2;
      const hz = (Array.isArray(o.size) ? o.size[1] : o.size ?? 2.4) / 2;
      add(x - hx, y - 0.1, z - hz, x + hx, y + 0.1, z + hz);
    } else if (o.type === 'platform') {
      const hx = (o.size?.[0] ?? 3) / 2;
      const hz = (o.size?.[1] ?? 3) / 2;
      const to = o.to ?? o.pos;
      add(Math.min(x, to[0]) - hx, Math.min(y, to[1]) - 0.4, Math.min(z, to[2]) - hz,
        Math.max(x, to[0]) + hx, Math.max(y, to[1]) + 0.3, Math.max(z, to[2]) + hz);
    }
  }

  // The same seeded plan the dressing is built from. A thinner plan (touch screens) only leaves props out.
  for (const p of planDecor(cfg, KIT_CATALOG, mulberry32(cfg.id))) {
    const spec = KIT_CATALOG[p.name];
    if (spec.slot === 'ceiling') continue;
    const f = decorFootprint(p, spec);
    add(f.minX, p.y + (spec.bottom ?? 0), f.minZ, f.maxX, p.y + spec.top, f.maxZ);
  }
  for (const p of cfg.pits ?? []) add(p[0], -20, p[1], p[2], 20, p[3]);
  return out;
}

/**
 * Where the trim of one room goes: `{ name, x, y, z, rotY, n }` in world metres, `n` the way the face it sits on looks.
 */
export function roomTrim(room) {
  const { walls, blocks, glass, floors } = room.geometry;
  const solids = [...walls, ...blocks, ...glass];
  const keep = keepOuts(room);
  const b = room.bounds;
  const solidAt = (x, y, z) => solids.some((s) => x > s.min[0] && x < s.max[0] && y > s.min[1] && y < s.max[1] && z > s.min[2] && z < s.max[2]);

  /** Whether the space just in front of a piece is open room: a face turned outward or buried in another box is not. */
  const seen = (item) => {
    const { w } = TRIM_PARTS[item.name];
    const [nx, nz] = item.n;
    for (const side of [-0.49, 0, 0.49]) {
      const x = item.x + nx * 0.05 + (nz ? side * w : 0);
      const z = item.z + nz * 0.05 + (nx ? side * w : 0);
      if (x <= b.minX || x >= b.maxX || z <= b.minZ || z >= b.maxZ || solidAt(x, item.y, z)) return false;
    }
    return true;
  };
  const fits = (item) => seen(item) && !keep.some((k) => meets(spaceOf(item), k));

  const out = [];
  const tryPlace = (item) => {
    if (fits(item)) out.push(item);
  };
  const fitsOn = (face, along, width) => along - width / 2 >= face.from - 1e-6 && along + width / 2 <= face.to + 1e-6;

  for (const wall of walls) {
    if (wall.min[1] > RAIL.lo || wall.max[1] < RAIL.hi) continue;
    for (const face of faces(wall)) {
      for (let k = Math.ceil(face.from / STUD_PITCH); k * STUD_PITCH <= face.to; k++) {
        const along = k * STUD_PITCH;
        if (fitsOn(face, along, TRIM_PARTS.trim_stud.w)) tryPlace(piece('trim_stud', face, along, RAIL_Y));
      }
    }
  }

  const roundels = roundelPair(room, solids, keep);
  if (roundels.every(fits) && roundels.length) {
    // A roundel covers the rail's own stud where the two meet.
    const spaces = roundels.map(spaceOf);
    for (let i = out.length - 1; i >= 0; i--) if (spaces.some((s) => meets(s, spaceOf(out[i])))) out.splice(i, 1);
    out.push(...roundels);
  }

  const overFloor = (x, z) => floors.some((f) => x >= f.min[0] && x <= f.max[0] && z >= f.min[2] && z <= f.max[2]);
  for (const block of blocks) {
    if (block.min[1] > 0.01 || block.max[1] < 0.3) continue;
    for (const face of faces(block)) {
      if (face.to - face.from < 0.4) continue;
      for (const along of [face.from + BRACKET_IN, face.to - BRACKET_IN]) {
        const item = piece('trim_bracket', face, along, BRACKET_Y);
        if (overFloor(item.x + item.n[0] * 0.05, item.z + item.n[1] * 0.05)) tryPlace(item);
      }
    }
  }
  return out;
}

/** Two roundels on the rail, mirrored about the exit door, in the middle of the clear wall beside its frame. */
function roundelPair(room, solids, keep) {
  if (room.kind === 'escape') return [];
  const exitX = room.origin.x + (room.cfg.exitX ?? 0);
  const at = room.bounds.minZ + WALL_THICKNESS / 2;
  const frame = DOOR_WIDTH / 2 + FRAME;
  const face = { n: [0, 1], at, rotY: 0 };
  // Anything standing against this wall at rail height ends the clear stretch: an inner wall, a prop, another door.
  const strip = { y0: RAIL_Y - 0.3, y1: RAIL_Y + 0.3, z0: at + 0.01, z1: at + 0.3 };
  const spans = [
    ...solids.map((s) => ({ x0: s.min[0], x1: s.max[0], y0: s.min[1], y1: s.max[1], z0: s.min[2], z1: s.max[2] })),
    ...keep,
  ]
    .filter((s) => s.y0 < strip.y1 && s.y1 > strip.y0 && s.z0 < strip.z1 && s.z1 > strip.z0)
    .map((s) => [s.x0, s.x1]);
  const clear = (dir) => {
    const start = exitX + dir * (frame + 0.01);
    let free = dir > 0 ? room.bounds.maxX - WALL_THICKNESS / 2 - start : start - (room.bounds.minX + WALL_THICKNESS / 2);
    for (const [a, b] of spans) {
      const near = dir > 0 ? a - start : start - b;
      const far = dir > 0 ? b - start : start - a;
      if (far > 0) free = Math.min(free, Math.max(0, near));
    }
    return free;
  };
  const free = Math.min(clear(-1), clear(1));
  if (free < ROUNDEL_ROOM) return [];
  const off = frame + Math.min(free, ROUNDEL_REACH) / 2;
  return [piece('trim_roundel', face, exitX - off, RAIL_Y), piece('trim_roundel', face, exitX + off, RAIL_Y)];
}

/**
 * The whole lab's trim as one instanced mesh per part, so it costs three draw calls (two without the studs).
 * Null when the kit has none of the parts.
 */
export function buildTrim(kit, material, rooms, { studs = true } = {}) {
  const items = rooms.flatMap(roomTrim);
  const group = new THREE.Group();
  group.name = 'lab-trim';
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const at = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);
  for (const name of Object.keys(TRIM_PARTS)) {
    if (name === 'trim_stud' && !studs) continue;
    const list = items.filter((i) => i.name === name);
    if (!list.length || !kit.has(name)) continue;
    const mesh = new THREE.InstancedMesh(kit.geometry(name), material, list.length);
    mesh.name = name;
    list.forEach((item, i) => mesh.setMatrixAt(i, m.compose(at.set(item.x, item.y, item.z), q.setFromAxisAngle(up, item.rotY), one)));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.receiveShadow = true;
    // Too small to shade anything around it: left out of the ambient occlusion pre-pass.
    mesh.userData.noAO = true;
    group.add(mesh);
  }
  return group.children.length ? group : null;
}
