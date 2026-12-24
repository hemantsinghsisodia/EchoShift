import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { HunterView, TAIL_CURL, TRAIL_LIMIT } from '../src/render/HunterView.js';
import { CORE_HEIGHT, buildHunterRig, hunterModelReady, loadHunterModel, poseRig, poseTail } from '../src/render/HunterModel.js';
import { reachAt } from '../src/render/HunterPose.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials } from '../src/render/EnergyMaterials.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { PhysicsWorld } from '../src/physics/PhysicsWorld.js';
import { Resonance } from '../src/hunter/Resonance.js';
import { FLAG_SPRINTING, FLAG_WALKING } from '../src/player/Player.js';
import { COLORS, DT } from '../src/core/config.js';

const ctx = () => ({ mats: createMaterials(TIERS.high), geos: createGeometries(), energy: createEnergyMaterials(COLORS) });

/** Room 6 of a fresh game, with its Hunter at the start of its patrol. */
function room6() {
  const sim = new Simulation();
  const room = sim.rooms[5];
  room.reset();
  room.hunter.reset();
  return { sim, room, hunter: room.hunter };
}

const viewOf = ({ sim, room, hunter }) => new HunterView(hunter, ctx(), { doors: [...room.doors, ...sim.rooms[4].doors] });

/** `seconds` of frames, each moving the simulated Hunter first if `each` does. */
function run(view, seconds, each) {
  const steps = Math.round(seconds * 60);
  for (let i = 0; i < steps; i++) {
    each?.(i);
    view.update(i * DT, 1, DT);
  }
}

const meshes = (view) => {
  const out = [];
  view.group.traverse((o) => {
    if (o.isMesh) out.push(o);
  });
  return out;
};
const materials = (view) => meshes(view).flatMap((m) => m.material);

/** Where every vertex of the rig is now, in the world, with its bone's name. */
function skinned(rig) {
  rig.mesh.updateWorldMatrix(true, true);
  rig.mesh.skeleton.update();
  const position = rig.mesh.geometry.getAttribute('position');
  const bone = rig.mesh.geometry.getAttribute('skinIndex');
  const out = [];
  for (let i = 0; i < position.count; i++) {
    const v = new THREE.Vector3().fromBufferAttribute(position, i);
    rig.mesh.applyBoneTransform(i, v);
    out.push(Object.assign(v.applyMatrix4(rig.mesh.matrixWorld), { bone: rig.mesh.skeleton.bones[bone.getX(i)].name }));
  }
  return out;
}

const hearAt = (hunter, x, z) => {
  hunter.target = { pos: { x, y: 0, z } };
  hunter.lostTicks = 0;
};

describe('HunterView without the model', () => {
  it('shows the plain shape, which tells patrol from hunting', () => {
    expect(hunterModelReady()).toBe(false);
    const world = room6();
    const view = viewOf(world);
    expect(view.rig).toBeNull();
    expect(meshes(view).filter((m) => m.isSkinnedMesh)).toHaveLength(0);
    expect(meshes(view).length).toBeGreaterThanOrEqual(7); // body, eye, four shards, floor marks
    run(view, 0.5);
    const calm = view.eyeMat.color.clone();
    hearAt(world.hunter, world.hunter.pos.x + 3, world.hunter.pos.z);
    run(view, 0.5);
    expect(view.eyeMat.color.g).toBeGreaterThan(calm.g + 1);
    for (const material of materials(view)) expect(material.blending).not.toBe(THREE.AdditiveBlending);
    view.dispose();
  });
});

