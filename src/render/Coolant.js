import * as THREE from 'three';
import { KILL_Y } from '../core/config.js';

/**
 * The coolant in the pits: a dark liquid lit red from below, and the moving caustic light it throws on whatever stands
 * below the floor (see labGlow in GlowMap). Both come from the same few waves, so nothing is stored and nothing is drawn
 * twice.
 */

/** The liquid lies where a fall already kills. */
export const COOLANT_Y = KILL_Y;

/**
 * The ripples: unit direction (x, z), wave number (rad/m), height (m), speed (rad/s) and start. `amp * k` is a wave's
 * steepest slope. Low draws the first four only (COOL_LOW).
 */
export const COOLANT_WAVES = Object.freeze(
  [
    // degrees round the circle, k, slope, speed, phase
    [8, 2.6, 0.05, 0.8, 0],
    [127, 3.0, 0.05, 1.0, 1.7],
    [277, 3.5, 0.048, 1.2, 4.2],
    [217, 4.1, 0.04, 1.45, 2.9],
    [68, 5.2, 0.025, 1.6, 5.1],
    [337, 6.6, 0.018, 1.85, 0.8],
  ].map(([turn, k, slope, speed, phase]) => {
    const angle = THREE.MathUtils.degToRad(turn);
    return Object.freeze({ x: Math.cos(angle), z: Math.sin(angle), k, amp: slope / k, speed, phase });
  }),
);
const LOW_WAVES = 4;

/** How far (m) the light has come from the ripples that bend it: the further, the thinner and brighter its threads. */
const FOCUS = 2.6;
/** The light for a map that shrinks the area it lands on by `det`: (gain / (|det| + soft))^2, up to `most`. */
const GATHER = Object.freeze({ gain: 0.4, soft: 0.2, most: 2 });
/** A slow push of the pattern (m, rad/m, rad/s), so that it is not a regular lattice. */
const WARP = Object.freeze({ reach: 0.35, k: Object.freeze([1.0, 1.2]), speed: Object.freeze([0.23, -0.19]) });

/** The caustic light on walls and undersides: how strong, how far up it carries (m, to 1/e), and its steady part. */
const LIGHT_STRENGTH = 2.6;
const LIGHT_REACH = 1.2;
/** How much finer the pattern is on a wall than in the liquid. */
const LIGHT_FINE = 1.5;
const LIGHT_STEADY = 0.2;

/** The liquid (linear colour): its own near-black, and the light in the depth, seen `DEPTH_DOWN` m down the ray. */
const BODY = [0.055, 0.003, 0.008];
const RED = [1.0, 0.07, 0.1];
const DEPTH_STRENGTH = 0.75;
const DEPTH_DOWN = 1.2;
/** What the liquid mirrors: the pit's own wall, the ceiling, and its lamps. */
const WALL = [0.15, 0.012, 0.02];
const CEILING = [0.32, 0.29, 0.26];
const LAMP = [1.0, 0.97, 0.92];
const LAMP_STRENGTH = 5;

const phaseAt = (w, x, z, t) => w.k * (w.x * x + w.z * z) - w.speed * t + w.phase;

/** The slope of the surface, the JS mirror of coolSlope. */
export function coolantSlope(x, z, t) {
  const slope = { x: 0, z: 0 };
  for (const w of COOLANT_WAVES) {
    const rise = w.amp * w.k * Math.cos(phaseAt(w, x, z, t));
    slope.x += rise * w.x;
    slope.z += rise * w.z;
  }
  return slope;
}

/**
 * How much the ripples gather the light at (x, z), the JS mirror of coolCaustic with every wave. A ray that leaves the
 * surface at s lands at s - FOCUS * slope(s), so the point is first walked back to the ripple that lit it (two steps
 * are near enough; without them the threads come out as thin loops). There, light is bunched where the area it lands on
 * shrinks to nothing: where the determinant of that map nears zero.
 */
