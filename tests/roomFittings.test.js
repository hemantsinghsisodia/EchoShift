import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit } from '../src/render/PropKit.js';
import { KIT_CATALOG, planRoom, buildDecor, mulberry32, decorFootprint, contactBoxes } from '../src/render/LabDecor.js';
import { RUN_PARTS, BIG_GROUPS, themeOf } from '../src/render/RoomFittings.js';
import { buildRunGeometry } from '../src/render/FittingRuns.js';
import { fixedKeepOuts } from '../src/render/RoomKeepOuts.js';
import { roomArea, roomTrim } from '../src/render/RoomTrim.js';
import { wallSteel } from '../src/render/WallSteel.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { bakeLabMap } from '../src/render/LabMap.js';
import { Simulation } from '../src/core/Simulation.js';
import { PLAYER, DOOR_WIDTH } from '../src/core/config.js';

/** Highest a jump takes the top of a standing player (m). */
const HEAD_REACH = PLAYER.height + PLAYER.jumpVelocity ** 2 / (2 * PLAYER.gravity);
/** Nothing a body or camera can reach may stand further off its wall (m). */
const REACHABLE_DEPTH = 0.3;
/** Floor props that keep their own, older rules. */
const FLOOR_PROPS = ['decor_crate', 'decor_canister', 'decor_pillar'];

let gltf;
let kit;
let sim;
let plans;

beforeAll(async () => {
  const data = fs.readFileSync('public/models/lab_kit.glb');
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  gltf = await new Promise((ok, no) => new GLTFLoader().parse(buffer, '', ok, no));
  kit = createPropKit(gltf);
  sim = new Simulation();
  plans = sim.rooms.map((room) => planRoom(room, KIT_CATALOG, mulberry32(room.cfg.id)));
});

const box = (x0, y0, z0, x1, y1, z1) => ({ min: [x0, y0, z0], max: [x1, y1, z1] });
const meets = (a, b, slack = 1e-3) => [0, 1, 2].every((i) => a.min[i] < b.max[i] - slack && a.max[i] > b.min[i] + slack);

/** A room-local box of the world box `b`. */
const local = (room, b) => box(b.min[0] - room.origin.x, b.min[1], b.min[2] - room.origin.z, b.max[0] - room.origin.x, b.max[1], b.max[2] - room.origin.z);

/** The space a placed piece takes, room-local. */
function pieceBox(room, p) {
  const spec = KIT_CATALOG[p.name];
  const f = decorFootprint(p, spec);
  const [y0, y1] = spec.slot === 'ceiling' ? [room.h - spec.hang, room.h] : [p.y + (spec.bottom ?? 0), p.y + spec.top];
  return box(f.minX, y0, f.minZ, f.maxX, y1, f.maxZ);
}

/** The space one element of the runs takes, from the geometry it is really drawn with. */
function elementBox(element) {
  const geometry = buildRunGeometry(kit, [element]);
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox;
  return box(min.x, min.y, min.z, max.x, max.y, max.z);
}

const elementBoxes = (plan) => plan.elements.map((e) => ({ e, box: elementBox(e) }));

/** The inner faces of a room's walls that stand at height `y`, room-local: `{ axis, at, sign, from, to }`. */
function wallFaces(room, y) {
  const out = [];
  for (const w of room.geometry.walls) {
    const b = local(room, w);
    if (b.min[1] > y || b.max[1] < y) continue;
    out.push({ axis: 0, at: b.max[0], sign: 1, from: b.min[2], to: b.max[2] });
    out.push({ axis: 0, at: b.min[0], sign: -1, from: b.min[2], to: b.max[2] });
    out.push({ axis: 2, at: b.max[2], sign: 1, from: b.min[0], to: b.max[0] });
    out.push({ axis: 2, at: b.min[2], sign: -1, from: b.min[0], to: b.max[0] });
  }
  return out;
}