describe('HunterView', () => {
  let early;
  let earlyWorld;

  it('swaps to the model when it arrives late, in the same place and pose', async () => {
    earlyWorld = room6();
    early = viewOf(earlyWorld);
    hearAt(earlyWorld.hunter, earlyWorld.hunter.pos.x + 3, earlyWorld.hunter.pos.z);
    run(early, 0.8);
    const before = { open: early.pose.open, yaw: early.pose.yaw, x: early.group.position.x };
    const load = vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation(function (url, onLoad, _progress, onError) {
      const file = fs.readFileSync('public/models/hunter.glb');
      this.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), '', onLoad, onError);
    });
    expect(await loadHunterModel()).toBe(true);
    load.mockRestore();
    early.update(1, 1, 0);
    expect(early.rig).not.toBeNull();
    expect(early.pose.open).toBe(before.open);
    expect(early.group.rotation.y).toBe(before.yaw);
    expect(early.group.position.x).toBe(before.x);
    const blade = early.rig.parts.find((p) => p.name === 'blade_0');
    expect(blade.bone.quaternion.angleTo(blade.open)).toBeLessThan(0.02);
  });

  it('is one skinned mesh and the floor marks, none of it adding light onto what is behind', () => {
    const view = viewOf(room6());
    const all = meshes(view);
    expect(all.filter((m) => m.isSkinnedMesh)).toHaveLength(1);
    expect(all.filter((m) => !m.isSkinnedMesh)).toEqual([view.marks.mesh]);
    for (const material of materials(view)) expect(material.blending).toBe(THREE.NormalBlending);
    expect(view.marks.mesh.material.depthTest).toBe(true);
    expect(view.marks.mesh.material.depthWrite).toBe(false);
    expect(view.rig.parts.map((p) => p.name).sort()).toEqual(
      ['blade_0', 'blade_1', 'blade_2', 'blade_3', 'blade_4', 'blade_5', 'blade_6', 'blade_7', 'fin_0', 'fin_1', 'fin_2', 'fin_3', 'shutter_0', 'shutter_1'],
    );
    expect(view.rig.tail).toHaveLength(7);
    view.dispose();
  });

  it('shows its rings on patrol only, and keeps them on the floor', () => {
    const world = room6();
    const view = viewOf(world);
    run(view, 0.3);
    expect(view.marks.uniforms.uRings.value).toBeCloseTo(1, 3);
    expect(view.marks.mesh.position.y).toBeLessThan(0.02);
    expect(view.marks.mesh.position.y).toBeGreaterThan(0);
    hearAt(world.hunter, world.hunter.pos.x + 3, world.hunter.pos.z);
    run(view, 0.8);
    expect(view.marks.uniforms.uRings.value).toBeLessThan(0.01);
    expect(view.marks.mesh.scale.x).toBeLessThan(1.5);
    view.dispose();
  });

  it('does not move in a frame of no simulated time', () => {
    const view = viewOf(room6());
    run(view, 0.5);
    const state = () => [view.pose.time, view.figure.position.y, view.uniforms.uTime.value, ...view.rig.tail.map((b) => b.quaternion.x)];
    const before = state();
    view.update(5, 1, 0);
    view.update(9, 1, 0);
    expect(state()).toEqual(before);
    view.dispose();
  });

  it('appears closed at its start after a restart, rather than sliding or swinging there', () => {
    const world = room6();
    const { hunter } = world;
    const view = viewOf(world);
    const start = { x: view.group.position.x, z: view.group.position.z, yaw: view.pose.yaw };
    hunter.pos.x -= 5;
    hunter.prevPos.x -= 5;
    hearAt(hunter, hunter.pos.x - 3, hunter.pos.z);
    run(view, 0.8);
    expect(view.pose.open).toBeGreaterThan(0.9);
    hunter.reset();
    view.update(2, 1, DT);
    expect(view.group.position.x).toBeCloseTo(start.x, 6);
    expect(view.group.position.z).toBeCloseTo(start.z, 6);
    expect(view.pose.open).toBeLessThanOrEqual(0.031);
    expect(view.group.rotation.y).toBeCloseTo(start.yaw, 2);
    view.dispose();
  });

  it('swings every blade out on its own side of the core, all the way', () => {
    const rig = buildHunterRig(new THREE.MeshBasicMaterial());
    const tips = () => {
      const at = skinned(rig);
      const out = {};
      for (const part of rig.parts) {
        if (!part.name.startsWith('blade_')) continue;
        const hinge = part.bone.position;
        const mine = at.filter((v) => v.bone === part.name);
        out[part.name] = mine.reduce((best, v) => (v.distanceTo(hinge) > best.distanceTo(hinge) ? v : best));
      }
      return out;
    };
    poseRig(rig, 1);
    const open = tips();
    for (const amount of [0.25, 0.5, 0.75]) {
      poseRig(rig, amount);
      for (const [name, tip] of Object.entries(tips())) {
        const where = `${name} at ${amount}`;
        expect(Math.sign(tip.x), where).toBe(Math.sign(open[name].x));
        expect(Math.abs(tip.x), where).toBeGreaterThan(0.06);
        expect(Math.sign(tip.y - CORE_HEIGHT), where).toBe(Math.sign(open[name].y - CORE_HEIGHT));
        // The level pairs come round by the front, never through the core's back.
        if (['blade_1', 'blade_2', 'blade_5', 'blade_6'].includes(name) && amount < 0.75) expect(tip.z, where).toBeLessThan(-0.1);
      }
    }
  });

  it('knows its own reach at every opening', () => {
    const rig = buildHunterRig(new THREE.MeshBasicMaterial());
    let furthest = 0;
    for (const open of [0, 0.1, 0.175, 0.25, 0.325, 0.4, 0.475, 0.55, 0.625, 0.7, 0.775, 0.85, 0.9, 1, 1.06]) {
      poseRig(rig, open);
      poseTail(rig, open);
      for (const v of skinned(rig)) furthest = Math.max(furthest, Math.hypot(v.x, v.z));
      expect(furthest, `at ${open}`).toBeLessThanOrEqual(reachAt(open));
      expect(furthest, `at ${open}`).toBeGreaterThan(reachAt(open) - 0.015);
    }
    expect(furthest).toBeLessThan(0.78);
  });

  it('keeps its trailing tail off the floor and clear of the blades', () => {
    const rig = buildHunterRig(new THREE.MeshBasicMaterial());
    const index = rig.mesh.geometry.index;
    const triangle = new THREE.Triangle();
    const near = new THREE.Vector3();
    for (const open of [0, 0.36, 1]) {
      poseRig(rig, open);
      for (const [pitch, roll] of [[1, 1], [1, -1], [1, 0], [0, 1]]) {
        poseTail(rig, open * TAIL_CURL, Float32Array.from({ length: 14 }, (_, i) => TRAIL_LIMIT * (i % 2 ? roll : pitch)));
        const at = skinned(rig);
        const tail = at.filter((v) => v.bone.startsWith('tail_') && v.bone !== 'tail_0' && v.bone !== 'tail_1');
        expect(Math.min(...tail.map((v) => v.y))).toBeGreaterThan(0.2);
        if (open === 0) continue; // closed, the bud hangs round the tail's top
        const blades = [];
        for (let i = 0; i < index.count; i += 3) {
          const corners = [at[index.getX(i)], at[index.getX(i + 1)], at[index.getX(i + 2)]];
          if (corners[0].bone.startsWith('blade_') && Math.min(...corners.map((v) => v.y)) < CORE_HEIGHT - 0.2) blades.push(corners);
        }
        let closest = 1;
        for (const v of tail) {
          if (v.y > CORE_HEIGHT - 0.35) continue; // its top is inside the bud by design
          for (const [a, b, c] of blades) {
            triangle.set(a, b, c).closestPointToPoint(v, near);
            closest = Math.min(closest, near.distanceTo(v));
          }
        }
        expect(closest, `open ${open}, trail ${pitch}/${roll}`).toBeGreaterThan(0.01);
      }
    }
  });

  /** No vertex but the tail's may be inside a wall or a block. */
  function assertClear(view, room, where) {
    for (const v of skinned(view.rig)) {
      if (v.bone.startsWith('tail_')) continue;
      for (const box of room.staticBoxes) {
        const inside = v.x > box.min[0] && v.x < box.max[0] && v.y > box.min[1] && v.y < box.max[1] && v.z > box.min[2] && v.z < box.max[2];
        if (inside) expect.fail(`${v.bone} inside a box ${where}: ${v.x.toFixed(3)}, ${v.y.toFixed(3)}, ${v.z.toFixed(3)}`);
      }
    }
  }

  it('keeps its open blades out of every wall and block, along its patrol', () => {
    const world = room6();
    const { room, hunter } = world;
    const view = viewOf(world);
    const route = [...hunter.patrol, hunter.patrol[0]];
    let narrowest = 9;
    let widest = 0;
    for (let leg = 0; leg + 1 < route.length; leg++) {
      const [a, b] = [route[leg], route[leg + 1]];
      const steps = Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 0.25);
      for (let i = 0; i < steps; i++) {
        const k = i / steps;
        Object.assign(hunter.pos, { x: a.x + (b.x - a.x) * k, z: a.z + (b.z - a.z) * k });
        Object.assign(hunter.prevPos, hunter.pos);
        hearAt(hunter, b.x, b.z);
        for (let f = 0; f < 30; f++) view.update(0, 1, DT);
        narrowest = Math.min(narrowest, view.pose.open);
        widest = Math.max(widest, view.pose.open);
        assertClear(view, room, `on leg ${leg}`);
      }
    }
    expect(widest).toBeGreaterThan(0.95);
    expect(narrowest).toBeLessThan(0.9);
    view.dispose();
  });

  it('keeps them out while a target pulls it past every block corner', () => {
    const world = room6();
    const { room, hunter } = world;
    const view = viewOf(world);
    const physics = new PhysicsWorld([room]);
    const blocks = room.geometry.blocks;
    let narrowest = 9;
    let samples = 0;
    for (const block of blocks) {
      for (const [cx, cz, sx, sz] of [
        [block.min[0], block.min[2], -1, -1],
        [block.max[0], block.min[2], 1, -1],
        [block.max[0], block.max[2], 1, 1],
        [block.min[0], block.max[2], -1, 1],
      ]) {
        // Start beside the corner on one face and be drawn round it to the other.
        for (const [from, to] of [
          [[cx + sx * 0.6, cz - sz * 0.4], [cx - sx * 0.5, cz + sz * 0.8]],
          [[cx - sx * 0.4, cz + sz * 0.6], [cx + sx * 0.8, cz - sz * 0.5]],
        ]) {
          if (Math.abs(to[0] - room.origin.x) > room.w / 2 - 0.3) continue;
          hunter.reset();
          Object.assign(hunter.pos, { x: from[0], z: from[1] });
          Object.assign(hunter.prevPos, hunter.pos);
          view.update(0, 1, DT);
          const lure = {
            kind: 'echo',
            isActivator: true,
            isFrozen: false,
            state: 'replaying',
            flags: FLAG_WALKING | FLAG_SPRINTING,
            pos: { x: to[0], y: 0, z: to[1] },
          };
          const step = { player: { pos: { x: 999, y: 0, z: 999 }, flags: 0 }, echoes: [lure], room, world: physics, resonance: new Resonance(), bus: null, killPlayer: () => {}, huntEcho: () => (step.echoes = []) };
          let last = null;
          for (let tick = 0; tick < 150 && step.echoes.length; tick++) {
            hunter.update(step);
            view.update(0, 1, DT);
            if (last && Math.hypot(hunter.pos.x - last.x, hunter.pos.z - last.z) < 0.12) continue;
            last = { x: hunter.pos.x, z: hunter.pos.z };
            narrowest = Math.min(narrowest, view.pose.open);
            samples++;
            assertClear(view, room, `by the corner at ${cx}, ${cz}`);
          }
        }
      }
    }
    expect(samples).toBeGreaterThan(50);
    expect(narrowest).toBeLessThan(0.5);
    view.dispose();
    early.dispose();
  });
});
