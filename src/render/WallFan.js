import { wallBox, wallOpening, wallPlace } from './WallPlace.js';

/**
 * The ventilation fan a room has when its config gives `decor.fan: { wall, at, y }`: a square steel housing round a round
 * orifice high on a wall, over a hole in the drawn wall with a short lit duct behind it. Here are its sizes, the box the
 * housing takes off the wall and the hole itself; the room is not changed, as with the control room's window. See
 * WallFanView for what turns and what shines.
 *
 * The fan's own space, which the kit's parts share: 0 in the middle of the orifice on the wall's face, +z into the room
 * and x to the right as seen from the room.
 */
export const FAN = {
  /** The orifice's radius (m). */
  radius: 1.12,
  /** Half the housing's square, what is cut off its corners, and how far it stands off the wall: a hand's width. */
  half: 1.35,
  chamfer: 0.28,
  depth: 0.2,
  /** Half the square hole through the wall: all of it is under the housing. */
  hole: 1.18,
  /** The duct behind: round, and how far back from the wall's face it goes. */
  duct: { radius: 1.13, depth: 1.3 },
  /** How many blades. tools/build_lab_kit.py models the parts to these numbers. */
  blades: 5,
};

const spec = (room) => room.cfg.decor?.fan;

/** Where the fan is: the middle of its orifice on the wall's face, room-local, with `rotY`. Null without one. */
export function fanPlace(room) {
  return spec(room) ? wallPlace(room, spec(room)) : null;
}

/** The box the housing takes, room-local `{ min, max }`, for the room's dressing to keep clear of. Null without one. */
export function fanBox(room) {
  return spec(room) ? wallBox(room, spec(room), FAN.half, FAN.half, FAN.depth) : null;
}

/** The hole through the wall's whole thickness, `{ min, max }` in world metres like the walls. Null without one. */
export function fanOpening(room) {
  return spec(room) ? wallOpening(room, spec(room), 2 * FAN.hole, 2 * FAN.hole) : null;
}
