import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ceilingPanels } from './CeilingPanels.js';
import { skylightFootprint } from './Skylight.js';
import { createPropKit, createKitMaterial } from './PropKit.js';
import { planFittings, smallRng, themeOf } from './RoomFittings.js';
import { buildRunGeometry } from './FittingRuns.js';
import { COLORS, DOOR_WIDTH } from '../core/config.js';
import { downloadProgress } from '../core/LoadProgress.js';

/**
 * Placement data for the decoration kit. Geometry lives in lab_kit.glb; planning never loads it. `bottom` and `top`
 * are how far above a wall prop's own height its mesh begins and ends.
 */
export const KIT_CATALOG = {
  decor_pipe: { slot: 'wall', depth: 0.16, width: 1.4, bottom: 0.37, top: 0.66, role: 'root' },
  decor_elbow: { slot: 'wall', depth: 0.28, width: 0.7, bottom: 0.31, top: 0.5, role: 'root' },
  decor_cable: { slot: 'wall', depth: 0.1, width: 1.0, bottom: 0.31, top: 0.64, role: 'root' },
  decor_rack: { slot: 'wall', depth: 0.24, width: 0.7, bottom: 0, top: 1.88, role: 'root' },
  decor_console: { slot: 'wall', depth: 0.16, width: 1.1, bottom: 0.35, top: 1.13, role: 'root' },
  decor_vent: { slot: 'wall', depth: 0.08, width: 0.85, bottom: 0.165, top: 0.94, role: 'root' },
  decor_conduit: { slot: 'wall', depth: 0.12, width: 1.2, bottom: 0.34, top: 0.63, role: 'root' },
  decor_placard: { slot: 'wall', depth: 0.03, width: 0.45, bottom: 0.55, top: 0.83, role: 'root' },
  decor_bank: { slot: 'wall', depth: 0.28, width: 2.2, bottom: 0, top: 2.1, role: 'root' },
  decor_tanks: { slot: 'wall', depth: 0.3, width: 1.3, bottom: 0, top: 2.16, role: 'root' },
  decor_display: { slot: 'wall', depth: 0.08, width: 1.9, bottom: 0, top: 1.0, role: 'root' },
  decor_cabinet: { slot: 'wall', depth: 0.26, width: 0.9, bottom: 0, top: 1.9, role: 'root' },
  decor_bench_unit: { slot: 'wall', depth: 0.3, width: 1.8, bottom: 0, top: 1.28, role: 'root' },
  decor_crate: { slot: 'floor', depth: 0.55, width: 0.7, top: 0.46, role: 'root' },
  decor_canister: { slot: 'floor', depth: 0.36, width: 0.36, top: 0.9, role: 'root' },
  decor_pillar: { slot: 'floor', depth: 0.24, width: 0.28, top: 2.07, role: 'root' },
  decor_duct: { slot: 'ceiling', depth: 0.45, width: 1.6, top: 0, hang: 0.21, role: 'root' },
  decor_truss: { slot: 'ceiling', depth: 0.12, width: 1.4, top: 0, hang: 0.06, role: 'root' },
  decor_ceiling_vent: { slot: 'ceiling', depth: 0.9, width: 0.9, top: 0, hang: 0.04, role: 'root' },
};

const OBJECT_PAD = 1.8;
const DOOR_PAD = 1.2;
const PIT_PAD = 0;
const WALL_PAD = 0.25;
/** At most one ceiling piece per this many square metres, and no more than this many in the biggest room. */
const CEILING_AREA = 40;
const CEILING_MOST = 12;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function aabb(x0, z0, x1, z1) {
  return {
    minX: Math.min(x0, x1),
    maxX: Math.max(x0, x1),
    minZ: Math.min(z0, z1),
    maxZ: Math.max(z0, z1),
  };
}

function overlaps(a, b, pad) {
  return a.minX < b.maxX + pad && a.maxX > b.minX - pad && a.minZ < b.maxZ + pad && a.maxZ > b.minZ - pad;
}

/** Horizontal footprint of a placed prop. Local +Z points into the room after rotY. */
export function decorFootprint(p, spec) {
  const tx = Math.cos(p.rotY);
  const tz = -Math.sin(p.rotY);
  const ix = Math.sin(p.rotY);
  const iz = Math.cos(p.rotY);
  const hw = spec.width / 2;
  const d = spec.depth;
  const xs = [0, tx * hw, -tx * hw, ix * d, ix * d + tx * hw, ix * d - tx * hw].map((v) => p.x + v);
  const zs = [0, tz * hw, -tz * hw, iz * d, iz * d + tz * hw, iz * d - tz * hw].map((v) => p.z + v);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minZ: Math.min(...zs),
    maxZ: Math.max(...zs),
  };
}

