import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { EchoView } from '../src/echo/EchoView.js';
import { echoLook } from '../src/echo/EchoMaterial.js';
import { loadEchoModel, echoModelReady } from '../src/render/EchoModel.js';
import { createGeometries } from '../src/render/Geometries.js';
import { FLAG_JUMPING } from '../src/player/Player.js';
import { Simulation } from '../src/core/Simulation.js';
import { createObjectView } from '../src/render/ObjectViews.js';
import { createMaterials } from '../src/render/Materials.js';

/** What the badge paints, so its contrast can be checked without a canvas. */
const painted = [];
const context = () => {
  const g = {
    fillRect: () => painted.push({ op: 'fillRect', colour: g.fillStyle }),
    fillText: () => painted.push({ op: 'fillText', colour: g.fillStyle }),
    strokeRect: () => painted.push({ op: 'strokeRect', colour: g.strokeStyle }),
    fill: () => painted.push({ op: 'fillRect', colour: g.fillStyle }),
    stroke: () => painted.push({ op: 'strokeRect', colour: g.strokeStyle }),
    beginPath() {},
    roundRect() {},
  };
  return g;
};

beforeAll(() => vi.stubGlobal('document', { createElement: () => ({ getContext: context }) }));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  painted.length = 0;
});

const geos = createGeometries();

/** As much of an Echo as its view reads. */
function fakeEcho(serial = 1, patch = {}) {
  return {
    serial,
    id: `echo${serial}`,
    pos: { x: 2, y: 0, z: -3 },
    prevPos: { x: 2, y: 0, z: -3 },
    yaw: 0.4,
    pitch: 0.2,
    flags: 0,
    state: 'replaying',
    spawnProgress: 1,
    collapseProgress: 0,
    isFrozen: false,
    ghostPauseTicks: 0,
    stareTicks: 0,
    visualGlitch: null,
    lastSwapTick: -Infinity,
    ...patch,
  };
}

const run = (view, frames = 20, camera = null) => {
  for (let i = 0; i < frames; i++) view.update(i / 60, 1, 1 / 60, camera);
};

/** Every drawable in the view with its material. */
function drawn(view) {
  const out = [];
  view.group.traverse((o) => {
    if (o.material) out.push(o);
  });
  return out;
}

/** The figure's own passes, not its afterimages. */
const skinned = (view) => drawn(view).filter((o) => o.isSkinnedMesh && Object.values(view.mats).includes(o.material));

const lum = (css) => {
  const c = new THREE.Color().setStyle(css);
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
};

const STATES = {
  spawning: { state: 'spawning', spawnProgress: 0.4 },
  replaying: {},
  holding: { state: 'holding' },
  frozen: { isFrozen: true },
  corrupted: { visualGlitch: { kind: 'stare' } },
  collapsing: { state: 'collapsing', collapseProgress: 0.6 },
};

describe('an Echo view before the model has loaded', () => {
  it('draws the procedural body in the new look, with nothing additive', () => {
    expect(echoModelReady()).toBe(false);
    for (const preview of [false, true]) {
      const view = new EchoView(fakeEcho(), geos, { preview });
      run(view, 3);
      expect(view.rig).toBeNull();
      expect(drawn(view).length).toBeGreaterThan(8);
      for (const o of drawn(view)) expect(o.material.blending).not.toBe(THREE.AdditiveBlending);
      // The parts carry what the shader reads, or they would shade black.
      for (const o of drawn(view).filter((m) => m.material === view.mats.body)) {
        for (const name of ['aKind', 'aShade', 'aLine', 'aSmooth']) expect(o.geometry.getAttribute(name)).toBeTruthy();
      }
      view.dispose();
    }
  });

  it('still updates in every state', () => {
    for (const [name, patch] of Object.entries(STATES)) {
      const view = new EchoView(fakeEcho(1, patch), geos, {});
      run(view);
      const u = view.mats.body.uniforms;
      expect(u.uDissolve.value, name).toBeGreaterThan(0);
      expect(u.uFrozen.value > 0.9, name).toBe(name === 'frozen');
      expect(u.uCorrupt.value > 0.9, name).toBe(name === 'corrupted');
      expect(u.uDissolve.value < 0.9, name).toBe(name === 'spawning' || name === 'collapsing');
      expect(u.uGlitch.value > 0, name).toBe(name === 'holding' || name === 'collapsing');
      view.dispose();
    }
  });
});

