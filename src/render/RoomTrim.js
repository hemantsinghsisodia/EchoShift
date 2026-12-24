import * as THREE from 'three';
import { KIT_CATALOG, planDecor, mulberry32, decorFootprint } from './LabDecor.js';
import { WALL_PANEL, RAIL } from './Materials.js';
import { faces, wallSteel } from './WallSteel.js';
import { conduitRoutes, CONDUIT_WIDTH } from './Conduits.js';
import { CORRIDOR_HEIGHT } from '../puzzle/LabLayout.js';
import { DOOR_WIDTH, WALL_THICKNESS } from '../core/config.js';

/**
 * The brass trim of the concept rooms: studs on the mid-height rail at every second panel seam, clamps where the steel
 * posts cross the rail and the seam above it, a roundel on the rail each side of the exit door, and brackets at the
 * lower corners of the benches. `roomTrim` and `corridorTrim` are pure layout; `buildTrim` draws the whole lab's trim as
 * one instanced mesh per part. What a room and a corridor keep clear is here too, for the trim and the wall steel alike.
 */

/** Width, height and depth (m) of each part. Its origin is the middle of its back, its front faces +z. */
export const TRIM_PARTS = {
  trim_roundel: { w: 0.45, h: 0.45, d: 0.046 },
  trim_stud: { w: 0.11, h: 0.11, d: 0.034 },
  trim_bracket: { w: 0.12, h: 0.12, d: 0.028 },
};

const RAIL_Y = (RAIL.lo + RAIL.hi) / 2;
const STUD_PITCH = WALL_PANEL * 2;
/** The walls' first seam above the rail, where the posts get a second clamp, and the size of a clamp (m). */
const SEAM_Y = WALL_PANEL * 3;
const CLAMP_SIZE = 0.21;
/** A door's posts stand this far outside its opening. */
const FRAME = 0.3;
const DOOR_HEIGHT = 3.5;
/** Clear wall a roundel wants beside the door frame, and the most it uses: further out it looks unrelated. */
const ROUNDEL_ROOM = 1;
const ROUNDEL_REACH = 3;
/** The rail stops this far to either side of a roundel's centre, at its rim. */
const ROUNDEL_CUT = 0.218;
/** Bracket centre in from the corner, and above the floor. */
const BRACKET_IN = 0.08;
const BRACKET_Y = 0.07;

/** A part placed on a face, `along` metres along it. */
function piece(name, face, along, y) {
  const [nx, nz] = face.n;
  return { name, x: nx ? face.at : along, y, z: nx ? along : face.at, rotY: face.rotY, n: face.n };
}

/** The space a piece takes up. A clamp is a stud made `scale` times as wide and tall. */
function spaceOf(item) {
  const { w, h, d } = TRIM_PARTS[item.name];
  const k = item.scale ?? 1;
  const [nx, nz] = item.n;
  const cx = item.x + (nx * d) / 2;
  const cz = item.z + (nz * d) / 2;
  const hx = nx ? d / 2 : (w * k) / 2;
  const hz = nz ? d / 2 : (w * k) / 2;
  return { min: [cx - hx, item.y - (h * k) / 2, cz - hz], max: [cx + hx, item.y + (h * k) / 2, cz + hz] };
}

const meets = (a, b) => [0, 1, 2].every((i) => a.min[i] < b.max[i] && a.max[i] > b.min[i]);

/**
 * Everything in a room that trim and steel must not cover: doors, the sign, props, laser posts, puzzle objects and
 * pits. Boxes `{ min, max }`; a pit's is marked `only: 'skirt'`, as the wall above it carries on.
 */
export function keepOuts(room) {
  const { cfg, origin } = room;
  const out = [];
  const add = (x0, y0, z0, x1, y1, z1, only) =>
    out.push({ min: [x0 + origin.x, y0, z0 + origin.z], max: [x1 + origin.x, y1, z1 + origin.z], only });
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
  for (const p of cfg.pits ?? []) add(p[0], -20, p[1], p[2], 20, p[3], 'skirt');
  return out;
}

