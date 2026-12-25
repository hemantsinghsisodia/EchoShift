import * as THREE from 'three';
import { COLORS, HUNTER } from '../core/config.js';
import { lineWidenShared } from './LineWiden.js';
import { NO_REFLECTION_LAYER } from './FloorReflector.js';
import { energyShared } from './EnergyMaterials.js';
import { CORE_HEIGHT, HUNTER_PART } from './HunterModel.js';

/**
 * The Hunter's two looks: lit charcoal metal with its own red glow for the body, and the marks it puts on the floor.
 * Nothing adds light onto what is behind it: red on a pale wall has to stay red.
 */

/** Radius of the core's lens in hunter.glb (m). */
const LENS_RADIUS = 0.046;
/** The slit is drawn at least this wide (half, in pixels), so that it stays one steady line across a room. */
const SLIT_PIXELS = 0.8;

/**
 * The rim: the room's light caught edge-on, so that the dark body has an outline. `strength` is what the very edge gives
 * off, `power` how fast that thins toward the face (high: the blades are flat, and a wide rim would grey them all over),
 * `above` how much less the underside catches than the top, where the lamps are, and `cool` its colour before it heats up.
 */
export const HUNTER_RIM = { strength: 1.0, power: 8.0, above: 0.65, cool: [0.8, 0.88, 1.0] };

/** The rim of a surface seen at `facing` (1 face on, 0 edge on) whose normal points `up` (-1 to 1). As the shader. */
export function rimAt(facing, up, { strength, power, above } = HUNTER_RIM) {
  const edge = Math.max(0, 1 - facing) ** power;
  const top = Math.min(1, Math.max(0, up * 0.5 + 0.5));
  return strength * edge * (1 - above + above * top);
}

const float = (x) => x.toFixed(4);
const RED = new THREE.Color(COLORS.red);
const RED_GLSL = `vec3(${RED.toArray().map(float).join(', ')})`;

const VERTEX_PARS = /* glsl */ `#include <common>
attribute vec3 aPaint;
attribute vec2 aFlags;
uniform float uLineViewH;
varying vec3 vPaint;
varying vec3 vBind;
varying float vFold;`;

const VERTEX = /* glsl */ `#include <begin_vertex>
vPaint = aPaint;
vBind = position;
vFold = aFlags.y;
if (aFlags.x != 0.0) {
  // The two sides of the slit are pushed apart when it would be thinner than it can be drawn, and forward, so that
  // from the side it is a red line down the front of the bud.
  vec4 seen = modelViewMatrix * vec4(position, 1.0);
  float pixel = 2.0 * max(-seen.z, 0.0) / (projectionMatrix[1][1] * uLineViewH);
  float push = clamp(${float(SLIT_PIXELS)} * pixel - 0.003, 0.0, 0.012);
  transformed.x += aFlags.x * push;
  transformed.z -= clamp(${float(SLIT_PIXELS)} * pixel, 0.0, 0.015);
}`;

const FRAGMENT_PARS = /* glsl */ `#include <common>
uniform float uHeat;
uniform float uOpen;
uniform float uTime;
uniform vec3 uRim;
uniform float uPower;
uniform float uAwake;
varying vec3 vPaint;
varying vec3 vBind;
varying float vFold;`;

/** Colour, roughness and metalness by part. */
const SURFACE = /* glsl */ `#include <color_fragment>
int hPart = int(vPaint.b * 255.0 + 0.5);
vec3 hBase = vec3(0.04, 0.04, 0.043);
vec2 hSurface = vec2(0.42, 0.62);
if (hPart == ${HUNTER_PART.edge}) { hBase = vec3(0.11, 0.11, 0.12); hSurface = vec2(0.45, 0.75); }
else if (hPart == ${HUNTER_PART.steel}) { hBase = vec3(0.24, 0.24, 0.26); hSurface = vec2(0.34, 0.85); }
else if (hPart == ${HUNTER_PART.glow}) { hBase = vec3(0.03, 0.001, 0.002); hSurface = vec2(0.5, 0.0); }
else if (hPart == ${HUNTER_PART.lens}) { hBase = vec3(0.02, 0.001, 0.002); hSurface = vec2(0.2, 0.0); }
diffuseColor.rgb = hBase * vPaint.r;`;