export function causticAt(x, z, t) {
  const u0 = x + WARP.reach * Math.sin(WARP.k[0] * z + WARP.speed[0] * t);
  const v0 = z + WARP.reach * Math.sin(WARP.k[1] * x + WARP.speed[1] * t);
  let [u, v] = [u0, v0];
  for (let i = 0; i < 2; i++) {
    const slope = coolantSlope(u, v, t);
    [u, v] = [u0 + FOCUS * slope.x, v0 + FOCUS * slope.z];
  }
  let xx = 0;
  let zz = 0;
  let xz = 0;
  for (const w of COOLANT_WAVES) {
    const bend = -w.amp * w.k * w.k * Math.sin(phaseAt(w, u, v, t));
    xx += bend * w.x * w.x;
    zz += bend * w.z * w.z;
    xz += bend * w.x * w.z;
  }
  const det = (1 - FOCUS * xx) * (1 - FOCUS * zz) - (FOCUS * xz) ** 2;
  return Math.min((GATHER.gain / (Math.abs(det) + GATHER.soft)) ** 2, GATHER.most);
}

const n = (v) => v.toFixed(6);
const vec = (values) => `vec${values.length}(${values.map(n).join(', ')})`;

/** One line of GLSL a wave, with the waves past the first four left out on Low. */
const perWave = (line) => {
  const lines = COOLANT_WAVES.map((w) => {
    const phase = `${n(w.k)} * dot(${vec([w.x, w.z])}, p) - ${n(w.speed)} * t + ${n(w.phase)}`;
    return `  ${line(w, phase)}`;
  });
  return [...lines.slice(0, LOW_WAVES), '#ifndef COOL_SHORT', ...lines.slice(LOW_WAVES), '#endif'].join('\n');
};

/** For a fragment shader. The time is passed in, so that it needs no uniform of its own. */
export const COOLANT_PARS = /* glsl */ `#if defined( COOL_LOW ) || defined( LAB_LOW )
  #define COOL_SHORT
#endif
const vec3 COOL_RED = ${vec(RED)};
vec2 coolSlope(vec2 p, float t) {
  vec2 slope = vec2(0.0);
${perWave((w, phase) => `slope += ${vec([w.amp * w.k * w.x, w.amp * w.k * w.z])} * cos(${phase});`)}
  return slope;
}
float coolCaustic(vec2 p, float t) {
  vec2 lit = p + ${n(WARP.reach)} * sin(vec2(${n(WARP.k[0])} * p.y + (${n(WARP.speed[0])}) * t, ${n(WARP.k[1])} * p.x + (${n(WARP.speed[1])}) * t));
  // Back to the ripple this light came through.
  p = lit + ${n(FOCUS)} * coolSlope(lit, t);
  #ifndef COOL_SHORT
    p = lit + ${n(FOCUS)} * coolSlope(p, t);
  #endif
  // Curvature of the height: xx, zz, xz.
  vec3 bend = vec3(0.0);
${perWave((w, phase) => `bend -= ${vec([w.x * w.x, w.z * w.z, w.x * w.z].map((d) => d * w.amp * w.k * w.k))} * sin(${phase});`)}
  bend *= ${n(FOCUS)};
  float det = (1.0 - bend.x) * (1.0 - bend.y) - bend.z * bend.z;
  float gathered = ${n(GATHER.gain)} / (abs(det) + ${n(GATHER.soft)});
  return min(gathered * gathered, ${n(GATHER.most)});
}
vec3 coolLight(vec3 p, vec3 n, float t) {
  // The light comes from below, so a floor or a deck gets none.
  if (n.y > 0.5) return vec3(0.0);
  vec2 at = n.y < -0.5 ? p.xz : vec2(p.x + p.z, p.y * 0.55) * ${n(LIGHT_FINE)};
  float fade = exp(-max(p.y - (${n(COOLANT_Y)}), 0.0) / ${n(LIGHT_REACH)});
  return COOL_RED * ((${n(LIGHT_STEADY)} + coolCaustic(at, t)) * ${n(LIGHT_STRENGTH)} * fade);
}`;

