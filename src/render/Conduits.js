/** The floor conduits that wire a room's puzzle together. Where they run is shared by their drawing and the wall steel. */

/** A conduit's width (m). */
export const CONDUIT_WIDTH = 0.07;
/** Shorter than this and a leg is left out (m). */
const MIN_LEG = 0.05;

/**
 * One route per source and target, from the source to what it powers: along x, then along z. Each is
 * `{ src, legs }`, the legs `[x0, z0, x1, z1]` in world metres.
 */
export function conduitRoutes(room) {
  const routes = [];
  for (const target of room.objects) {
    for (const ref of target.condRefs) {
      const sources = ref === 'room.complete' ? room.nodes.filter((n) => n.objective) : [room.byId[ref]];
      for (const src of sources) {
        if (!src || src === target) continue;
        const a = src.pos;
        const b = target.pos;
        const legs = [
          [a.x, a.z, b.x, a.z],
          [b.x, a.z, b.x, b.z],
        ].filter(([x0, z0, x1, z1]) => Math.hypot(x1 - x0, z1 - z0) >= MIN_LEG);
        routes.push({ src, legs });
      }
    }
  }
  return routes;
}
