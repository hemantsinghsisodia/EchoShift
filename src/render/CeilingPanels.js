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
