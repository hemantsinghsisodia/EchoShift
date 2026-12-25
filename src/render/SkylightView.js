import * as THREE from 'three';
import { NO_REFLECTION_LAYER } from './FloorReflector.js';
import { SKYLIGHT, skylightPlace } from './Skylight.js';
import { kitMesh, merge, placed } from './ViewParts.js';
import { vec, float } from './ControlRoomView.js';

/**
 * The skylight over the escape chamber (see tools/build_lab_kit.py and Skylight.js), the first daylight of the game: a
 * pale shaft up from the hole in the ceiling, a steel frame with glazing bars at its top, open sky past that, and a patch
 * of sun on the floor. Drawing only. Daylight is not the lab's power: none of it but the steelwork (in the kit material,
 * lit like anything else) goes out in the blackout or turns red in the emergency.
 */
export const SKYLIGHT_PARTS = ['skylight_collar', 'skylight_frame'];

/**
 * The sky, linear colours before the tone curve. The blues stay under the bloom's threshold and the clouds go barely over
 * it, so that in the chamber's raised exposure they still read as blue sky and white cloud. `sun` points to the sun.
 */
export const SKY = {
  zenith: [0.03, 0.17, 0.72],
  horizon: [0.2, 0.5, 1.15],
  cloud: [1.76, 1.82, 1.9],
  shade: [0.72, 0.82, 1.05],
  glow: [1.0, 0.82, 0.5],
  sun: [0.3, 1, -0.2],
};

/** The shaft's walls: pale panels, brightest at the top, with more on the side the sun reaches down. */
const SHAFT = { low: [0.34, 0.38, 0.45], high: [1.15, 1.18, 1.22], sunlit: [0.3, 0.25, 0.15], panels: 12 };

/**
 * The patch of sun on the floor: its radius and its middle's offset from the skylight's, away from the sun (m), how much
 * light it adds, how high it lies, and how much of it the glazing bars take. The bars are the frame's (see the kit): six
 * spokes from a ring of radius `hub`.
 */
export const PATCH = { radius: 1.5, offset: [-0.22, 0.15], colour: [0.32, 0.28, 0.2], y: 0.004, shadow: 0.22, hub: 0.4 };

const OCTAVES = 4;
const OCTAVES_LOW = 2;

const SKY_VERTEX = /* glsl */ `
varying vec3 vWorld;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

/*
 * The sky is worked out from the line of sight alone, as something very far off: walking under it, the frame and the
 * shaft slide across the clouds, which drift.
 */
const SKY_FRAGMENT = /* glsl */ `
uniform float uTime;
varying vec3 vWorld;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 345.45));
  p += dot(p, p + 34.345);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) {
  float sum = 0.0;
  float all = 0.0;
  float amp = 0.5;
  for (int i = 0; i < OCTAVES; i++) {
    sum += amp * noise(p);
    all += amp;
    p = p * 2.03 + 17.1;
    amp *= 0.5;
  }
  return sum / all;
}

