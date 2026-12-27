import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { downloadProgress } from '../core/LoadProgress.js';

/**
 * hunter.glb (tools/build_hunter.py) as one skinned mesh: every node of the file is a bone, and each vertex follows
 * its node's bone alone, so the whole Hunter is one draw call.
 */

/** Height of the drum's middle over the floor. */
export const CORE_HEIGHT = 1.17;

/** Part numbers in the vertex colour's blue byte. */
export const HUNTER_PART = { plate: 0, edge: 64, steel: 128, glow: 191, lens: 255 };

/** The front pair of each side: their edges make the closed slit. */
const FACE_BLADES = ['blade_1', 'blade_2', 'blade_5', 'blade_6'];
/** Glowing vertices of the face closer to the middle than this (m) are the slit's two sides. */
const SLIT_REACH = 0.0045;
/**
 * How far behind the rest the face opens, so that the flanks and rear blades can breathe while the slit stays one
 * line.
 */
export const FACE_LAG = 0.04;
/** By how much the shutters shrink as they fold, which keeps them inside the drum. */
const SHUTTER_SHRINK = 0.5;

let template = null;
let pending = null;

/**
 * Loads the model once. The view keeps its plain shape until this resolves, and if the file fails to load.
 * `onProgress(fraction)` follows the download.
 */
export function loadHunterModel(onProgress) {
  if (template) return Promise.resolve(true);
  if (pending) return pending;
  pending = new Promise((resolve) => {
    new GLTFLoader().load(
      import.meta.env.BASE_URL + 'models/hunter.glb',
      (gltf) => {
        try {
          template = prepare(gltf.scene);
        } catch (error) {
          console.warn(`hunter.glb: ${error.message}`);
        }
        resolve(template !== null);
      },
      downloadProgress(onProgress),
      () => resolve(false),
    );
  });
  return pending;
}

export function hunterModelReady() {
  return template !== null;
}

/**
 * A fresh rig, or null before the model has loaded: `mesh` (closed, standing on the floor, facing -Z), `parts` (every
 * bone that swings open, with its two rotations) and `tail` (top to tip, each with its curl in `userData.open`).
 * The geometry is shared between rigs; dispose of the skeleton only.
 */
export function buildHunterRig(material) {
  if (!template) return null;
  const bones = template.nodes.map((node) => {
    const bone = new THREE.Bone();
    bone.name = node.name;
    bone.position.copy(node.position);
    return bone;
  });
  const mesh = new THREE.SkinnedMesh(template.geometry, material);
  mesh.name = 'hunter';
  template.nodes.forEach((node, i) => (node.parent < 0 ? mesh : bones[node.parent]).add(bones[i]));
  mesh.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton(bones));
  // Fixed round every pose: three would take it from the pose it first sees, and cull the open blades at the edges.
  mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, CORE_HEIGHT, 0), 1.15);
  const parts = [];
  const tail = [];
  template.nodes.forEach((node, i) => {
    if (node.name.startsWith('tail_')) {
      bones[i].userData.open = node.open.clone();
      tail.push(bones[i]);
    } else if (node.open) {
      parts.push({ name: node.name, bone: bones[i], closed: new THREE.Quaternion(), open: node.open.clone() });
    }
  });
  return { mesh, parts, tail };
}

const smooth = (a, b, x) => {
  const k = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return k * k * (3 - 2 * k);
};

/**
 * Swings the parts to `open` (0 closed, 1 open; a little over 1 for the snap's overshoot, which only the blades take).
 */
export function poseRig(rig, open) {
  const face = Math.max(0, (open - FACE_LAG) / (1 - FACE_LAG));
  for (let i = 0; i < rig.parts.length; i++) {
    const { name, bone, closed, open: turned } = rig.parts[i];
    const shutter = name.startsWith('shutter_');
    let t = open;
    if (shutter) t = Math.min(face, 1);
    else if (name.startsWith('fin_')) t = Math.min(open, 1);
    else if (FACE_BLADES.includes(name)) t = face;
    bone.quaternion.slerpQuaternions(closed, turned, t);
    if (shutter) bone.scale.setScalar(1 - SHUTTER_SHRINK * smooth(0.25, 0.8, open));
  }
}