describe('telling Echoes apart', () => {
  it('gives the first four their own hue between cyan-blue and violet, then repeats', () => {
    const hues = [1, 2, 3, 4].map((n) => echoLook(n).hue);
    for (const h of hues) {
      expect(h).toBeGreaterThanOrEqual(0.55);
      expect(h).toBeLessThanOrEqual(0.74);
    }
    for (let i = 0; i < 4; i++) {
      for (let k = i + 1; k < 4; k++) expect(Math.abs(hues[i] - hues[k])).toBeGreaterThanOrEqual(0.04);
    }
    for (let n = 1; n <= 8; n++) {
      expect(echoLook(n + 4).hue).toBe(echoLook(n).hue);
      for (const key of ['base', 'edge', 'line']) expect(echoLook(n)[key].isColor).toBe(true);
    }
    expect(echoLook(1).base.equals(echoLook(2).base)).toBe(false);
  });

  it('keeps the badge readable: a dark plate, bright text, normal blending', () => {
    const view = new EchoView(fakeEcho(3), geos, {});
    const plate = painted.filter((p) => p.op === 'fillRect');
    const text = painted.filter((p) => p.op === 'fillText');
    expect(plate.length).toBeGreaterThan(0);
    expect(text.length).toBeGreaterThan(0);
    for (const p of plate) expect(lum(p.colour)).toBeLessThan(0.08);
    for (const p of text) expect(lum(p.colour)).toBeGreaterThan(0.6);
    expect(view.badge.material.blending).toBe(THREE.NormalBlending);
    // Not pushed past white, which would bloom the letters into a blob.
    expect(Math.max(...view.badge.material.color.toArray())).toBeLessThanOrEqual(1);
    view.dispose();
  });
});

