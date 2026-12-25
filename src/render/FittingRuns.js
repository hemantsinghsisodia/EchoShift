import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { KIT_KINDS } from './PropKit.js';

/** The pipe runs and cable trays of a room (see RoomFittings) as one geometry in the kit's vertex format. */

const LOOK = { metal: KIT_KINDS.Kit_Metal, paint: KIT_KINDS.Kit_Paint, brass: KIT_KINDS.Kit_Brass, steel: KIT_KINDS.Kit_Steel };

const UP = new THREE.Vector3(0, 1, 0);

/** A round bar from one point to another, shaded a little darker underneath as the kit's baked parts are. */
function pipeGeometry({ from, to, r, look, sides }) {
  const a = new THREE.Vector3(...from);
  const b = new THREE.Vector3(...to);
  const along = b.clone().sub(a);
  // A pipe's ends are inside its fittings; only a collar's can be seen.
  const geo = new THREE.CylinderGeometry(r, r, along.length(), sides, 1, look !== 'brass');
  geo.deleteAttribute('uv');
  geo.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, along.normalize()));
  geo.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  const normal = geo.getAttribute('normal');
  const kinds = new Float32Array(normal.count).fill(LOOK[look]);
  const shade = new Float32Array(normal.count);
  for (let i = 0; i < normal.count; i++) shade[i] = 0.86 + 0.14 * normal.getY(i);
  geo.setAttribute('aKind', new THREE.BufferAttribute(kinds, 1));
  geo.setAttribute('aShade', new THREE.BufferAttribute(shade, 1));
  return geo;
}

function partAt(kit, { name, at, yaw, roll, size }) {
  const source = kit.geometry(name);
  if (!source) return null;
  const turn = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, yaw, roll, 'YXZ'));
  const scale = new THREE.Vector3(...(Array.isArray(size) ? size : [size, size, size]));
  return source.clone().applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(...at), turn, scale));
}

/** Room-local, like the plan. Null when there is nothing to draw. */
export function buildRunGeometry(kit, elements) {
  const parts = elements.map((e) => (e.kind === 'pipe' ? pipeGeometry(e) : partAt(kit, e))).filter(Boolean);
  if (!parts.length) return null;
  const geo = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  return geo;
}
