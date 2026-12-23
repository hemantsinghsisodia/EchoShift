import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ECHO_KIND, ECHO_SCALE, prepareSuit } from '../src/render/EchoModel.js';

/** Hashes of the skeleton and clips of the echo.glb that tools/build_echo.py first replaced. */
const old = JSON.parse(fs.readFileSync('tests/fixtures/echoRig.json', 'utf8'));
const file = fs.readFileSync('public/models/echo.glb');
const jsonLength = file.readUInt32LE(12);
const json = JSON.parse(file.subarray(20, 20 + jsonLength).toString('utf8'));
const bin = file.subarray(28 + jsonLength);

/** The bytes of a VEC4 byte accessor, as stored: GLTFLoader renormalises the weights it loads. */
function bytes4(index) {
  const accessor = json.accessors[index];
  expect(accessor.componentType).toBe(5121);
  const view = json.bufferViews[accessor.bufferView];
  const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  return Array.from({ length: accessor.count }, (_, i) => [...bin.subarray(start + i * 4, start + i * 4 + 4)]);
}

const sha = (...arrays) => {
  const hash = createHash('sha256');
  for (const a of arrays) hash.update(typeof a === 'string' ? a : Buffer.from(a.buffer, a.byteOffset, a.byteLength));
  return hash.digest('hex');
};

let gltf;
let mesh;
let mixer;
let kinds;
let triangles;

beforeAll(async () => {
  const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
  gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(buffer, '', resolve, reject));
  gltf.scene.traverse((o) => {
    if (o.isMesh && !mesh) mesh = o;
  });
  gltf.scene.scale.setScalar(ECHO_SCALE);
  gltf.scene.updateMatrixWorld(true);
  mixer = new THREE.AnimationMixer(gltf.scene);
  const color = mesh.geometry.getAttribute('color');
  kinds = Array.from({ length: color.count }, (_, i) => color.getX(i) * 255);
  const index = mesh.geometry.index.array;
  triangles = Array.from({ length: index.length / 3 }, (_, i) => [index[i * 3], index[i * 3 + 1], index[i * 3 + 2]]);
});

/** Every vertex in the world, in metres, as the skeleton stands now. */
function positions() {
  const v = new THREE.Vector3();
  return kinds.map((_, i) => mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld).clone());
}

function pose(clip, time) {
  mixer.stopAllAction();
  mixer.clipAction(clip).play();
  mixer.setTime(time);
  gltf.scene.updateMatrixWorld(true);
}

const clipNamed = (tail) => gltf.animations.find((c) => c.name.toLowerCase().endsWith('_' + tail));

