import * as THREE from 'three';

/**
 * The round skylight a room has when its config gives `decor.skylight: { x, z, radius }`: where it is, its sizes, and the
 * hole in the drawn ceiling under it. The room itself is not changed, and neither is what a player can do in it. See
 * SkylightView for the shaft and the sky seen through the hole.
 */
export const SKYLIGHT = {
  /** How far the collar round the opening reaches past it (m): the ceiling lamps' corners are a little further out. */
  collar: 0.17,
  /** How high the shaft runs over the ceiling to the steel frame, past which is the sky (m). */
  depth: 2.4,
  /**
   * The sky: how far over the frame it hangs, and its radius (m). It looks infinitely far off whatever these are: there
   * is only to be some of it wherever the frame lets the eye through, and room for the way out (see EscapeLook).
   */
  sky: { over: 0.6, radius: 4 },
  /** How much wider than the opening, each way, the square is that is cut out of the ceiling's boxes (m). */
  cut: 0.01,
  /** Sides of the circle: the ceiling's hole and the shaft share them. */
  segments: 64,
  /** The light beam under it: its radius at the opening and on the floor (m), and its strength. */
  beam: { top: 1.25, bottom: 1.95, intensity: 0.22 },
};

export const skylightSpec = (cfg) => cfg.decor?.skylight ?? null;

/** Where the skylight is, in world metres: its middle, the ceiling's height `y`, the frame's height `top`. Or null. */
export function skylightPlace(room) {
  const spec = skylightSpec(room.cfg);
  if (!spec) return null;
  return { x: room.origin.x + spec.x, z: room.origin.z + spec.z, y: room.h, top: room.h + SKYLIGHT.depth, radius: spec.radius };
}

/** What the collar takes of the ceiling, room-local, for the room's dressing to keep clear of. Null without one. */
export function skylightFootprint(cfg) {
  const spec = skylightSpec(cfg);
  if (!spec) return null;
  const reach = spec.radius + SKYLIGHT.collar;
  return { minX: spec.x - reach, maxX: spec.x + reach, minZ: spec.z - reach, maxZ: spec.z + reach };
}

/** The square to cut out of a ceiling box, `{ min, max }` in world metres, `thick` upward from the ceiling. Or null. */
export function skylightCut(room, thick) {
  const place = skylightPlace(room);
  if (!place) return null;
  const half = place.radius + SKYLIGHT.cut;
  return { min: [place.x - half, place.y, place.z - half], max: [place.x + half, place.y + thick, place.z + half] };
}

/** The rim of the opening as (x, z): from +z toward +x, which is the way round that three's cylinders go. */
export function rimPoints(radius, segments = SKYLIGHT.segments) {
  return Array.from({ length: segments }, (_, i) => {
    const a = (i / segments) * Math.PI * 2;
    return [radius * Math.sin(a), radius * Math.cos(a)];
  });
}

/** A flat piece at y = 0 that faces down, from (x, z) points and the triangles between them. */
function flat(points, index) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(points.flatMap(([x, z]) => [x, 0, z]), 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(points.flatMap(() => [0, -1, 0]), 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(points.flat(), 2));
  geometry.setIndex(index);
  return geometry;
}

/** The ceiling between the round opening and the square cut of half width `half`, round the origin. */
export function spandrelGeometry(radius, half) {
  const inner = rimPoints(radius);
  // The same ways out from the middle, as far as the square's side. An eighth of the circle is a corner of it.
  const outer = rimPoints(1).map(([x, z]) => {
    const scale = half / Math.max(Math.abs(x), Math.abs(z));
    return [x * scale, z * scale];
  });
  const n = inner.length;
  const index = inner.flatMap((_, i) => {
    const j = (i + 1) % n;
    return [i, n + j, n + i, i, j, n + j];
  });
  return flat([...inner, ...outer], index);
}

/** The round of ceiling that closes the opening until there is a skylight to see through it. */
export function lidGeometry(radius) {
  const rim = rimPoints(radius);
  const n = rim.length;
  return flat([[0, 0], ...rim], rim.flatMap((_, i) => [0, 1 + ((i + 1) % n), 1 + i]));
}