/** Puzzle-object boxes in room-local metres, from config only. */
export function puzzleAabbs(cfg) {
  const out = [];
  for (const o of cfg.objects ?? []) {
    if (o.min && o.max) {
      out.push(aabb(o.min[0], o.min[2], o.max[0], o.max[2]));
      continue;
    }
    if (!o.pos) continue;
    const x = o.pos[0];
    const z = o.pos[2];
    let hx = 0.5;
    let hz = 0.5;
    if (o.type === 'plate') {
      hx = hz = (o.size ?? 1.6) / 2;
    } else if (o.type === 'door') {
      const hw = (o.width ?? DOOR_WIDTH) / 2;
      const ht = (o.thickness ?? 0.35) / 2;
      if ((o.axis ?? 'x') === 'z') {
        hx = ht;
        hz = hw;
      } else {
        hx = hw;
        hz = ht;
      }
    } else if (o.type === 'platform') {
      hx = (o.size?.[0] ?? 3) / 2;
      hz = (o.size?.[1] ?? 3) / 2;
      if (o.to) {
        out.push(aabb(Math.min(x, o.to[0]) - hx, Math.min(z, o.to[2]) - hz, Math.max(x, o.to[0]) + hx, Math.max(z, o.to[2]) + hz));
        continue;
      }
    } else if (o.type === 'furnace') {
      hx = (o.size?.[0] ?? 2) / 2;
      hz = (o.size?.[1] ?? 2) / 2;
    } else if (o.type === 'node') {
      hx = hz = 0.45;
    } else if (o.type === 'switch' || o.type === 'button') {
      hx = hz = 0.3;
    }
    out.push(aabb(x - hx, z - hz, x + hx, z + hz));
  }
  return out;
}

function doorAabbs(cfg) {
  const hd = cfg.d / 2;
  const half = DOOR_WIDTH / 2;
  const doors = [aabb((cfg.entranceX ?? 0) - half, hd - 0.4, (cfg.entranceX ?? 0) + half, hd + 0.4)];
  if ((cfg.kind ?? 'puzzle') !== 'escape') {
    doors.push(aabb((cfg.exitX ?? 0) - half, -hd - 0.4, (cfg.exitX ?? 0) + half, -hd + 0.4));
  }
  return doors;
}

/**
 * The grilles, ducts and trusses on the ceiling: a sparse grid clear of the lamps, the trays and everything below that
 * they may not hang over.
 */
function planCeiling(room, catalog, rng, trays) {
  const { cfg } = room;
  const names = themeOf(cfg).ceiling.filter((n) => catalog[n]);
  const hw = cfg.w / 2;
  const hd = cfg.d / 2;
  const h = room.h;
  const objects = puzzleAabbs(cfg);
  const doors = doorAabbs(cfg);
  const pits = (cfg.pits ?? []).map((p) => aabb(p[0], p[1], p[2], p[3]));
  const solids = [...(cfg.blocks ?? []), ...(cfg.glass ?? []), ...(cfg.walls ?? [])].map((b) => aabb(b[0], b[2], b[3], b[5]));
  const lamps = ceilingPanels({ minX: -hw, maxX: hw, minZ: -hd, maxZ: hd }).map((l) => aabb(l.x - l.w / 2, l.z - l.d / 2, l.x + l.w / 2, l.z + l.d / 2));
  const cables = trays.map((t) => (t.axis === 'x' ? aabb(t.a, t.c - 0.22, t.b, t.c + 0.22) : aabb(t.c - 0.22, t.a, t.c + 0.22, t.b)));
  const skylight = skylightFootprint(cfg);

  function blocked(p, spec) {
    const box = decorFootprint(p, spec);
    if (box.minX < -hw - 0.02 || box.maxX > hw + 0.02 || box.minZ < -hd - 0.02 || box.maxZ > hd + 0.02) return true;
    if (skylight && overlaps(box, skylight, 0.1)) return true;
    for (const lamp of lamps) if (overlaps(box, lamp, 0.15)) return true;
    for (const cable of cables) if (overlaps(box, cable, 0.1)) return true;
    for (const pit of pits) if (overlaps(box, pit, PIT_PAD)) return true;
    for (const door of doors) if (overlaps(box, door, DOOR_PAD)) return true;
    for (const o of objects) if (overlaps(box, o, OBJECT_PAD)) return true;
    for (const s of solids) if (overlaps(box, s, WALL_PAD)) return true;
    return false;
  }

  const fitted = [];
  let row = 0;
  for (let z = -hd + 1.3; names.length && z <= hd - 1.3; z += 2.6) {
    let col = 0;
    for (let x = -hw + 1.3; x <= hw - 1.3; x += 2.8) {
      const name = names[(row + col) % names.length];
      const rotY = col % 2 === 0 ? 0 : Math.PI / 2;
      // The grille is small: where a lamp or a keep-out takes its spot, it can slip half a step along.
      const slips = name === 'decor_ceiling_vent' && blocked({ x, y: h, z, rotY }, catalog[name]);
      const p = { name, slot: 'ceiling', x, y: h, z: slips ? z + 1.3 : z, rotY, big: false };
      if (!blocked(p, catalog[name])) fitted.push(p);
      col += 1;
    }
    row += 1;
  }
  // Keep the ceiling sparse, dropping pieces evenly so the rest still spread over the whole room.
  const keep = Math.min(fitted.length, CEILING_MOST, Math.floor((cfg.w * cfg.d) / CEILING_AREA));
  return Array.from({ length: keep }, (_, i) => fitted[Math.floor(((i + 0.5) * fitted.length) / keep)]);
}

