/** Lamp size (m), long side along x. */
const LAMP_W = 2.4;
const LAMP_D = 1.2;
/** About this far between lamp centres (m). */
const PITCH_X = 5;
const PITCH_Z = 4;
/** Lamps keep at least this far inside the walls, so their light never crowds a corner. */
const MARGIN = 0.6;

/**
 * Where the ceiling lamps go in a room: an even, centred grid with at least one lamp, shrunk to fit small rooms.
 * Pure layout (no Three.js): `bounds` is `{ minX, maxX, minZ, maxZ }`; each lamp is `{ x, z, w, d }` in metres,
 * `w` along x and `d` along z.
 */
export function ceilingPanels({ minX, maxX, minZ, maxZ }) {
  const cols = Math.max(1, Math.round((maxX - minX) / PITCH_X));
  const rows = Math.max(1, Math.round((maxZ - minZ) / PITCH_Z));
  const cellX = (maxX - minX) / cols;
  const cellZ = (maxZ - minZ) / rows;
  const w = Math.min(LAMP_W, cellX - 2 * MARGIN);
  const d = Math.min(LAMP_D, cellZ - 2 * MARGIN);
  const lamps = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      lamps.push({ x: minX + (col + 0.5) * cellX, z: minZ + (row + 0.5) * cellZ, w, d });
    }
  }
  return lamps;
}

/** A corridor's single lamp, long side along the way through. */
export function corridorLamp({ x, z0, z1 }) {
  return { x, z: (z0 + z1) / 2, w: 1.2, d: 1.8 };
}

/** A light this close to a white wall burns a hot spot into it (m). */
const LIGHT_CLEARANCE = 1.2;
const NUDGE_STEP = 0.25;
const NUDGE_REACH = 4;

/**
 * The nearest spot to `(x, z)`, inside `bounds`, that keeps its clearance from every box in `boxes`
 * (`{ min: [x, y, z], max: [x, y, z] }`). Returns the given spot when it is already clear, or when nothing nearby is.
 */
export function clearOfWalls(x, z, boxes, { minX, maxX, minZ, maxZ }) {
  const clear = (px, pz) =>
    px >= minX + LIGHT_CLEARANCE && px <= maxX - LIGHT_CLEARANCE && pz >= minZ + LIGHT_CLEARANCE && pz <= maxZ - LIGHT_CLEARANCE &&
    boxes.every((b) => Math.hypot(Math.max(b.min[0] - px, 0, px - b.max[0]), Math.max(b.min[2] - pz, 0, pz - b.max[2])) >= LIGHT_CLEARANCE);
  if (clear(x, z)) return { x, z };
  const n = Math.round(NUDGE_REACH / NUDGE_STEP);
  let best = null;
  for (let i = -n; i <= n; i++) {
    for (let j = -n; j <= n; j++) {
      const dx = i * NUDGE_STEP;
      const dz = j * NUDGE_STEP;
      const cost = dx * dx + dz * dz;
      if ((!best || cost < best.cost) && clear(x + dx, z + dz)) best = { x: x + dx, z: z + dz, cost };
    }
  }
  return best ? { x: best.x, z: best.z } : { x, z };
}