/** What the wall steel of a room is laid out in (see wallSteel). */
export function roomArea(room) {
  const { walls, blocks, glass, floors } = room.geometry;
  const solids = [...walls, ...blocks, ...glass];
  const keep = keepOuts(room);
  // The rail runs up to a roundel from both sides and stops, so the roundel reads in front of it.
  for (const r of roundels(room, solids, keep)) {
    const { min, max } = spaceOf(r);
    keep.push({ min: [r.x - ROUNDEL_CUT, min[1], min[2]], max: [r.x + ROUNDEL_CUT, max[1], max[2]], snug: true });
  }
  // The floor conduits: one that runs along a wall's face would be lost inside a skirting.
  const half = CONDUIT_WIDTH / 2 + 0.01;
  const conduits = conduitRoutes(room)
    .flatMap((route) => route.legs)
    .map(([x0, z0, x1, z1]) => ({ min: [Math.min(x0, x1) - half, 0, Math.min(z0, z1) - half], max: [Math.max(x0, x1) + half, 0.03, Math.max(z0, z1) + half] }));
  return { bounds: room.bounds, height: room.h, walls, solids, floors, keep, conduits };
}

/** The same for a corridor: its two side walls, between the walls of the rooms at its ends and clear of their doors. */
export function corridorArea(corridor, rooms) {
  const half = DOOR_WIDTH / 2;
  const ends = rooms.filter((r) => Math.abs(r.bounds.minZ - corridor.z0) < 1e-6 || Math.abs(r.bounds.maxZ - corridor.z1) < 1e-6);
  return {
    bounds: { minX: corridor.x - half, maxX: corridor.x + half, minZ: corridor.z1 + WALL_THICKNESS / 2, maxZ: corridor.z0 - WALL_THICKNESS / 2 },
    height: CORRIDOR_HEIGHT,
    walls: corridor.walls,
    solids: corridor.walls,
    floors: [corridor.floor],
    keep: ends.flatMap(keepOuts),
  };
}

/** What the wall steel is laid out in: every room and every corridor. */
export const labAreas = (rooms, corridors) => [...rooms.map(roomArea), ...corridors.map((c) => corridorArea(c, rooms))];

/**
 * Whether a piece can go there: the space just in front of it is open (not a face turned outward or buried in another
 * box), and it covers nothing it must not.
 */
function fitter(b, solids, keep) {
  const solidAt = (x, y, z) => solids.some((s) => x > s.min[0] && x < s.max[0] && y > s.min[1] && y < s.max[1] && z > s.min[2] && z < s.max[2]);
  const seen = (item) => {
    const w = TRIM_PARTS[item.name].w * (item.scale ?? 1);
    const [nx, nz] = item.n;
    for (const side of [-0.49, 0, 0.49]) {
      const x = item.x + nx * 0.05 + (nz ? side * w : 0);
      const z = item.z + nz * 0.05 + (nx ? side * w : 0);
      if (x <= b.minX || x >= b.maxX || z <= b.minZ || z >= b.maxZ || solidAt(x, item.y, z)) return false;
    }
    return true;
  };
  return (item) => seen(item) && !keep.some((k) => meets(spaceOf(item), k));
}

/** Brass clamps on the front of the posts, where the rail and the seam above it cross them. */
function clampsOn(steel, area) {
  // Like the posts they sit on, they carry on over a pit.
  const fits = fitter(area.bounds, area.solids, area.keep.filter((k) => !k.only));
  const out = [];
  const scale = CLAMP_SIZE / TRIM_PARTS.trim_stud.w;
  for (const post of steel.filter((r) => r.kind === 'post')) {
    const [nx, nz] = post.n;
    const front = { n: post.n, at: post.at + (nx + nz) * post.depth, rotY: Math.atan2(nx, nz) };
    for (const y of [RAIL_Y, SEAM_Y]) {
      if (post.y1 < y + CLAMP_SIZE / 2) continue;
      const clamp = { ...piece('trim_stud', front, (post.from + post.to) / 2, y), scale, clamp: true };
      if (fits(clamp)) out.push(clamp);
    }
  }
  return out;
}

