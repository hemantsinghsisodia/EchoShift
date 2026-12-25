import { faces, wallSteel } from './WallSteel.js';
import { cellHash, WALL_CELL, WALL_PANEL } from './WallPlates.js';
import { ceilingPanels } from './CeilingPanels.js';
import { conduitBoxes, fixedArea, signAt, DOOR_HEIGHT } from './RoomKeepOuts.js';
import { clockBox } from './ClockView.js';
import { windowBox } from './ControlWindow.js';
import { dockBox } from './HunterDock.js';
import { fanBox } from './WallFan.js';
import { triadBox } from './TriadView.js';
import { PLAYER, WALL_THICKNESS, DOOR_WIDTH } from '../core/config.js';

/**
 * The rooms' equipment: groups of big pieces standing against the walls between the steel posts, pipe runs under the
 * cornice that drop into them, and cable trays between the lamps. Pure layout, room-local metres, seeded; drawn by
 * LabDecor (the pieces) and FittingRuns (the runs and trays). Nothing collides with any of it, so nothing a player can
 * reach stands more than 0.3 m off its wall.
 */

/**
 * The groups a bay can hold. `parts` are [name, offset along the wall, height]; `drops` are where the run overhead comes
 * down into the group's top, as offsets along the wall.
 */
export const BIG_GROUPS = {
  bank: { width: 2.2, parts: [['decor_bank', 0, 0]], drops: [-0.62, 0.62] },
  tanks: { width: 1.3, parts: [['decor_tanks', 0, 0]], drops: [-0.31, 0.31] },
  racks: { width: 2.4, parts: [['decor_rack', -0.83, 0], ['decor_rack', -0.1, 0], ['decor_cabinet', 0.75, 0]] },
  showcase: { width: 2.9, parts: [['decor_display', -0.5, 1.06], ['decor_cabinet', 0.95, 0]] },
  bench: { width: 1.9, parts: [['decor_bench_unit', 0, 0], ['decor_display', 0, 1.36]] },
  /** The display on its own goes above the rail. */
  display: { width: 1.9, parts: [['decor_display', 0, 2.72]] },
  /** In a tall room it can hang out of reach, even over a pit. */
  screen: { width: 1.9, parts: [['decor_display', 0, 3.5]] },
  cabinets: { width: 1.86, parts: [['decor_cabinet', -0.47, 0], ['decor_cabinet', 0.47, 0]] },
  canisters: { width: 0.8, parts: [['decor_canister', -0.21, 0], ['decor_canister', 0.21, 0]] },
  cabinet: { width: 0.9, parts: [['decor_cabinet', 0, 0]] },
};

/**
 * What a room of each kind is fitted with: the groups for the wall seen on entering (best first), those for the other
 * bays, the small things a calm bay may get, what hangs on the ceiling, and how many side walls carry pipes.
 */
export const THEMES = {
  lab: { main: ['bench', 'bank', 'showcase'], groups: ['bank', 'bench', 'showcase', 'racks', 'display'], calm: ['decor_console', 'decor_placard'], ceiling: ['decor_ceiling_vent'], runs: 1 },
  security: { main: ['showcase', 'bank', 'cabinets'], groups: ['cabinets', 'showcase', 'display', 'bank'], calm: ['decor_vent', 'decor_conduit', 'decor_placard'], ceiling: ['decor_ceiling_vent'], runs: 1 },
  industrial: { main: ['tanks', 'bank'], groups: ['tanks', 'bank', 'screen', 'canisters', 'bench'], calm: ['decor_crate', 'decor_placard'], ceiling: ['decor_duct'], runs: 2 },
  data: { main: ['bank', 'racks'], groups: ['bank', 'racks', 'display', 'bench'], calm: ['decor_console', 'decor_placard'], ceiling: ['decor_ceiling_vent'], runs: 2 },
  reactor: { main: ['tanks', 'bank'], groups: ['tanks', 'bank', 'racks', 'screen', 'canisters', 'cabinets'], calm: ['decor_pillar', 'decor_placard'], ceiling: ['decor_truss', 'decor_duct'], runs: 2 },
};

export const THEME_BY_ID = { 1: 'lab', 2: 'lab', 3: 'security', 4: 'security', 5: 'industrial', 6: 'data', 7: 'data', 8: 'reactor', 9: 'lab' };

export const themeOf = (cfg) => THEMES[cfg.decor?.theme ?? THEME_BY_ID[cfg.id]] ?? THEMES.lab;

/** The kit parts the runs and trays are made of, with the extents their placing counts on (part space, m). */
export const RUN_PARTS = {
  decor_run_clamp: { min: [-0.045, -0.095, 0], max: [0.045, 0.305, 0.235] },
  decor_run_flange: { min: [-0.032, -0.085, -0.085], max: [0.032, 0.085, 0.085] },
  decor_run_elbow: { min: [-0.145, -0.07, -0.07], max: [0.07, 0.07, 0.145] },
  decor_run_tee: { min: [-0.09, -0.115, -0.07], max: [0.09, 0.07, 0.07] },
  decor_tray: { min: [-1, -0.005, -0.185], max: [1, 0.065, 0.185] },
  decor_tray_rod: { min: [-0.025, -0.02, -0.2], max: [0.025, 0.3, 0.2] },
  decor_tray_end: { min: [-0.02, -0.01, -0.19], max: [0.02, 0.07, 0.19] },
  decor_tray_bend: { min: [-0.01, -0.095, -0.185], max: [0.155, 0.065, 0.185] },
  decor_tray_tie: { min: [-0.035, -0.02, -0.13], max: [0.035, 0.02, 0.11] },
};

