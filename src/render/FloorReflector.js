import * as THREE from 'three';
import { setLineViewHeight } from './LineWiden.js';

/**
 * Layer for objects that must not appear in the floor reflection: the floor itself (it is the
 * mirror), soft additive volumes (light cones sample the main camera's depth buffer, so they are
 * wrong from the mirrored view) and particles. The main camera enables this layer too.
 */
export const NO_REFLECTION_LAYER = 1;

/** Reflection buffer size relative to the drawing buffer. */
export const REFLECTION_SCALE = 0.5;
/** Mip levels the shader may blur through (rough floors read blurrier mips). */
const BLUR_LEVELS = 4.5;
/**
 * How the floor shows the mirror image, live in `uniforms.uReflLook` as (neutral, colour, stretch, mip). `neutral`
 * scales the white and grey part of the image and `colour` what is left over, so lamps and pale walls stay soft while
 * lasers and strips read clearly. `stretch` spaces the five vertical taps (image heights per unit of roughness) and
 * `mip` scales how blurred each tap is: too little and the taps show as copies.
 */
export const REFLECTION_LOOK = { neutral: 0.4, colour: 1.6, stretch: 0.05, mip: 1.1 };
const CLIP_BIAS = 0.003;

/** 1x1 black texture bound while the reflection is off, so the floor shader never needs a recompile. */
function blackTexture() {
  const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  t.needsUpdate = true;
  return t;
}