/**
 * Seeded, render-only dressing of a room: the equipment, its pipe runs and cable trays (see planFittings) and the
 * ceiling pieces. Positions are room-local. The same room and rng sequence always give the same plan. density below 1
 * keeps the big equipment and its runs and leaves the small things out.
 */
export function planRoom(room, catalog, rng, { density = 1 } = {}) {
  const plan = planFittings(room, catalog, rng, { density });
  if (density >= 1) plan.pieces.push(...planCeiling(room, catalog, smallRng(room.cfg.id + 100), plan.trays));
  return plan;
}

const plans = new WeakMap();

/** The pieces of a room's full plan, worked out once: the wall steel, the trim and the floor's shade all ask for it. */
export function piecesOf(room) {
  if (!plans.has(room)) plans.set(room, planDecor(room, KIT_CATALOG, mulberry32(room.cfg.id)));
  return plans.get(room);
}

/** The placed pieces of a room's plan. */
export function planDecor(room, catalog, rng, options) {
  return planRoom(room, catalog, rng, options).pieces;
}

/** World boxes of the pieces that stand on the floor, for the lab map to shade the floor around (see bakeLabMap). */
export function contactBoxes(rooms) {
  return rooms.flatMap((room) =>
    piecesOf(room)
      // The big ones only: they are there on every tier.
      .filter((p) => p.big && p.y < 0.01)
      .map((p) => {
        const spec = KIT_CATALOG[p.name];
        const f = decorFootprint(p, spec);
        return {
          min: [f.minX + room.origin.x, 0, f.minZ + room.origin.z],
          max: [f.maxX + room.origin.x, spec.top, f.maxZ + room.origin.z],
        };
      }),
  );
}

let kitPromise = null;
let kitGltf = null;

/** Loads the decoration kit. Resolves to null when the file is missing. `onProgress(fraction)` follows the download. */
export function loadLabKit(onProgress) {
  if (kitGltf) return Promise.resolve(kitGltf);
  if (kitPromise) return kitPromise;
  kitPromise = new Promise((resolve) => {
    const loader = new GLTFLoader();
    loader.load(
      import.meta.env.BASE_URL + 'models/lab_kit.glb',
      (gltf) => {
        kitGltf = gltf;
        resolve(gltf);
      },
      downloadProgress(onProgress),
      () => resolve(null),
    );
  });
  return kitPromise;
}

/** Flat or small things, whose shadows would not be seen: the rest cast them. */
const NO_SHADOW = new Set([
  'decor_display', 'decor_placard', 'decor_console', 'decor_vent', 'decor_conduit', 'decor_truss', 'decor_ceiling_vent',
]);

/**
 * One instanced mesh per prop and room, one mesh of runs and trays per room, plus a spinning fan mesh. Missing kit
 * meshes are skipped. Returns null when nothing could be built.
 */
