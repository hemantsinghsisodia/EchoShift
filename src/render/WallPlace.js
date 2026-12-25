import { WALL_THICKNESS } from '../core/config.js';

/**
 * Where a room's feature hangs on one of its walls (the clock, the control room's window, the Hunter dock). Its config
 * names it as `{ wall, at, y }`: `at` runs along the wall, `y` is the middle's height, both room-local. On an inner
 * wall it gives `face` too, the plane of the face it hangs on (room-local, across the wall); `wall` then only says
 * which way that face looks, as the outer wall of the name does (a 'north' face looks south).
 */

/** For each wall, the way its face looks into the room, [x, z]. A feature's `at` runs along the other axis. */
export const WALLS = { west: [1, 0], east: [-1, 0], north: [0, 1], south: [0, -1] };

/**
 * The point on the wall's face at the feature's middle, room-local, with the turn (`rotY`) that makes the feature's own
 * +z look into the room.
 */
export function wallPlace({ w, d }, { wall, at, y, face }) {
  const [nx, nz] = WALLS[wall];
  const x = nx ? face ?? -nx * (w / 2 - WALL_THICKNESS / 2) : at;
  const z = nz ? face ?? -nz * (d / 2 - WALL_THICKNESS / 2) : at;
  return { x, y, z, rotY: Math.atan2(nx, nz) };
}

/**
 * A box on the wall, room-local `{ min, max }`: `halfAlong` to each side of the feature's middle, `halfUp` above and
 * below it, and `depth` out into the room from the face (negative: back into the wall).
 */
export function wallBox(room, spec, halfAlong, halfUp, depth) {
  const [nx, nz] = WALLS[spec.wall];
  const { x, y, z } = wallPlace(room, spec);
  const middle = [x, y, z];
  const half = [nx ? 0 : halfAlong, halfUp, nz ? 0 : halfAlong];
  const out = [nx * depth, 0, nz * depth];
  return { min: middle.map((v, i) => v - half[i] + Math.min(0, out[i])), max: middle.map((v, i) => v + half[i] + Math.max(0, out[i])) };
}

/**
 * The hole a feature `width` along the wall and `height` up makes through the wall's whole thickness, `{ min, max }` in
 * world metres like the walls.
 */
export function wallOpening(room, spec, width, height) {
  const { min, max } = wallBox(room, spec, width / 2, height / 2, -WALL_THICKNESS);
  const { x, z } = room.origin;
  return { min: [min[0] + x, min[1], min[2] + z], max: [max[0] + x, max[1], max[2] + z] };
}