/**
 * The pipe pair, the thick off-white one over the thin steel one: centre below the ceiling, centre off the wall, radius,
 * and the size its fittings are drawn at (they are modelled for the thin one). The clamp is modelled for these.
 */
const UPPER = { below: 0.55, off: 0.15, r: 0.07, look: 'paint', size: 1.4 };
const LOWER = { below: 0.76, off: 0.16, r: 0.05, look: 'steel', size: 1 };
/** The height band the pair and its clamps take, below the ceiling. */
const RUN_BAND = [0.87, 0.45];
const ELBOW_R = 0.12;
/** A run turns into its wall this far short of where the wall ends. */
const END_BACK = 0.3;
/** A shorter stretch of pipe reads as a stub. */
const RUN_MIN = 4;
/** Clamps every half post pitch, so one stands on each post; a flange joint every other post. */
const CLAMP_PITCH = WALL_CELL;
const FLANGE_PITCH = 10;
const DROPPER_R = 0.042;

/** A tray's underside hangs this far under the ceiling. */
export const TRAY_DROP = 0.3;
const TRAY_HALF = 0.2;
const TRAY_MIN = 6;
/** The modelled length of a tray section, and how far apart its hangers are at most (m). */
const TRAY_SECTION = 2;
const HANGER_PITCH = 3;
/** Where the cables lie across a tray: [height over its underside, offset from its middle, radius, look]. */
const CABLES = [[0.032, -0.095, 0.022, 'metal'], [0.028, -0.04, 0.018, 'paint'], [0.032, 0.022, 0.021, 'metal'], [0.026, 0.08, 0.015, 'steel']];
/** The radius the cables bend down with, and how far off the wall they then hang. */
const BEND_R = 0.12;
const CABLE_OFF = 0.16;

const WALL_FACE = WALL_THICKNESS / 2;
/** A standing player's head at the top of a jump, over what they stand on (m). */
const HEAD_REACH = PLAYER.height + PLAYER.jumpVelocity ** 2 / (2 * PLAYER.gravity);
/** Kept either side of a door's opening, around puzzle objects, around lasers and around the exit door (m). */
const DOOR_PAD = 1.2;
const OBJECT_PAD = 1;
const LASER_PAD = 0.6;
/** The stretch of the exit wall either side of the door left to the door and its roundels. */
const EXIT_CALM = 4.6;
/** Two walls closer than this make a passage: only one of them is dressed. */
const PASSAGE = 3.6;
/** The share of the bays that can hold a group that get one: the rest stay calm. */
const FILL_SHARE = 0.62;
/** However big a room is: past this it is crowded, and dear to draw. */
const MAX_GROUPS = 22;
/** Of the bays left calm, this share gets one small thing, and fewer where that would come to more than CALM_MOST. */
const CALM_SHARE = 0.45;
const CALM_MOST = 8;

const box = (x0, y0, z0, x1, y1, z1) => ({ min: [x0, y0, z0], max: [x1, y1, z1] });
const meets = (a, b, pad = 0) => [0, 1, 2].every((i) => a.min[i] < b.max[i] + pad && a.max[i] > b.min[i] - pad);
const toLocal = ({ origin }, b) =>
  box(b.min[0] - origin.x, b.min[1], b.min[2] - origin.z, b.max[0] - origin.x, b.max[1], b.max[2] - origin.z);

/** For a face: which axis it looks along (0 x, 2 z) and which runs along it. */
const axesOf = ([nx]) => (nx ? { across: 0, along: 2 } : { across: 2, along: 0 });
/** The room-local point `u` along a face and `off` out from it. */
const pointAt = ({ n, at }, u, off) => (n[0] ? [at + n[0] * off, u] : [u, at + n[1] * off]);
const samePlane = (a, b) => a.n[0] === b.n[0] && a.n[1] === b.n[1] && Math.abs(a.at - b.at) < 1e-6;
/** Which way along the face a piece's own +x points once it is turned to face out of the wall. */
const tangent = ([nx, nz]) => (nx ? -nx : nz);

/** Room to use the plates, switches, nodes, furnaces and platforms, up to over the head of who stands there. */
function objectZones(cfg) {
  return (cfg.objects ?? [])
    .filter((o) => o.type !== 'door' && o.type !== 'laser')
    .map((o) => {
      const [x, y, z] = o.pos;
      const to = o.to ?? o.pos;
      // The sizes the objects themselves default to; a switch or a node is about as wide as its stand.
      const fallback = { platform: 3, furnace: 2, plate: 1.6, node: 0.9 }[o.type] ?? 0.6;
      const hx = (Array.isArray(o.size) ? o.size[0] : o.size ?? fallback) / 2 + OBJECT_PAD;
      const hz = (Array.isArray(o.size) ? o.size[1] : o.size ?? fallback) / 2 + OBJECT_PAD;
      return box(Math.min(x, to[0]) - hx, Math.min(y, to[1]) - 0.2, Math.min(z, to[2]) - hz, Math.max(x, to[0]) + hx, Math.max(y, to[1]) + 3.4, Math.max(z, to[2]) + hz);
    });
}

/** The wall clock's box (see ClockView), in a room that has one. */
const clockZone = (room) => [clockBox(room)].filter(Boolean);
/** The emblem of rings on an inner wall (see TriadView): on its wall only where it is, like a window. */
const triadZone = (room) => [triadBox(room)].filter(Boolean);
/** The control room's window, the Hunter dock or a fan: on its wall already, but only where it is, not to the ceiling. */
const glazedZone = (room) => [windowBox(room), dockBox(room), fanBox(room)].filter(Boolean);