const swing = new THREE.Euler();
const bend = new THREE.Quaternion();
const rest = new THREE.Quaternion();

/**
 * Curls the tail (0 hanging, 1 as it is open) and adds how each link trails: `trail` holds a pitch and a roll (rad)
 * per link.
 */
export function poseTail(rig, curl, trail = null) {
  for (let i = 0; i < rig.tail.length; i++) {
    const bone = rig.tail[i];
    bone.quaternion.slerpQuaternions(rest, bone.userData.open, Math.min(1, curl));
    if (trail) bone.quaternion.multiply(bend.setFromEuler(swing.set(trail[i * 2], 0, trail[i * 2 + 1])));
  }
}

/** Every node of the file, parents before children, and all their geometry merged in the closed pose. */
function prepare(scene) {
  scene.updateMatrixWorld(true);
  const nodes = [];
  const geometries = [];
  const at = new THREE.Vector3();
  scene.traverse((mesh) => {
    if (!mesh.isMesh) return;
    const open = mesh.userData.open;
    nodes.push({
      name: mesh.name,
      parent: nodes.findIndex((n) => n.name === mesh.parent?.name),
      position: mesh.position.clone(),
      open: open ? new THREE.Quaternion().fromArray(open) : null,
    });
    geometries.push(partGeometry(mesh.geometry, at.setFromMatrixPosition(mesh.matrixWorld), nodes.length - 1, mesh.name));
  });
  const has = (prefix) => nodes.filter((n) => n.name.startsWith(prefix) && (prefix === 'core' || n.open)).length;
  if (has('core') !== 1 || has('blade_') !== 8 || has('tail_') < 1) throw new Error('parts are missing');
  return { nodes, geometry: mergeGeometries(geometries) };
}

/**
 * One node's geometry, moved to where it sits closed and tied to its bone. Adds `aPaint` (the file's vertex colour:
 * baked shade, red light, part) and `aFlags` (which side of the slit a vertex is on, -1, 0 or 1; then 1 on a
 * shutter, -1 on the core).
 */
function partGeometry(source, at, bone, name) {
  const position = source.getAttribute('position');
  const normal = source.getAttribute('normal');
  const color = source.getAttribute('color');
  const count = position.count;
  const places = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const paint = new Uint8Array(count * 3);
  const skinIndex = new Uint8Array(count * 4);
  const skinWeight = new Uint8Array(count * 4);
  const flags = new Float32Array(count * 2);
  const shutter = name.startsWith('shutter_');
  const face = shutter || FACE_BLADES.includes(name);
  for (let i = 0; i < count; i++) {
    const x = position.getX(i) + at.x;
    const z = position.getZ(i) + at.z;
    places.set([x, position.getY(i) + at.y, z], i * 3);
    normals.set([normal.getX(i), normal.getY(i), normal.getZ(i)], i * 3);
    paint.set([color.getX(i) * 255, color.getY(i) * 255, color.getZ(i) * 255].map(Math.round), i * 3);
    skinIndex[i * 4] = bone;
    skinWeight[i * 4] = 255;
    if (face && paint[i * 3 + 2] === HUNTER_PART.glow && Math.abs(x) < SLIT_REACH && z < 0) flags[i * 2] = Math.sign(x);
    if (shutter) flags[i * 2 + 1] = 1;
    else if (name === 'core') flags[i * 2 + 1] = -1;
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(source.index.clone());
  out.setAttribute('position', new THREE.BufferAttribute(places, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setAttribute('aPaint', new THREE.BufferAttribute(paint, 3, true));
  out.setAttribute('aFlags', new THREE.BufferAttribute(flags, 2));
  out.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
  out.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4, true));
  return out;
}