/**
 * The glow. Edges and slit are red with a paler heart where they face the viewer; the lens goes from dull red to white
 * with a red rim; the plates catch the red light baked beside every edge. The shutters' share dies as they fold away.
 * Plates, edges and steel also give off the rim (see HUNTER_RIM). It is emission, so the lab's glow does not tint it.
 * `uAwake` turns all its red down, for one that sleeps (see HunterDockView); the rim stays.
 */
const GLOW = /* glsl */ `#include <emissivemap_fragment>
{
  vec3 red = ${RED_GLSL};
  float fold = 1.0 - max(vFold, 0.0) * smoothstep(0.1, 0.45, uOpen);
  if (hPart == ${HUNTER_PART.glow}) {
    float facing = abs(dot(normal, normalize(vViewPosition)));
    float pale = 0.18 * pow(facing, 4.0) * clamp(uHeat, 0.0, 1.0);
    // A slow swell running along the lines, so that it looks switched on.
    float run = 1.0 + 0.12 * sin(vBind.y * 11.0 - uTime * 2.4);
    // The rings round the lens are many and close together: at full strength their bloom would merge into a haze.
    float crowded = max(-vFold, 0.0) * min(uOpen, 1.0);
    totalEmissiveRadiance = mix(red, vec3(1.0, 0.3, 0.32), pale) * (1.6 + 0.7 * uHeat - 0.7 * crowded) * run * fold * uAwake;
  } else if (hPart == ${HUNTER_PART.lens}) {
    float r = length(vBind.xy - vec2(0.0, ${float(CORE_HEIGHT)})) / ${float(LENS_RADIUS)};
    vec3 calm = red * (0.9 + 1.8 * uHeat);
    // Bright enough to bloom, not so bright that the bloom washes the drum out.
    vec3 hot = mix(vec3(2.8, 2.7, 2.6), red * 2.8, smoothstep(0.45, 0.95, r));
    totalEmissiveRadiance = mix(calm, hot, smoothstep(0.65, 0.95, uHeat)) * uAwake;
  } else {
    // Strong right beside an edge, so that the line holds at a distance, and soft farther out.
    float near = vPaint.g * vPaint.g;
    near *= near;
    totalEmissiveRadiance = red * near * (0.04 + 0.6 * uHeat) * fold * uAwake;
    // The rim, as rimAt. It turns red with the heat, and dies with the lamps it comes from.
    float facing = abs(dot(normal, normalize(vViewPosition)));
    float up = transformNormalByInverseViewMatrix(normal, viewMatrix).y;
    float rim = uRim.x * pow(clamp(1.0 - facing, 0.0, 1.0), uRim.y) * mix(1.0 - uRim.z, 1.0, clamp(up * 0.5 + 0.5, 0.0, 1.0));
    vec3 rimColour = mix(vec3(${HUNTER_RIM.cool.map(float).join(', ')}), red, clamp(0.75 * uHeat, 0.0, 1.0));
    totalEmissiveRadiance += rimColour * rim * vPaint.r * uPower * uPower;
  }
}`;

/** Baked shading takes reflections out of crevices. A glowing part has none: they would wash its red out. */
const SHADE = /* glsl */ `#include <aomap_fragment>
reflectedLight.indirectSpecular *= vPaint.r;
if (hPart == ${HUNTER_PART.glow}) {
  reflectedLight.indirectSpecular *= 0.0;
  reflectedLight.directSpecular *= 0.0;
}`;

/** The one material of the whole model. Bind it to the lab environment: its reflections fail with the lab's power. */
export function createHunterMaterial() {
  const uniforms = {
    uHeat: { value: 0.3 },
    uOpen: { value: 0 },
    uTime: { value: 0 },
    uRim: { value: new THREE.Vector3(HUNTER_RIM.strength, HUNTER_RIM.power, HUNTER_RIM.above) },
    uAwake: { value: 1 },
    // The lab's own power, shared with the energy materials.
    uPower: energyShared.uPower,
  };
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.42,
    metalness: 0.62,
    envMapIntensity: 0.8,
    // Some of the model's plates are thin shells: their insides must not be holes.
    side: THREE.DoubleSide,
    shadowSide: THREE.BackSide,
  });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms, { uLineViewH: lineWidenShared.uLineViewH });
    shader.vertexShader = shader.vertexShader.replace('#include <common>', VERTEX_PARS).replace('#include <begin_vertex>', VERTEX);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', FRAGMENT_PARS)
      .replace('#include <color_fragment>', SURFACE)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = hSurface.x;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = hSurface.y;')
      .replace('#include <emissivemap_fragment>', GLOW)
      .replace('#include <aomap_fragment>', SHADE);
  };
  material.customProgramCacheKey = () => 'hunter-v3';
  return { material, uniforms };
}