describe('an Echo view with the rig', () => {
  let early;
  let earlyState;

  beforeAll(async () => {
    early = new EchoView(fakeEcho(2, { state: 'spawning', spawnProgress: 0.5 }), geos, {});
    run(early);
    earlyState = {
      position: early.group.position.clone(),
      yaw: early.body.rotation.y,
      time: early.localTime,
    };
    const load = vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation(function parse(url, onLoad, progress, onError) {
      const file = fs.readFileSync('public/models/echo.glb');
      this.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), '', onLoad, onError);
    });
    await loadEchoModel();
    load.mockRestore();
  });

  it('swaps a view built before the load to the rig, keeping its state', () => {
    expect(echoModelReady()).toBe(true);
    expect(early.rig).toBeNull();
    early.update(1, 1, 1 / 60, null);
    expect(early.rig).not.toBeNull();
    expect(early.group.position.equals(earlyState.position)).toBe(true);
    expect(early.body.rotation.y).toBeCloseTo(earlyState.yaw, 5);
    expect(early.localTime).toBeGreaterThan(earlyState.time);
    expect(early.body.children).toEqual([early.rig]);
    early.dispose();
  });

  it('draws nothing with additive blending', () => {
    for (const preview of [false, true]) {
      const view = new EchoView(fakeEcho(), geos, { preview });
      run(view, 3);
      expect(view.rig).not.toBeNull();
      for (const o of drawn(view)) expect(o.material.blending).not.toBe(THREE.AdditiveBlending);
      view.dispose();
    }
  });

  it('draws depth, then the rim, then the body, from one vertex shader, so no inner surface shows', () => {
    const view = new EchoView(fakeEcho(), geos, {});
    const { body, depth, outline } = view.mats;
    expect(depth.colorWrite).toBe(false);
    expect(depth.depthWrite).toBe(true);
    for (const m of [body, depth, outline]) {
      // Transparent, so the ambient-occlusion pre-pass leaves the hologram out.
      expect(m.transparent).toBe(true);
      expect(m.uniforms).toBe(body.uniforms);
      expect(m.vertexShader).toContain('invariant gl_Position');
    }
    expect(depth.vertexShader).toBe(body.vertexShader);
    const meshes = skinned(view);
    expect(meshes).toHaveLength(3);
    const of = (material) => meshes.find((m) => m.material === material);
    expect(of(depth).renderOrder).toBeLessThan(of(outline).renderOrder);
    expect(of(outline).renderOrder).toBeLessThan(of(body).renderOrder);
    expect(new Set(meshes.map((m) => m.geometry)).size).toBe(1);
    expect(new Set(meshes.map((m) => m.skeleton)).size).toBe(1);
    view.dispose();
  });

  it('casts one shadow, only when solid, and never from the preview', () => {
    const view = new EchoView(fakeEcho(), geos, {});
    run(view, 3);
    expect(skinned(view).filter((m) => m.castShadow).map((m) => m.material)).toEqual([view.mats.body]);
    view.echo.state = 'collapsing';
    view.echo.collapseProgress = 0.5;
    run(view, 1);
    expect(skinned(view).some((m) => m.castShadow)).toBe(false);
    view.dispose();
    const ghost = new EchoView(fakeEcho(), geos, { preview: true });
    run(ghost, 3);
    expect(skinned(ghost).some((m) => m.castShadow)).toBe(false);
    ghost.dispose();
  });

  it('draws the timeline preview after every live Echo, so its depth cannot cut one away', () => {
    const live = new EchoView(fakeEcho(), geos, {});
    const ghost = new EchoView(fakeEcho(), geos, { preview: true });
    const liveBody = skinned(live).find((m) => m.material === live.mats.body);
    const orders = skinned(ghost).map((m) => m.renderOrder);
    expect(orders).toHaveLength(3);
    expect(Math.min(...orders)).toBeGreaterThan(liveBody.renderOrder);
    live.dispose();
    ghost.dispose();
  });

  it('draws the timeline preview after the lasers, so its depth cannot hide a hazard behind it', () => {
    const ctx = { mats: createMaterials(), geos: createGeometries() };
    const lasers = new Simulation().rooms.flatMap((r) => r.lasers).map((laser) => createObjectView(laser, ctx));
    const beamOrders = lasers.flatMap((v) => v.beams.map((beam) => beam.renderOrder));
    const ghost = new EchoView(fakeEcho(), geos, { preview: true });
    const written = [];
    ghost.group.traverse((o) => o.isMesh && o.material.depthWrite && written.push(o));
    // At least the figure's own depth and its badge.
    expect(written.map((o) => o.material)).toEqual(expect.arrayContaining([ghost.mats.depth, ghost.badge.material]));
    for (const o of written) expect(o.renderOrder).toBeGreaterThan(Math.max(...beamOrders));
    ghost.dispose();
  });

  it('shows the timeline preview clearly weaker than a live Echo, with no floor glow or motes', () => {
    const live = new EchoView(fakeEcho(), geos, {});
    const ghost = new EchoView(fakeEcho(), geos, { preview: true });
    ghost.posePreview({ yaw: 1, pitch: 0, flags: 0 });
    run(live, 1);
    expect(live.mats.body.uniforms.uStrength.value).toBe(1);
    expect(ghost.mats.body.uniforms.uStrength.value).toBeLessThanOrEqual(0.5);
    expect(ghost.badge.material.opacity).toBeLessThan(1);
    expect(drawn(ghost).some((o) => o.isPoints || o.name === 'echoFloor')).toBe(false);
    expect(drawn(live).some((o) => o.name === 'echoFloor')).toBe(true);
    live.dispose();
    ghost.dispose();
  });

  it('hides the badge and floor glow with the figure when the camera is inside it', () => {
    const view = new EchoView(fakeEcho(), geos, {});
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(2.1, 1.6, -3);
    run(view, 3, camera);
    expect(view.mats.body.uniforms.uDissolve.value).toBe(0);
    expect(view.badge.material.opacity).toBe(0);
    expect(view.group.getObjectByName('echoFloor').material.uniforms.uOpacity.value).toBe(0);
    view.dispose();
  });

  it('keeps every pose inside one fixed bounding sphere, so it never vanishes at the screen edge', () => {
    const view = new EchoView(fakeEcho(), geos, {});
    const meshes = skinned(view);
    const sphere = meshes[0].boundingSphere.clone();
    for (const m of meshes) expect(m.boundingSphere.equals(sphere)).toBe(true);
    const mesh = meshes[0];
    const v = new THREE.Vector3();
    const mixer = new THREE.AnimationMixer(view.rig);
    view.group.updateMatrixWorld(true);
    // The sphere is in the mesh's own units, so compare in the world.
    const inWorld = sphere.clone().applyMatrix4(mesh.matrixWorld);
    let farthest = 0;
    for (const clip of Object.values(view.clips)) {
      mixer.stopAllAction();
      mixer.clipAction(clip).play();
      for (let frame = 0; frame < 12; frame++) {
        mixer.setTime((clip.duration * frame) / 12);
        view.group.updateMatrixWorld(true);
        for (let i = 0; i < mesh.geometry.getAttribute('position').count; i++) {
          farthest = Math.max(farthest, mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld).distanceTo(inWorld.center));
        }
      }
    }
    // Room, in metres, for the rim and the glitch slices.
    expect(farthest).toBeGreaterThan(0.8);
    expect(farthest).toBeLessThan(inWorld.radius - 0.25);
    expect(mesh.boundingSphere.equals(sphere)).toBe(true);
    view.dispose();
  });

  it('lifts the badge clear of the head when a jump carries the figure up into it', () => {
    const echo = fakeEcho();
    const view = new EchoView(echo, geos, {});
    run(view, 3);
    expect(view.badge.position.y).toBeCloseTo(2.15, 5);
    echo.flags = FLAG_JUMPING;
    const head = new THREE.Vector3();
    let highest = 0;
    let clear = Infinity;
    for (let i = 0; i < 30; i++) {
      view.update(i / 60, 1, 1 / 60, null);
      view.group.updateMatrixWorld(true);
      const y = view.headBone.getWorldPosition(head).y - view.group.position.y;
      highest = Math.max(highest, y);
      clear = Math.min(clear, view.badge.position.y - y);
    }
    // The jump clip does raise the head into the badge's usual place, and the badge keeps above it.
    expect(highest).toBeGreaterThan(1.75);
    expect(clear).toBeGreaterThanOrEqual(0.4);
    view.dispose();
  });

  it('frees everything it made', () => {
    const view = new EchoView(fakeEcho(), geos, {});
    run(view, 3);
    const mesh = skinned(view)[0];
    mesh.skeleton.computeBoneTexture();
    const freed = new Set();
    const watch = (thing) => thing.addEventListener('dispose', () => freed.add(thing));
    const owned = new Set([mesh.skeleton.boneTexture]);
    for (const o of drawn(view)) {
      owned.add(o.material);
      // The motes' dot, like the suit, is shared by every Echo and outlives each of them.
      if (o.material.map && !o.isPoints) owned.add(o.material.map);
      if (!o.isSkinnedMesh) owned.add(o.geometry);
    }
    owned.forEach(watch);
    let suitFreed = false;
    mesh.geometry.addEventListener('dispose', () => {
      suitFreed = true;
    });
    view.dispose();
    expect([...owned].filter((t) => !freed.has(t)).map((t) => t.type ?? t.constructor.name)).toEqual([]);
    expect(suitFreed).toBe(false);
    expect(mesh.skeleton.boneTexture).toBeNull();
  });
});