/** How far a point stands off the nearest wall face that looks at it. */
function offWall(faces, x, z) {
  let best = Infinity;
  for (const f of faces) {
    const [across, along] = f.axis === 0 ? [x, z] : [z, x];
    if (along < f.from - 0.1 || along > f.to + 0.1) continue;
    const off = (across - f.at) * f.sign;
    if (off >= -0.45) best = Math.min(best, Math.max(0, off));
  }
  return best;
}

/** The height of the highest thing a player can stand on within a body's radius of (x, z). */
function standingAt(room, x, z) {
  let top = 0;
  const r = PLAYER.radius + 0.05;
  for (const b of room.geometry.blocks.map((b) => local(room, b))) {
    if (x > b.min[0] - r && x < b.max[0] + r && z > b.min[2] - r && z < b.max[2] + r) top = Math.max(top, b.max[1]);
  }
  for (const o of room.cfg.objects ?? []) {
    if (o.type !== 'platform') continue;
    const [hx, hz] = [(o.size?.[0] ?? 3) / 2 + r, (o.size?.[1] ?? 3) / 2 + r];
    const to = o.to ?? o.pos;
    if (x > Math.min(o.pos[0], to[0]) - hx && x < Math.max(o.pos[0], to[0]) + hx && z > Math.min(o.pos[2], to[2]) - hz && z < Math.max(o.pos[2], to[2]) + hz) {
      top = Math.max(top, o.pos[1], to[1]);
    }
  }
  return top;
}

/** Room-local boxes of doorways: each door and each gap under a lintel, `side` wider along its wall. */
function doorways(room, side) {
  const out = [];
  const ways = [[room.cfg.entranceX ?? 0, room.d / 2]];
  if (room.kind !== 'escape') ways.push([room.cfg.exitX ?? 0, -room.d / 2]);
  for (const [x, z] of ways) out.push(box(x - DOOR_WIDTH / 2 - side, 0, z - 0.5, x + DOOR_WIDTH / 2 + side, 3.5, z + 0.5));
  for (const door of room.doors) {
    const x = door.pos.x - room.origin.x;
    const z = door.pos.z - room.origin.z;
    const half = (door.cfg.width ?? DOOR_WIDTH) / 2 + side;
    if (door.cfg.axis === 'z') out.push(box(x - 0.5, door.pos.y, z - half, x + 0.5, door.pos.y + 3.5, z + half));
    else out.push(box(x - half, door.pos.y, z - 0.5, x + half, door.pos.y + 3.5, z + 0.5));
  }
  for (const w of room.geometry.walls.filter((w) => w.lintel)) {
    const b = local(room, w);
    const alongX = b.max[0] - b.min[0] > b.max[2] - b.min[2];
    out.push(
      alongX
        ? box(b.min[0] - side, 0, b.min[2] - 0.3, b.max[0] + side, b.min[1], b.max[2] + 0.3)
        : box(b.min[0] - 0.3, 0, b.min[2] - side, b.max[0] + 0.3, b.min[1], b.max[2] + side),
    );
  }
  return out;
}

/** Where the room's name board (or the exit sign) hangs, room-local. */
function signBox(room) {
  const hd = room.d / 2;
  const x = room.kind === 'escape' ? 0 : room.cfg.exitX ?? 0;
  const y = room.kind === 'escape' ? 4.2 : Math.min(room.h - 0.5, 4);
  return box(x - 1.2, y - 0.3, -hd + 0.2, x + 1.2, y + 0.3, -hd + 0.25);
}

/** The inner faces of a room's outer walls, room-local. */
const outerAt = (room, face) =>
  face.n[0] !== 0 ? Math.abs(Math.abs(face.at) - (room.w / 2 - 0.2)) < 1e-6 : Math.abs(Math.abs(face.at) - (room.d / 2 - 0.2)) < 1e-6;

