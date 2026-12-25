import { wallBox, wallOpening, wallPlace } from './WallPlace.js';

/**
 * The Hunter dock a room has when its config gives `decor.dock: { wall, at, y }`: one glazed hole in the drawn wall with
 * two bays behind it, side by side. Here are its sizes, the box its frame takes off the wall and the hole itself; the
 * room is not changed, as with the control room's window. See HunterDockView for what is in the bays.
 *
 * The dock's own space, which the kit's two parts share: 0 in the middle of the opening on the wall's face, +z into the
 * room and x to the right as seen from the room.
 */
export const DOCK = {
  /** The whole opening, along the wall and up (m). */
  width: 2.9,
  height: 1.94,
  /** How far the frame reaches past the opening all round, and how far it stands off the wall: too little to walk into. */
  frame: 0.13,
  depth: 0.08,
  /** The lining's thickness all round each pane, and half the width of the mullion between them. */
  lining: 0.05,
  mullion: 0.12,
};

/**
 * The two bays behind the opening, in the dock's space (m). The one at +x holds the sleeping Hunter, the one at -x stands
 * empty. tools/build_lab_kit.py models them to the same numbers.
 */
export const BAY = {
  /** Each bay's middle, to each side of the opening's, and half its clear width and half its height inside. */
  x: 0.76,
  half: 0.64,
  tall: 1.04,
  /** How far back the bays go, where the Hunter's axis stands in them and where their panes hang (z). */
  back: -1.05,
  axis: -0.62,
  glass: -0.12,
  /**
   * The height of the sleeper's core over the opening's middle: with the dock at y 1.3, 1.36 over the floor, a little
   * under the player's eye.
   */
  core: 0.06,
};

const spec = (room) => room.cfg.decor?.dock;

/** Where the dock is: the middle of its opening on the wall's face, room-local, with `rotY`. Null without one. */
export function dockPlace(room) {
  return spec(room) ? wallPlace(room, spec(room)) : null;
}

/** The box the frame takes, room-local `{ min, max }`, for the room's dressing to keep clear of. Null without one. */
export function dockBox(room) {
  const { width, height, frame, depth } = DOCK;
  return spec(room) ? wallBox(room, spec(room), width / 2 + frame, height / 2 + frame, depth) : null;
}

/** The hole through the wall's whole thickness, `{ min, max }` in world metres like the walls. Null without one. */
export function dockOpening(room) {
  return spec(room) ? wallOpening(room, spec(room), DOCK.width, DOCK.height) : null;
}
