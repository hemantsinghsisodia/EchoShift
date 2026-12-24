import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { COLORS } from '../core/config.js';

const ACCENT = {
  blue: [COLORS.blue, COLORS.purple],
  purple: [COLORS.purple, COLORS.blue],
  white: [COLORS.white, COLORS.cyan],
};

/** A room's accent colours: the first for its sign, the second for the lit edges of its benches and ledges. */
export const accentColors = (accent) => ACCENT[accent] ?? ACCENT.blue;

/** An RGBA8 texture of bytes, read with linear filtering. */
export function dataTexture(data, width, height) {
  const t = new THREE.DataTexture(data, width, height);
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

/** A mesh of a shared geometry, scaled to size. */
export const mesh = (geo, mat, sx = 1, sy = 1, sz = 1) => {
  const m = new THREE.Mesh(geo, mat);
  m.scale.set(sx, sy, sz);
  return m;
};

/** The kit, if it has every part in `names`; else null, and the view is built from primitives. */
export const kitFor = (ctx, ...names) => (ctx.kit && names.every((n) => ctx.kit.has(n)) ? ctx.kit : null);

/** A solid kit part: its own colours come from the kit material. */
export const kitMesh = (ctx, geometry) => new THREE.Mesh(geometry, ctx.kitMaterial);

const UP = new THREE.Vector3(0, 1, 0);

/** A copy of `geometry` scaled, then turned by `ry` about the vertical, then moved. */
export function placed(geometry, { x = 0, y = 0, z = 0, ry = 0, sx = 1, sy = 1, sz = 1 } = {}) {
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromAxisAngle(UP, ry),
    new THREE.Vector3(sx, sy, sz),
  );
  return geometry.clone().applyMatrix4(matrix);
}

/** Parts that move together, as one geometry: one draw call. */
export const merge = (parts) => mergeGeometries(parts, false);
