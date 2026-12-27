import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { downloadProgress } from '../core/LoadProgress.js';

/** Metres per unit of echo.glb. A constant, so reshaping the suit never changes the stride. */
export const ECHO_SCALE = 1.75 / 4.8966;

/** Part numbers tools/build_echo.py bakes into the suit's vertex colour. */
export const ECHO_KIND = { suit: 0, armour: 1, line: 2, visor: 3, lens: 4, trim: 5 };

let template = null;
let clips = null;
let pending = null;

/**
 * Loads the Echo once: its suit on the CC0 Quaternius skeleton and clips. The game keeps the
 * procedural body until this resolves, and if the file fails to load. `onProgress(fraction)` follows the download.
 */
export function loadEchoModel(onProgress) {
  if (template) return Promise.resolve(true);
  if (pending) return pending;
  pending = new Promise((resolve) => {
    new GLTFLoader().load(
      import.meta.env.BASE_URL + 'models/echo.glb',
      (gltf) => {
        template = normalize(gltf.scene);
        clips = {
          idle: clipNamed(gltf.animations, 'idle'),
          walk: clipNamed(gltf.animations, 'walk'),
          run: clipNamed(gltf.animations, 'run'),
          jump: clipNamed(gltf.animations, 'jump'),
        };
        resolve(true);
      },
      downloadProgress(onProgress),
      () => resolve(false),
    );
  });
  return pending;
}

export function echoModelReady() {
  return template != null && clips?.idle != null;
}

/** A fresh rig. SkeletonUtils.clone keeps skinning intact; plain clone() does not. */
export function cloneEchoModel() {
  if (!echoModelReady()) return null;
  return { rig: SkeletonUtils.clone(template), clips };
}

/**
 * Splits the suit's packed vertex colour into the attributes the Echo material reads: `aKind`, `aShade`, `aLine`
 * (distance along a circuit line) and `aRim` (1 on the outer edge of a plate's chamfer). Also adds `aSmooth`, the
 * normal with hard edges smoothed over, and notes where the device's lens sits (`userData.lens`: its middle and radius
 * in the rest pose).
 */
export function prepareSuit(geometry) {
  const packed = geometry.getAttribute('color');
  if (!packed || geometry.getAttribute('aKind')) return geometry;
  const count = packed.count;
  const kind = new Float32Array(count);
  const shade = new Float32Array(count);
  const line = new Float32Array(count);
  const rim = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    kind[i] = Math.round(packed.getX(i) * 255);
    shade[i] = packed.getY(i);
    line[i] = packed.getZ(i);
    rim[i] = 1 - packed.getW(i);
  }
  geometry.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
  geometry.setAttribute('aShade', new THREE.BufferAttribute(shade, 1));
  geometry.setAttribute('aLine', new THREE.BufferAttribute(line, 1));
  geometry.setAttribute('aRim', new THREE.BufferAttribute(rim, 1));
  geometry.setAttribute('aSmooth', smoothNormals(geometry));
  geometry.deleteAttribute('color');
  geometry.userData.lens = discOf(geometry, kind, ECHO_KIND.lens);
  return geometry;
}

/** The attributes of `prepareSuit` for a plain shape, all one kind of part: what the procedural body wears. */
export function markPart(geometry, kind) {
  const count = geometry.getAttribute('position').count;
  geometry.setAttribute('aKind', new THREE.BufferAttribute(new Float32Array(count).fill(kind), 1));
  geometry.setAttribute('aShade', new THREE.BufferAttribute(new Float32Array(count).fill(1), 1));
  geometry.setAttribute('aLine', new THREE.BufferAttribute(new Float32Array(count), 1));
  geometry.setAttribute('aRim', new THREE.BufferAttribute(new Float32Array(count), 1));
  geometry.setAttribute('aSmooth', smoothNormals(geometry));
  return geometry;
}

/** One normal per place, shared by the vertices that meet there, so the inflated outline has no cracks. */
function smoothNormals(geometry) {
  const position = geometry.getAttribute('position');
  const normal = geometry.getAttribute('normal');
  const sums = new Map();
  const mine = [];
  for (let i = 0; i < position.count; i++) {
    const key = `${position.getX(i).toFixed(4)},${position.getY(i).toFixed(4)},${position.getZ(i).toFixed(4)}`;
    let sum = sums.get(key);
    if (!sum) sums.set(key, (sum = new THREE.Vector3()));
    sum.x += normal.getX(i);
    sum.y += normal.getY(i);
    sum.z += normal.getZ(i);
    mine.push(sum);
  }
  const out = new Float32Array(position.count * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) v.copy(mine[i]).normalize().toArray(out, i * 3);
  return new THREE.BufferAttribute(out, 3);
}

/** Middle and radius, seen from the front, of the vertices of one kind. */
function discOf(geometry, kinds, kind) {
  const position = geometry.getAttribute('position');
  const points = [];
  for (let i = 0; i < position.count; i++) {
    if (kinds[i] === kind) points.push(new THREE.Vector3().fromBufferAttribute(position, i));
  }
  const centre = points.reduce((sum, p) => sum.add(p), new THREE.Vector3()).divideScalar(points.length || 1);
  const radius = points.reduce((most, p) => Math.max(most, Math.hypot(p.x - centre.x, p.y - centre.y)), 0);
  return { x: centre.x, y: centre.y, z: centre.z, r: radius || 1 };
}

function normalize(scene) {
  scene.traverse((node) => {
    if (node.isMesh) prepareSuit(node.geometry);
  });
  // The soles are modelled at the origin. The toes point +Z in the file, the game faces -Z.
  scene.scale.setScalar(ECHO_SCALE);
  scene.rotation.y = Math.PI;
  scene.updateMatrixWorld(true);
  return scene;
}

function clipNamed(animations, want) {
  const tail = (name) => name.split('|').pop().toLowerCase();
  return (
    animations.find((clip) => {
      const name = tail(clip.name);
      if (want === 'run') return name.endsWith('run');
      if (want === 'jump') return name.endsWith('jump') && !name.includes('running');
      return name.endsWith(want);
    }) ?? null
  );
}