/** Everything a piece against a wall keeps out of, room-local. */
function keepZones(room) {
  const { cfg, origin } = room;
  const out = [];
  const add = (...v) => out.push(box(...v));
  const hw = room.w / 2;
  const hd = room.d / 2;

  // The ways in and out: only the first room has a door of its own at its entrance.
  const gaps = [[cfg.entranceX ?? 0, hd]];
  if (room.kind !== 'escape') gaps.push([cfg.exitX ?? 0, -hd]);
  for (const [x, z] of gaps) {
    const half = DOOR_WIDTH / 2 + DOOR_PAD;
    add(x - half, 0, z - 0.7, x + half, DOOR_HEIGHT + 0.1, z + 0.7);
  }
  for (const door of room.doors) {
    const x = door.pos.x - origin.x;
    const z = door.pos.z - origin.z;
    const half = door.width / 2 + DOOR_PAD;
    const [y0, y1] = [door.pos.y, door.pos.y + DOOR_HEIGHT + 0.1];
    if (door.axis === 'z') add(x - 0.6, y0, z - half, x + 0.6, y1, z + half);
    else add(x - half, y0, z - 0.6, x + half, y1, z + 0.6);
  }
  // A gap in an inner wall with no door in it: only its lintel is left of the wall there.
  for (const wall of room.geometry.walls) {
    if (!wall.lintel) continue;
    const b = toLocal(room, wall);
    const alongX = b.max[0] - b.min[0] > b.max[2] - b.min[2];
    const [px, pz] = alongX ? [DOOR_PAD, 0.4] : [0.4, DOOR_PAD];
    add(b.min[0] - px, 0, b.min[2] - pz, b.max[0] + px, b.min[1] + 0.4, b.max[2] + pz);
  }
  for (const o of cfg.objects ?? []) {
    if (o.type === 'laser') add(o.min[0] - LASER_PAD, 0, o.min[2] - LASER_PAD, o.max[0] + LASER_PAD, o.max[1] + 0.3, o.max[2] + LASER_PAD);
  }
  out.push(...objectZones(cfg));
  for (const [x0, z0, x1, z1] of cfg.pits ?? []) add(x0 - 0.25, -20, z0 - 0.25, x1 + 0.25, 3.4, z1 + 0.25);
  // Ledges and decks, and what stands on them.
  for (const b of room.geometry.blocks.map((b) => toLocal(room, b))) {
    add(b.min[0] - 0.3, 0, b.min[2] - 0.3, b.max[0] + 0.3, b.max[1] + HEAD_REACH, b.max[2] + 0.3);
  }
  for (const b of room.geometry.glass.map((b) => toLocal(room, b))) {
    add(b.min[0] - 0.6, 0, b.min[2] - 0.6, b.max[0] + 0.6, b.max[1] + 0.3, b.max[2] + 0.6);
  }
  const sign = signAt(room);
  add(sign.x - 1.35, sign.y - 0.42, -hd, sign.x + 1.35, sign.y + 0.42, -hd + 0.6);
  out.push(...clockZone(room));
  // The exit wall stays calm around the door and its roundels; the escape chamber's altogether, under its sign.
  if (room.kind === 'escape') add(-hw, 0, -hd, hw, room.h, -hd + 0.6);
  else add((cfg.exitX ?? 0) - EXIT_CALM, 0, -hd, (cfg.exitX ?? 0) + EXIT_CALM, 3.8, -hd + 0.6);
  // The floor conduits are not to be buried.
  for (const c of conduitBoxes(room)) out.push(toLocal(room, c));
  return out;
}

/** The upright faces of a room's walls that look into it, gathered plane by plane: `{ n, at, rotY, spans }`. */
function planesOf(room) {
  const planes = new Map();
  for (const wall of room.geometry.walls) {
    const b = toLocal(room, wall);
    for (const f of faces(b)) {
      const limit = f.n[0] ? room.w / 2 : room.d / 2;
      const probe = f.at + (f.n[0] || f.n[1]) * 0.01;
      if (Math.abs(probe) >= limit - 1e-3) continue;
      const key = `${f.n}:${f.at.toFixed(3)}`;
      if (!planes.has(key)) planes.set(key, { n: f.n, at: f.at, rotY: f.rotY, spans: [] });
      planes.get(key).spans.push({ from: f.from, to: f.to, y0: b.min[1], y1: b.max[1] });
    }
  }
  return [...planes.values()];
}

/** Stretches with the overlapping and touching ones made one. */
function union(spans) {
  const out = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1e-4) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

const cut = (spans, a, b) =>
  spans.flatMap(([from, to]) => (b <= from || a >= to ? [[from, to]] : [[from, a], [b, to]].filter(([s, e]) => e - s > 1e-4)));

/** The stretches of a plane where its walls cover the heights y0..y1 and nothing stands within `depth` in front. */
function clearSpans(room, plane, y0, y1, depth, solids) {
  const { across, along } = axesOf(plane.n);
  const sign = plane.n[0] || plane.n[1];
  const reach = (along === 0 ? room.w : room.d) / 2 - WALL_FACE;
  let spans = union(
    plane.spans.filter((s) => s.y0 <= y0 + 1e-3 && s.y1 >= y1 - 1e-3).map((s) => [Math.max(s.from, -reach), Math.min(s.to, reach)]),
  ).filter(([a, b]) => b - a > 1e-4);
  const near = Math.min(plane.at, plane.at + sign * depth);
  const far = near + depth;
  for (const b of solids) {
    if (b.min[across] >= far - 1e-4 || b.max[across] <= near + 1e-4 || b.min[1] >= y1 - 1e-4 || b.max[1] <= y0 + 1e-4) continue;
    spans = cut(spans, b.min[along], b.max[along]);
  }
  return spans;
}

