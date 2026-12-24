import * as THREE from 'three';
import { COLORS } from '../core/config.js';
import { buildHunterRig, hunterModelReady, poseRig, poseTail } from './HunterModel.js';
import { createFloorMarks, createHunterMaterial } from './HunterMaterial.js';
import { HunterPose } from './HunterPose.js';

/** A move this far (m) between two frames is a restart, not a walk. */
const JUMP = 1;
/** The blades' heights when open (m): what of the room they could strike. */
const BLADES_FROM = 0.5;
const BLADES_TO = 1.85;
/** Kept between the blades and anything solid (m). */
const MARGIN = 0.02;
const FAR = 100;
/** The most a tail link trails behind (rad). Small enough that the tail stays clear of the floor and the blades. */
export const TRAIL_LIMIT = 0.055;
/** Share of the model's open curl the tail takes: more, and from eye height it all but disappears behind the core. */
export const TAIL_CURL = 0.5;

/** How far in plan `box` is from the point, or FAR when it is above or below the blades. */
function gap(box, x, z) {
  if (box.max[1] <= BLADES_FROM || box.min[1] >= BLADES_TO) return FAR;
  const dx = Math.max(box.min[0] - x, 0, x - box.max[0]);
  const dz = Math.max(box.min[2] - z, 0, z - box.max[2]);
  return Math.sqrt(dx * dx + dz * dz);
}

const clamp = (v, limit) => Math.min(limit, Math.max(-limit, v));

/**
 * The Hunter on screen: the model posed by HunterPose, or today's plain shape until the model has loaded (and for good
 * if it never does), and its marks on the floor.
 */
export class HunterView {
  /** `doors`: every door that could stand in its way, its room's and the one it was entered by. */
  constructor(hunter, { mats, geos, energy = null }, { doors = hunter.room?.doors ?? [] } = {}) {
    this.hunter = hunter;
    this.doors = doors;
    this.group = new THREE.Group();
    /** What hovers and lunges; the marks stay on the floor. */
    this.figure = new THREE.Group();
    this.group.add(this.figure);
    this.pose = new HunterPose(hunter);
    const { material, uniforms } = createHunterMaterial();
    this.material = material;
    this.uniforms = uniforms;
    this.rig = null;
    this.fallback = this.buildFallback(mats, geos, energy);
    this.marks = createFloorMarks();
    this.group.add(this.marks.mesh);
    this.rings = 1;
    this.shadowStrength = 0.82;
    this.trail = null;
    this.lastYaw = this.pose.yaw;
    this.context = { clearance: FAR };
    this.placed = false;
    this.adopt();
    this.place(1);
    this.apply(0);
  }

