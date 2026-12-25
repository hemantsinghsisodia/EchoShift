import * as THREE from 'three';
import { energyShared } from './EnergyMaterials.js';
import { kitMesh, merge } from './ViewParts.js';
import { wallBox, wallPlace } from './WallPlace.js';

/**
 * An emblem of three woven rings on a wall (see tools/build_lab_kit.py), one for each of three plates, with a lens in
 * the middle of them. A ring lights while its plate is held, and the lens while the door that wants all three does. That
 * only repeats what the plates, their wires and the door already show. Drawing only: nothing collides with it. A room
 * has one when its config gives `decor.triad: { wall, face, at, y, plates, door }`: where it hangs (see wallPlace), the
 * ids of the plates of the left, the right and the top ring, and the door's.
 */
export const TRIAD = {
  /** Its size, how far it stands off its wall, and where its back is: the wall's rail runs in behind it (m). */
  width: 2.46,
  height: 2.36,
  depth: 0.16,
  back: 0.048,
  /** A ring: the radius of its middle line, its width, and how deep its channel is (m). */
  ring: { radius: 0.675, width: 0.13, thick: 0.034 },
  /** The rings' middles from the emblem's: left, right and top (m). The kit's rings are modelled about these. */
  rings: [{ x: -0.3897, y: -0.3375 }, { x: 0.3897, y: -0.3375 }, { x: 0, y: 0.3375 }],
  /** How long the leading edge of a ring's light is (m); at least two pixels. */
  soft: 0.015,
};

export const TRIAD_PARTS = ['triad_plate', 'triad_rings', 'triad_strip_state'];

export const TRIAD_MOVE = {
  /** A ring's light runs from its foot up both sides to the top in `fill` s, and drains the same way in `drain` s. */
  fill: 0.35,
  drain: 0.25,
  /** The lens' one soft pulse as it comes on: how long (s), and how much brighter at its height. */
  pulse: { time: 0.6, gain: 0.8 },
};

const spec = (room) => room.cfg.decor?.triad;

/**
 * Where a room's emblem hangs: the middle of its back on the wall's face, room-local, with the turn (`rotY`) that makes
 * its own +z look into the room. Null in a room without one.
 */
export function triadPlace(room) {
  return spec(room) ? wallPlace(room, spec(room)) : null;
}

/** The box a room's emblem takes, room-local `{ min, max }`, for its dressing to keep clear of. Null without one. */
export function triadBox(room) {
  return spec(room) ? wallBox(room, spec(room), TRIAD.width / 2, TRIAD.height / 2, TRIAD.depth) : null;
}

/**
 * How much of a ring's light is lit (0..1) at `u`, from its foot (0) to its top (1), when it is filled to `fill`;
 * `width` is the leading edge, in the same measure. The shader below does the same.
 */
export function triadLit(u, fill, width) {
  return THREE.MathUtils.clamp((fill - u + fill * width) / width, 0, 1);
}

/** The number `aTriad` gives the lens, after the three rings'. */
const LENS = 3;

/**
 * A copy of the lights' geometry with `aTriad` on each vertex: which light it is (a ring's number, or the lens') and, on
 * a ring, how far round it is from the ring's foot (0) to its top (1). The kit holds them as one part, so the pieces are
 * told apart here: each is joined up, and a ring's has its middle where the ring's is.
 */