const solidsOf = (room) => [...room.geometry.walls, ...room.geometry.blocks, ...room.geometry.glass].map((b) => toLocal(room, b));

/** The stretches of the walls between the steel posts, plane by plane and in order along each. */
function baysOf(room, planes, solids) {
  const posts = wallSteel(fixedArea(room)).filter((r) => r.kind === 'post');
  const out = [];
  for (const plane of planes) {
    const { across, along } = axesOf(plane.n);
    const origin = [room.origin.x, 0, room.origin.z];
    let spans = clearSpans(room, plane, 0.05, room.h - 0.05, 0.35, solids);
    for (const post of posts) {
      if (post.n[0] !== plane.n[0] || post.n[1] !== plane.n[1] || Math.abs(post.at - origin[across] - plane.at) > 1e-3) continue;
      spans = cut(spans, post.from - origin[along] - 0.02, post.to - origin[along] + 0.02);
    }
    for (const [from, to] of spans) {
      if (to - from >= 0.9) out.push({ face: { n: plane.n, at: plane.at, rotY: plane.rotY }, from, to, usable: false, group: null });
    }
  }
  return out;
}

/**
 * Where along a bay a group may be centred, best first: on a plate (a cell, then half of a split one), the middle of the
 * bay, then on a seam between plates.
 */
function centres(room, { face, from, to }, rng) {
  const origin = face.n[0] ? room.origin.z : room.origin.x;
  const tiers = [[], [], [], []];
  for (let k = Math.floor((from + origin) / WALL_CELL); k * WALL_CELL < to + origin; k++) {
    tiers[0].push((k + 0.5) * WALL_CELL);
    if (cellHash(k) >= 0.5) tiers[1].push(k * WALL_CELL + WALL_PANEL / 2, k * WALL_CELL + 1.5 * WALL_PANEL);
    tiers[3].push(k * WALL_CELL, k * WALL_CELL + WALL_PANEL);
  }
  tiers[2].push((from + to) / 2 + origin);
  return tiers.flatMap((tier) => tier.map((u) => [rng(), u - origin]).sort((a, b) => a[0] - b[0]).map(([, u]) => u));
}

/** The box a part against a face takes. */
function partBox(spec, face, u, y) {
  const half = spec.width / 2;
  const [x0, z0] = pointAt(face, u - half, 0);
  const [x1, z1] = pointAt(face, u + half, spec.depth);
  return box(Math.min(x0, x1), y + (spec.bottom ?? 0), Math.min(z0, z1), Math.max(x0, x1), y + spec.top, Math.max(z0, z1));
}

function piece(name, face, u, y, group, big) {
  const [x, z] = pointAt(face, u, 0);
  return { name, slot: 'wall', x, y, z, rotY: face.rotY, group, big };
}

