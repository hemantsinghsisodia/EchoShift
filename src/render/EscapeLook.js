/**
 * The way out through the skylight once the player has escaped: while the screen fades to white the view tips up at the
 * glazing, rises through the shaft and out between its bars, and comes to rest just past them, so that open sky is all
 * there is behind the results. It only moves what is drawn: the input's look, the simulation and the audio listener keep the player's own.
 */
export const ESCAPE_LOOK = {
  /** Seconds after the escape before the view starts to move, and how long it takes. */
  delay: 0.1,
  time: 1.5,
  /** When it starts to rise, and how long that takes (s): it is there before the results open on it. */
  rise: { delay: 0.25, time: 1.5 },
  /** How far past the glazing it stops (m), clear of the bars and short of the sky (SKYLIGHT.sky). */
  past: 0.2,
  /** How far past the glazing the point is that it looks at on the way (m). */
  aim: 1.2,
  /** The furthest it tips up (rad): straight up, the glazing would turn with the smallest step aside. */
  maxPitch: (84 * Math.PI) / 180,
  /** With the eye this close under the middle there is no way to turn toward: the yaw stays (m). */
  axis: 0.25,
};

/** `angle` brought into -π..π. */
const wrap = (angle) => angle - 2 * Math.PI * Math.round(angle / (2 * Math.PI));

/** The share done (0..1) of something that starts at `delay` and takes `time`, eased at both ends. */
function eased(seconds, { delay, time }) {
  const t = Math.min(1, Math.max(0, (seconds - delay) / time));
  return t * t * (3 - 2 * t);
}

/**
 * The `{ yaw, pitch, eye }` to draw with, `seconds` after the escape: from the player's own `look` and `eye` to a place
 * just past the middle of the glazing of `place` (see skylightPlace), looking up all the way. The player's own
 * look, and no `eye`, without a skylight.
 */
export function escapeLook(seconds, look, eye, place) {
  const k = eased(seconds, ESCAPE_LOOK);
  if (!place || k === 0) return { yaw: look.yaw, pitch: look.pitch };
  const up = eased(seconds, ESCAPE_LOOK.rise);
  // In under the opening sooner than up to it, to keep clear of its rim from anywhere.
  const across = 1 - (1 - up) ** 2;
  const dx = place.x - eye.x;
  const dz = place.z - eye.z;
  const along = Math.hypot(dx, dz);
  const y = eye.y + (place.top + ESCAPE_LOOK.past - eye.y) * up;
  const pitch = Math.min(ESCAPE_LOOK.maxPitch, Math.atan2(place.top + ESCAPE_LOOK.aim - y, along * (1 - across)));
  // Yaw 0 looks down -z (see Renderer).
  const turn = along < ESCAPE_LOOK.axis ? 0 : wrap(Math.atan2(-dx, -dz) - look.yaw);
  return {
    yaw: look.yaw + turn * k,
    pitch: look.pitch + (pitch - look.pitch) * k,
    eye: { x: eye.x + dx * across, y, z: eye.z + dz * across },
  };
}

/** Counts the real time since the escape, frame by frame, and starts over as soon as the game is not escaped. */
export class EscapeLookUp {
  constructor() {
    this.seconds = 0;
  }

  /** The look to draw this frame: `look` itself unless escaped. */
  update(dt, escaped, look, eye, place) {
    if (!escaped) {
      this.seconds = 0;
      return look;
    }
    this.seconds += dt;
    return escapeLook(this.seconds, look, eye, place);
  }
}