const VERTEX = /* glsl */ `
varying vec3 vCoolPos;
flat varying vec4 vCoolPit;
#include <fog_pars_vertex>
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vCoolPos = world.xyz;
  // The pit's opening as (minX, minZ, maxX, maxZ): a unit plane, laid flat and scaled into place.
  vec2 reach = 0.5 * vec2(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz));
  vCoolPit = vec4(modelMatrix[3].xz - reach, modelMatrix[3].xz + reach);
  vec4 mvPosition = viewMatrix * world;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const FRAGMENT = /* glsl */ `
uniform sampler2D uLabMap;
uniform vec4 uLabXform;
uniform vec4 uLabRoom[3];
uniform vec3 uLabRoomH;
uniform float uGlowTime;
uniform vec3 uGlowLook;
varying vec3 vCoolPos;
flat varying vec4 vCoolPit;
#include <fog_pars_fragment>
${COOLANT_PARS}
void main() {
  vec3 toEye = normalize(cameraPosition - vCoolPos);
  vec2 slope = coolSlope(vCoolPos.xz, uGlowTime);
  vec3 normal = normalize(vec3(-slope.x, 1.0, -slope.y));

  // The light lies in the depth: it is read along the ray as it bends going in.
  vec3 down = refract(-toEye, normal, 0.75);
  vec3 body = ${vec(BODY)} + COOL_RED * (coolCaustic(vCoolPos.xz + down.xz * ${n(DEPTH_DOWN)}, uGlowTime) * ${n(DEPTH_STRENGTH)});

  // The mirrored ray meets the floor's level first: outside the opening it has struck the pit's own wall.
  vec3 ray = reflect(-toEye, normal);
  ray.y = max(ray.y, 0.05);
  vec2 rim = vCoolPos.xz - ray.xz * (vCoolPos.y / ray.y);
  vec3 seen = ${vec(WALL)};
  if (all(greaterThan(rim, vCoolPit.xy)) && all(lessThan(rim, vCoolPit.zw))) {
    seen = ${vec(CEILING)};
    for (int i = 0; i < 3; i++) {
      vec4 room = uLabRoom[i];
      if (vCoolPos.x < room.x || vCoolPos.x > room.z || vCoolPos.z < room.y || vCoolPos.z > room.w) continue;
      vec2 hit = vCoolPos.xz + ray.xz * ((uLabRoomH[i] - vCoolPos.y) / ray.y);
      float inside = step(room.x, hit.x) * step(hit.x, room.z) * step(room.y, hit.y) * step(hit.y, room.w);
      // The lamps go out faster than the rest as the power fails.
      seen += ${vec(LAMP)} * (inside * texture2D(uLabMap, (hit - uLabXform.xy) * uLabXform.zw).b * ${n(LAMP_STRENGTH)} * uGlowLook.z);
    }
  }

  // A sheen that grows as the view gets flatter.
  float facing = clamp(dot(normal, toEye), 0.0, 1.0);
  float sheen = 0.04 + 0.96 * pow(1.0 - facing, 5.0);
  gl_FragColor = vec4(clamp(mix(body, seen, sheen) * uGlowLook.z, 0.0, 4.0), 1.0);
  #include <fog_fragment>
}`;

/** The liquid's material. `lab`: the lab's uniforms (createLabUniforms), shared, so it follows rooms and power. */
export function createCoolantMaterial(lab) {
  const { uLabMap, uLabXform, uLabRoom, uLabRoomH, uGlowTime, uGlowLook } = lab;
  return new THREE.ShaderMaterial({
    uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), uLabMap, uLabXform, uLabRoom, uLabRoomH, uGlowTime, uGlowLook },
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    fog: true,
  });
}

/** Low draws fewer waves. A shader define, so it recompiles only when the answer changes. */
export function setCoolantDetail(material, tier) {
  const low = tier?.name === 'low';
  if (!!material.defines.COOL_LOW === low) return;
  if (low) material.defines.COOL_LOW = 1;
  else delete material.defines.COOL_LOW;
  material.needsUpdate = true;
}
