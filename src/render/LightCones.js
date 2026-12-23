import * as THREE from 'three';
import { NO_REFLECTION_LAYER } from './FloorReflector.js';

/** Distance (m) over which a shaft fades out where it meets geometry, and from the camera. */
const SOFT_DISTANCE = 0.8;

/**
 * Uniforms shared by every cone material, so a tier or depth-buffer change touches one object
 * instead of every material. `uSoft` 0 is the classic geometric cone (Low); 1 adds the animated
 * shaft noise and, when `uDepth` holds the scene depth, the soft depth fade.
 */
export const coneShared = {
  uTime: { value: 0 },
  uSoft: { value: 0 },
  uDepth: { value: null },
  uDepthOn: { value: 0 },
  uRes: { value: new THREE.Vector2(1, 1) },
  uNearFar: { value: new THREE.Vector2(0.05, 160) },
};

/** Switch the volumetric look on/off (a tier change) and point the soft fade at a depth texture (or null). */
export function setConeLook({ soft, depth = null, camera = null }) {
  coneShared.uSoft.value = soft ? 1 : 0;
  coneShared.uDepth.value = depth;
  coneShared.uDepthOn.value = soft && depth ? 1 : 0;
  if (camera) coneShared.uNearFar.value.set(camera.near, camera.far);
}

/** Frame size in pixels of the buffer the cones are drawn into (gl_FragCoord space). */
export function setConeResolution(width, height) {
  coneShared.uRes.value.set(Math.max(1, width), Math.max(1, height));
}

/**
 * Fake volumetric light: an open additive cone that fades toward its base and its silhouette edges.
 * `softGain` multiplies the intensity on soft (Medium+) tiers, where the shaft is also noisy and depth-faded.
 * `tint` blends the colour over the background instead of adding it, so the shaft shows against bright walls.
 */
export function createConeMaterial(color, intensity = 0.2, softGain = 4, { tint = false } = {}) {
  return new THREE.ShaderMaterial({
    defines: tint ? { CONE_TINT: '' } : {},
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uIntensity: { value: intensity },
      uSoftGain: { value: softGain },
      uSoftDist: { value: SOFT_DISTANCE },
      ...coneShared,
    },
    vertexShader: /* glsl */ `
      varying vec3 vN;
      varying vec3 vV;
      varying float vH;
      varying vec3 vObj;
      varying float vViewZ;
      void main() {
        vH = uv.y;
        vObj = position;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vV = normalize(-mv.xyz);
        vViewZ = -mv.z;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      #include <packing>
      uniform vec3 uColor;
      uniform float uIntensity;
      uniform float uSoftGain;
      uniform float uSoftDist;
      uniform float uTime;
      uniform float uSoft;
      uniform sampler2D uDepth;
      uniform float uDepthOn;
      uniform vec2 uRes;
      uniform vec2 uNearFar;
      varying vec3 vN;
      varying vec3 vV;
      varying float vH;
      varying vec3 vObj;
      varying float vViewZ;

      float hash13(vec3 p) {
        p = fract(p * 0.1031);
        p += dot(p, p.zyx + 31.32);
        return fract((p.x + p.y) * p.z);
      }
      float vnoise(vec3 x) {
        vec3 i = floor(x);
        vec3 f = fract(x);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(mix(hash13(i), hash13(i + vec3(1, 0, 0)), f.x), mix(hash13(i + vec3(0, 1, 0)), hash13(i + vec3(1, 1, 0)), f.x), f.y),
          mix(mix(hash13(i + vec3(0, 0, 1)), hash13(i + vec3(1, 0, 1)), f.x), mix(hash13(i + vec3(0, 1, 1)), hash13(i + vec3(1, 1, 1)), f.x), f.y),
          f.z);
      }

      void main() {
        float facing = abs(dot(normalize(vN), normalize(vV)));
        float h = clamp(vH, 0.0, 1.0);
        // Soft shafts reach further down the cone and burn brighter; the classic cone keeps its tight falloff.
        float a = facing * facing * pow(h, mix(1.6, 1.05, uSoft)) * uIntensity * mix(1.0, uSoftGain, uSoft);
        if (uSoft > 0.5) {
          // Object-space noise: streaks converge on the apex like real shafts and drift slowly downward with the dust.
          vec3 q = vec3(vObj.x * 7.0, vObj.y * 1.5 + uTime * 0.11, vObj.z * 7.0);
          float n = vnoise(q) * 0.65 + vnoise(q * 2.3 + 7.1) * 0.35;
          a *= mix(0.35, 1.65, n);
          // Never pop when the camera is inside or touching a shaft.
          a *= smoothstep(0.2, 1.5, vViewZ);
          if (uDepthOn > 0.5) {
            float d = texture2D(uDepth, gl_FragCoord.xy / uRes).x;
            float sceneZ = -perspectiveDepthToViewZ(d, uNearFar.x, uNearFar.y);
            a *= smoothstep(0.0, uSoftDist, sceneZ - vViewZ);
          }
        }
        #ifdef CONE_TINT
          gl_FragColor = vec4(uColor, min(a, 0.6));
        #else
          gl_FragColor = vec4(uColor * a, a);
        #endif
      }
    `,
    transparent: true,
    blending: tint ? THREE.NormalBlending : THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

/** Cone whose tip sits at `top` and spreads to `radius` at `top.y - height`. */
export function createLightCone(geos, material, top, height, radius) {
  const mesh = new THREE.Mesh(geos.cone, material);
  mesh.scale.set(radius * 2, height, radius * 2);
  mesh.position.set(top.x, top.y - height / 2, top.z);
  mesh.renderOrder = 5;
  mesh.frustumCulled = true;
  mesh.layers.set(NO_REFLECTION_LAYER);
  return mesh;
}

const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * Vertical volume of a cone made by `createLightCone`: tip centre, height and base radius, from
 * the mesh's world position and scale. Used to light the dust inside it.
 */
export function coneVolume(worldPos, scale) {
  return { x: worldPos.x, topY: worldPos.y + scale.y / 2, z: worldPos.z, height: scale.y, radius: scale.x / 2 };
}

/**
 * How much of a point lies inside a cone volume (0..1, soft edges). The GLSL in Particles.js
 * evaluates exactly this per dust mote.
 */
export function coneInfluence(vol, x, y, z) {
  const t = (vol.topY - y) / vol.height;
  const r = vol.radius * t;
  const d = Math.hypot(x - vol.x, z - vol.z);
  const lateral = 1 - smooth(0.55, 1, d / Math.max(r, 1e-3));
  return smooth(0, 0.08, t) * (1 - smooth(0.85, 1, t)) * lateral;
}