/**
 * The studs once the steel is up: one where a post stands gives way to the post's clamp, and the rest ride on the front
 * of the rail where there is one, or stay on the wall.
 */
function mountStuds(items, steel) {
  const half = TRIM_PARTS.trim_stud.w / 2;
  return items.flatMap((item) => {
    if (item.name !== 'trim_stud') return [item];
    const [nx, nz] = item.n;
    const along = nx ? item.z : item.x;
    const here = steel.filter((r) => r.n[0] === nx && r.n[1] === nz && Math.abs(r.at - (nx ? item.x : item.z)) < 1e-6);
    if (here.some((r) => r.kind === 'post' && along + half > r.from && along - half < r.to)) return [];
    const rail = here.find((r) => r.kind === 'rail' && r.from <= along - half && r.to >= along + half);
    return [rail ? { ...item, x: item.x + nx * rail.depth, z: item.z + nz * rail.depth } : item];
  });
}

/**
 * Where the trim of one room goes: `{ name, x, y, z, rotY, n }` in world metres, `n` the way the face it sits on looks,
 * and for a clamp its `scale`.
 */
export function roomTrim(room) {
  const { walls, blocks, glass, floors } = room.geometry;
  const solids = [...walls, ...blocks, ...glass];
  const keep = keepOuts(room);
  const fits = fitter(room.bounds, solids, keep);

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

  const pair = roundels(room, solids, keep);
  if (pair.length) {
    // A roundel covers the rail's own stud where the two meet.
    const spaces = pair.map(spaceOf);
    for (let i = out.length - 1; i >= 0; i--) if (spaces.some((s) => meets(s, spaceOf(out[i])))) out.splice(i, 1);
    out.push(...pair);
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

  const area = roomArea(room);
  const steel = wallSteel(area);
  return [...mountStuds(out, steel), ...clampsOn(steel, area)];
}

/** A corridor has no brass but the clamps on its posts. */
export function corridorTrim(corridor, rooms) {
  const area = corridorArea(corridor, rooms);
  return clampsOn(wallSteel(area), area);
}

/** The two roundels of a room if both can go there, else none. */
function roundels(room, solids, keep) {
  const pair = roundelPair(room, solids, keep);
  return pair.every(fitter(room.bounds, solids, keep)) ? pair : [];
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
  const spans = [...solids, ...keep]
    .filter((s) => s.min[1] < strip.y1 && s.max[1] > strip.y0 && s.min[2] < strip.z1 && s.max[2] > strip.z0)
    .map((s) => [s.min[0], s.max[0]]);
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
 * The whole lab's trim as one instanced mesh per part, so it costs three draw calls: without the studs (Low) the studs'
 * mesh holds the clamps alone, which are big enough to read across a room. Null when the kit has none of the parts.
 */
export function buildTrim(kit, material, rooms, { studs = true, corridors = [] } = {}) {
  const items = [...rooms.flatMap(roomTrim), ...corridors.flatMap((c) => corridorTrim(c, rooms))].filter(
    (i) => studs || i.name !== 'trim_stud' || i.clamp,
  );
  const group = new THREE.Group();
  group.name = 'lab-trim';
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const at = new THREE.Vector3();
  const size = new THREE.Vector3();
  for (const name of Object.keys(TRIM_PARTS)) {
    const list = items.filter((i) => i.name === name);
    if (!list.length || !kit.has(name)) continue;
    const mesh = new THREE.InstancedMesh(kit.geometry(name), material, list.length);
    mesh.name = name;
    list.forEach((item, i) => {
      const k = item.scale ?? 1;
      mesh.setMatrixAt(i, m.compose(at.set(item.x, item.y, item.z), q.setFromAxisAngle(up, item.rotY), size.set(k, k, 1)));
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.receiveShadow = true;
    // Too small to shade anything around it: left out of the ambient occlusion pre-pass.
    mesh.userData.noAO = true;
    group.add(mesh);
  }
  return group.children.length ? group : null;
}