describe('room fittings', () => {
  it('fills the rooms with big equipment, more where the room is bigger', () => {
    for (const room of sim.rooms) {
      const plan = plans[room.index];
      const big = plan.pieces.filter((p) => p.big);
      expect(big.length, room.cfg.name).toBeGreaterThanOrEqual(room.kind === 'escape' ? 1 : 4);
      for (const p of big) expect(KIT_CATALOG[p.name], p.name).toBeDefined();
    }
    const names = new Set(plans.flatMap((plan) => plan.pieces.map((p) => p.name)));
    for (const name of ['decor_bank', 'decor_tanks', 'decor_display', 'decor_cabinet', 'decor_bench_unit', 'decor_rack']) {
      expect(names.has(name), name).toBe(true);
    }
    // The stubs that joined nothing are gone.
    for (const name of ['decor_pipe', 'decor_elbow', 'decor_cable']) expect(names.has(name), name).toBe(false);
  });

  it('keeps everything inside the room and under the ceiling', () => {
    for (const room of sim.rooms) {
      const plan = plans[room.index];
      const boxes = [...plan.pieces.map((p) => pieceBox(room, p)), ...elementBoxes(plan).map((e) => e.box)];
      for (const b of boxes) {
        expect(b.min[0], room.cfg.name).toBeGreaterThanOrEqual(-room.w / 2);
        expect(b.max[0], room.cfg.name).toBeLessThanOrEqual(room.w / 2);
        expect(b.min[2], room.cfg.name).toBeGreaterThanOrEqual(-room.d / 2);
        expect(b.max[2], room.cfg.name).toBeLessThanOrEqual(room.d / 2);
        expect(b.min[1], room.cfg.name).toBeGreaterThanOrEqual(-0.001);
        expect(b.max[1], room.cfg.name).toBeLessThanOrEqual(room.h + 0.001);
      }
    }
  });

  it('keeps clear of doorways below their headers', () => {
    for (const room of sim.rooms) {
      const doors = doorways(room, 1.2);
      const plan = plans[room.index];
      for (const p of plan.pieces) {
        if (KIT_CATALOG[p.name].slot === 'ceiling') continue;
        for (const door of doors) expect(meets(pieceBox(room, p), door), `${room.cfg.name} ${p.name} at ${p.x},${p.z}`).toBe(false);
      }
      for (const { e, box: b } of elementBoxes(plan)) {
        // Runs pass above a door's header; nothing comes down beside it.
        for (const door of doorways(room, 0.3)) expect(meets(b, door), `${room.cfg.name} ${e.of}`).toBe(false);
      }
    }
  });

  it('keeps clear of plates, switches, nodes, furnaces, platforms and lasers', () => {
    for (const room of sim.rooms) {
      const keep = [];
      for (const o of room.cfg.objects ?? []) {
        if (o.type === 'door') continue;
        if (o.type === 'laser') {
          keep.push({ what: o.id, ...box(o.min[0] - 0.6, 0, o.min[2] - 0.6, o.max[0] + 0.6, o.max[1], o.max[2] + 0.6) });
          continue;
        }
        const [x, y, z] = o.pos;
        const half = (size, k) => (Array.isArray(size) ? size[k] : size ?? (o.type === 'plate' ? 1.6 : 0.6)) / 2;
        const [hx, hz] = [half(o.size, 0), half(o.size, 1)];
        const to = o.to ?? o.pos;
        keep.push({ what: o.id, ...box(Math.min(x, to[0]) - hx - 1, y, Math.min(z, to[2]) - hz - 1, Math.max(x, to[0]) + hx + 1, Math.max(y, to[1]) + 2.4, Math.max(z, to[2]) + hz + 1) });
      }
      const plan = plans[room.index];
      const all = [...plan.pieces.map((p) => ({ what: p.name, box: pieceBox(room, p) })), ...elementBoxes(plan).map(({ e, box: b }) => ({ what: e.of, box: b }))];
      for (const { what, box: b } of all) {
        for (const k of keep) expect(meets(b, k), `${room.cfg.name}: ${what} by ${k.what}`).toBe(false);
      }
    }
  });

  it('keeps off the pits, the ledges, the glass, the name boards and the roundels', () => {
    for (const room of sim.rooms) {
      const plan = plans[room.index];
      const pits = (room.cfg.pits ?? []).map((p) => box(p[0], -20, p[1], p[2], 3, p[3]));
      const ledges = room.geometry.blocks.map((b) => local(room, b));
      const glass = room.geometry.glass.map((b) => local(room, b));
      const roundels = roomTrim(room)
        .filter((t) => t.name === 'trim_roundel')
        .map((t) => box(t.x - room.origin.x - 0.3, t.y - 0.3, t.z - room.origin.z - 0.1, t.x - room.origin.x + 0.3, t.y + 0.3, t.z - room.origin.z + 0.35));
      const solid = [...ledges, ...glass, signBox(room), ...roundels];
      for (const p of plan.pieces) {
        const b = pieceBox(room, p);
        for (const k of [...pits, ...solid]) expect(meets(b, k), `${room.cfg.name} ${p.name} at ${p.x},${p.y},${p.z}`).toBe(false);
      }
      for (const { e, box: b } of elementBoxes(plan)) {
        for (const k of solid) expect(meets(b, k), `${room.cfg.name} ${e.of} ${e.name ?? ''}`).toBe(false);
      }
    }
  });

  it('leaves the exit door its pair of roundels', () => {
    for (const room of sim.rooms) {
      const roundels = roomTrim(room).filter((t) => t.name === 'trim_roundel');
      expect(roundels.length, room.cfg.name).toBe(room.kind === 'escape' ? 0 : 2);
      const exit = room.origin.x + (room.cfg.exitX ?? 0);
      if (roundels.length) expect(roundels[0].x + roundels[1].x, room.cfg.name).toBeCloseTo(2 * exit);
    }
  });

  it('stands no more than 0.3 m off the wall wherever a body or camera can reach', () => {
    for (const room of sim.rooms) {
      const plan = plans[room.index];
      for (const p of plan.pieces) {
        const spec = KIT_CATALOG[p.name];
        if (spec.slot === 'ceiling' || FLOOR_PROPS.includes(p.name)) continue;
        expect(spec.depth, p.name).toBeLessThanOrEqual(REACHABLE_DEPTH);
        // The piece's back is on a wall face.
        const faces = wallFaces(room, p.y + spec.bottom + 0.05);
        expect(offWall(faces, p.x, p.z), `${room.cfg.name} ${p.name}`).toBeLessThan(0.01);
      }
      const geometry = buildRunGeometry(kit, plan.elements);
      if (!geometry) continue;
      const at = geometry.getAttribute('position');
      const faces = [wallFaces(room, 3.3), wallFaces(room, room.h - 0.6)];
      for (let i = 0; i < at.count; i++) {
        const [x, y, z] = [at.getX(i), at.getY(i), at.getZ(i)];
        if (y >= standingAt(room, x, z) + HEAD_REACH) continue;
        const off = Math.min(offWall(faces[0], x, z), offWall(faces[1], x, z));
        expect(off, `${room.cfg.name} run at ${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(2)}`).toBeLessThanOrEqual(REACHABLE_DEPTH + 0.002);
      }
    }
  });

  it('lets no two pieces, runs or lamps overlap', () => {
    for (const room of sim.rooms) {
      const plan = plans[room.index];
      const pieces = plan.pieces.map((p) => ({ what: p.name, box: pieceBox(room, p) }));
      for (let i = 0; i < pieces.length; i++) {
        for (let j = i + 1; j < pieces.length; j++) {
          expect(meets(pieces[i].box, pieces[j].box), `${room.cfg.name}: ${pieces[i].what} and ${pieces[j].what}`).toBe(false);
        }
      }
      const elements = elementBoxes(plan);
      for (const { e, box: b } of elements) {
        for (const piece of pieces) expect(meets(b, piece.box, 0.005), `${room.cfg.name}: ${e.of} ${e.name ?? ''} and ${piece.what}`).toBe(false);
      }
      // Runs and trays are drawn joined end to end, but a run never cuts through a tray, nor a tray through another.
      const groups = new Map();
      for (const { e, box: b } of elements) {
        const key = e.group;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(b);
      }
      const keys = [...groups.keys()];
      for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) {
          // A dropper leaves its own run.
          if (keys[i].split('/')[0] === keys[j].split('/')[0]) continue;
          const clash = groups.get(keys[i]).some((a) => groups.get(keys[j]).some((b) => meets(a, b, 0.005)));
          expect(clash, `${room.cfg.name}: ${keys[i]} through ${keys[j]}`).toBe(false);
        }
      }
      const lamps = ceilingPanels({ minX: -room.w / 2, maxX: room.w / 2, minZ: -room.d / 2, maxZ: room.d / 2 }).map((l) =>
        box(l.x - l.w / 2 - 0.04, room.h - 3, l.z - l.d / 2 - 0.04, l.x + l.w / 2 + 0.04, room.h, l.z + l.d / 2 + 0.04),
      );
      for (const lamp of lamps) {
        // Never under a lamp or touching it: the lamp's box reaches down past the trays.
        for (const { e, box: b } of elements.filter((x) => x.e.of === 'tray')) expect(meets(b, lamp), `${room.cfg.name} ${e.group} at a lamp`).toBe(false);
        for (const p of plan.pieces.filter((p) => KIT_CATALOG[p.name].slot === 'ceiling')) {
          expect(meets(pieceBox(room, p), lamp), `${room.cfg.name} ${p.name} at a lamp`).toBe(false);
        }
      }
    }
  });

  it('drops pipes and cables onto real equipment, and runs them from wall to wall without a break', () => {
    let droppers = 0;
    let drops = 0;
    let trays = 0;
    for (const room of sim.rooms) {
      const plan = plans[room.index];
      const lands = (x, z, top) =>
        plan.pieces.some((p) => {
          const b = pieceBox(room, p);
          return ['decor_bank', 'decor_tanks'].includes(p.name) && Math.abs(b.max[1] - top) < 1e-6 && x > b.min[0] && x < b.max[0] && z > b.min[2] && z < b.max[2];
        });
      for (const d of plan.droppers) {
        droppers++;
        expect(lands(d.x, d.z, d.y0), `${room.cfg.name} dropper at ${d.x},${d.z}`).toBe(true);
        expect(d.y1).toBeGreaterThan(d.y0 + 1);
        const on = plan.chains[d.chain].legs.find((l) => l.n[0] === d.n[0] && l.n[1] === d.n[1] && Math.abs(l.at - d.at) < 1e-6);
        expect(on, room.cfg.name).toBeDefined();
        const along = d.n[0] ? d.z : d.x;
        expect(along).toBeGreaterThan(Math.min(on.a, on.b));
        expect(along).toBeLessThan(Math.max(on.a, on.b));
      }
      for (const chain of plan.chains) {
        for (let i = 1; i < chain.legs.length; i++) {
          const [was, leg] = [chain.legs[i - 1], chain.legs[i]];
          // Each leg starts in the corner the one before it ends in.
          expect(was.b).toBeCloseTo(leg.at, 5);
          expect(leg.a).toBeCloseTo(was.at, 5);
        }
        expect(chain.wallEnds, room.cfg.name).toHaveLength(2);
      }
      for (const tray of plan.trays) {
        trays++;
        expect(Math.abs(tray.b - tray.a), room.cfg.name).toBeGreaterThanOrEqual(6);
        for (const drop of tray.drops) {
          drops++;
          expect(lands(drop.x, drop.z, drop.y0), `${room.cfg.name} cable drop`).toBe(true);
        }
      }
      expect(plan.trays.length).toBeLessThanOrEqual(2);
      if (room.kind === 'escape') expect(plan.chains.length + plan.trays.length).toBe(0);
      else expect(plan.chains.length, room.cfg.name).toBeGreaterThan(0);
    }
    expect(droppers).toBeGreaterThan(8);
    expect(trays).toBeGreaterThan(5);
    expect(drops).toBeGreaterThan(0);
  });

  it('cuts no post or rail', () => {
    for (const room of sim.rooms) {
      const steel = (area) =>
        wallSteel(area)
          .filter((r) => r.kind === 'post' || r.kind === 'rail')
          .map((r) => [r.kind, ...r.n, r.at, r.from, r.to].map((v) => (typeof v === 'number' ? v.toFixed(3) : v)).join(' '))
          .sort();
      const bare = { ...roomArea(room), keep: fixedKeepOuts(room) };
      const fitted = roomArea(room);
      // The roundels' own cuts are the trim's doing, with or without fittings.
      bare.keep.push(...fitted.keep.filter((k) => k.snug && k.roundel));
      expect(steel(fitted), room.cfg.name).toEqual(steel(bare));
    }
  });

  it('puts one of its best groups on the wall seen on entering', () => {
    for (const room of sim.rooms) {
      if (room.kind === 'escape') continue;
      const main = plans[room.index].bays.filter((b) => b.main);
      expect(main.length, room.cfg.name).toBeGreaterThan(0);
      // It faces back toward the way in.
      for (const b of main) expect(b.face.n, room.cfg.name).toEqual([0, 1]);
      expect(main.some((b) => themeOf(room.cfg).main.includes(b.group)), room.cfg.name).toBe(true);
    }
  });

  it('dresses the inner walls of the rooms that have them', () => {
    for (const id of [6, 7, 8]) {
      const room = sim.rooms.find((r) => r.cfg.id === id);
      const used = plans[room.index].bays.filter((b) => b.group && !outerAt(room, b.face));
      expect(used.length, `room ${id}`).toBeGreaterThan(0);
    }
  });

  it('is the same every time, and Low keeps every big piece', () => {
    const again = new Simulation();
    for (const room of again.rooms) {
      const plan = planRoom(room, KIT_CATALOG, mulberry32(room.cfg.id));
      expect(plan).toEqual(plans[room.index]);
      const low = planRoom(room, KIT_CATALOG, mulberry32(room.cfg.id), { density: 0.6 });
      expect(low.pieces.filter((p) => p.big)).toEqual(plan.pieces.filter((p) => p.big));
      expect(low.pieces.filter((p) => !p.big)).toEqual([]);
      expect(low.chains).toEqual(plan.chains);
      expect(low.droppers).toEqual(plan.droppers);
      expect(low.trays).toEqual([]);
    }
  });

  it('fills about half the bays, never the same group twice side by side', () => {
    let bays = 0;
    for (const room of sim.rooms) {
      const plan = plans[room.index];
      const usable = plan.bays.filter((b) => b.usable);
      const filled = usable.filter((b) => b.group);
      bays += usable.length;
      for (const b of filled) expect(BIG_GROUPS[b.group], b.group).toBeDefined();
      if (room.kind !== 'escape') {
        expect(filled.length / usable.length, room.cfg.name).toBeGreaterThanOrEqual(0.3);
        expect(filled.length / usable.length, room.cfg.name).toBeLessThanOrEqual(0.7);
      } else {
        expect(filled.length).toBeLessThanOrEqual(2);
      }
      for (let i = 1; i < plan.bays.length; i++) {
        const [a, b] = [plan.bays[i - 1], plan.bays[i]];
        if (a.face.n[0] !== b.face.n[0] || a.face.n[1] !== b.face.n[1] || a.face.at !== b.face.at) continue;
        if (a.group || b.group) expect(a.group, `${room.cfg.name} bays ${i - 1},${i}`).not.toBe(b.group);
      }
    }
    expect(bays).toBeGreaterThan(40);
  });
});

