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

/** Every vertex in metres as modelled, in the rest pose. */
function restPositions() {
  const position = mesh.geometry.getAttribute('position');
  return Array.from({ length: position.count }, (_, i) =>
    new THREE.Vector3().fromBufferAttribute(position, i).multiplyScalar(ECHO_SCALE));
}

/** How much of a vertex the head bone carries. */
function headWeight(i) {
  const bone = mesh.skeleton.bones.findIndex((b) => b.name === 'Head');
  const index = mesh.geometry.getAttribute('skinIndex');
  const weight = mesh.geometry.getAttribute('skinWeight');
  let total = 0;
  for (let k = 0; k < 4; k++) if (index.getComponent(i, k) === bone) total += weight.getComponent(i, k);
  return total;
}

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
    expect(triangles.length).toBeLessThanOrEqual(8600);
    expect(file.length).toBeLessThan(700 * 1024);
    for (const kind of kinds) expect(Math.abs(kind - Math.round(kind))).toBeLessThan(1e-3);
    expect([...new Set(kinds.map(Math.round))].sort()).toEqual(Object.values(ECHO_KIND).sort());
  });

  it('wraps the dark glass back to about the ears, under a shell that still crowns the head', () => {
    const rest = restPositions();
    const visor = rest.filter((_, i) => Math.round(kinds[i]) === ECHO_KIND.visor);
    const shell = rest.filter((_, i) => Math.round(kinds[i]) === ECHO_KIND.armour && headWeight(i) > 0.99);
    // The helmet runs from 0.10 m in front of the middle to 0.13 m behind it, centred at z = -0.018.
    expect(Math.min(...visor.map((p) => p.z))).toBeLessThan(-0.012);
    expect(Math.max(...shell.map((p) => p.y))).toBeGreaterThan(1.74);
    expect(Math.min(...shell.map((p) => p.z))).toBeLessThan(-0.11);
  });

  it('has a stand-up collar, open at the front and highest at the back', () => {
    const rest = restPositions();
    // Cream that does not turn with the head, standing just off the neck.
    const around = rest.filter((p, i) => Math.round(kinds[i]) === ECHO_KIND.armour && headWeight(i) === 0
      && p.y > 1.4 && Math.hypot(p.x, p.z + 0.034) < 0.095);
    const top = (keep) => Math.max(...around.filter(keep).map((p) => p.y));
    const back = top((p) => p.z < -0.08);
    expect(back).toBeGreaterThan(1.51);
    expect(top((p) => p.z > 0.02 && Math.abs(p.x) < 0.025)).toBeLessThan(back - 0.05);
  });

  it('keeps the helmet clear of the collar in every clip, looking up and down', () => {
    const rest = restPositions();
    const position = mesh.geometry.getAttribute('position');
    const headBone = mesh.skeleton.bones.findIndex((b) => b.name === 'Head');
    const head = mesh.skeleton.bones[headBone];
    // The helmet is rigid on the head bone and closed, so a point is inside it if a ray from it crosses it oddly often.
    const helmet = triangles
      .filter((t) => t.every((i) => headWeight(i) > 0.99 && Math.round(kinds[i]) !== ECHO_KIND.trim))
      .map((t) => new THREE.Triangle(...t.map((i) => new THREE.Vector3().fromBufferAttribute(position, i))));
    const ray = new THREE.Ray(new THREE.Vector3(), new THREE.Vector3(0.131, -0.97, 0.205).normalize());
    const hit = new THREE.Vector3();
    const inside = (point) => {
      ray.origin.copy(point);
      let crossings = 0;
      for (const t of helmet) if (ray.intersectTriangle(t.a, t.b, t.c, false, hit)) crossings++;
      return crossings % 2 === 1;
    };
    const toRest = (y) => new THREE.Vector3(0, y / ECHO_SCALE, -0.018 / ECHO_SCALE);
    expect(inside(toRest(1.64))).toBe(true);
    expect(inside(toRest(1.45))).toBe(false);

    // Points across every triangle that stands off the neck: the collar and the plates round it.
    const near = triangles.filter((t) => t.every((i) => headWeight(i) === 0 && rest[i].y > 1.4
      && Math.hypot(rest[i].x, rest[i].z + 0.034) > 0.064 && Math.abs(rest[i].x) < 0.11));
    expect(near.length).toBeGreaterThan(60);
    const samples = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5], [1 / 3, 1 / 3, 1 / 3]];
    mixer.stopAllAction();
    gltf.scene.updateMatrixWorld(true);
    const upright = head.getWorldQuaternion(new THREE.Quaternion());
    const pitch = new THREE.Quaternion();
    const local = new THREE.Quaternion();
    const world = new THREE.Quaternion();
    const v = new THREE.Vector3();
    const found = [];
    for (const clip of gltf.animations) {
      for (let frame = 0; frame < 8; frame++) {
        pose(clip, (clip.duration * frame) / 8);
        const posed = new Map();
        for (const i of new Set(near.flat())) {
          posed.set(i, mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld).clone());
        }
        local.copy(head.quaternion);
        // As the game drives the head: straight from the clip, or pulled 65% toward upright, then pitched.
        for (const steady of [0, 0.65]) {
          for (const angle of [-0.35, 0, 0.35]) {
            head.quaternion.copy(local);
            head.updateWorldMatrix(true, false);
            head.getWorldQuaternion(world).slerp(upright, steady);
            head.quaternion.copy(head.parent.getWorldQuaternion(pitch).invert().multiply(world));
            head.quaternion.multiply(pitch.setFromAxisAngle(new THREE.Vector3(1, 0, 0), angle));
            head.updateWorldMatrix(true, false);
            const back = new THREE.Matrix4().copy(mesh.matrixWorld).multiply(mesh.bindMatrixInverse)
              .multiply(head.matrixWorld).multiply(mesh.skeleton.boneInverses[headBone]).multiply(mesh.bindMatrix)
              .invert();
            const moved = new Map([...posed].map(([i, p]) => [i, p.clone().applyMatrix4(back)]));
            for (const t of near) {
              for (const [a, b, c] of samples) {
                const point = v.set(0, 0, 0).addScaledVector(moved.get(t[0]), a)
                  .addScaledVector(moved.get(t[1]), b).addScaledVector(moved.get(t[2]), c);
                if (inside(point)) found.push({ clip: clip.name, frame, steady, angle, at: rest[t[0]].toArray() });
              }
            }
            if (found.length) break;
          }
        }
        head.quaternion.copy(local);
      }
    }
    expect(found.slice(0, 5)).toEqual([]);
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
    const rest = restPositions();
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
    const [kind, shade, line, rim] = ['aKind', 'aShade', 'aLine', 'aRim'].map((n) => geometry.getAttribute(n));
    let edges = 0;
    // The packed colour is not uploaded a second time.
    expect(geometry.getAttribute('color')).toBeUndefined();
    for (let i = 0; i < packed.count; i++) {
      expect(kind.getX(i)).toBe(Math.round(kinds[i]));
      expect(shade.getX(i)).toBeCloseTo(packed.getY(i), 5);
      expect(line.getX(i)).toBeCloseTo(packed.getZ(i), 5);
      if (kind.getX(i) !== ECHO_KIND.line) expect(line.getX(i)).toBe(0);
      // An edge is a flag on armour: nothing else is drawn with one.
      expect([0, 1]).toContain(rim.getX(i));
      if (rim.getX(i) === 1) {
        expect(kind.getX(i)).toBe(ECHO_KIND.armour);
        edges++;
      }
    }
    expect(edges).toBeGreaterThan(400);
    // Asked again, it leaves the split attributes alone.
    expect(prepareSuit(geometry).getAttribute('aShade')).toBe(shade);
  });

  it('gives the outline one normal wherever hard edges meet, and says where the lens is', () => {
    const geometry = prepareSuit(mesh.geometry.clone());
    const position = geometry.getAttribute('position');
    const smooth = geometry.getAttribute('aSmooth');
    const seen = new Map();
    let shared = 0;
    for (let i = 0; i < position.count; i++) {
      const at = [position.getX(i), position.getY(i), position.getZ(i)].map((v) => v.toFixed(4)).join();
      const n = new THREE.Vector3().fromBufferAttribute(smooth, i);
      expect(n.length()).toBeCloseTo(1, 4);
      if (seen.has(at)) {
        shared++;
        expect(n.distanceTo(seen.get(at))).toBeLessThan(1e-4);
      } else seen.set(at, n);
    }
    expect(shared).toBeGreaterThan(500);
    const { x, y, r } = geometry.userData.lens;
    expect(Math.abs(x)).toBeLessThan(0.1);
    expect(y * ECHO_SCALE).toBeGreaterThan(1.1);
    expect(y * ECHO_SCALE).toBeLessThan(1.4);
    expect(r * ECHO_SCALE).toBeGreaterThan(0.02);
    expect(r * ECHO_SCALE).toBeLessThan(0.05);
  });
});
