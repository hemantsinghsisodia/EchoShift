import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { WEAR_SIZE, WEAR_LOOK, WEAR_PARS, SCUFF_ROUGH, SCUFF_TONE, wearData, createWearUniforms } from '../src/render/FloorWear.js';
import { createMaterials, setPanelDetail } from '../src/render/Materials.js';
import { FloorReflector, applyFloorReflection } from '../src/render/FloorReflector.js';
import { TIERS } from '../src/render/Quality.js';

const MAPS = { albedo: null, normal: null, orm: null, emissive: null };

const compile = (mat, maps = false) => {
  if (maps) mat.userData.surfaceMaps = MAPS;
  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
  mat.onBeforeCompile(shader, null);
  return shader;
};

const times = (source, part) => source.split(part).length - 1;

/** One channel of the wear texture, 0..1. */
const channel = (data, c, size = WEAR_SIZE) => Array.from({ length: size * size }, (_, i) => data[i * 2 + c] / 255);
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

describe('the wear texture', () => {
  const data = wearData();
  const polish = channel(data, 0);
  const scuffs = channel(data, 1);

  it('is two bytes a texel, the same every time, and another one for another seed', () => {
    expect(WEAR_SIZE).toBe(256);
    expect(data).toBeInstanceOf(Uint8Array);
    expect(data).toHaveLength(256 * 256 * 2);
    expect(wearData()).toEqual(data);
    expect(wearData(WEAR_SIZE, 8)).not.toEqual(data);
  });

  it('mottles the polish evenly about the average, and keeps the scuffs sparse but there to see', () => {
    const average = mean(polish);
    expect(Math.abs(average - 0.5)).toBeLessThan(0.01);
    const spread = Math.sqrt(mean(polish.map((v) => (v - average) ** 2)));
    expect(spread).toBeGreaterThan(0.12);
    expect(spread).toBeLessThan(0.3);
    expect(mean(scuffs)).toBeLessThan(0.12);
    expect(Math.max(...scuffs)).toBeGreaterThan(0.5);
  });

  it('tiles: no step across a wrapped border that is not there inside', () => {
    const at = (x, y) => polish[y * WEAR_SIZE + x];
    const last = WEAR_SIZE - 1;
    const inside = { x: [], y: [] };
    const border = { x: [], y: [] };
    for (let a = 0; a < WEAR_SIZE; a++) {
      border.x.push(Math.abs(at(0, a) - at(last, a)));
      border.y.push(Math.abs(at(a, 0) - at(a, last)));
      for (let b = 0; b < last; b++) {
        inside.x.push(Math.abs(at(b + 1, a) - at(b, a)));
        inside.y.push(Math.abs(at(a, b + 1) - at(a, b)));
      }
    }
    for (const axis of ['x', 'y']) expect(mean(border[axis]), axis).toBeLessThanOrEqual(1.5 * mean(inside[axis]));
  });

  it('repeats, with mipmaps, so that far floors do not shimmer', () => {
    const { uWearMap, uWearLook } = createWearUniforms();
    const t = uWearMap.value;
    expect(t.format).toBe(THREE.RGFormat);
    expect([t.wrapS, t.wrapT]).toEqual([THREE.RepeatWrapping, THREE.RepeatWrapping]);
    expect(t.generateMipmaps).toBe(true);
    expect(t.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(t.magFilter).toBe(THREE.LinearFilter);
    expect(t.anisotropy).toBe(4);
    expect(t.version).toBeGreaterThan(0);
    expect(t.image.width).toBe(WEAR_SIZE);
    expect(t.image.data).toEqual(data);
    expect(uWearLook.value.toArray()).toEqual([WEAR_LOOK.rough, WEAR_LOOK.lamp, WEAR_LOOK.scuff, WEAR_LOOK.tone]);
  });

  it('takes one sample on Low and two above it', () => {
    const [first, low, rest] = WEAR_PARS.split(/#ifdef LAB_LOW|#else/);
    expect(times(first, 'texture2D(uWearMap')).toBe(1);
    expect(low).not.toContain('texture2D');
    expect(times(rest, 'texture2D(uWearMap')).toBe(1);
  });

  it('leaves the average gloss of the floor as it was', () => {
    // The floor's roughness without maps, over one tile.
    const rough = createMaterials(TIERS.high).floor.roughness;
    const change = polish.map((v, i) => WEAR_LOOK.rough * (2 * v - 1) * rough + SCUFF_ROUGH * scuffs[i]);
    expect(Math.abs(mean(change))).toBeLessThan(0.02);
  });
});

describe('the worn floor shader', () => {
  it('is on the floor alone, with maps and without', () => {
    for (const maps of [false, true]) {
      const mats = createMaterials(TIERS.high);
      const floor = compile(mats.floor, maps);
      expect(floor.fragmentShader).toContain('wearAt(vWPos.xz)');
      expect(times(floor.fragmentShader, 'vec2 wearAt(vec2')).toBe(1);
      expect(times(floor.fragmentShader, 'uniform vec4 uWearLook;')).toBe(1);
      expect(floor.uniforms.uWearMap.value.format).toBe(THREE.RGFormat);
      expect(mats.floor.customProgramCacheKey()).toContain('wear-');
      for (const key of ['wall', 'ceiling', 'block', 'door']) {
        const other = compile(mats[key], maps);
        expect(other.fragmentShader, key).not.toContain('wearAt(');
        expect(other.fragmentShader, key).not.toContain('labWear');
        expect(other.uniforms.uWearMap, key).toBeUndefined();
        expect(mats[key].customProgramCacheKey(), key).not.toContain('wear-');
      }
    }
  });

  it('wears the floor tops before they are lit, and the lamps\' reflection after', () => {
    for (const tier of [TIERS.low, TIERS.ultra]) {
      for (const maps of [false, true]) {
        const mats = createMaterials(tier);
        if (tier.planarFloor) applyFloorReflection(mats.floor, new FloorReflector());
        const source = compile(mats.floor, maps).fragmentShader;
        const at = `${tier.name}${maps ? ', maps' : ''}`;
        // One variable, declared before any chunk that reads it.
        expect(times(source, 'vec2 labWear'), at).toBe(1);
        const order = [
          'vec2 wearAt(vec2',
          'void main',
          'vec2 labWear = wearAt(vWPos.xz);',
          'if (!(vWNorm.y > 0.5 && vWPos.y < 0.05)) labWear = vec2(0.0);',
          `diffuseColor.rgb *= 1.0 - uWearLook.w * labWear.x - ${SCUFF_TONE.toFixed(3)} * labWear.y;`,
          '#include <roughnessmap_fragment>',
          `roughnessFactor = clamp(roughnessFactor + uWearLook.x * labWear.x * roughnessFactor + ${SCUFF_ROUGH.toFixed(3)} * labWear.y, 0.04, 1.0);`,
          '#include <normal_fragment_maps>',
          'labLamp +=',
          'uLampMirror * LAB_WEAR_SHINE;',
          '#include <opaque_fragment>',
        ].map((part) => source.indexOf(part));
        expect(Math.min(...order), at).toBeGreaterThan(0);
        expect(order, at).toEqual([...order].sort((a, b) => a - b));
        // Ultra mirrors the room in the floor instead of drawing the lamps: the wear breaks that up too.
        expect(times(source, 'gloss *= LAB_WEAR_SHINE;'), at).toBe(tier.planarFloor ? 1 : 0);
        // After the surface's own roughness, whether that comes from a map or not.
        const own = source.indexOf(maps ? 'textureGrad(uOrm' : 'seam * 0.3');
        expect(source.indexOf('uWearLook.x * labWear.x'), at).toBeGreaterThan(own);
      }
    }
  });

  it('keeps its texture and look when the tier changes live', () => {
    const mats = createMaterials(TIERS.ultra);
    const before = compile(mats.floor).uniforms;
    setPanelDetail(mats, TIERS.low);
    const after = compile(mats.floor).uniforms;
    for (const name of ['uWearMap', 'uWearLook']) expect(after[name], name).toBe(before[name]);
  });
});
