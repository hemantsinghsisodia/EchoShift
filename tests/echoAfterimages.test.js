import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { EchoView } from '../src/echo/EchoView.js';
import { loadEchoModel } from '../src/render/EchoModel.js';
import { createGeometries } from '../src/render/Geometries.js';
import { NO_REFLECTION_LAYER } from '../src/render/FloorReflector.js';

const geos = createGeometries();

beforeAll(async () => {
  const context = () => ({ fillRect() {}, fillText() {}, strokeRect() {} });
  vi.stubGlobal('document', { createElement: () => ({ getContext: context }) });
  const load = vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation(function parse(url, onLoad, progress, onError) {
    const file = fs.readFileSync('public/models/echo.glb');
    this.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), '', onLoad, onError);
  });
  await loadEchoModel();
  load.mockRestore();
});
afterAll(() => vi.unstubAllGlobals());

function fakeEcho(patch = {}) {
  return {
    serial: 1,
    id: 'echo1',
    pos: { x: 0, y: 0, z: 0 },
    prevPos: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    flags: 0,
    state: 'replaying',
    spawnProgress: 1,
    collapseProgress: 0,
    isFrozen: false,
    ghostPauseTicks: 0,
    stareTicks: 0,
    visualGlitch: null,
    lastSwapTick: -Infinity,
    replayTick: 0,
    ...patch,
  };
}

const DT = 1 / 60;

/** Walks the Echo along +x for `seconds`, updating its view each frame. */
function walk(view, seconds, speed = 4.2) {
  const e = view.echo;
  for (let i = 0; i < Math.round(seconds / DT); i++) {
    e.prevPos.x = e.pos.x;
    e.pos.x += speed * DT;
    e.prevPos.x = e.pos.x;
    e.replayTick++;
    view.update(i * DT, 1, DT, null);
  }
}

const stand = (view, seconds) => walk(view, seconds, 0);

const images = (view) => view.ghosts.images;
const shown = (view) => images(view).filter((image) => image.mesh.visible);
const strength = (image) => image.mesh.material.uniforms.uOpacity.value;

const walking = (opts = {}) => {
  const view = new EchoView(fakeEcho(), geos, opts);
  walk(view, 1);
  return view;
};

describe('afterimages', () => {
  it('trail a walking Echo, in order, the further one fainter', () => {
    const view = walking();
    expect(shown(view)).toHaveLength(2);
    const [near, far] = images(view);
    const x = view.echo.pos.x;
    // 0.12 s and 0.24 s ago, at 4.2 m/s.
    expect(x - near.at.x).toBeGreaterThan(0.35);
    expect(x - near.at.x).toBeLessThan(0.65);
    expect(x - far.at.x).toBeGreaterThan(0.85);
    expect(x - far.at.x).toBeLessThan(1.15);
    expect(strength(near)).toBeGreaterThan(strength(far) * 1.5);
    expect(strength(far)).toBeGreaterThan(0.02);
    // Its pose is the one the Echo had there, so its own bones, not the live ones.
    expect(near.mesh.skeleton).not.toBe(far.mesh.skeleton);
    view.dispose();
  });

  it('stay where the Echo was, drawn behind the body without depth, shadow or reflection', () => {
    const view = walking();
    view.group.updateMatrixWorld(true);
    let depthPass;
    view.rig.traverse((o) => {
      if (o.material === view.mats.depth) depthPass = o;
    });
    for (const { mesh, streaks, at } of images(view)) {
      for (const part of [mesh, streaks]) {
        expect(part.material.depthWrite).toBe(false);
        expect(part.material.blending).toBe(THREE.NormalBlending);
        expect(part.castShadow).toBe(false);
        expect(part.renderOrder).toBeLessThan(depthPass.renderOrder);
        expect(part.layers.mask).toBe(1 << NO_REFLECTION_LAYER);
      }
      // World space: moving the Echo's own group does not drag the image along.
      expect(mesh.matrixWorld.equals(new THREE.Matrix4())).toBe(true);
      expect(mesh.boundingSphere.center.x).toBeCloseTo(at.x, 5);
    }
    view.dispose();
  });

  it('fade out within 0.4 s of the Echo stopping', () => {
    const view = walking();
    stand(view, 0.4);
    expect(shown(view)).toHaveLength(0);
    view.dispose();
  });

  it('are gone at once on a swap, a freeze, a rewind or clear()', () => {
    const causes = {
      swap: (view) => {
        view.echo.lastSwapTick = 7;
        view.echo.pos.x += 6;
        view.echo.prevPos.x = view.echo.pos.x;
      },
      freeze: (view) => {
        view.echo.isFrozen = true;
      },
      rewind: (view) => {
        view.echo.replayTick -= 40;
      },
      jump: (view) => {
        view.echo.pos.z += 5;
        view.echo.prevPos.z = view.echo.pos.z;
      },
    };
    for (const [name, cause] of Object.entries(causes)) {
      const view = walking();
      cause(view);
      view.update(2, 1, DT, null);
      expect(shown(view), name).toHaveLength(0);
      view.dispose();
    }
    const view = walking();
    view.ghosts.clear();
    expect(shown(view)).toHaveLength(0);
    // And they come back only with poses recorded since.
    walk(view, 0.1);
    expect(shown(view).length).toBeLessThan(2);
    walk(view, 0.4);
    expect(shown(view)).toHaveLength(2);
    view.dispose();
  });

  it('hide with the Echo when the camera is inside it', () => {
    const view = walking();
    view.ghosts.update(0);
    expect(shown(view)).toHaveLength(0);
    view.dispose();
  });

  it('number two, one on Low, and none on the preview', () => {
    const high = walking({ quality: 'high' });
    const low = walking({ quality: 'low' });
    const preview = new EchoView(fakeEcho(), geos, { preview: true });
    expect(images(high)).toHaveLength(2);
    expect(images(low)).toHaveLength(1);
    expect(shown(low)).toHaveLength(1);
    const x = low.echo.pos.x - images(low)[0].at.x;
    expect(x).toBeGreaterThan(0.45);
    expect(x).toBeLessThan(0.75);
    expect(preview.ghosts).toBeNull();
    high.dispose();
    low.dispose();
    preview.dispose();
  });

  it('remember poses in storage made once', () => {
    const view = walking();
    const storage = () => [
      ...view.ghosts.samples.flatMap((s) => [s, s.bones, s.at]),
      ...images(view).flatMap((i) => [i.at, i.mesh.skeleton, ...i.mesh.skeleton.bones]),
    ];
    const before = storage();
    walk(view, 1.5);
    const after = storage();
    expect(after).toHaveLength(before.length);
    after.forEach((item, i) => expect(item).toBe(before[i]));
    view.dispose();
  });

  it('free their materials, streaks and bone textures', () => {
    const view = walking();
    const freed = new Set();
    const owned = [];
    for (const { mesh, streaks } of images(view)) {
      mesh.skeleton.computeBoneTexture();
      owned.push(mesh.material, streaks.material, streaks.geometry, mesh.skeleton.boneTexture);
    }
    for (const thing of owned) thing.addEventListener('dispose', () => freed.add(thing));
    view.dispose();
    for (const thing of owned) expect(freed.has(thing)).toBe(true);
  });
});