function tagged(geometry) {
  const out = geometry.clone();
  const position = out.getAttribute('position');
  const { index } = out;
  /** Vertices in one place count as one: `slot[i]` is the place of vertex `i`. */
  const places = new Map();
  const slot = Array.from({ length: position.count }, (_, i) => {
    const key = [position.getX(i), position.getY(i), position.getZ(i)].map((v) => Math.round(v * 1e4)).join();
    if (!places.has(key)) places.set(key, places.size);
    return places.get(key);
  });
  const parent = Array.from({ length: places.size }, (_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < index.count; i += 3) {
    const first = find(slot[index.getX(i)]);
    for (const k of [1, 2]) parent[find(slot[index.getX(i + k)])] = first;
  }
  /** Each piece's places, summed up. */
  const sums = new Map();
  const done = new Set();
  slot.forEach((place, i) => {
    if (done.has(place)) return;
    done.add(place);
    const piece = find(place);
    const sum = sums.get(piece) ?? { x: 0, y: 0, count: 0 };
    sum.x += position.getX(i);
    sum.y += position.getY(i);
    sum.count++;
    sums.set(piece, sum);
  });
  const which = new Map(
    [...sums].map(([piece, { x, y, count }]) => {
      const ring = TRIAD.rings.findIndex((c) => Math.hypot(c.x - x / count, c.y - y / count) < 0.05);
      return [piece, ring < 0 ? LENS : ring];
    }),
  );
  const tags = new Float32Array(position.count * 2);
  slot.forEach((place, i) => {
    const id = which.get(find(place));
    let u = 0;
    if (id !== LENS) {
      const dx = position.getX(i) - TRIAD.rings[id].x;
      const dy = position.getY(i) - TRIAD.rings[id].y;
      u = Math.acos(THREE.MathUtils.clamp(-dy / Math.hypot(dx, dy), -1, 1)) / Math.PI;
    }
    tags.set([id, u], 2 * i);
  });
  out.setAttribute('aTriad', new THREE.BufferAttribute(tags, 2));
  return out;
}

const PARS = /* glsl */ `
varying vec2 vTriad;
uniform vec3 uFill;
uniform vec3 uLit;
uniform vec3 uDim;
uniform vec3 uLens;
uniform float uSoft;
uniform float uPower;`;

const APPLY = /* glsl */ `
  {
    // A ring lit from its foot up to its fill, with a soft edge (see triadLit), or the lens.
    float width = max(uSoft, 2.0 * fwidth(vTriad.y));
    float fill = vTriad.x < 0.5 ? uFill.x : (vTriad.x < 1.5 ? uFill.y : uFill.z);
    float lit = clamp((fill - vTriad.y + fill * width) / width, 0.0, 1.0);
    diffuseColor.rgb = (vTriad.x > 2.5 ? uLens : mix(uDim, uLit, lit)) * uPower;
  }`;

/**
 * The emblem's lights in one material: unlit like the lab's strips (fogged, and bloomed the same) and failing with the
 * lab's power. What it shows is in `userData.uniforms`.
 */
function createLightMaterial() {
  const material = new THREE.MeshBasicMaterial();
  const uniforms = {
    uFill: { value: new THREE.Vector3() },
    uLit: { value: new THREE.Color() },
    uDim: { value: new THREE.Color() },
    uLens: { value: new THREE.Color() },
    uSoft: { value: TRIAD.soft / (Math.PI * TRIAD.ring.radius) },
  };
  material.userData.uniforms = uniforms;
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.uniforms.uPower = energyShared.uPower;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aTriad;\nvarying vec2 vTriad;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTriad = aTriad;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>${PARS}`)
      .replace('#include <color_fragment>', `#include <color_fragment>${APPLY}`);
  };
  material.customProgramCacheKey = () => 'triad-lights';
  return material;
}

/** A room's emblem: plate and rings as one mesh in the kit material (`ctx.kitMaterial`), and the lights as another. */
export class TriadView {
  constructor(sim, room, ctx) {
    this.sim = sim;
    this.room = room;
    this.mats = ctx.mats;
    /** The lights run by the simulation's clock, so that a paused game leaves them still. */
    this.simTimed = true;
    const { plates, door } = spec(room);
    this.plates = plates.map((id) => room.byId[id]);
    this.door = room.byId[door];

    const solid = ctx.kit.merged('triad:solid', () => merge([ctx.kit.geometry('triad_plate'), ctx.kit.geometry('triad_rings')]));
    this.solid = kitMesh(ctx, solid);
    this.solid.castShadow = this.solid.receiveShadow = true;
    const lights = ctx.kit.merged('triad:lights', () => tagged(ctx.kit.geometry('triad_strip_state')));
    this.strip = new THREE.Mesh(lights, createLightMaterial());

    const { x, y, z, rotY } = triadPlace(room);
    this.group = new THREE.Group();
    this.group.position.set(room.origin.x + x, y, room.origin.z + z);
    this.group.rotation.y = rotY;
    this.group.add(this.solid, this.strip);
    this.snap();
    this.update(0, 1, 0);
  }

  /** Puts the lights where the plates and the door say, at once. */
  snap() {
    this.strip.material.userData.uniforms.uFill.value.set(...this.plates.map((plate) => (plate.signal ? 1 : 0)));
    /** Whether the door wanted open last frame, and the seconds since it first did, for the lens' pulse. */
    this.on = this.door.wantOpen;
    this.since = TRIAD_MOVE.pulse.time;
    this.roomClock = this.room.clock;
  }

  /** `alpha` goes unused: `dt` is simulated time, which already runs as smoothly as the frames. */
  update(time, alpha, dt = 0) {
    // The room's clock starts again with a restart, and the lights are as they should be at once.
    if (this.room.clock < this.roomClock) this.snap();
    this.roomClock = this.room.clock;
    const { uFill, uLit, uDim, uLens } = this.strip.material.userData.uniforms;
    this.plates.forEach((plate, i) => {
      const fill = uFill.value.getComponent(i);
      uFill.value.setComponent(i, plate.signal ? Math.min(1, fill + dt / TRIAD_MOVE.fill) : Math.max(0, fill - dt / TRIAD_MOVE.drain));
    });
    const on = this.door.wantOpen;
    this.since = on && !this.on ? 0 : this.since + dt;
    this.on = on;

    uLit.value.copy(this.mats.green.userData.baseColor);
    uDim.value.copy(this.mats.blueDim.userData.baseColor);
    const { pulse } = TRIAD_MOVE;
    const swell = this.since < pulse.time ? pulse.gain * Math.sin((Math.PI * this.since) / pulse.time) ** 2 : 0;
    if (on) uLens.value.copy(this.mats.green.userData.baseColor).multiplyScalar(1 + swell);
    else uLens.value.copy(this.mats.off.userData.baseColor);
  }

  dispose() {
    this.strip.material.dispose();
  }
}
