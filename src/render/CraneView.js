import * as THREE from 'three';
import { energyShared } from './EnergyMaterials.js';
import { kitMesh } from './ViewParts.js';

/**
 * A hoist on a monorail under the ceiling (see tools/build_lab_kit.py): an I-beam from wall to wall, a trolley on it, and
 * slung under the trolley a pallet with the lab's own crate. Now and then it carries the load from one stop to the other,
 * and the load swings and settles. Drawing only: nothing collides with it, it hangs clear over any head and it tells the
 * player nothing. A room has one when its config gives `decor.crane: { axis: 'z', at, from, to, stops: [a, b] }`: the
 * beam runs along z (as it is modelled) at x = `at`, its ends on the walls at `from` and `to`, and the trolley rests at
 * z = a and z = b.
 */
export const CRANE = {
  /** The swing's pivot under the trolley, over the floor (m): the origin of the trolley and of the load. */
  pivot: 4.4,
  /** The beam as modelled: its length, which a room's `to - from` must be. */
  beam: { length: 10.6 },
  /** How far to each side of the beam's axis any of it reaches, and the height nothing that hangs ever comes under. */
  half: 0.58,
  clear: 3.25,
  /** The pallet: its underside and its top over the floor at rest, and half its width and depth. */
  pallet: { underside: 3.29, top: 3.365, halfX: 0.575, halfZ: 0.495 },
  /** The lab's own crate on it: how much bigger than on a floor, and turned a little, as it was set down. */
  crate: { scale: 1.4, turn: THREE.MathUtils.degToRad(12) },
};

export const CRANE_PARTS = ['crane_rail', 'crane_trolley', 'crane_load', 'crane_beacon_state', 'decor_crate'];

export const CRANE_MOVE = {
  /** A rest at stop A, the run to B, a rest there and the run back (s), and the whole of it. */
  rest: 15.5,
  travel: 6.5,
  cycle: 44,
  /** How far into the first rest it begins: 8 s of it are left. */
  start: 7.5,
  /** A run's speed is a trapezoid: this long (s) to get up to speed, and as long to stop. */
  ramp: 2.8,
  /** The load as a pendulum: its length (m), gravity and damping ratio. */
  swing: { length: 1, gravity: 9.81, damping: 0.1 },
  /** What it never quite stops doing: rad, and s a swing. */
  idle: { angle: THREE.MathUtils.degToRad(0.25), period: 5.3 },
  /** The trolley's lamp, amber: `rest` of it while still, pulsing at about `hz` from `lead` s before a run to after. */
  beacon: { colour: [1.7, 0.85, 0.08], rest: 0.2, hz: 1, lead: 0.5 },
};

const spec = (room) => room.cfg.decor?.crane;

/** Where the crane is: the beam's axis, the pivot's height and the beam's middle, room-local. Null without one. */
export function cranePlace(room) {
  const crane = spec(room);
  return crane ? { x: crane.at, y: CRANE.pivot, z: (crane.from + crane.to) / 2 } : null;
}

/** The box all of it stays in, however it travels and swings, room-local `{ min, max }`. Null without one. */
export function craneBox(room) {
  const crane = spec(room);
  return crane ? { min: [crane.at - CRANE.half, CRANE.clear, crane.from], max: [crane.at + CRANE.half, room.h, crane.to] } : null;
}

/** How far into its cycle the crane is, `time` seconds into its own clock. */
export function phaseAt(time) {
  return THREE.MathUtils.euclideanModulo(time + CRANE_MOVE.start, CRANE_MOVE.cycle);
}

/** The share of a run done `t` seconds into it. */
function runShare(t) {
  const { travel, ramp } = CRANE_MOVE;
  const top = 1 / (travel - ramp);
  if (t <= 0) return 0;
  if (t >= travel) return 1;
  if (t < ramp) return (top * t * t) / (2 * ramp);
  if (t > travel - ramp) return 1 - (top * (travel - t) ** 2) / (2 * ramp);
  return top * (t - ramp / 2);
}

/** The trolley's way from stop A (0) to stop B (1) at `phase`. */
export function travelAt(phase) {
  const { rest, travel } = CRANE_MOVE;
  return runShare(phase - rest) - runShare(phase - (2 * rest + travel));
}

/** The trolley's acceleration at `phase`, in shares of its way a second a second. */
function pullAt(phase) {
  const { rest, travel, ramp } = CRANE_MOVE;
  const a = 1 / ((travel - ramp) * ramp);
  const run = (t) => (t < 0 || t >= travel ? 0 : t < ramp ? a : t >= travel - ramp ? -a : 0);
  return run(phase - rest) - run(phase - (2 * rest + travel));
}

/** The table's entries in a cycle (60 a second), and the steps of the sum between two. */
const SAMPLES = 2640;
const SUBSTEPS = 4;

/**
 * The swing the trolley's starts and stops give the load, over one settled cycle: `angles` (rad about x, positive with
 * the load toward -z) every `step` seconds. `distance` (m, toward +z) is how far a run takes the trolley.
 */
export function swingTable(distance) {
  const { cycle, swing } = CRANE_MOVE;
  const w = Math.sqrt(swing.gravity / swing.length);
  const step = cycle / SAMPLES;
  const h = step / SUBSTEPS;
  const angles = new Float32Array(SAMPLES);
  let angle = 0;
  let rate = 0;
  // Once round to settle, and once more to keep.
  for (let i = -SAMPLES; i < SAMPLES; i++) {
    if (i >= 0) angles[i] = angle;
    for (let k = 0; k < SUBSTEPS; k++) {
      const pull = distance * pullAt((i * step + k * h + cycle) % cycle);
      rate += (pull / swing.length - w * w * angle - 2 * swing.damping * w * rate) * h;
      angle += rate * h;
    }
  }
  return { step, angles };
}