/** Puts a room's equipment in: which bays get what, then the runs, what they drop into and the trays. */
export function planFittings(room, catalog, rng, { density = 1 } = {}) {
  const theme = themeOf(room.cfg);
  const escape = room.kind === 'escape';
  const zones = keepZones(room);
  const solids = solidsOf(room);
  const planes = planesOf(room);
  const bays = baysOf(room, planes, solids);
  const pieces = [];
  const taken = [];
  const placed = [];
  // The small things draw from their own seed, so leaving them out moves nothing else.
  const small = smallRng(room.cfg.id);

  const fitsAt = (name, face, u, y) => {
    const spec = catalog[name];
    const b = partBox(spec, face, u, y);
    if (b.max[1] > room.h - 0.15) return false;
    return !zones.some((z) => meets(b, z, -1e-3)) && !taken.some((t) => meets(b, t, 0.04));
  };

  /** Whether the wall facing this one across a narrow passage already has something there. */
  const crowds = (face, a, b) =>
    placed.some((p) => {
      if (p.face.n[0] !== -face.n[0] || p.face.n[1] !== -face.n[1]) return false;
      const gap = (p.face.at - face.at) * (face.n[0] || face.n[1]);
      return gap > 0 && gap < PASSAGE && p.from < b && p.to > a;
    });

  /** The first place in a bay a group of this name goes, or null. */
  function spot(name, bay, order) {
    const group = BIG_GROUPS[name];
    const half = group.width / 2;
    for (const u of order) {
      if (u - half < bay.from + 0.03 || u + half > bay.to - 0.03) continue;
      if (crowds(bay.face, u - half, u + half)) continue;
      if (group.parts.every(([part, du, y]) => fitsAt(part, bay.face, u + du * tangent(bay.face.n), y))) return u;
    }
    return null;
  }

  const orders = bays.map((bay) => centres(room, bay, rng));
  const names = escape ? ['cabinet', 'bench'] : theme.groups;
  const everyGroup = [...new Set([...names, ...(escape ? [] : theme.main), 'cabinet'])];
  bays.forEach((bay, i) => (bay.usable = everyGroup.some((name) => spot(name, bay, orders[i]) !== null)));
  // Taken only now, like a group that went in first: the bays stay as usable as before, so nothing else in the room moves.
  taken.push(...glazedZone(room), ...triadZone(room));
  const usable = bays.map((_, i) => i).filter((i) => bays[i].usable);
  const target = escape ? Math.min(2, usable.length) : Math.min(MAX_GROUPS, Math.round(usable.length * FILL_SHARE));

  const beside = (i) => [i - 1, i + 1].filter((j) => bays[j] && samePlane(bays[i].face, bays[j].face)).map((j) => bays[j].group);
  const used = new Map();

  function place(i, name, u) {
    const bay = bays[i];
    const group = BIG_GROUPS[name];
    bay.group = name;
    used.set(name, (used.get(name) ?? 0) + 1);
    for (const [part, du, y] of group.parts) {
      const at = u + du * tangent(bay.face.n);
      pieces.push(piece(part, bay.face, at, y, name, true));
      taken.push(partBox(catalog[part], bay.face, at, y));
    }
    placed.push({ face: bay.face, name, u, from: u - group.width / 2, to: u + group.width / 2 });
  }

  /** Fills bay `i` with the first of `pool` that fits and is not beside its like. */
  function fill(i, pool) {
    const near = beside(i);
    for (const name of pool) {
      if (near.includes(name)) continue;
      const u = spot(name, bays[i], orders[i]);
      if (u !== null) {
        place(i, name, u);
        return true;
      }
    }
    return false;
  }

  // The wall seen on entering: the inner wall with the most room that faces the entrance, else the far wall.
  const mainBays = () => {
    const byPlane = new Map();
    for (const i of usable) {
      const { face, from, to } = bays[i];
      if (face.n[1] !== 1 || face.at > room.d / 2 - 5.5) continue;
      const key = face.at.toFixed(3);
      if (!byPlane.has(key)) byPlane.set(key, { inner: face.at > -room.d / 2 + 1, length: 0, list: [] });
      byPlane.get(key).length += to - from;
      byPlane.get(key).list.push(i);
    }
    const best = [...byPlane.values()].sort((a, b) => b.inner - a.inner || b.length - a.length)[0];
    const door = room.cfg.entranceX ?? 0;
    const off = (i) => Math.abs((bays[i].from + bays[i].to) / 2 - door);
    return best ? best.list.sort((a, b) => off(a) - off(b)).slice(0, 2) : [];
  };
  let filled = 0;
  if (!escape) {
    for (const i of mainBays()) {
      bays[i].main = true;
      if (filled < target && fill(i, theme.main)) filled++;
    }
  }
  // The rest, spread out: a bay with no filled neighbour before one with, and the groups used least first.
  const left = usable.filter((i) => !bays[i].group).map((i) => [rng(), i]);
  while (filled < target && left.length) {
    const crowded = (i) => beside(i).filter(Boolean).length;
    left.sort((a, b) => crowded(a[1]) - crowded(b[1]) || a[0] - b[0]);
    const [, i] = left.shift();
    const pool = names
      .map((name) => [(used.get(name) ?? 0) + rng() * 0.9, name])
      .sort((a, b) => a[0] - b[0])
      .map(([, name]) => name);
    if (fill(i, pool) || fill(i, ['cabinet'])) filled++;
  }

  // A few small things in the calm bays. Low leaves the hung ones out; a crate or a column it keeps, for the floor's
  // shade round it is baked once for every tier (see contactBoxes).
  let next = 0;
  const calm = Math.min(escape ? 0.3 : CALM_SHARE, CALM_MOST / Math.max(1, usable.length - filled));
  usable.forEach((i) => {
    if (bays[i].group || small() > calm) return;
    const bay = bays[i];
    for (let k = 0; k < theme.calm.length; k++) {
      const name = theme.calm[(next + k) % theme.calm.length];
      const spec = catalog[name];
      const heights = spec.slot === 'floor' ? [0] : [0.25, 1.1].filter((y) => y + spec.top <= 2.4);
      const y = heights[Math.floor(small() * heights.length)];
      const u = orders[i].find((c) => c - spec.width / 2 > bay.from + 0.05 && c + spec.width / 2 < bay.to - 0.05 && fitsAt(name, bay.face, c, y));
      if (u === undefined) continue;
      const stands = spec.slot === 'floor';
      if (stands || density >= 1) pieces.push(piece(name, bay.face, u, y, null, stands));
      taken.push(partBox(spec, bay.face, u, y));
      next += k + 1;
      break;
    }
  });

  const chains = escape ? [] : runChains(room, planes, solids, theme, rng);
  const droppers = dropDroppers(room, chains, placed, catalog);
  const trays = escape || density < 1 ? [] : planTrays(room, placed, chains, catalog);
  const elements = [...runElements(room, chains, droppers), ...trayElements(room, trays)];
  return { pieces, bays, chains, droppers, trays, elements };
}