void main() {
  vec3 view = normalize(vWorld - cameraPosition);
  vec3 sun = normalize(${vec(SKY.sun)});
  vec3 color = mix(${vec(SKY.horizon)}, ${vec(SKY.zenith)}, smoothstep(0.55, 1.0, view.y));
  float toSun = max(dot(view, sun), 0.0);
  color += ${vec(SKY.glow)} * (0.5 * pow(toSun, 60.0) + 0.12 * pow(toSun, 8.0));

  // A layer of cloud far overhead, and drifting.
  vec2 p = view.xz / max(view.y, 0.2) * 4.5 + vec2(mod(uTime, 4096.0)) * vec2(0.045, 0.016);
  float body = fbm(p);
  // Where there is less cloud toward the sun, this is its lit edge.
  float lit = smoothstep(-0.08, 0.1, body - fbm(p + sun.xz * 0.6));
  color = mix(color, mix(${vec(SKY.shade)}, ${vec(SKY.cloud)}, lit), smoothstep(0.47, 0.7, body));
  gl_FragColor = vec4(color, 1.0);
}`;

const SHAFT_VERTEX = /* glsl */ `
varying vec2 vUv;
varying vec3 vInward;
void main() {
  vUv = uv;
  // The cylinder stands upright and unturned: its own normal is the world's.
  vInward = -normal;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const shaftFragment = (radius) => /* glsl */ `
varying vec2 vUv;
varying vec3 vInward;
void main() {
  float up = vUv.y;
  vec3 color = mix(${vec(SHAFT.low)}, ${vec(SHAFT.high)}, up * up);
  // The panels' joints: round the shaft, and one half way up.
  float panel = abs(fract(vUv.x * ${float(SHAFT.panels)} + 0.5) - 0.5) * ${float((2 * Math.PI * radius) / SHAFT.panels)};
  float joint = min(panel, abs(up - 0.5) * ${float(SKYLIGHT.depth)});
  color *= mix(0.7, 1.0, smoothstep(0.006, 0.006 + max(fwidth(joint), 1e-4), joint));
  // The sun comes down the side that faces it, further the more it does.
  float facing = max(dot(normalize(vInward.xz), normalize(${vec([SKY.sun[0], SKY.sun[2]])})), 0.0);
  color += ${vec(SHAFT.sunlit)} * facing * smoothstep(-0.1, 0.1, up - 1.0 + 0.7 * facing);
  gl_FragColor = vec4(color, 1.0);
}`;

const PATCH_VERTEX = /* glsl */ `
varying vec2 vAt;
void main() {
  vAt = position.xz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

/* Soft all over: the frame that throws the shadows is far over the floor. */
const PATCH_FRAGMENT = /* glsl */ `
varying vec2 vAt;
void main() {
  float r = length(vAt);
  float light = 1.0 - smoothstep(${float(PATCH.radius * 0.76)}, ${float(PATCH.radius * 1.04)}, r);
  float sixth = ${float(Math.PI / 3)};
  float aside = (fract(atan(vAt.y, vAt.x) / sixth + 0.5) - 0.5) * sixth;
  float spoke = (1.0 - smoothstep(0.01, 0.1, abs(sin(aside)) * r)) * step(${float(PATCH.hub)}, r);
  float hub = 1.0 - smoothstep(0.02, 0.11, abs(r - ${float(PATCH.hub)}));
  light *= 1.0 - ${float(PATCH.shadow)} * max(spoke, hub);
  gl_FragColor = vec4(${vec(PATCH.colour)} * light, 1.0);
}`;

/** The escape chamber's skylight: the steelwork in the kit material (`ctx.kitMaterial`), the rest in its own. */
export class SkylightView {
  /** `lid` has closed the hole in the ceiling till now (see RoomBuilder). */
  constructor(sim, room, ctx, lid = null) {
    this.sim = sim;
    this.room = room;
    this.lid = lid;
    const { x, z, y, top, radius } = skylightPlace(room);

    this.sky = new THREE.Mesh(
      new THREE.CircleGeometry(SKYLIGHT.sky.radius, SKYLIGHT.segments),
      new THREE.ShaderMaterial({ defines: { OCTAVES }, uniforms: { uTime: { value: 0 } }, vertexShader: SKY_VERTEX, fragmentShader: SKY_FRAGMENT }),
    );
    this.sky.rotation.x = Math.PI / 2;
    this.sky.position.set(x, top + SKYLIGHT.sky.over, z);

    this.shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(radius, radius, SKYLIGHT.depth, SKYLIGHT.segments, 1, true),
      new THREE.ShaderMaterial({ vertexShader: SHAFT_VERTEX, fragmentShader: shaftFragment(radius), side: THREE.BackSide }),
    );
    this.shaft.position.set(x, y + SKYLIGHT.depth / 2, z);
    // Lit by the day: no ambient occlusion on either.
    this.sky.userData.noAO = this.shaft.userData.noAO = true;

    // The collar at the ceiling and the frame at the top of the shaft, in one draw.
    this.steel = kitMesh(ctx, ctx.kit.merged(`skylight:${room.index}`, () =>
      merge([placed(ctx.kit.geometry('skylight_collar')), placed(ctx.kit.geometry('skylight_frame'), { y: SKYLIGHT.depth })])));
    this.steel.position.set(x, y, z);

    this.patch = new THREE.Mesh(
      new THREE.CircleGeometry(PATCH.radius * 1.06, 48).rotateX(-Math.PI / 2),
      new THREE.ShaderMaterial({
        vertexShader: PATCH_VERTEX,
        fragmentShader: PATCH_FRAGMENT,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    this.patch.position.set(x + PATCH.offset[0], PATCH.y, z + PATCH.offset[1]);
    // It lies on the floor, which is Ultra's mirror: there is nothing of it for the mirrored view.
    this.patch.layers.set(NO_REFLECTION_LAYER);

    this.group = new THREE.Group();
    this.group.add(this.sky, this.shaft, this.steel, this.patch);
    if (lid) lid.visible = false;
  }

  /** `time` is the real clock: the clouds drift on behind the results. */
  update(time) {
    this.sky.material.uniforms.uTime.value = time;
  }

  applyTier(tier) {
    const { material } = this.sky;
    const octaves = tier?.name === 'low' ? OCTAVES_LOW : OCTAVES;
    if (material.defines.OCTAVES === octaves) return;
    material.defines.OCTAVES = octaves;
    material.needsUpdate = true;
  }

  dispose() {
    for (const mesh of [this.sky, this.shaft, this.patch]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    if (this.lid) this.lid.visible = true;
  }
}
