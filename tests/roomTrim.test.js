import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { roomTrim, buildTrim, TRIM_PARTS } from '../src/render/RoomTrim.js';
import { createPropKit, createKitMaterial } from '../src/render/PropKit.js';
import { KIT_CATALOG, planDecor, mulberry32, decorFootprint } from '../src/render/LabDecor.js';
import { createMaterials, WALL_PANEL, RAIL } from '../src/render/Materials.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { createGeometries } from '../src/render/Geometries.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { DOOR_WIDTH } from '../src/core/config.js';

let kit;
let sim;

beforeAll(async () => {
  const data = fs.readFileSync('public/models/lab_kit.glb');
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  const gltf = await new Promise((ok, no) => new GLTFLoader().parse(buffer, '', ok, no));
  kit = createPropKit(gltf);
  sim = new Simulation();
});

/** The space a piece of trim takes: its back on the face, `n` pointing out of it. */
function trimBox(item) {
  const { w, h, d } = TRIM_PARTS[item.name];
  const [nx, nz] = item.n;
  const hx = nx ? d / 2 : w / 2;
  const hz = nz ? d / 2 : w / 2;
  const cx = item.x + (nx * d) / 2;
  const cz = item.z + (nz * d) / 2;
  return { min: [cx - hx, item.y - h / 2, cz - hz], max: [cx + hx, item.y + h / 2, cz + hz] };
}

const hits = (a, b) => [0, 1, 2].every((i) => a.min[i] < b.max[i] - 1e-4 && a.max[i] > b.min[i] + 1e-4);

const inside = (b, x, y, z) => x > b.min[0] && x < b.max[0] && y > b.min[1] && y < b.max[1] && z > b.min[2] && z < b.max[2];

const box = (x0, y0, z0, x1, y1, z1) => ({ min: [x0, y0, z0], max: [x1, y1, z1] });

/** Everything a piece of trim must not cover, worked out from the config alone. */
function coverables(room) {
  const { cfg, origin } = room;
  const out = [];
  const add = (what, x0, y0, z0, x1, y1, z1) => out.push({ what, ...box(x0 + origin.x, y0, z0 + origin.z, x1 + origin.x, y1, z1 + origin.z) });
  const hd = cfg.d / 2;
  const hw = DOOR_WIDTH / 2 + 0.3;
  add('entrance', (cfg.entranceX ?? 0) - hw, 0, hd - 0.4, (cfg.entranceX ?? 0) + hw, 3.5, hd + 0.4);
  if (room.kind !== 'escape') add('exit', (cfg.exitX ?? 0) - hw, 0, -hd - 0.4, (cfg.exitX ?? 0) + hw, 3.5, -hd + 0.4);
  const signX = room.kind === 'escape' ? 0 : cfg.exitX ?? 0;
  const signY = room.kind === 'escape' ? 4.2 : Math.min(room.h - 0.5, 4);
  add('sign', signX - 1.2, signY - 0.3, -hd + 0.2, signX + 1.2, signY + 0.3, -hd + 0.25);
  for (const o of cfg.objects ?? []) {
    if (o.type === 'door') {
      const half = (o.width ?? DOOR_WIDTH) / 2 + 0.3;
      const [x, y, z] = o.pos;
      if (o.axis === 'z') add('door', x - 0.33, y, z - half, x + 0.33, y + 3.5, z + half);
      else add('door', x - half, y, z - 0.33, x + half, y + 3.5, z + 0.33);
    }
    if (o.type === 'laser') add('laser', o.min[0] - 0.16, 0, o.min[2] - 0.16, o.max[0] + 0.16, Math.max(o.max[1], 0.43), o.max[2] + 0.16);
  }
  for (const p of planDecor(cfg, KIT_CATALOG, mulberry32(cfg.id))) {
    const spec = KIT_CATALOG[p.name];
    if (spec.slot === 'ceiling') continue;
    const f = decorFootprint(p, spec);
    add(p.name, f.minX, p.y + (spec.bottom ?? 0), f.minZ, f.maxX, p.y + spec.top, f.maxZ);
  }
  for (const p of cfg.pits ?? []) add('pit', p[0], -20, p[1], p[2], 20, p[3]);
  return out;
}

const solidsOf = (room) => [...room.geometry.walls, ...room.geometry.blocks, ...room.geometry.glass];