/** A second seeded stream for a room, for what may be left out. */
export function smallRng(id) {
  let a = (id * 7919 + 17) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The pipe runs: along one or both side walls, turning the corner onto the wall seen on entering where they meet it.
 * Each chain is `{ legs, wallEnds }`, a leg `{ n, at, rotY, a, b }` travelled from `a` to `b` along its wall.
 */
function runChains(room, planes, solids, theme, rng) {
  const hw = room.w / 2 - WALL_FACE;
  const hd = room.d / 2;
  const h = room.h;
  const sign = signAt(room);
  const signed = box(sign.x - 1.35, sign.y - 0.42, -hd, sign.x + 1.35, sign.y + 0.42, -hd + 0.6);
  const spansOf = (plane) => clearSpans(room, plane, h - RUN_BAND[0], h - RUN_BAND[1], 0.3, [...solids, signed, ...clockZone(room), ...glazedZone(room), ...objectZones(room.cfg)]).filter(([a, b]) => b - a >= RUN_MIN);

  const sides = planes
    .filter((p) => p.n[0] && Math.abs(Math.abs(p.at) - hw) < 1e-6)
    .map((plane) => ({ plane, spans: spansOf(plane), tie: rng() }))
    .sort((a, b) => b.spans.reduce((s, [x, y]) => s + y - x, 0) - a.spans.reduce((s, [x, y]) => s + y - x, 0) || a.tie - b.tie)
    .slice(0, theme.runs);

  // The wall that faces the entrance, where a side run can turn onto it.
  const fronts = planes
    .filter((p) => p.n[1] === 1 && p.at < hd - 5.5)
    .flatMap((plane) => spansOf(plane).map((span) => ({ plane, span })))
    .sort((a, b) => b.span[1] - b.span[0] - (a.span[1] - a.span[0]));

  const used = new Set();
  const chains = [];
  const leg = ({ n, at, rotY }, a, b) => ({ n, at, rotY, a, b });
  const corner = (front, side) => {
    const [from, to] = front.span;
    const meets = Math.abs((side.plane.n[0] === 1 ? from : to) - side.plane.at) < 1e-3;
    if (!meets) return null;
    const span = side.spans.find(([a]) => Math.abs(a - front.plane.at) < 1e-3);
    return span && !used.has(span) ? span : null;
  };
  const west = sides.find((s) => s.plane.n[0] === 1);
  const east = sides.find((s) => s.plane.n[0] === -1);
  const front = fronts.find((f) => (west && corner(f, west)) || (east && corner(f, east)));
  if (front) {
    const legs = [];
    const [from, to] = front.span;
    const w = west && corner(front, west);
    const e = east && corner(front, east);
    if (w) {
      legs.push(leg(west.plane, w[1], w[0]));
      used.add(w);
    }
    legs.push(leg(front.plane, w ? west.plane.at : from, e ? east.plane.at : to));
    if (e) {
      legs.push(leg(east.plane, e[0], e[1]));
      used.add(e);
    }
    chains.push(legs);
  }
  for (const side of sides) {
    for (const span of side.spans) if (!used.has(span)) chains.push([leg(side.plane, span[0], span[1])]);
  }
  return chains.map((legs) => {
    const first = legs[0];
    const last = legs[legs.length - 1];
    const end = (l, u) => {
      const [x, z] = pointAt(l, u, 0);
      return { x, z, n: l.n };
    };
    return {
      legs,
      wallEnds: [
        end(first, first.a + Math.sign(first.b - first.a) * END_BACK),
        end(last, last.b - Math.sign(last.b - last.a) * END_BACK),
      ],
    };
  });
}

/** Where a run comes down into the groups under it. Both of a group's drops, or neither. */
function dropDroppers(room, chains, placed, catalog) {
  const out = [];
  chains.forEach((chain, index) => {
    chain.legs.forEach((leg) => {
      const low = Math.min(leg.a, leg.b) + 0.35;
      const high = Math.max(leg.a, leg.b) - 0.35;
      for (const p of placed) {
        const group = BIG_GROUPS[p.name];
        if (!group.drops || !samePlane(p.face, leg)) continue;
        const along = group.drops.map((du) => p.u + du * tangent(leg.n));
        if (!along.every((u) => u >= low && u <= high)) continue;
        for (const u of along) {
          const [x, z] = pointAt(leg, u, LOWER.off);
          out.push({ chain: index, n: leg.n, at: leg.at, rotY: leg.rotY, x, z, y0: catalog[group.parts[0][0]].top, y1: room.h - LOWER.below });
        }
      }
    });
  });
  return out;
}

/** Up to two straight trays, side by side, between the lamps: preferably ending over a bank they can drop into. */
function planTrays(room, placed, chains, catalog) {
  const area = room.w * room.d;
  const count = area >= 250 ? 2 : area >= 130 ? 1 : 0;
  if (!count) return [];
  const hw = room.w / 2;
  const hd = room.d / 2;
  const lamps = ceilingPanels({ minX: -hw, maxX: hw, minZ: -hd, maxZ: hd });
  const y = room.h - TRAY_DROP;
  // Walls, and any ledge high enough to put a player's head among the cables.
  const blockers = [
    ...[...room.geometry.walls, ...room.geometry.glass].map((b) => toLocal(room, b)),
    ...room.geometry.blocks.map((b) => toLocal(room, b)).filter((b) => b.max[1] + HEAD_REACH > y - 0.1).map((b) => box(b.min[0] - 0.4, 0, b.min[2] - 0.4, b.max[0] + 0.4, room.h, b.max[2] + 0.4)),
    // The clock's stretch of wall, up to the ceiling: a tray meeting it higher up could drop its cables through it.
    ...clockZone(room).map((b) => box(b.min[0], 0, b.min[2], b.max[0], room.h, b.max[2])),
  ];
  const onRun = (face) => chains.some((c) => c.legs.some((l) => samePlane(l, face)));
  const drops = placed.filter((p) => BIG_GROUPS[p.name].drops && !onRun(p.face));

  const found = [];
  for (const axis of ['x', 'z']) {
    const [a, p] = axis === 'x' ? [0, 2] : [2, 0];
    const half = [hw, 0, hd];
    const cells = Math.max(1, Math.round(axis === 'x' ? room.d / 4 : room.w / 5));
    const cell = (2 * half[p]) / cells;
    const lines = [
      ...Array.from({ length: cells - 1 }, (_, k) => -half[p] + (k + 1) * cell),
      ...drops.filter((d) => axesOf(d.face.n).across === a).map((d) => d.u),
    ];
    for (const c of lines) {
      const clear = lamps.every((l) => Math.abs(c - (axis === 'x' ? l.z : l.x)) >= (axis === 'x' ? l.d : l.w) / 2 + 0.04 + TRAY_HALF + 0.12);
      if (!clear || Math.abs(c) > half[p] - 0.6) continue;
      let spans = [[-half[a] + WALL_FACE, half[a] - WALL_FACE]];
      for (const b of blockers) {
        if (b.max[1] <= y - 0.05 || b.min[p] >= c + TRAY_HALF + 0.05 || b.max[p] <= c - TRAY_HALF - 0.05) continue;
        spans = cut(spans, b.min[a], b.max[a]);
      }
      for (const [from, to] of spans) {
        if (to - from < TRAY_MIN) continue;
        const ends = [from, to].map((u, end) => {
          const facing = end ? -1 : 1;
          const bank = drops.find(
            (d) => axesOf(d.face.n).across === a && (d.face.n[0] || d.face.n[1]) === facing && Math.abs(d.face.at - u) < 1e-3 && Math.abs(d.u - c) < 0.35,
          );
          if (!bank) return null;
          const [x, z] = pointAt(bank.face, c, CABLE_OFF);
          return { end, x, z, y0: catalog[BIG_GROUPS[bank.name].parts[0][0]].top };
        });
        const dropped = ends.filter(Boolean);
        found.push({ axis, c, a: from, b: to, drops: dropped, score: to - from + 8 * dropped.length });
      }
    }
  }
  found.sort((p, q) => q.score - p.score || (p.axis < q.axis ? -1 : 1) || p.c - q.c);
  const chosen = [];
  for (const t of found) {
    if (chosen.length === count) break;
    // Two trays run side by side, or they would have to cross.
    if (chosen.every((o) => o.axis === t.axis && Math.abs(o.c - t.c) >= 4)) chosen.push(t);
  }
  return chosen.map(({ score, ...tray }) => tray);
}

const part = (name, at, yaw, of, group, size = 1, roll = 0) => ({ kind: 'part', name, at, yaw, roll, size, of, group });
const pipe = (from, to, r, look, of, group, sides = 8) => ({ kind: 'pipe', from, to, r, look, of, group, sides });

/** The angle that turns a part's own +x to look along (x, z). */
const yawTo = (x, z) => Math.atan2(-z, x);

/** The angle of the elbow, modelled joining -x to +z, so that it joins `d1` to `d2` (unit [x, z], square to each other). */
function elbowYaw(d1, d2) {
  const near = (u, v) => Math.hypot(u[0] - v[0], u[1] - v[1]) < 1e-6;
  return [0, Math.PI / 2, Math.PI, -Math.PI / 2].find((t) => {
    const ends = [[-Math.cos(t), Math.sin(t)], [Math.sin(t), Math.cos(t)]];
    return (near(ends[0], d1) && near(ends[1], d2)) || (near(ends[0], d2) && near(ends[1], d1));
  });
}

/** The pipes, fittings and droppers of the runs, as things to draw. */
function runElements(room, chains, droppers) {
  const out = [];
  const h = room.h;
  chains.forEach((chain, index) => {
    const group = `run:${index}`;
    const { legs } = chain;
    const dirOf = (l) => {
      const d = Math.sign(l.b - l.a);
      return l.n[0] ? [0, d] : [d, 0];
    };
    const alongOf = (l, x, z) => (l.n[0] ? z : x);
    for (const p of [UPPER, LOWER]) {
      const y = h - p.below;
      const bend = ELBOW_R * p.size;
      // The pipe's corners: where the lines of two legs, each `off` out from its wall, cross.
      const corners = legs.slice(1).map((leg, i) => {
        const [first, second] = [legs[i], leg];
        const x = first.n[0] ? first.at + first.n[0] * p.off : second.at + second.n[0] * p.off;
        const z = first.n[0] ? second.at + second.n[1] * p.off : first.at + first.n[1] * p.off;
        return [x, z];
      });
      const ends = chain.wallEnds.map((end, i) => {
        const l = i ? legs[legs.length - 1] : legs[0];
        return pointAt(l, alongOf(l, end.x, end.z), p.off);
      });
      const points = [ends[0], ...corners, ends[1]];
      legs.forEach((leg, i) => {
        const d = dirOf(leg);
        const [from, to] = [points[i], points[i + 1]];
        out.push(pipe([from[0] + d[0] * bend, y, from[1] + d[1] * bend], [to[0] - d[0] * bend, y, to[1] - d[1] * bend], p.r, p.look, 'run', group));
        // A flange joint part way along.
        const origin = leg.n[0] ? room.origin.z : room.origin.x;
        const [low, high] = [Math.min(alongOf(leg, ...from), alongOf(leg, ...to)) + 0.45, Math.max(alongOf(leg, ...from), alongOf(leg, ...to)) - 0.45];
        for (let k = Math.ceil((low + origin - 1.25) / FLANGE_PITCH); k * FLANGE_PITCH + 1.25 - origin <= high; k++) {
          const u = k * FLANGE_PITCH + 1.25 - origin;
          if (droppers.some((q) => q.chain === index && samePlane(q, leg) && Math.abs(alongOf(leg, q.x, q.z) - u) < 0.3)) continue;
          const [x, z] = pointAt(leg, u, p.off);
          out.push(part('decor_run_flange', [x, y, z], yawTo(...d), 'run', group, p.size));
        }
      });
      corners.forEach(([x, z], i) => {
        const [before, after] = [dirOf(legs[i]), dirOf(legs[i + 1])];
        out.push(part('decor_run_elbow', [x, y, z], elbowYaw([-before[0], -before[1]], after), 'run', group, p.size));
      });
      // Both ends turn into the wall, through a flange on its face.
      ends.forEach(([x, z], i) => {
        const leg = i ? legs[legs.length - 1] : legs[0];
        const d = dirOf(leg);
        const inward = i ? [-d[0], -d[1]] : d;
        const into = [-leg.n[0], -leg.n[1]];
        out.push(part('decor_run_elbow', [x, y, z], elbowYaw(inward, into), 'run', group, p.size));
        const short = p.off - bend;
        if (short > 0.005) out.push(pipe([x + into[0] * bend, y, z + into[1] * bend], [x + into[0] * p.off, y, z + into[1] * p.off], p.r, p.look, 'run', group));
        // A plain collar on the wall where the pipe goes in: much lighter than a flanged joint.
        const face = (d) => [x + into[0] * d, y, z + into[1] * d];
        out.push(pipe(face(p.off - 0.022), face(p.off), p.r + 0.026, 'brass', 'run', group));
      });
    }
    // Clamps, on every post and half way between.
    legs.forEach((leg) => {
      const origin = leg.n[0] ? room.origin.z : room.origin.x;
      const low = Math.min(leg.a, leg.b) + END_BACK + 0.25;
      const high = Math.max(leg.a, leg.b) - END_BACK - 0.25;
      for (let k = Math.ceil((low + origin) / CLAMP_PITCH); k * CLAMP_PITCH - origin <= high; k++) {
        const u = k * CLAMP_PITCH - origin;
        if (droppers.some((q) => q.chain === index && samePlane(q, leg) && Math.abs(alongOf(leg, q.x, q.z) - u) < 0.2)) continue;
        const [x, z] = pointAt(leg, u, 0);
        out.push(part('decor_run_clamp', [x, h - LOWER.below, z], leg.rotY, 'run', group));
      }
    });
  });
  droppers.forEach((d, i) => {
    const group = `run:${d.chain}/${i}`;
    const { x, z, y0, y1 } = d;
    out.push(part('decor_run_tee', [x, y1, z], d.rotY, 'dropper', group));
    out.push(pipe([x, y0, z], [x, y1 - 0.1, z], DROPPER_R, 'steel', 'dropper', group));
    const middle = (y0 + y1) / 2 + 0.25;
    out.push(pipe([x, middle - 0.03, z], [x, middle + 0.03, z], DROPPER_R + 0.008, 'brass', 'dropper', group));
    out.push(part('decor_run_flange', [x, y0 + 0.032 * 0.75, z], 0, 'dropper', group, 0.75, Math.PI / 2));
  });
  return out;
}

/** The trays' sections, hangers, ends and cable drops. */
function trayElements(room, trays) {
  const out = [];
  const y = room.h - TRAY_DROP;
  trays.forEach((tray, index) => {
    const group = `tray:${index}`;
    const alongX = tray.axis === 'x';
    const yaw = alongX ? 0 : -Math.PI / 2;
    const at = (u, height, side = 0) => (alongX ? [u, height, tray.c + side] : [tray.c - side, height, u]);
    const ends = [0, 1].map((end) => tray.drops.find((d) => d.end === end));
    // Where the straight tray starts and stops: short of the wall where its cables bend down.
    const [from, to] = [tray.a, tray.b].map((u, end) => u + (end ? -1 : 1) * (ends[end] ? CABLE_OFF + BEND_R : 0.02));
    const count = Math.max(1, Math.round((to - from) / TRAY_SECTION));
    const length = (to - from) / count;
    for (let i = 0; i < count; i++) out.push(part('decor_tray', at(from + (i + 0.5) * length, y), yaw, 'tray', group, [length / TRAY_SECTION, 1, 1]));
    const hangers = Math.max(2, Math.ceil((to - from) / HANGER_PITCH) + 1);
    for (let i = 0; i < hangers; i++) out.push(part('decor_tray_rod', at(from + 0.35 + (i * (to - from - 0.7)) / (hangers - 1), y), yaw, 'tray', group));
    [from, to].forEach((u, end) => {
      const turned = end ? yaw : yaw + Math.PI;
      const drop = ends[end];
      if (!drop) {
        out.push(part('decor_tray_end', at(u, y), turned, 'tray', group));
        return;
      }
      out.push(part('decor_tray_bend', at(u, y), turned, 'tray', group));
      const down = u + (end ? 1 : -1) * BEND_R;
      // Seen from the far end the bend is turned round, and the cables' order across it with it.
      const mirror = end ? 1 : -1;
      for (const [height, side, r, look] of CABLES) {
        out.push(pipe(at(down, drop.y0, side * mirror), at(down, y + height - BEND_R, side * mirror), r, look, 'tray', group, 6));
      }
      for (let v = drop.y0 + 0.02; v < y - 0.3; v += 0.75) out.push(part('decor_tray_tie', at(down, v), turned, 'tray', group));
    });
  });
  return out;
}
