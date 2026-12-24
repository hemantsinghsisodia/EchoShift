import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/** What the blue byte of a vertex colour says it is (see tools/build_hunter.py). */
const PART = { plate: 0, edge: 64, steel: 128, glow: 191, lens: 255 };
const CORE_HEIGHT = 1.17;
const BLADES = Array.from({ length: 8 }, (_, i) => `blade_${i}`);
/** The blades of the front pair, whose red edges make the slit when closed. */
const FRONT = ['blade_1', 'blade_2', 'blade_5', 'blade_6'];
/** The parts besides the blades that fold out of the way: what carries the slit's middle, and what closes the flanks. */
const FOLDING = ['shutter_0', 'shutter_1', 'fin_0', 'fin_1', 'fin_2', 'fin_3'];
const HALFWAY = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];

let meshes;
let scene;

beforeAll(async () => {
  const file = fs.readFileSync('public/models/hunter.glb');
  const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
  const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(buffer, '', resolve, reject));
  scene = gltf.scene;
  meshes = new Map();
  scene.traverse((o) => {
    if (o.isMesh) meshes.set(o.name, o);
  });
});

/** Turns every node that has an open pose `amount` of the way to it (0 = closed). */
function pose(amount) {
  for (const mesh of meshes.values()) {
    const open = mesh.userData.open;
    mesh.quaternion.identity();
    if (open) mesh.quaternion.slerp(new THREE.Quaternion(...open), amount);
  }
  scene.updateMatrixWorld(true);
}

/** Where a node's vertices are now, in the game's axes, each with its part byte. */
function points(name) {
  const mesh = meshes.get(name);
  const position = mesh.geometry.getAttribute('position');
  const color = mesh.geometry.getAttribute('color');
  return Array.from({ length: position.count }, (_, i) => {
    const p = new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
    p.part = Math.round(color.getZ(i) * 255);
    return p;
  });
}

const allPoints = () => [...meshes.keys()].flatMap((name) => points(name));
const fromAxis = (p) => Math.hypot(p.x, p.z);

/** The edges of every triangle but the tail's, where they are now. */
function edges() {
  const out = [];
  for (const [name, mesh] of meshes) {
    if (name.startsWith('tail_')) continue;
    const at = points(name);
    const index = mesh.geometry.index;
    for (let i = 0; i < index.count; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => at[index.getX(i + k)]);
      out.push([a, b], [b, c], [c, a]);
    }
  }
  return out;
}

/** How far the outline seen from the front reaches to one side (+1 = toward +x) at a height. */
function reach(lines, y, side) {
  let far = 0;
  for (const [a, b] of lines) {
    if ((a.y - y) * (b.y - y) > 0) continue;
    const t = Math.abs(b.y - a.y) > 1e-9 ? (y - a.y) / (b.y - a.y) : 0;
    far = Math.max(far, side * (a.x + (b.x - a.x) * t));
  }
  return far;
}