/** Rings start this far out: where it hears a walking player. */
export const RING_REACH = HUNTER.playerWalkRange;
/** Height of the marks over the floor, under every plate and block. */
const MARK_HEIGHT = 0.012;

const MARK_VERTEX = /* glsl */ `
uniform float uHalf;
varying vec2 vAt;
#include <fog_pars_vertex>
void main() {
  vAt = position.xz * uHalf;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const MARK_FRAGMENT = /* glsl */ `
uniform float uTime;
uniform float uRings;
uniform float uShadow;
uniform float uShadowRadius;
varying vec2 vAt;
#include <fog_pars_fragment>
void main() {
  float r = length(vAt);
  float dark = uShadow * (1.0 - smoothstep(0.15 * uShadowRadius, uShadowRadius, r));
  float ring = 0.0;
  if (uRings > 0.001) {
    float blur = max(fwidth(r), 0.001);
    const float HALF_WIDTH = 0.018;
    float width = max(HALF_WIDTH, 0.5 * blur);
    for (int i = 0; i < 3; i++) {
      // Each shrinks toward the Hunter from the edge of its hearing, fading as it goes.
      float p = fract(uTime * 0.36 + float(i) / 3.0);
      float radius = mix(${float(RING_REACH)}, 0.45, p);
      float cover = clamp((width + 0.5 * blur - abs(r - radius)) / blur, 0.0, 1.0) * HALF_WIDTH / width;
      ring = max(ring, cover * (1.0 - 0.7 * p) * smoothstep(0.0, 0.1, p));
    }
    ring *= 0.62 * uRings;
  }
  // The shadow lies on the floor, the rings over the shadow.
  float alpha = 1.0 - (1.0 - dark) * (1.0 - ring);
  if (alpha < 0.004) discard;
  gl_FragColor = vec4(${RED_GLSL} * (ring / alpha), alpha);
  #include <fog_fragment>
}`;

/** Half the side of the quad when the rings show, and when only the shadow does. */
const WIDE = RING_REACH + 0.1;
const NARROW = 1.0;

/**
 * The marks on the floor, one quad: a soft contact shadow, and on patrol thin red rings closing in from the distance
 * at which it hears a walking player. Being on the floor, they are hidden by whatever stands in front of them.
 */
export function createFloorMarks() {
  const uniforms = {
    uTime: { value: 0 },
    uRings: { value: 1 },
    uShadow: { value: 0.45 },
    uShadowRadius: { value: 0.55 },
    uHalf: { value: WIDE },
  };
  const material = new THREE.ShaderMaterial({
    uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), ...uniforms },
    vertexShader: MARK_VERTEX,
    fragmentShader: MARK_FRAGMENT,
    transparent: true,
    depthWrite: false,
    fog: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const geometry = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'hunter-marks';
  mesh.position.y = MARK_HEIGHT;
  // Flat on the floor already: the mirrored floor reflection has nothing to add.
  mesh.layers.set(NO_REFLECTION_LAYER);

  /** `rings` 0 to 1; the quad shrinks to the shadow once there are none, to spare the fill. */
  const set = (time, rings, shadow, radius) => {
    const half = rings > 0.001 ? WIDE : NARROW;
    uniforms.uTime.value = time;
    uniforms.uRings.value = rings;
    uniforms.uShadow.value = shadow;
    uniforms.uShadowRadius.value = radius;
    uniforms.uHalf.value = half;
    mesh.scale.set(half, 1, half);
  };
  set(0, 1, 0.45, 0.55);
  const dispose = () => {
    geometry.dispose();
    material.dispose();
  };
  return { mesh, uniforms, set, dispose };
}