/** The load's swing (rad about x), `time` seconds into the crane's clock: what `table` holds, and the idle sway. */
export function swingAt({ step, angles }, time) {
  const at = phaseAt(time) / step;
  const whole = Math.floor(at);
  const from = angles[whole % angles.length];
  const to = angles[(whole + 1) % angles.length];
  const { angle, period } = CRANE_MOVE.idle;
  return from + (to - from) * (at - whole) + angle * Math.sin((2 * Math.PI * time) / period);
}

/** The lamp's level (0..1) at `phase`: low at rest, soft pulses round each run. */
export function beaconAt(phase) {
  const { rest, travel, cycle, beacon } = CRANE_MOVE;
  const lit = travel + 2 * beacon.lead;
  // A whole number of pulses, so that the last one ends as softly as the first began.
  const pulses = Math.round(lit * beacon.hz);
  // Seconds since the lamp last woke, `lead` s before either run sets off.
  const there = THREE.MathUtils.euclideanModulo(phase - rest + beacon.lead, cycle);
  const back = THREE.MathUtils.euclideanModulo(phase - (2 * rest + travel) + beacon.lead, cycle);
  const t = Math.min(there, back);
  if (t >= lit) return beacon.rest;
  return beacon.rest + (1 - beacon.rest) * (0.5 - 0.5 * Math.cos((2 * Math.PI * pulses * t) / lit));
}

/** The lamp's light: unlit like the lab's strips, and failing with the lab's power. */
function createBeaconMaterial() {
  const material = new THREE.MeshBasicMaterial();
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uPower = energyShared.uPower;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uPower;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= uPower;');
  };
  material.customProgramCacheKey = () => 'crane-beacon';
  return material;
}

const UP = new THREE.Vector3(0, 1, 0);

/** Stands the crate on the pallet, its middle under the pivot, turned as it was set down. */
function setDown(crate) {
  const { geometry } = crate;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const middle = geometry.boundingBox.getCenter(new THREE.Vector3());
  const { scale, turn } = CRANE.crate;
  crate.scale.setScalar(scale);
  crate.rotation.y = turn;
  crate.position.set(-middle.x, -geometry.boundingBox.min.y, -middle.z).multiplyScalar(scale).applyAxisAngle(UP, turn);
  crate.position.y += CRANE.pallet.top - CRANE.pivot;
}

/** A room's crane: the beam, trolley and load in the kit material (`ctx.kitMaterial`), and the lamp. */
export class CraneView {
  constructor(sim, room, ctx) {
    this.sim = sim;
    this.room = room;
    /** It moves by the simulation's clock, so that a paused game leaves it still. */
    this.simTimed = true;
    /** Its own time (s), which starts when the player first comes into the room, so that they see it move. */
    this.clock = 0;
    this.started = false;
    this.tick = sim.tick;

    const { x, z } = cranePlace(room);
    this.stops = spec(room).stops;
    this.table = swingTable(this.stops[1] - this.stops[0]);

    /** A solid part: it casts shadows and takes them, as the crates on the floor do. */
    const part = (name) => {
      const mesh = kitMesh(ctx, ctx.kit.geometry(name));
      mesh.castShadow = mesh.receiveShadow = true;
      return mesh;
    };
    this.rail = part('crane_rail');
    this.rail.position.set(0, room.h, z);
    this.body = part('crane_trolley');
    this.slung = part('crane_load');
    this.crate = part('decor_crate');
    setDown(this.crate);
    this.beacon = new THREE.Mesh(ctx.kit.geometry('crane_beacon_state'), createBeaconMaterial());

    /** What swings, as one, about the pivot; and the trolley, which carries the pivot along the beam. */
    this.load = new THREE.Group();
    this.load.add(this.slung, this.crate);
    this.trolley = new THREE.Group();
    this.trolley.position.y = CRANE.pivot;
    this.trolley.add(this.body, this.beacon, this.load);
    this.group = new THREE.Group();
    this.group.position.set(room.origin.x + x, 0, room.origin.z);
    this.group.add(this.rail, this.trolley);
    this.pose();
  }

  /** `alpha` goes unused: `dt` is simulated time, which already runs as smoothly as the frames. */
  update(time, alpha, dt = 0) {
    // A new game counts its ticks from 0 again, and the crane starts over with it.
    if (this.sim.tick < this.tick) {
      this.started = false;
      this.clock = 0;
    }
    this.tick = this.sim.tick;
    this.started ||= this.sim.room === this.room;
    if (this.started) this.clock += dt;
    this.pose();
  }

  /** Sets the trolley, the load and the lamp as they are at `clock`. */
  pose() {
    const phase = phaseAt(this.clock);
    this.trolley.position.z = this.stops[0] + (this.stops[1] - this.stops[0]) * travelAt(phase);
    this.load.rotation.x = swingAt(this.table, this.clock);
    const level = beaconAt(phase);
    const [r, g, b] = CRANE_MOVE.beacon.colour;
    this.beacon.material.color.setRGB(r * level, g * level, b * level);
  }

  dispose() {
    this.beacon.material.dispose();
  }
}
