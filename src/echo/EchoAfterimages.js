import * as THREE from 'three';
import { NO_REFLECTION_LAYER } from '../render/FloorReflector.js';

/** Poses remembered per second, and how many: enough for the oldest image at any frame rate. */
const RATE = 30;
const KEPT = 12;
/** How long ago each image shows, and how strongly (a single layer of it: plates over suit add up to more). */
const IMAGES = {
  2: [{ delay: 0.12, opacity: 0.34 }, { delay: 0.24, opacity: 0.17 }],
  1: [{ delay: 0.14, opacity: 0.3 }],
};
/** Metres a second above which images show, and the seconds they take to come and go. */
const MOVING = 0.6;
const APPEAR = 0.15;
const VANISH = 0.18;
/** A move this long between two frames is a jump, not a step. */
const JUMP = 1;
/** Before the body's passes (EchoView), so the figure is always drawn over its own images. */
const ORDER = -3;

const GHOST_VERTEX = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>
attribute float aKind;
attribute vec3 aSmooth;
varying float vKind;
varying float vGrazing;
varying float vHeight;

void main() {
  vec3 smoothNormal = aSmooth;
  vec3 objectNormal = normal;
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #ifdef USE_SKINNING
    smoothNormal = (skinMatrix * vec4(aSmooth, 0.0)).xyz;
  #endif
  vec3 transformed = position;
  #include <skinning_vertex>
  vec4 w = modelMatrix * vec4(transformed, 1.0);
  vec3 S = normalize(mat3(modelMatrix) * smoothNormal);
  vGrazing = 1.0 - clamp(abs(dot(S, normalize(cameraPosition - w.xyz))), 0.0, 1.0);
  vKind = aKind;
  vHeight = w.y;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const GHOST_FRAGMENT = /* glsl */ `
uniform vec3 uPale;
uniform vec3 uLine;
uniform float uOpacity;
varying float vKind;
varying float vGrazing;
varying float vHeight;

void main() {
  int kind = int(vKind + 0.5);
  vec3 col = uPale;
  float a = uOpacity;
  if (kind == 0) a *= 0.8;
  if (kind == 2 || kind == 4) {
    col = uLine;
    a *= 2.0;
  }
  if (kind == 3) col = uPale * 0.7;
  float edge = smoothstep(0.5, 0.95, vGrazing);
  col = mix(col, uLine, edge * 0.5);
  // Broken into fine rows, fading out before they could shimmer.
  float rows = vHeight * 30.0;
  float fine = 1.0 - smoothstep(0.2, 0.45, fwidth(rows));
  a *= 1.0 + 0.25 * sin(rows * 6.2831853) * fine;
  gl_FragColor = vec4(col, min(1.0, a * (1.0 + edge)));
}
`;

const STREAK_VERTEX = /* glsl */ `
attribute float aFade;
varying float vFade;
void main() {
  vFade = aFade;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const STREAK_FRAGMENT = /* glsl */ `
uniform vec3 uLine;
uniform float uOpacity;
varying float vFade;
void main() {
  gl_FragColor = vec4(uLine, vFade * uOpacity);
}
`;

/**
 * Thin horizontal lines trailing behind a figure that moves along +z, from just inside its back to a little beyond:
 * each a quad standing on edge, clear at its far end.
 */
function streakGeometry() {
  const lines = 16;
  const position = new Float32Array(lines * 4 * 3);
  const fade = new Float32Array(lines * 4);
  const index = [];
  for (let i = 0; i < lines; i++) {
    // Spread over the figure by a fixed scramble, so the lines never line up into a pattern.
    const a = (i * 0.618034) % 1;
    const b = (i * 0.754877) % 1;
    const y = 0.12 + 1.55 * ((i + 0.5) / lines);
    const x = (a - 0.5) * 0.36;
    const near = -0.02 - 0.12 * b;
    const far = near - 0.3 - 0.55 * a;
    const half = 0.0035 + 0.003 * b;
    position.set([x, y - half, near, x, y + half, near, x, y + half, far, x, y - half, far], i * 12);
    fade.set([1, 1, 0, 0], i * 4);
    index.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('aFade', new THREE.BufferAttribute(fade, 1));
  geometry.setIndex(index);
  return geometry;
}

/**
 * Faint copies of an Echo where it was a moment ago. The bone matrices are remembered in world space, and each image
 * is the body's own mesh posed with those of its age, so it stays where the Echo was.
 */
export class EchoAfterimages {
  constructor(rig, look, { count = 2 } = {}) {
    let source = null;
    rig.traverse((node) => {
      if (node.isSkinnedMesh && !source) source = node;
    });
    this.rig = rig;
    this.skeleton = source.skeleton;
    this.group = new THREE.Group();
    const bones = this.skeleton.bones.length;
    this.samples = Array.from({ length: KEPT }, () => ({
      time: 0,
      at: new THREE.Vector3(),
      bones: new Float32Array(bones * 16),
    }));
    this.streaks = streakGeometry();
    const pale = look.base.clone().lerp(look.edge, 0.12);
    this.images = IMAGES[count].map(({ delay, opacity }) => {
      const material = new THREE.ShaderMaterial({
        uniforms: { uPale: { value: pale }, uLine: { value: look.line }, uOpacity: { value: 0 } },
        vertexShader: GHOST_VERTEX,
        fragmentShader: GHOST_FRAGMENT,
        transparent: true,
        depthWrite: false,
      });
      // Bones that are only matrices: with no bind offset, each holds a remembered skinning matrix.
      const posed = this.skeleton.bones.map(() => new THREE.Bone());
      const mesh = new THREE.SkinnedMesh(source.geometry, material);
      mesh.bind(new THREE.Skeleton(posed, posed.map(() => new THREE.Matrix4())), source.bindMatrix);
      mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.65);
      const streaks = new THREE.Mesh(this.streaks, new THREE.ShaderMaterial({
        uniforms: { uLine: { value: look.line }, uOpacity: { value: 0 } },
        vertexShader: STREAK_VERTEX,
        fragmentShader: STREAK_FRAGMENT,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      }));
      for (const part of [mesh, streaks]) {
        // Placed in the world by hand: the Echo's group moves on without them.
        part.matrixAutoUpdate = false;
        part.matrixWorldAutoUpdate = false;
        part.renderOrder = ORDER;
        part.layers.set(NO_REFLECTION_LAYER);
        part.visible = false;
        this.group.add(part);
      }
      return { delay, opacity, mesh, streaks, at: new THREE.Vector3() };
    });
    this._matrix = new THREE.Matrix4();
    this._here = new THREE.Vector3();
    this._last = new THREE.Vector3();
    this._heading = new THREE.Vector3(0, 0, 1);
    this._turn = new THREE.Quaternion();
    this._up = new THREE.Vector3(0, 1, 0);
    this._one = new THREE.Vector3(1, 1, 1);
    this.clear();
  }

  /** Forget the past: the images are gone until there are new poses to show. */
  clear() {
    this.clock = 0;
    this.due = 0;
    this.head = -1;
    this.filled = 0;
    this.strength = 0;
    this.seen = false;
    for (const image of this.images) image.mesh.visible = image.streaks.visible = false;
  }

  /** Call once a frame, with the rig posed. A swap or a freeze drops everything remembered. */
  record(dt, { speed, swapped, frozen }) {
    if (swapped || frozen) {
      this.clear();
      return;
    }
    this.rig.updateWorldMatrix(true, false);
    this._here.setFromMatrixPosition(this.rig.matrixWorld);
    if (this.seen && this._here.distanceTo(this._last) > JUMP) this.clear();
    if (this.seen && speed >= MOVING) {
      this._heading.subVectors(this._here, this._last).setY(0);
      if (this._heading.lengthSq() < 1e-10) this._heading.set(0, 0, 1);
      this._heading.normalize();
    }
    this._last.copy(this._here);
    this.seen = true;
    this.clock += dt;
    const rate = speed >= MOVING ? dt / APPEAR : -dt / VANISH;
    this.strength = THREE.MathUtils.clamp(this.strength + rate, 0, 1);
    if (this.clock < this.due - 1e-6) return;
    this.due = Math.max(this.due + 1 / RATE, this.clock + 0.5 / RATE);
    this.head = (this.head + 1) % KEPT;
    this.filled = Math.min(KEPT, this.filled + 1);
    const sample = this.samples[this.head];
    sample.time = this.clock;
    sample.at.copy(this._here);
    this.rig.updateWorldMatrix(false, true);
    const { bones, boneInverses } = this.skeleton;
    for (let i = 0; i < bones.length; i++) {
      this._matrix.multiplyMatrices(bones[i].matrixWorld, boneInverses[i]).toArray(sample.bones, i * 16);
    }
  }

  /** Pose and show the images. `dissolve` is the Echo's own, 0 to 1. */
  update(dissolve) {
    for (const image of this.images) {
      const opacity = image.opacity * this.strength * dissolve;
      const posed = opacity > 0.004 && this.pose(image, this.clock - image.delay);
      image.mesh.visible = image.streaks.visible = posed;
      image.mesh.material.uniforms.uOpacity.value = posed ? opacity : 0;
      image.streaks.material.uniforms.uOpacity.value = posed ? Math.min(1, opacity * 2.4) : 0;
    }
  }

  /** Sets one image to the pose of `time`, between the two samples round it. False if none is that old. */
  pose(image, time) {
    let newer = null;
    for (let back = 0; back < this.filled; back++) {
      const sample = this.samples[(this.head - back + KEPT) % KEPT];
      if (sample.time > time) {
        newer = sample;
        continue;
      }
      const next = newer ?? sample;
      const span = next.time - sample.time;
      const k = span > 0 ? Math.min(1, (time - sample.time) / span) : 0;
      const bones = image.mesh.skeleton.bones;
      for (let i = 0; i < bones.length; i++) {
        const into = bones[i].matrixWorld.elements;
        for (let e = 0, at = i * 16; e < 16; e++, at++) into[e] = sample.bones[at] + (next.bones[at] - sample.bones[at]) * k;
      }
      image.at.lerpVectors(sample.at, next.at, k);
      image.mesh.boundingSphere.center.set(image.at.x, image.at.y + 1.1, image.at.z);
      // Turned about the upright only: the lines stay level whichever way the Echo goes.
      this._turn.setFromAxisAngle(this._up, Math.atan2(this._heading.x, this._heading.z));
      image.streaks.matrixWorld.compose(image.at, this._turn, this._one);
      return true;
    }
    return false;
  }

  dispose() {
    for (const { mesh, streaks } of this.images) {
      mesh.material.dispose();
      streaks.material.dispose();
      mesh.skeleton.dispose();
    }
    this.streaks.dispose();
  }
}