describe('the Echo suit', () => {
  it('is one skinned mesh within budget, with every kind of part', () => {
    const meshes = [];
    gltf.scene.traverse((o) => {
      if (o.isMesh) meshes.push(o);
    });
    expect(meshes).toHaveLength(1);
    expect(mesh.isSkinnedMesh).toBe(true);
    expect(triangles.length).toBeLessThanOrEqual(8000);
    expect(file.length).toBeLessThan(700 * 1024);
    for (const kind of kinds) expect(Math.abs(kind - Math.round(kind))).toBeLessThan(1e-3);
    expect([...new Set(kinds.map(Math.round))].sort()).toEqual(Object.values(ECHO_KIND).sort());
  });

  it('keeps the old skeleton and clips', () => {
    expect(mesh.skeleton.bones.map((b) => b.name)).toEqual(old.joints);
    expect(sha(...mesh.skeleton.boneInverses.map((m) => new Float32Array(m.elements)))).toBe(old.inverseBindHash);
    expect(gltf.animations.map((c) => c.name).sort()).toEqual(Object.keys(old.clips).sort());
    for (const clip of gltf.animations) {
      const was = old.clips[clip.name];
      expect(clip.tracks.map((t) => t.name)).toEqual(was.tracks);
      expect(clip.duration).toBe(was.duration);
      expect(sha(...clip.tracks.flatMap((t) => [t.name, t.times, t.values]))).toBe(was.hash);
    }
  });

  it('weights every vertex fully, and none to a helper bone', () => {
    const { attributes } = json.meshes[0].primitives[0];
    const joints = bytes4(attributes.JOINTS_0);
    const weights = bytes4(attributes.WEIGHTS_0);
    const names = json.skins[0].joints.map((n) => json.nodes[n].name);
    const used = new Set();
    weights.forEach((w, i) => {
      expect(Math.abs(w.reduce((a, b) => a + b) / 255 - 1)).toBeLessThan(0.01);
      w.forEach((value, k) => value && used.add(names[joints[i][k]]));
    });
    expect([...used].filter((n) => n === 'Bone' || n === 'ChronoRing' || n.startsWith('PoleTarget'))).toEqual([]);
  });

  it('faces the way its toes point', () => {
    mixer.stopAllAction();
    gltf.scene.updateMatrixWorld(true);
    const at = (name) => mesh.skeleton.bones.find((b) => b.name === name).getWorldPosition(new THREE.Vector3());
    const all = positions();
    const meanZ = (keep) => {
      const some = all.filter((_, i) => keep(i));
      expect(some.length).toBeGreaterThan(0);
      return some.reduce((sum, p) => sum + p.z, 0) / some.length;
    };
    const skinIndex = mesh.geometry.getAttribute('skinIndex');
    const skinWeight = mesh.geometry.getAttribute('skinWeight');
    const feet = new Set(['FootL', 'FootR'].map((n) => mesh.skeleton.bones.findIndex((b) => b.name === n)));
    const onFoot = (i) => feet.has(skinIndex.getX(i)) && skinWeight.getX(i) > 0.9;
    // The front is +Z in the file: the boots reach further that way from the ankles.
    expect(meanZ(onFoot) - at('FootL').z).toBeGreaterThan(0.02);
    expect(meanZ((i) => Math.round(kinds[i]) === ECHO_KIND.visor) - at('Head').z).toBeGreaterThan(0.05);
    expect(meanZ((i) => Math.round(kinds[i]) === ECHO_KIND.lens) - at('Torso').z).toBeGreaterThan(0.05);
  });

  it('stands on the floor, 1.75 m tall, in the idle pose', () => {
    pose(clipNamed('idle'), 0);
    const ys = positions().map((p) => p.y);
    const floor = Math.min(...ys);
    expect(Math.abs(floor)).toBeLessThan(0.02);
    const height = Math.max(...ys) - floor;
    expect(height).toBeGreaterThan(1.72);
    expect(height).toBeLessThan(1.8);
  });

  it('tears nowhere in any clip', () => {
    const position = mesh.geometry.getAttribute('position');
    const rest = Array.from({ length: position.count }, (_, i) =>
      new THREE.Vector3().fromBufferAttribute(position, i).multiplyScalar(ECHO_SCALE));
    const edges = [];
    for (const [a, b, c] of triangles) {
      for (const [i, j] of [[a, b], [b, c], [c, a]]) {
        const length = rest[i].distanceTo(rest[j]);
        if (length < 0.1) edges.push([i, j, length]);
      }
    }
    const torn = [];
    for (const clip of gltf.animations) {
      for (let frame = 0; frame < 8; frame++) {
        pose(clip, (clip.duration * frame) / 8);
        const now = positions();
        for (const [i, j, length] of edges) {
          const stretched = now[i].distanceTo(now[j]);
          if (stretched > Math.max(2.5 * length, 0.08)) {
            torn.push({ clip: clip.name, frame, at: rest[i].toArray(), length, stretched });
          }
        }
      }
    }
    expect(torn.slice(0, 5)).toEqual([]);
  });

  it('hands the material the kinds, shading and line distance', () => {
    const packed = mesh.geometry.getAttribute('color');
    const geometry = prepareSuit(mesh.geometry.clone());
    const [kind, shade, line, mask] = ['aKind', 'aShade', 'aLine', 'color'].map((n) => geometry.getAttribute(n));
    expect(mask.itemSize).toBe(3);
    for (let i = 0; i < packed.count; i++) {
      expect(kind.getX(i)).toBe(Math.round(kinds[i]));
      expect(shade.getX(i)).toBeCloseTo(packed.getY(i), 5);
      expect(line.getX(i)).toBeCloseTo(packed.getZ(i), 5);
      if (kind.getX(i) !== ECHO_KIND.line) expect(line.getX(i)).toBe(0);
      if (kind.getX(i) === ECHO_KIND.visor) expect(mask.getX(i) + mask.getY(i) + mask.getZ(i)).toBe(0);
      if (kind.getX(i) === ECHO_KIND.armour) expect(mask.getX(i)).toBeCloseTo(shade.getX(i), 5);
    }
    // Asked again, it leaves the split attributes alone.
    expect(prepareSuit(geometry).getAttribute('aShade')).toBe(shade);
  });
});
