import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { NO_REFLECTION_LAYER } from './FloorReflector.js';
import { FAN, fanPlace } from './WallFan.js';
import { kitMesh, merge } from './ViewParts.js';
import { float, labUniforms, vec } from './ControlRoomView.js';

/**
 * A big slow ventilation fan high on a wall (see tools/build_lab_kit.py and WallFan.js): the steel housing and its guard,
 * five blades turning in it, a short duct behind with a work lamp at its end and the blades' soft shadows going round in
 * the light on the floor. Drawing only: nothing collides with it and it tells the player nothing. The lamp is the lab's
 * power and fails with it; the blades turn on.
 */
export const FAN_PARTS = ['fan_housing', 'fan_guard', 'fan_rotor'];

/** The rotor: its mean speed, the share it gains and loses by, and how long (s) one such swell takes. */
export const FAN_MOVE = { rpm: 9, swell: 0.1, period: 20 };

const TURN = 2 * Math.PI;
const SPEED = (FAN_MOVE.rpm * TURN) / 60;

/** The rotor's angle (rad) `time` seconds in. A whole swell is a whole number of turns. */
export function fanAngle(time) {
  const rate = TURN / FAN_MOVE.period;
  return SPEED * (time + (FAN_MOVE.swell / rate) * (1 - Math.cos(rate * time)));
}

/** The duct and the lamp at its end, linear before the tone curve: the lamp barely over the bloom's threshold. */
export const FAN_LAMP = {
  near: [0.14, 0.17, 0.22],
  far: [0.9, 1.04, 1.22],
  centre: [1.75, 1.98, 2.15],
  rim: [1.3, 1.5, 1.72],
  panels: 12,
};

/**
 * The light it throws on the floor: a soft ellipse `out` from the wall, `half` wide and long, with the blades' and the
 * hub's shadows in it, added on: `colour` times `strength` at its brightest, about a third of the sun's patch in the
 * escape chamber, so that it reads as slow shade going round and not as a marker (tune `strength`). `shade` is the share
 * a shadow takes and `blade` the angle a blade stands at in the kit's part before the rotor turns.
 */
export const FAN_PATCH = {
  out: 2.95,
  half: [3.1, 2.4],
  y: 0.004,
  strength: 0.12,
  colour: [0.9, 0.96, 1.0],
  shade: 0.85,
  blade: THREE.MathUtils.degToRad(9),
};

/**
 * Where the floor's pattern is soft: the ellipse's edge, the hub's shadow and a blade's, of its place in a fifth. The edge
 * begins well out, as much of the middle may be under something (room 5's plate).
 */
const EDGE = [0.5, 1];
const HUB = [0.14, 0.34];
const BAND = [0.2, 0.8];

const smooth = ([a, b], x) => THREE.MathUtils.smoothstep(x, a, b);

/**
 * How bright the floor's pattern is (0..1) at (u, v) of the ellipse, u along the wall and v out from it, each -1..1, with
 * the rotor at `angle`. What the patch's shader draws.
 */
export function patchLight(u, v, angle) {
  const r = Math.hypot(u, v);
  const band = 0.5 + 0.5 * Math.cos(FAN.blades * (Math.atan2(v, u) - angle - FAN_PATCH.blade));
  const blade = smooth(BAND, band) * smooth(HUB, r);
  const hub = 1 - smooth(HUB, r);
  return (1 - smooth(EDGE, r)) * (1 - FAN_PATCH.shade * Math.max(blade, hub));
}

const step = ([a, b], x) => `smoothstep(${float(a)}, ${float(b)}, ${x})`;

const DUCT_VERTEX = /* glsl */ `
varying vec3 vAt;
varying float vEnd;
#include <fog_pars_vertex>
void main() {
  vAt = position;
  vEnd = normal.z;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const DUCT_FRAGMENT = /* glsl */ `