export function buildDecor(gltf, rooms, quality = 'high') {
  const kit = createPropKit(gltf);
  if (!kit) return null;
  const density = quality === 'low' ? 0.6 : 1;
  const material = createKitMaterial({ instancedAccent: true });
  const group = new THREE.Group();
  group.name = 'lab-decor';
  const up = new THREE.Vector3(0, 1, 0);
  const one = new THREE.Vector3(1, 1, 1);
  const q = new THREE.Quaternion();
  const m = new THREE.Matrix4();
  const pos = new THREE.Vector3();

  const buckets = new Map();
  const vents = [];
  const runs = [];
  for (const room of rooms) {
    const plan = planRoom(room, KIT_CATALOG, mulberry32(room.cfg.id), { density });
    const accent = new THREE.Color(COLORS[room.cfg.accent] ?? COLORS.blue);
    const geometry = buildRunGeometry(kit, plan.elements);
    if (geometry) runs.push({ geometry, room: room.index, origin: room.origin, color: accent });
    for (const p of plan.pieces) {
      if (!kit.has(p.name)) continue;
      const world = {
        name: p.name,
        x: room.origin.x + p.x,
        y: p.y,
        z: room.origin.z + p.z,
        rotY: p.rotY,
        color: accent,
      };
      const key = `${room.index}:${p.name}`;
      if (!buckets.has(key)) buckets.set(key, { name: p.name, room: room.index, items: [] });
      buckets.get(key).items.push(world);
      if (p.name === 'decor_vent') vents.push(world);
    }
  }

  // Split by room so the rooms out of sight (and out of the frustum) cost nothing.
  for (const { name, room, items } of buckets.values()) {
    const geo = kit.geometry(name);
    const mesh = new THREE.InstancedMesh(geo, material, items.length);
    mesh.name = name;
    mesh.userData.room = room;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      q.setFromAxisAngle(up, it.rotY);
      pos.set(it.x, it.y, it.z);
      m.compose(pos, q, one);
      mesh.setMatrixAt(i, m);
      mesh.setColorAt(i, it.color);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.castShadow = !NO_SHADOW.has(name);
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // A single instance, so the runs take the room's accent and the same program as the other kit parts.
  for (const { geometry, room, origin, color } of runs) {
    const mesh = new THREE.InstancedMesh(geometry, material, 1);
    mesh.name = 'decor_runs';
    mesh.userData.room = room;
    mesh.setMatrixAt(0, m.makeTranslation(origin.x, 0, origin.z));
    mesh.setColorAt(0, color);
    mesh.computeBoundingSphere();
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  let fans = null;
  if (vents.length && kit.has('decor_vent_fan')) {
    const geo = kit.geometry('decor_vent_fan');
    const offset = kit.anchor('decor_vent_fan').position;
    fans = new THREE.InstancedMesh(geo, material, vents.length);
    fans.name = 'decor_vent_fan';
    const bases = [];
    const qYaw = new THREE.Quaternion();
    const shifted = new THREE.Vector3();
    for (let i = 0; i < vents.length; i++) {
      const it = vents[i];
      qYaw.setFromAxisAngle(up, it.rotY);
      shifted.copy(offset).applyQuaternion(qYaw);
      const p = new THREE.Vector3(it.x + shifted.x, it.y + shifted.y, it.z + shifted.z);
      const yaw = qYaw.clone();
      bases.push({ pos: p, yaw });
      m.compose(p, yaw, one);
      fans.setMatrixAt(i, m);
      fans.setColorAt(i, it.color);
    }
    fans.userData.bases = bases;
    fans.instanceMatrix.needsUpdate = true;
    if (fans.instanceColor) fans.instanceColor.needsUpdate = true;
    fans.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    fans.computeBoundingSphere();
    fans.receiveShadow = true;
    group.add(fans);
  }

  if (!group.children.length) return null;
  return new DecorView(group, fans, material);
}

class DecorView {
  constructor(group, fans, material) {
    this.group = group;
    this.fans = fans;
    this.material = material;
    this.qSpin = new THREE.Quaternion();
    this.q = new THREE.Quaternion();
    this.m = new THREE.Matrix4();
    this.axis = new THREE.Vector3(0, 0, 1);
    this.scale = new THREE.Vector3(1, 1, 1);
  }

  /** Only the current room and its neighbours are drawn, like the puzzle objects. */
  showRooms(current) {
    for (const mesh of this.group.children) {
      if (mesh.userData.room !== undefined) mesh.visible = Math.abs(mesh.userData.room - current) <= 1;
    }
  }

  update(time) {
    const fans = this.fans;
    if (!fans) return;
    const bases = fans.userData.bases;
    for (let i = 0; i < bases.length; i++) {
      this.qSpin.setFromAxisAngle(this.axis, time * 2.2 + i * 0.65);
      this.q.multiplyQuaternions(bases[i].yaw, this.qSpin);
      this.m.compose(bases[i].pos, this.q, this.scale);
      fans.setMatrixAt(i, this.m);
    }
    fans.instanceMatrix.needsUpdate = true;
  }
}
