import { WALL_THICKNESS } from '../core/config.js';
import { wallBox, wallPlace } from './WallPlace.js';

/**
 * The observation window a room has when its config gives `decor.window: { wall, at, y }`: its sizes, the box its frame
 * takes off the wall, and the hole in the drawn wall behind it. The room itself is not changed: a player meets the same
 * wall as ever. See ControlRoomView for what is seen through it.
 */
export const WINDOW = {
  /** The opening, along the wall and up (m). */
  width: 4,
  height: 2.3,
  /** How far the frame reaches past the opening all round, and how far it stands off the wall: too little to walk into. */
  frame: 0.14,
  depth: 0.08,
};

const spec = (room) => room.cfg.decor?.window;

/** Where the window is: the middle of its opening on the wall's face, room-local, with `rotY`. Null without one. */
export function windowPlace(room) {
  return spec(room) ? wallPlace(room, spec(room)) : null;
}

/** The box the frame takes, room-local `{ min, max }`, for the room's dressing to keep clear of. Null without one. */
export function windowBox(room) {
  const { width, height, frame, depth } = WINDOW;
  return spec(room) ? wallBox(room, spec(room), width / 2 + frame, height / 2 + frame, depth) : null;
}

/** The hole through the wall's whole thickness, `{ min, max }` in world metres like the walls. Null without one. */
export function windowOpening(room) {
  if (!spec(room)) return null;
  const { min, max } = wallBox(room, spec(room), WINDOW.width / 2, WINDOW.height / 2, -WALL_THICKNESS);
  const { x, z } = room.origin;
  return { min: [min[0] + x, min[1], min[2] + z], max: [max[0] + x, max[1], max[2] + z] };
}

/**
 * A wall's box as boxes that fill it all but where `hole` goes through it; the box itself when the hole misses it.
 * The wall is cut along its length first, so what is beside the hole keeps its full height (the wall's cornice hangs
 * from the top of the box drawn).
 */
export function splitWall(box, hole) {
  const through = hole && [0, 1, 2].every((i) => box.min[i] < hole.max[i] - 1e-6 && box.max[i] > hole.min[i] + 1e-6);
  if (!through) return [box];
  const along = box.max[0] - box.min[0] >= box.max[2] - box.min[2] ? 0 : 2;
  const rest = { min: [...box.min], max: [...box.max] };
  const out = [];
  for (const axis of [along, 1, 2 - along]) {
    if (hole.min[axis] > rest.min[axis] + 1e-6) {
      const max = [...rest.max];
      max[axis] = hole.min[axis];
      out.push({ min: [...rest.min], max });
      rest.min[axis] = hole.min[axis];
    }
    if (hole.max[axis] < rest.max[axis] - 1e-6) {
      const min = [...rest.min];
      min[axis] = hole.max[axis];
      out.push({ min, max: [...rest.max] });
      rest.max[axis] = hole.max[axis];
    }
  }
  return out;
}
