import * as THREE from 'three';
import { COLORS } from '../core/config.js';
import { createConeMaterial, createLightCone } from './LightCones.js';
import { kitFor, kitMesh, merge, mesh, placed } from './ViewParts.js';

/** Echo Furnace: a hungry red vortex (danger to Echoes) that turns green once fed. */
export class FurnaceView {
  constructor(obj, ctx) {
    const { mats, geos, coneRed, coneGreen, energy } = ctx;
    this.obj = obj;
    this.mats = mats;
    this.energy = energy;
    const [w, d] = obj.size;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    const kit = kitFor(ctx, 'furnace_base', 'furnace_grate');
    if (kit) {
      // Modelled for a 2.4 m field.
      const solid = kit.merged(`furnace:${w}:${d}`, () =>
        merge(['furnace_base', 'furnace_grate'].map((name) => placed(kit.geometry(name), { sx: w / 2.4, sz: d / 2.4 }))),
      );
      this.group.add(kitMesh(ctx, solid));
    } else {
      const base = mesh(geos.box, mats.metalDark, w + 0.3, 0.06, d + 0.3);
      base.position.y = 0.03;
      this.group.add(base);
    }
    this.ring = mesh(geos.squareRing, mats.red, w, 1, d);
    this.ring.position.y = kit ? 0.058 : 0.07;
    this.indicators = [this.ring];
    this.grate = mesh(geos.squareRing, mats.redDim, w * 0.6, 1, d * 0.6);
    this.grate.position.y = 0.075;
    this.core = mesh(geos.icosa, energy.red.core, 0.5, 0.5, 0.5);
    this.core.position.y = 1.1;
    this.flames = [];
    for (let i = 0; i < 4; i++) {
      const f = mesh(geos.cylinderLow, energy.red.flame, 0.22, 1.6, 0.22);
      this.flames.push(f);
      this.group.add(f);
    }
    this.cone = createLightCone(geos, coneRed, { x: 0, y: 3.2, z: 0 }, 3.1, Math.min(w, d) * 0.55);
    this.coneLit = createLightCone(geos, coneGreen, { x: 0, y: 3.2, z: 0 }, 3.1, Math.min(w, d) * 0.55);
    this.group.add(this.ring, this.grate, this.core, this.cone, this.coneLit);
  }

  update(time) {
    const lit = this.obj.lit;
    const mat = lit ? this.mats.green : this.mats.red;
    const fx = lit ? this.energy.green : this.energy.red;
    for (const m of this.indicators) m.material = mat;
    this.core.material = fx.core;
    this.grate.material = lit ? this.mats.wireOn : this.mats.redDim;
    const speed = lit ? 0.6 : 2.4;
    this.core.rotation.set(time * speed, time * speed * 1.3, 0);
    this.core.position.y = 1.1 + Math.sin(time * 3) * 0.08;
    const r = Math.min(this.obj.size[0], this.obj.size[1]) * 0.32;
    this.flames.forEach((f, i) => {
      const a = time * speed + (i / this.flames.length) * Math.PI * 2;
      const height = lit ? 0.7 : 1.7 + Math.sin(time * 7 + i * 2) * 0.3;
      f.scale.y = height;
      f.position.set(Math.cos(a) * r, 0.1 + height / 2, Math.sin(a) * r);
      f.material = fx.flame;
    });
    this.cone.visible = !lit;
    this.coneLit.visible = lit;
  }
}

/** How fast the kit node's split ring turns (rad/s): locked, ready, charged. */
const RING_SPEED = { blue: 0.2, amber: 0.45, green: 1.7 };

/** Which state colour a node shows: locked, ready to charge, charged. */
export const nodeColour = (node) => (node.activated ? 'green' : node.enabled ? 'amber' : 'blue');