describe('hunter.glb', () => {
  it('has the core, eight blades and a tail of at least six links, each link hanging from the one above', () => {
    expect([...meshes.keys()]).toEqual(expect.arrayContaining(['core', ...BLADES]));
    const tail = [...meshes.keys()].filter((name) => name.startsWith('tail_'));
    expect(tail.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < tail.length; i++) expect(meshes.get(`tail_${i}`).parent).toBe(meshes.get(`tail_${i - 1}`));
    for (const name of BLADES) {
      const open = meshes.get(name).userData.open;
      expect(open, name).toHaveLength(4);
      expect(Math.hypot(...open), name).toBeCloseTo(1, 4);
    }
  });

  it('folds its shutters and flank plates away with the blades, each with an open pose of its own', () => {
    for (const name of FOLDING) {
      const open = meshes.get(name)?.userData.open;
      expect(open, name).toHaveLength(4);
      expect(Math.hypot(...open), name).toBeCloseTo(1, 4);
    }
  });

  it('stays within 7,000 triangles and 300 KB', () => {
    let triangles = 0;
    for (const mesh of meshes.values()) triangles += mesh.geometry.index.count / 3;
    expect(triangles).toBeLessThanOrEqual(7000);
    expect(fs.statSync('public/models/hunter.glb').size).toBeLessThan(300 * 1024);
  });

  it('marks every vertex as one of the five parts, and uses them all', () => {
    pose(0);
    const used = new Set(allPoints().map((p) => p.part));
    expect([...used].sort((a, b) => a - b)).toEqual(Object.values(PART));
  });

  it('stands, closed, as a slim bud and tail from a quarter metre to 1.75 m', () => {
    pose(0);
    const all = allPoints();
    const low = Math.min(...all.map((p) => p.y));
    const high = Math.max(...all.map((p) => p.y));
    expect(low).toBeGreaterThanOrEqual(0.24);
    expect(low).toBeLessThanOrEqual(0.26);
    expect(high - low).toBeGreaterThanOrEqual(1.45);
    expect(high - low).toBeLessThanOrEqual(1.55);
    expect(Math.max(...all.map(fromAxis))).toBeLessThanOrEqual(0.3);
  });

  it('has, closed and seen from the front, a smooth almond outline with two layered tips in each quarter', () => {
    pose(0);
    const lines = edges();
    for (const side of [-1, 1]) {
      for (const half of [-1, 1]) {
        const where = `side ${side}, half ${half}`;
        // From the core's height toward the point, every 5 mm.
        const heights = Array.from({ length: 109 }, (_, i) => i * 0.005);
        const width = heights.map((h) => reach(lines, CORE_HEIGHT + half * h, side));
        let narrowest = width[0];
        const tips = [];
        for (let i = 1; i < width.length; i++) {
          // The almond only narrows on the way to its point: nothing sticks out of it again.
          expect(width[i] - narrowest, `${where} at ${heights[i]}`).toBeLessThanOrEqual(0.003);
          narrowest = Math.min(narrowest, width[i]);
          // A sudden step in is where a layered plate ends in its point.
          if (width[i - 1] - width[i] > 0.007) tips.push(width[i - 1] - width[i]);
        }
        expect(tips, where).toHaveLength(2);
        expect(Math.max(...tips), where).toBeLessThanOrEqual(0.025);
      }
    }
  });

  it('shows, closed, one unbroken thin red line of the same width from near one point to near the other', () => {
    pose(0);
    const targets = [...meshes.values()];
    const ray = new THREE.Raycaster();
    const forward = new THREE.Vector3(0, 0, 1); // the Hunter's front is -z
    const step = 0.0005;
    const widths = [];
    for (let h = -0.52; h <= 0.52; h += 0.02) {
      const red = [];
      for (let i = -30; i < 30; i++) {
        // Half a step off, so that no ray runs exactly along the seam between the two sides.
        ray.set(new THREE.Vector3((i + 0.5) * step, CORE_HEIGHT + h, -2), forward);
        const [hit] = ray.intersectObjects(targets, false);
        if (hit && Math.round(hit.object.geometry.getAttribute('color').getZ(hit.face.a) * 255) === PART.glow) red.push(i);
      }
      const where = `at ${h.toFixed(2)} from the core`;
      expect(red.length, where).toBeGreaterThan(0);
      expect(red.at(-1) - red[0] + 1, `${where} in one piece`).toBe(red.length);
      widths.push(red.length * step);
    }
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(0.0045);
    expect(Math.max(...widths)).toBeLessThanOrEqual(0.0075);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(0.0015);
  });

  it('shows, open, about as much red from the front on every blade', () => {
    pose(1);
    const areas = BLADES.map((name) => {
      const at = points(name);
      const index = meshes.get(name).geometry.index;
      let area = 0;
      for (let i = 0; i < index.count; i += 3) {
        const [a, b, c] = [0, 1, 2].map((k) => at[index.getX(i + k)]);
        if (a.part !== PART.glow) continue;
        const normal = b.clone().sub(a).cross(c.clone().sub(a));
        if (normal.z < 0) area -= normal.z / 2; // turned to the front, which is -z
      }
      return area;
    });
    expect(Math.min(...areas)).toBeGreaterThan(0.0012);
    expect(Math.min(...areas) / Math.max(...areas)).toBeGreaterThan(0.75);
  });

  it('opens its blades evenly all round, clear of the floor and no wider than 0.78 m from its axis', () => {
    pose(1);
    expect(Math.max(...allPoints().map(fromAxis))).toBeLessThanOrEqual(0.78);
    BLADES.forEach((name, n) => {
      const blade = points(name);
      expect(Math.min(...blade.map((p) => p.y)), name).toBeGreaterThanOrEqual(0.3);
      // Seen from the front the viewer's right is -x. The tip is the point furthest from the core.
      const reach = (p) => Math.hypot(p.x, p.y - CORE_HEIGHT);
      const tip = blade.reduce((a, b) => (reach(b) > reach(a) ? b : a));
      const angle = THREE.MathUtils.radToDeg(Math.atan2(tip.y - CORE_HEIGHT, -tip.x));
      const want = 67.5 - 45 * n; // numbered clockwise from the top right
      expect(Math.abs(THREE.MathUtils.euclideanModulo(angle - want + 180, 360) - 180), name).toBeLessThanOrEqual(6);
    });
  });

  it('never reaches too far or too low while opening', () => {
    for (const amount of HALFWAY) {
      pose(amount);
      const all = allPoints();
      expect(Math.max(...all.map(fromAxis)), `at ${amount}`).toBeLessThanOrEqual(0.8);
      expect(Math.min(...all.map((p) => p.y)), `at ${amount}`).toBeGreaterThanOrEqual(0.25);
    }
  });

  it('shows the front blades closed as one red slit, proud of everything else at its height', () => {
    pose(0);
    const slit = FRONT.flatMap((name) => points(name)).filter((p) => p.part === PART.glow);
    const rest = allPoints().filter((p) => p.part !== PART.glow);
    expect(slit.length).toBeGreaterThan(0);
    expect(Math.max(...slit.map((p) => Math.abs(p.x)))).toBeLessThanOrEqual(0.02);
    // The upper pair's edges and the lower pair's, each a line whose front is -z.
    for (const half of [slit.filter((p) => p.y > CORE_HEIGHT), slit.filter((p) => p.y < CORE_HEIGHT)]) {
      // The edge's foremost line: at each vertex's height, the foremost within a centimetre of it.
      const line = half
        .map((v) => [v.y, Math.min(...half.filter((w) => Math.abs(w.y - v.y) < 0.01).map((w) => w.z))])
        .sort((a, b) => a[0] - b[0]);
      expect(line.length).toBeGreaterThan(3);
      /** The edge's foremost depth at a height, along the straight runs between its vertices. */
      const depth = (y) => {
        const i = line.findIndex(([at]) => at >= y);
        if (i <= 0) return line[0][1];
        const [[y0, z0], [y1, z1]] = [line[i - 1], line[i]];
        return y1 === y0 ? Math.min(z0, z1) : z0 + ((z1 - z0) * (y - y0)) / (y1 - y0);
      };
      for (const p of rest) {
        if (p.y < line[0][0] || p.y > line.at(-1)[0]) continue;
        expect(p.z, `at height ${p.y.toFixed(3)}, x ${p.x.toFixed(3)}`).toBeGreaterThanOrEqual(depth(p.y) - 0.002);
      }
    }
  });
});