describe('wall panels', () => {
  it('are concept sized, with a seam still running under the rail', () => {
    expect(WALL_PANEL).toBe(1.25);
    expect((RAIL.lo + RAIL.hi) / 2).toBeCloseTo(2.5);
    expect(Number.isInteger(2.5 / WALL_PANEL)).toBe(true);
    const mats = createMaterials(TIERS.high);
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
    mats.wall.onBeforeCompile(shader, null);
    expect(shader.uniforms.uPanel.value.toArray()).toEqual([1.25, 1.25]);
  });

  it('hang the ceiling lamps in slim frames', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }) }) });
    try {
      const lab = buildLabGeometry(new Simulation(), createMaterials(TIERS.high), createGeometries());
      const first = ceilingPanels(sim.rooms[0].bounds)[0];
      const m = new THREE.Matrix4();
      lab.meshes.fixtures.getMatrixAt(0, m);
      const s = new THREE.Vector3().setFromMatrixScale(m);
      expect(s.x).toBeCloseTo(first.w + 0.08);
      expect(s.z).toBeCloseTo(first.d + 0.08);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('brass trim', () => {
  it('matches the parts in the kit', () => {
    for (const [name, size] of Object.entries(TRIM_PARTS)) {
      const g = kit.geometry(name);
      g.computeBoundingBox();
      const b = g.boundingBox;
      expect(b.max.x - b.min.x, name).toBeCloseTo(size.w);
      expect(b.max.y - b.min.y, name).toBeCloseTo(size.h);
      expect(b.max.z, name).toBeCloseTo(size.d);
      expect(b.min.z, name).toBeCloseTo(0);
    }
  });

  it('never covers a door, sign, prop, laser post or pit', () => {
    let total = 0;
    for (const room of sim.rooms) {
      const keep = coverables(room);
      for (const item of roomTrim(room)) {
        total++;
        for (const k of keep) expect(hits(trimBox(item), k), `${room.cfg.name}: ${item.name} at ${item.x},${item.y},${item.z} over ${k.what}`).toBe(false);
      }
    }
    expect(total).toBeGreaterThan(100);
  });

  it('sits flat on a face that can be seen from inside its room', () => {
    for (const room of sim.rooms) {
      const solids = solidsOf(room);
      const b = room.bounds;
      for (const item of roomTrim(room)) {
        const [nx, nz] = item.n;
        const where = `${room.cfg.name}: ${item.name} at ${item.x},${item.y},${item.z}`;
        expect(Math.sin(item.rotY), where).toBeCloseTo(nx);
        expect(Math.cos(item.rotY), where).toBeCloseTo(nz);
        expect(solids.some((s) => inside(s, item.x - nx * 0.01, item.y, item.z - nz * 0.01)), `${where} backed`).toBe(true);
        const fx = item.x + nx * 0.05;
        const fz = item.z + nz * 0.05;
        expect(solids.some((s) => inside(s, fx, item.y, fz)), `${where} buried`).toBe(false);
        expect(fx > b.minX && fx < b.maxX && fz > b.minZ && fz < b.maxZ, `${where} outside`).toBe(true);
      }
    }
  });

  it('studs the rail at every second seam', () => {
    for (const room of sim.rooms) {
      for (const item of roomTrim(room).filter((i) => i.name === 'trim_stud')) {
        expect(item.y).toBeCloseTo(2.5);
        const along = item.n[0] ? item.z : item.x;
        expect(Math.abs(along / 2.5 - Math.round(along / 2.5))).toBeLessThan(1e-6);
      }
    }
  });

  it('mirrors a roundel on each side of the exit door', () => {
    let rooms = 0;
    for (const room of sim.rooms) {
      const roundels = roomTrim(room).filter((i) => i.name === 'trim_roundel');
      if (!roundels.length) continue;
      rooms++;
      expect(roundels, room.cfg.name).toHaveLength(2);
      const exit = room.origin.x + (room.cfg.exitX ?? 0);
      const [a, c] = roundels;
      expect((a.x + c.x) / 2, room.cfg.name).toBeCloseTo(exit);
      expect(Math.abs(a.x - c.x), room.cfg.name).toBeGreaterThan(DOOR_WIDTH + 0.6 + 0.45);
      for (const r of roundels) {
        expect(r.y).toBeCloseTo(2.5);
        expect(r.z).toBeCloseTo(room.bounds.minZ + 0.2);
        expect(r.n).toEqual([0, 1]);
      }
    }
    expect(rooms).toBeGreaterThanOrEqual(5);
  });

  it('brackets the lower corners of the benches, within their skirting', () => {
    const room = sim.rooms[5];
    const brackets = roomTrim(room).filter((i) => i.name === 'trim_bracket');
    // Two benches, four faces each, two corners a face.
    expect(brackets).toHaveLength(16);
    for (const item of brackets) expect(item.y + 0.06).toBeLessThanOrEqual(0.16);
  });

  it('draws the whole lab trim in three calls, and drops the studs on Low', () => {
    const material = createKitMaterial();
    const full = buildTrim(kit, material, sim.rooms);
    expect(full.children).toHaveLength(3);
    for (const mesh of full.children) {
      expect(mesh.isInstancedMesh).toBe(true);
      expect(mesh.material).toBe(material);
      expect(mesh.count).toBeGreaterThan(0);
    }
    const low = buildTrim(kit, material, sim.rooms, { studs: false });
    expect(low.children.map((m) => m.name).sort()).toEqual(['trim_bracket', 'trim_roundel']);
  });
});

describe('wall props and the rail', () => {
  it('knows the lowest point of every wall prop', () => {
    for (const [name, spec] of Object.entries(KIT_CATALOG)) {
      if (spec.slot !== 'wall') continue;
      const g = kit.geometry(name);
      g.computeBoundingBox();
      expect(g.boundingBox.min.y, name).toBeGreaterThanOrEqual(spec.bottom - 0.006);
      expect(g.boundingBox.min.y, name).toBeLessThanOrEqual(spec.bottom + 0.006);
      expect(g.boundingBox.max.y, name).toBeLessThanOrEqual(spec.top + 0.006);
    }
  });
});
