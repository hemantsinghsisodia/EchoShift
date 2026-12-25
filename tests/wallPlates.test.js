import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { createMaterials, useSurfaceMaps, WALL_PANEL, WALL_CELL, POST_PITCH, POST_WIDTH, RAIL, WALL_STEEL } from '../src/render/Materials.js';
import { plateAt, cellHash } from '../src/render/WallPlates.js';
import { KINDS } from '../src/render/LabSurfaces.js';
import { TIERS } from '../src/render/Quality.js';

const MAPS = { albedo: null, normal: null, orm: null, emissive: null };

/** What a panel material would compile, with or without surface maps. */
function compiled(mat, maps) {
  if (maps) mat.userData.surfaceMaps = MAPS;
  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
  mat.onBeforeCompile(shader, null);
  return shader;
}
const fragmentOf = (mat, maps) => compiled(mat, maps).fragmentShader;

/** The source split into what lies inside blocks opened by the directive `guard`, and everything else. */
function guarded(source, guard) {
  const inside = [];
  const outside = [];
  let depth = 0;
  let at = null;
  for (const line of source.split('\n')) {
    const text = line.trim();
    if (at === null && text === guard) {
      at = depth++;
      continue;
    }
    if (/^#if/.test(text)) depth++;
    else if (text.startsWith('#endif') && --depth === at) {
      at = null;
      continue;
    }
    (at === null ? outside : inside).push(line);
  }
  return { inside: inside.join('\n'), outside: outside.join('\n') };
}

const near = (a, b) => Math.abs(a - b) < 1e-9;

describe('wall plate layout', () => {
  it('keeps the panel size and adds the cell and the post pitch', () => {
    expect([WALL_PANEL, WALL_CELL, POST_PITCH]).toEqual([1.25, 2.5, 5]);
    expect(RAIL).toEqual({ lo: 2.43, hi: 2.57 });
  });

  it('has one tall plate per 2.5 m up to the rail, and 1.25 m rows above it', () => {
    const row = (y) => {
      const { y0, y1 } = plateAt(1, y);
      return [y0, y1];
    };
    expect(row(0.1)).toEqual([0, 2.5]);
    expect(row(2.4)).toEqual([0, 2.5]);
    expect(row(2.6)).toEqual([2.5, 3.75]);
    expect(row(4)).toEqual([3.75, 5]);
    expect(row(5.5)).toEqual([5, 6.25]);
    // Pit walls go on down in 2.5 m plates.
    expect(row(-0.5)).toEqual([-2.5, 0]);
    expect(row(-3)).toEqual([-5, -2.5]);
  });

  it('makes each 2.5 m cell one plate or two halves, the same in every row, about half of each', () => {
    let split = 0;
    const cells = 160;
    for (let cell = -cells / 2; cell < cells / 2; cell++) {
      const left = plateAt(cell * 2.5 + 0.3, 1);
      const right = plateAt(cell * 2.5 + 2.2, 1);
      // A seam on each side of the cell, whatever it holds.
      expect(near(left.u0, cell * 2.5)).toBe(true);
      expect(near(right.u1, (cell + 1) * 2.5)).toBe(true);
      const halved = near(left.u1, cell * 2.5 + 1.25);
      if (halved) {
        split++;
        expect(near(right.u0, cell * 2.5 + 1.25)).toBe(true);
      } else {
        expect(left).toEqual(right);
        expect(near(left.u1 - left.u0, 2.5)).toBe(true);
      }
      for (const y of [-1, 3, 4.5, 6.5]) {
        const other = plateAt(cell * 2.5 + 0.3, y);
        expect([other.u0, other.u1], `cell ${cell} at ${y}`).toEqual([left.u0, left.u1]);
      }
    }
    expect(split / cells).toBeGreaterThan(0.38);
    expect(split / cells).toBeLessThan(0.62);
  });

  it('hashes with integer maths, the same numbers as the shader', () => {
    for (const n of [-77, -1, 0, 1, 13, 4096]) {
      const h = cellHash(n);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
      expect(Number.isInteger(h * 16777216)).toBe(true);
    }
    const fragment = fragmentOf(createMaterials(TIERS.high).wall, false);
    for (const part of ['2654435761u', '2246822519u', '>> 15u', '>> 13u', '>> 8u', '16777216.0']) expect(fragment).toContain(part);
  });
});

describe('the wall shader', () => {
  it('draws the plates, bevels and bolts with and without the maps, on every tier', () => {
    for (const tier of Object.values(TIERS)) {
      for (const maps of [false, true]) {
        const fragment = fragmentOf(createMaterials(tier).wall, maps);
        const where = `${tier.name} maps ${maps}`;
        for (const part of ['labSeamU(puv.x)', 'labSeamY(puv.y)', 'uPlateEdge', 'uPlateFinish', 'labBolt', 'labTilt']) {
          expect(fragment, where).toContain(part);
        }
        // Not the old square grid.
        expect(fragment, where).not.toContain('labSeamAxis(puv.x');
        // Box-filtered over the footprint of the continuous coordinate, never of a folded one.
        expect(fragment, where).toContain('fwidth(puv)');
        expect(fragment, where).not.toContain('fwidth(labS');
      }
    }
  });

  it('has every constant it was built from', () => {
    expect(POST_WIDTH).toBe(0.14);
    for (const tier of Object.values(TIERS)) {
      for (const maps of [false, true]) {
        expect(fragmentOf(createMaterials(tier).wall, maps)).not.toMatch(/NaN|undefined|Infinity/);
      }
    }
  });

  it('reads one texture for its surface: the plate albedo, with gradients of the continuous coordinate', () => {
    const fragment = fragmentOf(createMaterials(TIERS.ultra).wall, true);
    expect(fragment.match(/textureGrad\(/g)).toHaveLength(1);
    expect(fragment).toContain('textureGrad(uAlbedo');
    expect(fragment).toContain('dFdx(labUv), dFdy(labUv)');
    for (const gone of ['uSurfNormal', 'uOrm']) expect(fragment).not.toContain(gone);
    expect(KINDS.plate).toEqual(['albedo']);
    expect(KINDS.wall).toEqual(['albedo', 'normal', 'orm']);
  });

  it('leaves the bolts off Low, and the normal tilt off Low and Medium', () => {
    const fragment = fragmentOf(createMaterials(TIERS.high).wall, true);
    const bolts = guarded(fragment, '#ifndef LAB_LOW');
    expect(bolts.inside).toContain('labBolt');
    expect(bolts.outside).not.toContain('labBolt');
    const tilt = guarded(fragment, '#if !defined( LAB_LOW ) && !defined( LAB_LOWER )');
    expect(tilt.inside).toContain('labTilt = ');
    expect(tilt.inside).toContain('labTilt.x');
    expect(tilt.outside).not.toContain('labTilt.x');
    expect(createMaterials(TIERS.low).wall.defines).toMatchObject({ LAB_LOW: 1, LAB_LOWER: 1 });
    expect(createMaterials(TIERS.medium).wall.defines.LAB_LOW).toBeUndefined();
  });

  it('shares its look in two live uniforms on the material', () => {
    const { wall } = createMaterials(TIERS.high);
    const { edge, finish } = wall.userData.look;
    // Bevel top, bottom, sides, seam darkness; tone variation, bolt strength, bevel tilt, shade under the rail.
    const [top, bottom, side, seam] = edge.value.toArray();
    expect([top, bottom, side]).toEqual([0.22, 0.3, 0.12]);
    expect(seam).toBeGreaterThan(0.4);
    expect(finish.value.x).toBe(0.05);
    expect(finish.value.y).toBe(1);
    expect(finish.value.w).toBeCloseTo(0.2);
    for (const maps of [false, true]) {
      const { uniforms } = compiled(wall, maps);
      expect(uniforms.uPlateEdge).toBe(edge);
      expect(uniforms.uPlateFinish).toBe(finish);
    }
  });

  it('paints skirting, rail and cornice in the one steel colour of the real steel', () => {
    const literal = `vec3(${new THREE.Color(WALL_STEEL).toArray().map((v) => v.toFixed(4)).join(', ')})`;
    expect(WALL_STEEL).toBe(0x6e6a65);
    const fragment = fragmentOf(createMaterials(TIERS.high).wall, false);
    expect(fragment).toContain(literal);
    for (const old of [0x2b2f36, 0x535456, 0x615b56]) {
      const gone = `vec3(${new THREE.Color(old).toArray().map((v) => v.toFixed(4)).join(', ')})`;
      expect(fragment).not.toContain(gone);
    }
    // Benches keep their charcoal.
    const charcoal = `vec3(${new THREE.Color(0x2b2f36).toArray().map((v) => v.toFixed(4)).join(', ')})`;
    expect(fragmentOf(createMaterials(TIERS.high).block, false)).toContain(charcoal);
  });
});

describe('the other panel surfaces', () => {
  const WALL_ONLY = ['labSeamU', 'labSeamY', 'labHash', 'uPlateEdge', 'uPlateFinish', 'labBolt', 'labTilt', 'labSteel', 'labPlate'];

  it('compile as they did before the plates, and the block still takes the wall maps', () => {
    // The program keys as they were before the wall changed (the floor's has since gained its wear).
    const keys = {
      floor: 'panels-2-2-0.6-0.018-0.03-floor-0.75-0-wear-',
      ceiling: 'panels-2.5-2.5-0.45-0.026-0.03-ceiling-0.06-0.06-',
      block: 'panels-1.1-1.1-0.5-0.014-0.03-trim-base-upright-0.6-0.15-',
    };
    for (const maps of [false, true]) {
      for (const tier of [TIERS.low, TIERS.ultra]) {
        const mats = createMaterials(tier);
        for (const [name, key] of Object.entries(keys)) {
          const fragment = fragmentOf(mats[name], maps);
          for (const marker of WALL_ONLY) expect(fragment, `${name} ${marker}`).not.toContain(marker);
          expect(mats[name].customProgramCacheKey()).toBe(`${key}${maps ? 'tex15' : 'flat8'}`);
          expect(mats[name].userData.look).toBeUndefined();
        }
        expect(mats.door.customProgramCacheKey()).toBe('panels-0.6-0.8-0.5-0.05-0.03-flat8-glow');
      }
    }
    const { block } = createMaterials(TIERS.high);
    useSurfaceMaps(block, MAPS);
    for (const map of ['uSurfNormal', 'uOrm', 'uAlbedo']) expect(fragmentOf(block, true)).toContain(map);
  });

  it('give the wall a program of its own', () => {
    const { wall } = createMaterials(TIERS.high);
    for (const maps of [false, true]) {
      if (maps) wall.userData.surfaceMaps = MAPS;
      const key = wall.customProgramCacheKey();
      expect(key).toContain('trim-wall');
      expect(key).toContain('plates');
    }
  });
});