/** Size of the reflection buffer for a drawing buffer (never below 1px). */
export function reflectionSize(width, height, scale = REFLECTION_SCALE) {
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Planar reflection of the lab on the floor plane (Ultra). The scene is rendered a second time from
 * the camera mirrored through `y = planeY` into a half-resolution HDR buffer (an oblique near plane
 * clips everything below the floor, so pits and the space under the lab never leak in), and the
 * floor material samples it by screen position - see `applyFloorReflection`.
 *
 * This is the same virtual-camera maths as three's `Reflector`, but the mirror is not a mesh: the
 * floor is a set of instanced boxes shaded by the panel material, so the floor shader reads the
 * buffer itself with a roughness-driven mip blur and a normal-map distortion. Every room's floor
 * top sits at y = 0, so one plane serves the whole lab (pits are simply gaps in the floor boxes).
 */
export class FloorReflector {
  constructor({ planeY = 0, scale = REFLECTION_SCALE } = {}) {
    this.planeY = planeY;
    this.scale = scale;
    this.enabled = false;
    this.target = null;
    this.camera = new THREE.PerspectiveCamera();
    // The mirror view never draws the layer of excluded objects.
    this.camera.layers.set(0);
    this.off = blackTexture();
    this.uniforms = {
      uReflTex: { value: this.off },
      uReflMat: { value: new THREE.Matrix4() },
      uReflOn: { value: 0 },
      uReflLevels: { value: BLUR_LEVELS },
      uReflLook: {
        value: new THREE.Vector4(REFLECTION_LOOK.neutral, REFLECTION_LOOK.colour, REFLECTION_LOOK.stretch, REFLECTION_LOOK.mip),
      },
    };
    this.size = { width: 0, height: 0 };
    this.pos = new THREE.Vector3();
    this.look = new THREE.Vector3();
    this.rot = new THREE.Matrix4();
    this.plane = new THREE.Plane();
    this.clip = new THREE.Vector4();
    this.q = new THREE.Vector4();
    this.planeCenter = new THREE.Vector3();
    this.normal = new THREE.Vector3(0, 1, 0);
  }

  /** Turn the reflection on/off. Off frees the buffer and the floor falls back to env reflections only. */
  setEnabled(on) {
    this.enabled = on;
    this.uniforms.uReflOn.value = on ? 1 : 0;
    if (!on) {
      this.uniforms.uReflTex.value = this.off;
      this.target?.dispose();
      this.target = null;
    }
  }

  /** Match the buffer to the drawing buffer size (width/height in device pixels). */
  setSize(width, height) {
    this.size = reflectionSize(width, height, this.scale);
    if (this.target) this.target.setSize(this.size.width, this.size.height);
  }

  ensureTarget() {
    if (this.target) return;
    this.target = new THREE.WebGLRenderTarget(Math.max(1, this.size.width), Math.max(1, this.size.height), {
      type: THREE.HalfFloatType,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
    });
    this.target.texture.name = 'FloorReflection';
    this.uniforms.uReflTex.value = this.target.texture;
  }

  /**
   * Position and orient the mirrored camera and compute the matrix the floor shader uses to project
   * a world point into the reflection image. Pure maths (no GL), shared by tests.
   */
  updateCamera(camera) {
    const { pos, look, rot, plane, clip, q, normal, planeCenter } = this;
    const mirror = this.camera;
    camera.updateMatrixWorld();
    planeCenter.set(0, this.planeY, 0);
    const camPos = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);

    pos.subVectors(planeCenter, camPos).reflect(normal).negate().add(planeCenter);
    rot.extractRotation(camera.matrixWorld);
    look.set(0, 0, -1).applyMatrix4(rot).add(camPos);
    look.subVectors(planeCenter, look).reflect(normal).negate().add(planeCenter);

    mirror.position.copy(pos);
    mirror.up.set(0, 1, 0).applyMatrix4(rot).reflect(normal);
    mirror.lookAt(look);
    mirror.near = camera.near;
    mirror.far = camera.far;
    mirror.updateMatrixWorld();
    mirror.projectionMatrix.copy(camera.projectionMatrix);

    // World point -> reflection image UV (before the oblique clip modifies the projection).
    const m = this.uniforms.uReflMat.value;
    m.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    m.multiply(mirror.projectionMatrix).multiply(mirror.matrixWorldInverse);

    // Oblique near plane (Lengyel): clip the mirrored view at the floor plane.
    plane.setFromNormalAndCoplanarPoint(normal, planeCenter).applyMatrix4(mirror.matrixWorldInverse);
    clip.set(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
    const e = mirror.projectionMatrix.elements;
    q.x = (Math.sign(clip.x) + e[8]) / e[0];
    q.y = (Math.sign(clip.y) + e[9]) / e[5];
    q.z = -1;
    q.w = (1 + e[10]) / e[14];
    clip.multiplyScalar(2 / clip.dot(q));
    e[2] = clip.x;
    e[6] = clip.y;
    e[10] = clip.z + 1 - CLIP_BIAS;
    e[14] = clip.w;
  }

  /** Render the mirrored scene into the reflection buffer. Call once per frame before the main render. */
  render(renderer, scene, camera) {
    if (!this.enabled) return;
    // Looking from below the floor plane there is nothing to reflect.
    if (camera.matrixWorld.elements[13] <= this.planeY + 0.01) return;
    this.ensureTarget();
    this.updateCamera(camera);

    const prevTarget = renderer.getRenderTarget();
    const prevShadow = renderer.shadowMap.autoUpdate;
    renderer.shadowMap.autoUpdate = false; // shadows from the main pass are reused
    renderer.setRenderTarget(this.target);
    renderer.state.buffers.depth.setMask(true);
    renderer.clear();
    // The mirrored view has half-size pixels' worth of detail: widen thin lines to ~1 px of *this* buffer.
    setLineViewHeight(this.target.height);
    renderer.render(scene, this.camera);
    renderer.shadowMap.autoUpdate = prevShadow;
    renderer.setRenderTarget(prevTarget);
  }

  dispose() {
    this.target?.dispose();
    this.off.dispose();
  }
}

/**
 * Patch a (panel-patched) floor material so it blends the planar reflection into its shading by
 * fresnel and roughness, blurred through the buffer's mips and nudged by the normal map. Safe to
 * call on any tier: with `uReflOn` 0 the branch is skipped and no texture is read. `softGrooves` (default on)
 * also fades the panel grooves toward flat as they narrow below a few pixels (see REFL_TILT_DECL in Materials.js).
 */
export function applyFloorReflection(material, reflector, { softGrooves = true } = {}) {
  const previous = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey?.bind(material);
  // Opts the panel patch into fading panel grooves toward flat as they narrow (one extra normal-map fetch per floor pixel; the
  // lowest tier skips it). The mirror distortion reads the same softened normal.
  if (softGrooves) material.defines = { ...material.defines, LAB_REFL_TILT: 1 };
  material.onBeforeCompile = (shader, renderer) => {
    previous?.(shader, renderer);
    Object.assign(shader.uniforms, reflector.uniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform sampler2D uReflTex;
        uniform mat4 uReflMat;
        uniform float uReflOn;
        uniform float uReflLevels;
        uniform vec4 uReflLook;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `if (uReflOn > 0.5) {
          vec4 rp = uReflMat * vec4(vWPos, 1.0);
          vec2 ruv = rp.xy / max(rp.w, 1e-4);
          // Normal-map ripples bend the mirror image (a footprint-blurred tilt, see REFL_TILT_DECL in Materials.js);
          // clearcoat-style polish keeps most of it sharp.
          ruv += labReflTilt * 0.11;
          float NoV = clamp(dot(normal, geometryViewDir), 0.0, 1.0);
          float fres = 0.1 + 0.9 * pow(1.0 - NoV, 4.0);
          float gloss = 1.0 - smoothstep(0.25, 0.85, roughnessFactor);
          float edge = smoothstep(0.0, 0.05, min(min(ruv.x, 1.0 - ruv.x), min(ruv.y, 1.0 - ruv.y)));
          // A polished floor draws what stands on it out into a long soft streak: five taps up and down the image, further
          // apart and blurrier the rougher the floor.
          float lod = min(roughnessFactor + 0.3, 1.0) * uReflLevels * uReflLook.w;
          float tapStep = uReflLook.z * roughnessFactor;
          const float TAP_WEIGHT[5] = float[5](0.06, 0.24, 0.4, 0.24, 0.06);
          float pale = 0.0;
          vec3 hued = vec3(0.0);
          for (int i = 0; i < 5; i++) {
            vec3 c = textureLod(uReflTex, ruv + vec2(0.0, float(i - 2) * tapStep), lod).rgb;
            // The white in a tap and the colour over it are capped apart: the lamp faces are far brighter than anything
            // else and would burn white slabs into the floor.
            float w = min(c.r, min(c.g, c.b));
            pale += min(w, 0.9) * TAP_WEIGHT[i];
            hued += min(c - w, vec3(2.5)) * TAP_WEIGHT[i];
          }
          #ifdef LAB_WEAR_SHINE
            // Dull patches and scuffs break the mirror image up, as they do the lamps' reflection on the other tiers.
            gloss *= LAB_WEAR_SHINE;
          #endif
          outgoingLight += (pale * uReflLook.x + hued * uReflLook.y) * fres * gloss * edge * step(0.0, rp.w);
        }
        #include <opaque_fragment>`,
      );
  };
  material.customProgramCacheKey = () => `${previousKey ? previousKey() : ''}-floorRefl8${softGrooves ? 's' : ''}`;
  material.needsUpdate = true;
  return material;
}
