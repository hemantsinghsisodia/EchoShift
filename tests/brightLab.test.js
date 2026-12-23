import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { KINDS } from '../src/render/LabSurfaces.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { createMaterials, useSurfaceMaps } from '../src/render/Materials.js';
import { TIERS } from '../src/render/Quality.js';
import { buildLab } from '../src/puzzle/LabLayout.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { createGeometries } from '../src/render/Geometries.js';
import { Simulation } from '../src/core/Simulation.js';

/** The fragment shader a material would compile, with or without surface maps. */
const fragmentOf = (mat, maps) => {
  if (maps) mat.userData.surfaceMaps = { albedo: null, normal: null, orm: null, emissive: null };
  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
  mat.onBeforeCompile(shader, null);
  return shader.fragmentShader;
};

const dirSize = (dir) => fs.readdirSync(dir).reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0);

describe('surface textures', () => {
  it('ships every surface map it loads, and no unused ones', () => {
    expect(Object.keys(KINDS).sort()).toEqual(['ceiling', 'floor', 'wall']);
    for (const [kind, maps] of Object.entries(KINDS)) {
      expect(maps, kind).toEqual(['albedo', 'normal', 'orm']);
      for (const map of maps) {
        for (const size of ['1k', '512']) {
          const file = `public/textures/${kind}_${map}_${size}.webp`;
          expect(fs.existsSync(file), file).toBe(true);
        }
      }
    }
    expect(fs.readdirSync('public/textures').filter((f) => f.includes('emissive'))).toEqual([]);
    expect(dirSize('public/textures') + dirSize('public/models')).toBeLessThan(3 * 1024 * 1024);
  });
});

describe('ceiling lamps', () => {
  it('fits lamps inside every room without overlaps', () => {
    const { rooms } = buildLab(ROOM_CONFIGS);
    expect(rooms).toHaveLength(9);
    for (const room of rooms) {
      const { minX, maxX, minZ, maxZ } = room.bounds;
      const lamps = ceilingPanels(room.bounds);
      expect(lamps.length, room.cfg.name).toBeGreaterThanOrEqual(1);
      lamps.forEach((a, i) => {
        expect(a.w, room.cfg.name).toBeGreaterThan(0.5);
        expect(a.d, room.cfg.name).toBeGreaterThan(0.5);
        expect(a.x - a.w / 2, room.cfg.name).toBeGreaterThanOrEqual(minX + 0.6 - 1e-9);
        expect(a.x + a.w / 2, room.cfg.name).toBeLessThanOrEqual(maxX - 0.6 + 1e-9);
        expect(a.z - a.d / 2, room.cfg.name).toBeGreaterThanOrEqual(minZ + 0.6 - 1e-9);
        expect(a.z + a.d / 2, room.cfg.name).toBeLessThanOrEqual(maxZ - 0.6 + 1e-9);
        for (const b of lamps.slice(i + 1)) {
          const apart = Math.abs(a.x - b.x) >= (a.w + b.w) / 2 || Math.abs(a.z - b.z) >= (a.d + b.d) / 2;
          expect(apart, `${room.cfg.name} lamps overlap`).toBe(true);
        }
      });
    }
    expect(ceilingPanels({ minX: -10, maxX: 10, minZ: -8, maxZ: 8 }).length).toBeGreaterThanOrEqual(6);
  });

  it('shrinks the lamp to fit a small room', () => {
    const [lamp] = ceilingPanels({ minX: 0, maxX: 3, minZ: 0, maxZ: 2.4 });
    expect(lamp.w).toBeCloseTo(1.8);
    expect(lamp.d).toBeCloseTo(1.2);
  });
});

describe('bright materials', () => {
  it('is bright even without textures', () => {
    for (const tier of [null, TIERS.ultra]) {
      const mats = createMaterials(tier);
      for (const key of ['wall', 'floor', 'ceiling']) {
        const { r, g, b } = mats[key].color;
        expect(Math.min(r, g, b), key).toBeGreaterThan(0.3);
      }
      const dark = mats.metalDark.color;
      expect(Math.max(dark.r, dark.g, dark.b)).toBeLessThan(0.08);
    }
  });

  it('switches to the texture tint when the surface maps arrive', () => {
    const mats = createMaterials(TIERS.high);
    const flat = mats.wall.color.getHex();
    useSurfaceMaps(mats.wall, { albedo: null, normal: null, orm: null, emissive: null });
    expect(mats.wall.color.getHex()).toBe(0xffffff);
    expect(mats.wall.color.getHex()).not.toBe(flat);
    expect(mats.wall.userData.surfaceMaps).toBeTruthy();
  });

  it('draws skirting, rail and contact shading in the wall shader only', () => {
    for (const maps of [false, true]) {
      expect(fragmentOf(createMaterials(TIERS.high).wall, maps)).toContain('#define LAB_WALL_TRIM');
      expect(fragmentOf(createMaterials(TIERS.high).floor, maps)).not.toContain('#define LAB_WALL_TRIM');
    }
    const mats = createMaterials(TIERS.low);
    expect(mats.wall.customProgramCacheKey()).not.toBe(mats.floor.customProgramCacheKey());
    expect(mats.wall.customProgramCacheKey()).toContain('trim');
  });
});

describe('lab geometry', () => {
  /** Enough of a canvas for the room signs. */
  const fakeDocument = { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }) }) };

  it('hangs the lamps in every room and keeps light shafts to the escape chamber', () => {
    vi.stubGlobal('document', fakeDocument);
    try {
      const sim = new Simulation();
      const lab = buildLabGeometry(sim, createMaterials(TIERS.high), createGeometries());
      const lamps = sim.rooms.reduce((n, room) => n + ceilingPanels(room.bounds).length, 0) + sim.corridors.length;
      expect(lab.meshes.fixtures.count).toBe(lamps);
      for (const info of lab.roomInfo) {
        expect(info.cones.length, info.room.cfg.name).toBe(info.room.kind === 'escape' ? 1 : 0);
        expect(info.lights).toHaveLength(3);
        for (const light of info.lights) expect(light.color.getHex()).toBe(0xfff6ea);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