  /** The shape the game had before the model: a dark octahedron, an eye and four orbiting shards. */
  buildFallback(mats, geos, energy) {
    const group = new THREE.Group();
    const body = new THREE.Mesh(geos.octa, mats.metalDark);
    body.scale.set(0.85, 1.2, 0.85);
    body.position.y = 1.05;
    body.castShadow = true;
    body.receiveShadow = true;
    this.eyeMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(COLORS.red).multiplyScalar(3) });
    const eye = new THREE.Mesh(geos.sphere, this.eyeMat);
    eye.scale.setScalar(0.12);
    eye.position.set(0, 1.2, -0.42);
    this.body = body;
    this.shards = [];
    for (let i = 0; i < 4; i++) {
      // Hot energy shards: a saturated red rim with a white-hot centre, so the dark body reads by its orbit.
      const shard = new THREE.Mesh(geos.octa, energy ? energy.red.core : mats.red);
      shard.scale.set(0.16, 0.35, 0.16);
      this.shards.push(shard);
      group.add(shard);
    }
    group.add(body, eye);
    this.figure.add(group);
    return group;
  }

  /** Swaps the plain shape for the model once it is there, in whatever pose it is in. */
  adopt() {
    if (this.rig || !hunterModelReady()) return;
    this.rig = buildHunterRig(this.material);
    if (!this.rig) return;
    this.rig.mesh.castShadow = true;
    this.rig.mesh.receiveShadow = true;
    this.trail = new Float32Array(this.rig.tail.length * 2);
    this.figure.remove(this.fallback);
    this.figure.add(this.rig.mesh);
  }

  /** Real shadows where the tier has them, so the painted one can be fainter. */
  applyTier(tier) {
    this.shadowStrength = tier.shadows.count > 0 ? 0.68 : 0.82;
  }

  /** How far the nearest solid thing is from (x, z), at the blades' height. */
  clearance(x, z) {
    const room = this.hunter.room;
    let near = FAR;
    const boxes = room.staticBoxes;
    for (let i = 0; i < boxes.length; i++) near = Math.min(near, gap(boxes[i], x, z));
    const doors = this.doors;
    for (let i = 0; i < doors.length; i++) if (doors[i].blocking) near = Math.min(near, gap(doors[i].box, x, z));
    const lasers = room.lasers;
    for (let i = 0; i < lasers.length; i++) if (lasers[i].active) near = Math.min(near, gap(lasers[i].box, x, z));
    return near - MARGIN;
  }

  /** Puts the figure where the simulation has it, `alpha` of the way through its step. */
  place(alpha) {
    const h = this.hunter;
    const x = h.prevPos.x + (h.pos.x - h.prevPos.x) * alpha;
    const z = h.prevPos.z + (h.pos.z - h.prevPos.z) * alpha;
    const jumped = this.placed && Math.hypot(x - this.group.position.x, z - this.group.position.z) > JUMP;
    if (jumped) this.reset();
    this.group.position.set(x, 0, z);
    this.placed = true;
  }

  /** `dt`: seconds of simulated time since the last frame; 0 while the game is paused, and nothing moves. */
  update(time, alpha, dt = 0) {
    this.adopt();
    this.place(alpha);
    this.context.clearance = this.clearance(this.group.position.x, this.group.position.z);
    this.pose.update(dt, this.context);
    this.apply(dt);
  }

  apply(dt) {
    const pose = this.pose;
    this.group.rotation.y = pose.yaw;
    this.figure.position.set(0, pose.hover, -pose.lunge);
    if (this.rig) {
      poseRig(this.rig, pose.open);
      this.sway(dt);
      poseTail(this.rig, pose.open * TAIL_CURL, this.trail);
      this.uniforms.uHeat.value = pose.heat;
      this.uniforms.uOpen.value = pose.open;
      this.uniforms.uTime.value = pose.time;
    } else {
      this.poseFallback();
    }
    if (dt > 0) {
      const wanted = pose.state === 'patrol' ? 1 : 0;
      this.rings += (wanted - this.rings) * (1 - Math.exp(-dt * 9));
    }
    const open = Math.min(1, pose.open);
    this.marks.set(pose.time, this.rings, this.shadowStrength, 0.5 + 0.32 * open);
  }

  /** Each tail link trails the turns and the walk a little behind the one above. */
  sway(dt) {
    if (!(dt > 0)) return;
    const h = this.hunter;
    const speed = Math.hypot(h.pos.x - h.prevPos.x, h.pos.z - h.prevPos.z) * 60;
    const turn = Math.atan2(Math.sin(this.pose.yaw - this.lastYaw), Math.cos(this.pose.yaw - this.lastYaw)) / dt;
    this.lastYaw = this.pose.yaw;
    const trail = this.trail;
    for (let i = 0; i < trail.length / 2; i++) {
      const k = 1 - Math.exp(-dt * (9 - i));
      // Positive pitch swings the hanging links back (+Z).
      trail[i * 2] += (clamp(speed * 0.022, TRAIL_LIMIT) - trail[i * 2]) * k;
      trail[i * 2 + 1] += (clamp(-turn * 0.018, TRAIL_LIMIT) - trail[i * 2 + 1]) * k;
    }
  }

  poseFallback() {
    const { time, state, hover } = this.pose;
    this.body.position.y = 1.05 + hover * 2;
    for (let i = 0; i < this.shards.length; i++) {
      const shard = this.shards[i];
      const a = time * 1.4 + (i / this.shards.length) * Math.PI * 2;
      shard.position.set(Math.cos(a) * 0.65, 1.05 + Math.sin(a * 2) * 0.2, Math.sin(a) * 0.65);
      shard.rotation.set(time + i, time * 1.3, 0);
    }
    this.eyeMat.color.set(state === 'patrol' ? COLORS.red : 0xffffff).multiplyScalar(3);
  }

  /** It has just caught something. */
  strike() {
    this.pose.strike();
  }

  /** Closed and on patrol at once: after a restart it appears at its start, it does not swing there. */
  reset() {
    this.pose.reset();
    this.rings = 1;
    this.lastYaw = this.pose.yaw;
    this.trail?.fill(0);
    this.apply(0);
  }

  dispose() {
    this.rig?.mesh.skeleton.dispose();
    this.material.dispose();
    this.eyeMat.dispose();
    this.marks.dispose();
  }
}
