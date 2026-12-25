import * as THREE from 'three';
import { CYCLE_SECONDS, CYCLE_TICKS, WALL_THICKNESS } from '../core/config.js';
import { energyShared } from './EnergyMaterials.js';
import { kitMesh } from './ViewParts.js';

/**
 * A big wall clock (see tools/build_lab_kit.py) whose one hand goes round once an Echo cycle, in step with the HUD's
 * timer, inside a ring of light for the time left. Drawing only: nothing collides with it, and it shows nothing the HUD
 * does not. A room has one when its config gives `decor.clock: { wall, at, y }`.
 */
export const CLOCK = {
  /** Its radius, and how far it stands off its wall (m). */
  radius: 1.1,
  depth: 0.16,
};

export const CLOCK_PARTS = ['clock_case', 'clock_hand', 'clock_ring_state'];

/** For each wall, the way its face looks into the room, [x, z]. A clock's `at` runs along the other axis. */
const WALLS = { west: [1, 0], east: [-1, 0], north: [0, 1], south: [0, -1] };

/**
 * Where a room's clock hangs: the middle of its back on the wall's face, room-local, with the turn (`rotY`) that makes
 * its own +z look into the room. Null in a room without one.
 */
export function clockPlace({ cfg, w, d }) {
  const clock = cfg.decor?.clock;
  if (!clock) return null;
  const [nx, nz] = WALLS[clock.wall];
  const x = nx ? -nx * (w / 2 - WALL_THICKNESS / 2) : clock.at;
  const z = nz ? -nz * (d / 2 - WALL_THICKNESS / 2) : clock.at;
  return { x, y: clock.y, z, rotY: Math.atan2(nx, nz) };
}

/** The box a room's clock takes, room-local `{ min, max }`, for its dressing to keep clear of. Null without one. */
export function clockBox(room) {
  const place = clockPlace(room);
  if (!place) return null;
  const [nx, nz] = WALLS[room.cfg.decor.clock.wall];
  const middle = [place.x, place.y, place.z];
  const half = [nx ? 0 : CLOCK.radius, CLOCK.radius, nz ? 0 : CLOCK.radius];
  const out = [nx * CLOCK.depth, 0, nz * CLOCK.depth];
  return { min: middle.map((v, i) => v - half[i] + Math.min(0, out[i])), max: middle.map((v, i) => v + half[i] + Math.max(0, out[i])) };
}

/**
 * What the clock of `room` shows: `turn`, the share of the cycle done (0..1), `left`, the rest, and `mode`: 'run', 'warn'
 * in the last seconds, 'done' in a cleared room. Only its own room's running cycle takes it off the top. It is read from
 * the simulation alone, by the HUD's own rules (UI.update), so the two agree. Writes into `out`.
 */
export function clockState(sim, room, out = {}) {
  const running = sim.room === room && sim.recording;
  out.turn = running ? sim.cycleTick / CYCLE_TICKS : 0;
  out.left = 1 - out.turn;
  if (running) out.mode = sim.cycleRemaining <= 3 ? 'warn' : 'run';
  else out.mode = room.complete ? 'done' : 'run';
  return out;
}

/** The lab's glow strips the ring takes its colour and brightness from, by mode. */
const RING_COLOUR = { run: 'blue', warn: 'red', done: 'green' };
/** The spent part of the ring, as a share of the lit. */
const SPENT = 0.025;

/**
 * How much of a pixel of the ring is lit (0..1): the pixel is `s` turns clockwise from the top and `width` turns wide,
 * with `left` of the cycle to come, and the lit arc runs from the hand on to the top. It is the lit share of the pixel's
 * own stretch of the circle, which holds for any `s` and leaves no hairline at the top when the ring is whole or empty.
 * The shader below does the same.
 */
export function ringLit(s, width, left) {
  /** The lit length from the top round to `u` turns. */
  const fill = (u) => Math.floor(u) * left + Math.max(u - Math.floor(u) - (1 - left), 0);
  return THREE.MathUtils.clamp((fill(s + width / 2) - fill(s - width / 2)) / width, 0, 1);
}

