import * as THREE from 'three';
import { COLORS } from '../core/config.js';
import { isReactor } from './ReactorView.js';
import { skylightPlace } from './Skylight.js';

/**
 * Where a room's god rays come from, or null for rooms with none. The escape chamber shines from
 * the skylight over its exit beam; reactor-themed rooms shine from their objective energy node.
 * `radius` is the glowing disc/sphere radius in metres; `strength` scales how much of the rays are blended in.
 */
export function pickGodRaySource(room) {
  if (room.kind === 'escape') {
    // With a skylight the disc is up in the shaft, past the glazing bars and short of the sky.
    const sky = skylightPlace(room);
    if (sky) return { shape: 'disc', x: sky.x, y: sky.top + 0.04, z: sky.z, radius: sky.radius - 0.05, color: COLORS.white, strength: 0.2 };
    return { shape: 'disc', x: room.origin.x, y: room.h - 0.12, z: room.origin.z, radius: 1.0, color: COLORS.white, strength: 0.28 };
  }
  const core = room.objects.find((o) => isReactor(o, room));
  if (core) return { shape: 'sphere', x: core.pos.x, y: core.pos.y + 1.5, z: core.pos.z, radius: 0.36, color: COLORS.amber, strength: 0.7 };
  return null;
}

/**
 * Mesh for the GodRaysEffect to render as its light mask. It is never added to the scene: the
 * effect draws it on its own, depth-tested against the real scene so walls and props occlude it.
 */
export function createGodRayMesh(geos, spec) {
  const mat = new THREE.MeshBasicMaterial({ color: spec.color, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(spec.shape === 'disc' ? geos.disc : geos.sphere, mat);
  mesh.scale.setScalar(spec.radius * 2);
  mesh.position.set(spec.x, spec.y, spec.z);
  if (spec.shape === 'disc') mesh.rotation.x = Math.PI / 2;
  mesh.frustumCulled = false;
  mesh.userData.strength = spec.strength ?? 1;
  // The effect reads the mesh's matrix without refreshing it, and an unparented mesh is never updated by a render.
  mesh.updateMatrixWorld(true);
  return mesh;
}
