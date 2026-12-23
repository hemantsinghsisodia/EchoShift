import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';

/** Metres per unit of echo.glb. A constant, so reshaping the suit never changes the stride. */
export const ECHO_SCALE = 1.75 / 4.8966;

/** Part numbers tools/build_echo.py bakes into the suit's vertex colour. */
export const ECHO_KIND = { suit: 0, armour: 1, line: 2, visor: 3, lens: 4, trim: 5 };

let template = null;
let clips = null;
let circuits = null;
let pending = null;

/**
 * Loads the Echo once: its suit on the CC0 Quaternius skeleton and clips. The game keeps the
 * procedural body until this resolves, and if the file fails to load.
 */
export function loadEchoModel() {
  if (template) return Promise.resolve(true);
  if (pending) return pending;
  pending = new Promise((resolve) => {
    const loader = new GLTFLoader();
    const model = new Promise((done) => {
      loader.load(
        import.meta.env.BASE_URL + 'models/echo.glb',
        (gltf) => {
          template = normalize(gltf.scene);
          clips = {
            idle: clipNamed(gltf.animations, 'idle'),
            walk: clipNamed(gltf.animations, 'walk'),
            run: clipNamed(gltf.animations, 'run'),
            jump: clipNamed(gltf.animations, 'jump'),
          };
          done(true);
        },
        undefined,
        () => done(false),
      );
    });
    const mask = new Promise((done) => {
      new THREE.TextureLoader().load(
        import.meta.env.BASE_URL + 'textures/echo_circuits.webp',
        (tex) => {
          tex.colorSpace = THREE.NoColorSpace;
          tex.flipY = true;
          circuits = tex;
          done();
        },
        undefined,
        () => done(),
      );
    });
    Promise.all([model, mask]).then(([ok]) => resolve(ok));
  });
  return pending;
}

export function echoModelReady() {
  return template != null && clips?.idle != null;
}

/** Circuit-line mask baked with the suit. Null until the texture load finishes. */
export function echoCircuitMap() {
  return circuits;
}

/** A fresh rig. SkeletonUtils.clone keeps skinning intact; plain clone() does not. */
export function cloneEchoModel() {
  if (!echoModelReady()) return null;
  return { rig: SkeletonUtils.clone(template), clips };
}

/**
 * Splits the suit's packed vertex colour into `aKind`, `aShade` and `aLine` (distance along a
 * circuit line), and leaves in `color` the plate, trim and glow masks the Echo material reads.
 */
export function prepareSuit(geometry) {
  const packed = geometry.getAttribute('color');
  if (!packed || geometry.getAttribute('aKind')) return geometry;
  const count = packed.count;
  const kind = new Float32Array(count);
  const shade = new Float32Array(count);
  const line = new Float32Array(count);
  const mask = new Float32Array(count * 3);
  const { armour, line: circuit, lens, trim } = ECHO_KIND;
  for (let i = 0; i < count; i++) {
    const k = Math.round(packed.getX(i) * 255);
    kind[i] = k;
    shade[i] = packed.getY(i);
    line[i] = packed.getZ(i);
    mask[i * 3] = k === armour || k === trim ? shade[i] : 0;
    mask[i * 3 + 1] = k === circuit ? 1 : 0;
    mask[i * 3 + 2] = k === lens ? 1 : k === circuit ? 0.45 : 0;
  }
  geometry.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
  geometry.setAttribute('aShade', new THREE.BufferAttribute(shade, 1));
  geometry.setAttribute('aLine', new THREE.BufferAttribute(line, 1));
  geometry.setAttribute('color', new THREE.BufferAttribute(mask, 3));
  return geometry;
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