const RING_PARS = /* glsl */ `
varying vec2 vClock;
uniform float uLeft;
uniform float uPower;
float clockFill(float u) { return floor(u) * uLeft + max(fract(u) - (1.0 - uLeft), 0.0); }`;

const RING_APPLY = /* glsl */ `
  {
    // Turns clockwise from the top. The pixel's width comes from its position, as the angle jumps at the bottom.
    float s = atan(vClock.x, vClock.y) / 6.28318530718;
    float w = max(length(fwidth(vClock)) / (6.28318530718 * length(vClock)), 1e-5);
    float lit = clamp((clockFill(s + 0.5 * w) - clockFill(s - 0.5 * w)) / w, 0.0, 1.0);
    diffuseColor.rgb *= mix(${SPENT}, 1.0, lit) * uPower;
  }`;

/**
 * The ring's light: an unlit strip like the lab's (fogged, and bloomed the same), lit over the share of its circle that
 * `userData.left` says, and failing with the lab's power like the other state parts.
 */
function createRingMaterial() {
  const material = new THREE.MeshBasicMaterial();
  const left = { value: 1 };
  material.userData.left = left;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uLeft = left;
    shader.uniforms.uPower = energyShared.uPower;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vClock;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvClock = position.xy;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>${RING_PARS}`)
      .replace('#include <color_fragment>', `#include <color_fragment>${RING_APPLY}`);
  };
  material.customProgramCacheKey = () => 'clock-ring';
  return material;
}

/**
 * A hand whose time has jumped (a restart, a cleared room) flies back instead of snapping: it keeps a lag behind the
 * time, which dies away with this time constant (s) and is dropped when this small (turns).
 */
const SETTLE = 0.05;
const SNAP = 0.5 / 360;
/** Time going back by more than this (turns) is no rounding. */
const SLACK = 5 / 360;
const TAU = 2 * Math.PI;

/** A room's wall clock: the case and hand in the kit material (`ctx.kitMaterial`), and the ring. */
export class ClockView {
  constructor(sim, room, ctx) {
    this.sim = sim;
    this.room = room;
    this.mats = ctx.mats;
    /** Scratch for clockState. */
    this.state = {};
    /** How far the hand still is ahead of the time (turns), and the time shown last frame. */
    this.lag = 0;
    this.last = null;

    const { x, y, z, rotY } = clockPlace(room);
    this.group = new THREE.Group();
    this.group.position.set(room.origin.x + x, y, room.origin.z + z);
    this.group.rotation.y = rotY;
    this.case = kitMesh(ctx, ctx.kit.geometry('clock_case'));
    this.hand = kitMesh(ctx, ctx.kit.geometry('clock_hand'));
    this.ring = new THREE.Mesh(ctx.kit.geometry('clock_ring_state'), createRingMaterial());
    // Solid, like the wall equipment, so they shade the wall and the dial; a light does neither.
    for (const m of [this.case, this.hand]) m.castShadow = m.receiveShadow = true;
    this.group.add(this.case, this.hand, this.ring);
    this.update(0, 1, 0);
  }

  /** `alpha` goes unused: the HUD does not interpolate between steps, and the two must agree. */
  update(time, alpha, dt = 0) {
    const { turn, left, mode } = clockState(this.sim, this.room, this.state);
    const back = (this.last ?? turn) - turn;
    this.last = turn;
    // The wrap goes back too, but from there a frame's running would have brought the time here.
    if (back > SLACK && 1 - back > dt / CYCLE_SECONDS + SLACK) this.lag += back;
    this.lag *= Math.exp(-dt / SETTLE);
    if (this.lag < SNAP) this.lag = 0;
    this.hand.rotation.z = -TAU * (turn + this.lag);
    // The light follows the time itself, not the hand's lag.
    this.ring.material.userData.left.value = left;
    this.ring.material.color.copy(this.mats[RING_COLOUR[mode]].userData.baseColor);
  }

  dispose() {
    this.ring.material.dispose();
  }
}
