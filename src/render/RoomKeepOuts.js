import { conduitRoutes, CONDUIT_WIDTH } from './Conduits.js';
import { clockBox } from './ClockView.js';
import { windowBox } from './ControlWindow.js';
import { dockBox } from './HunterDock.js';
import { fanBox } from './WallFan.js';
import { triadBox } from './TriadView.js';
import { DOOR_WIDTH } from '../core/config.js';

/**
 * What a room keeps clear whatever it is dressed with. The trim and the wall steel keep to it, and the fittings are laid
 * out from it, so they can ask where the posts stand before there is anything against the walls.
 */

/** A door's posts stand this far outside its opening. */
export const FRAME = 0.3;
export const DOOR_HEIGHT = 3.5;

/** Where the room's name board (the exit sign, in the escape chamber) hangs: its middle, room-local. See RoomBuilder. */
export function signAt({ cfg, kind, h }) {
  return kind === 'escape' ? { x: 0, y: 4.2 } : { x: cfg.exitX ?? 0, y: Math.min(h - 0.5, 4) };
}

/**
 * Doors, the sign, the clock, the window, dock or fan, the emblem of rings, puzzle objects and pits, as boxes
 * `{ min, max }` in world metres. A pit's is marked `only: 'skirt'`, as the wall above it carries on. A window's, a
 * dock's or a fan's is `snug`: its frame hides the cut ends, so a rail butts on it and a post is cut, not taken away.
 */
export function fixedKeepOuts(room) {
  const { cfg, origin } = room;
  const out = [];
  const add = (x0, y0, z0, x1, y1, z1, only) =>
    out.push({ min: [x0 + origin.x, y0, z0 + origin.z], max: [x1 + origin.x, y1, z1 + origin.z], only });
  const hd = cfg.d / 2;

  const opening = DOOR_WIDTH / 2 + FRAME;
  add((cfg.entranceX ?? 0) - opening, 0, hd - 0.45, (cfg.entranceX ?? 0) + opening, DOOR_HEIGHT, hd + 0.45);
  const exitX = cfg.exitX ?? 0;
  if (room.kind !== 'escape') add(exitX - opening, 0, -hd - 0.45, exitX + opening, DOOR_HEIGHT, -hd + 0.45);
  const sign = signAt(room);
  add(sign.x - 1.2, sign.y - 0.3, -hd + 0.2, sign.x + 1.2, sign.y + 0.3, -hd + 0.25);
  const clock = clockBox(room);
  if (clock) add(...clock.min, ...clock.max);
  // The emblem stands off its wall with the rail running in behind it, so its box cuts no steel (`trim` is no run):
  // only the trim keeps out of it.
  const triad = triadBox(room);
  if (triad) add(...triad.min, ...triad.max, 'trim');
  const glazed = windowBox(room) ?? dockBox(room) ?? fanBox(room);
  if (glazed) {
    add(...glazed.min, ...glazed.max);
    out.at(-1).snug = true;
  }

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
  for (const p of cfg.pits ?? []) add(p[0], -20, p[1], p[2], 20, p[3], 'skirt');
  return out;
}

/** The floor conduits: one that runs along a wall's face would be lost inside a skirting, or under a cabinet. */
export function conduitBoxes(room) {
  const half = CONDUIT_WIDTH / 2 + 0.01;
  return conduitRoutes(room)
    .flatMap((route) => route.legs)
    .map(([x0, z0, x1, z1]) => ({ min: [Math.min(x0, x1) - half, 0, Math.min(z0, z1) - half], max: [Math.max(x0, x1) + half, 0.03, Math.max(z0, z1) + half] }));
}

/** A room as `wallSteel` takes it, keeping `keep` clear (the fixed keep-outs unless told more). */
export function fixedArea(room, keep = fixedKeepOuts(room)) {
  const { walls, blocks, glass, floors } = room.geometry;
  return { bounds: room.bounds, height: room.h, walls, solids: [...walls, ...blocks, ...glass], floors, keep, conduits: conduitBoxes(room) };
}