uniform float uPower;
varying vec3 vAt;
varying float vEnd;
#include <fog_pars_fragment>
/** 0 on a joint, 1 off it. */
float clear(float off) {
  return smoothstep(0.008, 0.008 + max(fwidth(off), 1e-4), off);
}
void main() {
  float r = length(vAt.xy);
  vec3 color;
  if (vEnd > 0.5) {
    // The lamp: a little darker toward its rim, faint louvres across it, and the frame it sits in.
    color = mix(${vec(FAN_LAMP.centre)}, ${vec(FAN_LAMP.rim)}, smoothstep(0.2, ${float(FAN.duct.radius)}, r));
    color *= mix(0.86, 1.0, clear(abs(fract(vAt.y / 0.19) - 0.5) * 0.19));
    color = mix(color, ${vec(FAN_LAMP.near)}, smoothstep(${float(FAN.duct.radius - 0.09)}, ${float(FAN.duct.radius - 0.07)}, r));
  } else {
    // Pale panels, brighter the nearer the lamp: joints along the duct and one round it.
    float deep = clamp(-vAt.z / ${float(FAN.duct.depth)}, 0.0, 1.0);
    color = mix(${vec(FAN_LAMP.near)}, ${vec(FAN_LAMP.far)}, deep * deep);
    float panel = fract(atan(vAt.y, vAt.x) * ${float(FAN_LAMP.panels / TURN)});
    float along = abs(panel - 0.5) * ${float((TURN * FAN.duct.radius) / FAN_LAMP.panels)};
    float round = abs(deep - 0.55) * ${float(FAN.duct.depth)};
    color *= mix(0.62, 1.0, clear(min(along, round)));
  }
  gl_FragColor = vec4(color * uPower, 1.0);
  #include <fog_fragment>
}`;

const PATCH_VERTEX = /* glsl */ `
varying vec2 vAt;
void main() {
  vAt = position.xz / ${vec(FAN_PATCH.half)};
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const PATCH_FRAGMENT = /* glsl */ `
uniform float uPower;
uniform float uStrength;
uniform float uAngle;
varying vec2 vAt;
void main() {
  float r = length(vAt);
  float hub = 1.0 - ${step(HUB, 'r')};
  float turn = atan(vAt.y, vAt.x + 1e-5) - uAngle - ${float(FAN_PATCH.blade)};
  float blade = ${step(BAND, `0.5 + 0.5 * cos(${float(FAN.blades)} * turn)`)} * (1.0 - hub);
  float light = (1.0 - ${step(EDGE, 'r')}) * (1.0 - ${float(FAN_PATCH.shade)} * max(blade, hub));
  gl_FragColor = vec4(${vec(FAN_PATCH.colour)} * (light * uStrength * uPower), 1.0);
}`;

/** The duct and the lamp at its end as one geometry, both seen from inside. */
function ductGeometry() {
  const { radius, depth } = FAN.duct;
  const tube = new THREE.CylinderGeometry(radius, radius, depth, 32, 1, true).rotateX(Math.PI / 2).translate(0, 0, -depth / 2);
  // Turned inside out.
  const index = tube.index.array;
  for (let i = 0; i < index.length; i += 3) [index[i + 1], index[i + 2]] = [index[i + 2], index[i + 1]];
  const normal = tube.getAttribute('normal').array;
  for (let i = 0; i < normal.length; i++) normal[i] = -normal[i];
  const end = new THREE.CircleGeometry(radius, 32).translate(0, 0, -depth);
  const out = mergeGeometries([tube, end], false);
  tube.dispose();
  end.dispose();
  return out;
}

/** A room's fan. `plug` is what has filled the hole in the wall till now (see RoomBuilder). */
export class WallFanView {
  constructor(sim, room, ctx, plug = null) {
    this.sim = sim;
    this.room = room;
    this.plug = plug;
    /** It turns by the simulation's clock, so that a paused game leaves it still. */
    this.simTimed = true;
    /** How far (s) into a swell it is. */
    this.clock = 0;

    const { x, y, z, rotY } = fanPlace(room);
    this.group = new THREE.Group();
    this.group.position.set(room.origin.x + x, y, room.origin.z + z);
    this.group.rotation.y = rotY;
    const { kit } = ctx;

    this.housing = kitMesh(ctx, kit.merged('fan:housing', () => merge([kit.geometry('fan_housing'), kit.geometry('fan_guard')])));
    this.housing.castShadow = this.housing.receiveShadow = true;
    // No shadow pass for it: what turns would have to be drawn into the maps again every frame.
    this.rotor = kitMesh(ctx, kit.geometry('fan_rotor'));
    this.rotor.receiveShadow = true;

    this.duct = new THREE.Mesh(
      ductGeometry(),
      new THREE.ShaderMaterial({ fog: true, uniforms: labUniforms(), vertexShader: DUCT_VERTEX, fragmentShader: DUCT_FRAGMENT }),
    );

    this.patch = new THREE.Mesh(
      new THREE.PlaneGeometry(2 * FAN_PATCH.half[0], 2 * FAN_PATCH.half[1]).rotateX(-Math.PI / 2),
      new THREE.ShaderMaterial({
        uniforms: { uPower: labUniforms().uPower, uStrength: { value: FAN_PATCH.strength }, uAngle: { value: 0 } },
        vertexShader: PATCH_VERTEX,
        fragmentShader: PATCH_FRAGMENT,
        // It only adds light: nothing of it hides anything.
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    this.patch.position.set(0, FAN_PATCH.y - y, FAN_PATCH.out);
    // The mirror floor on Ultra has nothing of it to show.
    this.patch.layers.set(NO_REFLECTION_LAYER);
    // Light, not surfaces: no ambient occlusion on either.
    this.duct.userData.noAO = this.patch.userData.noAO = true;

    this.group.add(this.housing, this.rotor, this.duct, this.patch);
    this.group.updateMatrixWorld(true);
    this.pose();
    if (plug) plug.visible = false;
  }

  /** `alpha` goes unused: `dt` is simulated time, which already runs as smoothly as the frames. */
  update(time, alpha, dt = 0) {
    this.clock = (this.clock + dt) % FAN_MOVE.period;
    this.pose();
  }

  /** Sets the rotor, and the shadows it throws, as they are at `clock`. */
  pose() {
    const angle = fanAngle(this.clock) % TURN;
    this.rotor.rotation.z = angle;
    this.patch.material.uniforms.uAngle.value = angle;
  }

  dispose() {
    for (const { geometry, material } of [this.duct, this.patch]) {
      geometry.dispose();
      material.dispose();
    }
    if (this.plug) this.plug.visible = true;
  }
}