describe('fitting parts in the kit', () => {
  const boxOf = (name) => {
    const g = kit.geometry(name);
    g.computeBoundingBox();
    return g.boundingBox;
  };
  const triangles = (name) => {
    const g = kit.geometry(name);
    return (g.index ? g.index.count : g.getAttribute('position').count) / 3;
  };

  it('has each run part, inside its stated extents', () => {
    for (const [name, spec] of Object.entries(RUN_PARTS)) {
      expect(kit.has(name), name).toBe(true);
      const { min, max } = boxOf(name);
      for (const [i, axis] of ['x', 'y', 'z'].entries()) {
        expect(min[axis], `${name} ${axis}`).toBeGreaterThanOrEqual(spec.min[i] - 0.005);
        expect(max[axis], `${name} ${axis}`).toBeLessThanOrEqual(spec.max[i] + 0.005);
      }
    }
  });

  it('fills the big parts out to their catalogue sizes', () => {
    for (const name of ['decor_bank', 'decor_tanks', 'decor_display', 'decor_cabinet', 'decor_bench_unit']) {
      const spec = KIT_CATALOG[name];
      const { min, max } = boxOf(name);
      expect(max.x - min.x, name).toBeGreaterThan(spec.width - 0.05);
      expect(max.y, name).toBeCloseTo(spec.top, 2);
      expect(min.y, name).toBeCloseTo(spec.bottom, 2);
      expect(max.z, name).toBeGreaterThan(spec.depth - 0.03);
    }
  });

  it('stays within budget', () => {
    const budgets = { decor_bank: 1800, decor_tanks: 1400, decor_display: 900, decor_cabinet: 900, decor_bench_unit: 900 };
    for (const [name, most] of Object.entries(budgets)) expect(triangles(name), name).toBeLessThanOrEqual(most);
    for (const name of Object.keys(RUN_PARTS)) expect(triangles(name), name).toBeLessThanOrEqual(350);
    expect(fs.statSync('public/models/lab_kit.glb').size).toBeLessThan(1360 * 1024);
  });

  it('draws each room within 48k triangles and few draw calls, casting shadows from the big pieces alone', () => {
    const decor = buildDecor(gltf, sim.rooms, 'high');
    // Draw calls of the dressing per room before the fittings went in.
    const before = [7, 6, 5, 5, 4, 5, 5, 4, 6];
    for (const room of sim.rooms) {
      const meshes = decor.group.children.filter((m) => m.userData.room === room.index);
      let tris = 0;
      for (const m of meshes) tris += ((m.geometry.index ? m.geometry.index.count : m.geometry.getAttribute('position').count) / 3) * m.count;
      expect(tris, room.cfg.name).toBeLessThanOrEqual(48000);
      expect(meshes.length, room.cfg.name).toBeLessThanOrEqual(before[room.index] + 8);
      for (const m of meshes) {
        if (['decor_runs', 'decor_display', 'decor_placard', 'decor_console'].includes(m.name)) expect(m.castShadow, m.name).toBe(false);
        if (['decor_bank', 'decor_tanks', 'decor_cabinet'].includes(m.name)) expect(m.castShadow, m.name).toBe(true);
      }
      expect(meshes.filter((m) => m.name === 'decor_runs').length, room.cfg.name).toBeLessThanOrEqual(1);
    }
  });

  it('shades the floor in front of the standing pieces, and nowhere else', () => {
    const boxes = contactBoxes(sim.rooms);
    expect(boxes.length).toBeGreaterThan(30);
    const bare = bakeLabMap(sim.rooms, sim.corridors);
    const shaded = bakeLabMap(sim.rooms, sim.corridors, undefined, boxes);
    const room = sim.rooms[5];
    const bank = plans[5].pieces.find((p) => p.name === 'decor_bank');
    const at = (map, off) => map.sample(room.origin.x + bank.x + Math.sin(bank.rotY) * off, room.origin.z + bank.z + Math.cos(bank.rotY) * off).blocks;
    expect(at(shaded, 0.15)).toBeGreaterThan(at(bare, 0.15) + 0.2);
    expect(at(shaded, 2)).toBeCloseTo(at(bare, 2), 2);
  });
});