export class NodeView {
  constructor(obj, ctx) {
    const { mats, geos, coneAmber, coneGreen, energy } = ctx;
    this.obj = obj;
    this.mats = mats;
    this.energy = energy;
    const k = obj.objective ? 1 : 0.8;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    this.kit = kitFor(ctx, 'node_base', 'node_ring', 'node_orb');
    if (this.kit) this.buildKit(ctx, k);
    else this.buildPrimitives(geos, k);
    const top = obj.room.h;
    this.cone = createLightCone(geos, coneAmber, { x: 0, y: top - obj.pos.y, z: 0 }, top - obj.pos.y - 0.8, 0.9);
    this.coneGreen = createLightCone(geos, coneGreen, { x: 0, y: top - obj.pos.y, z: 0 }, top - obj.pos.y - 0.8, 0.9);
    this.group.add(this.cone, this.coneGreen);
  }

  /** The drum, the brass split ring on its stem and a glass orb whose core carries the state. */
  buildKit(ctx, k) {
    const kit = this.kit;
    const base = kitMesh(ctx, kit.geometry('node_base'));
    base.scale.setScalar(k);
    const at = kit.anchor('node_orb').position.multiplyScalar(k);
    this.ring = kitMesh(ctx, kit.geometry('node_ring'));
    this.core = new THREE.Mesh(kit.geometry('node_orb'), this.energy.blue.orb);
    for (const m of [this.ring, this.core]) {
      m.position.copy(at);
      m.scale.setScalar(k);
    }
    this.group.add(base, this.ring, this.core);
    /** Parts other than the orb that take the state's glow: none, the kit's ring is brass. */
    this.glowParts = [];
    this.coreKind = 'orb';
  }

  buildPrimitives(geos, k) {
    const { mats, energy } = this;
    const ped = mesh(geos.cylinder, mats.metal, 0.9 * k, 0.8, 0.9 * k);
    ped.position.y = 0.4;
    const cap = mesh(geos.cylinder, mats.metalDark, 1.0 * k, 0.08, 1.0 * k);
    cap.position.y = 0.84;
    this.ring = mesh(geos.torus, mats.amber, 0.95 * k, 0.95 * k, 0.95 * k);
    this.ring.rotation.x = Math.PI / 2;
    this.ring.position.y = 0.88;
    this.core = mesh(geos.octa, energy.amber.core, 0.6 * k, 0.88 * k, 0.6 * k);
    this.core.position.y = 1.5;
    this.cage = mesh(geos.torus, mats.amber, 0.9 * k, 0.9 * k, 0.9 * k);
    this.cage.position.y = 1.5;
    this.cage2 = mesh(geos.torus, mats.amber, 0.75 * k, 0.75 * k, 0.75 * k);
    this.cage2.position.y = 1.5;
    this.group.add(ped, cap, this.ring, this.core, this.cage, this.cage2);
    this.glowParts = [this.ring, this.cage, this.cage2];
    this.coreKind = 'core';
  }

  update(time, alpha, dt = 0) {
    const o = this.obj;
    const colour = nodeColour(o);
    for (const m of this.glowParts) m.material = this.mats[colour];
    this.core.material = this.energy[colour][this.coreKind];
    if (this.kit) {
      this.ring.rotation.y += dt * RING_SPEED[colour];
    } else {
      const speed = o.activated ? 2.5 : 0.8;
      this.core.rotation.y = time * speed;
      this.core.position.y = 1.5 + Math.sin(time * 1.6) * 0.08;
      this.cage.rotation.set(time * 0.7 * speed, time * 0.5, 0);
      this.cage2.rotation.set(0, time * 0.9 * speed, time * 0.6 * speed);
    }
    this.cone.visible = o.enabled && !o.activated;
    this.coneGreen.visible = o.activated;
  }
}

export function createNodeConeMaterials() {
  // Tinted shafts, not added light: they have to show against pale walls.
  const shaft = (color, intensity) => createConeMaterial(color, intensity, 2, { tint: true });
  return {
    coneAmber: shaft(COLORS.amber, 0.22),
    coneGreen: shaft(COLORS.green, 0.12),
    coneRed: shaft(COLORS.red, 0.18),
  };
}
