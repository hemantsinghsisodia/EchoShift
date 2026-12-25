// The game's side of the baked light: loading it, and what the shaders do with it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { Simulation } from '../src/core/Simulation.js';
import { createKitMaterial } from '../src/render/PropKit.js';
import { createHunterMaterial } from '../src/render/HunterMaterial.js';
import { applyGlow } from '../src/render/GlowMap.js';
import { createLabUniforms } from '../src/render/LabMap.js';
import { createMaterials } from '../src/render/Materials.js';
import { TIERS } from '../src/render/Quality.js';
import { decodeLight } from '../src/render/LightFile.js';
import {
  LIGHT_LOOK,
  PAINT_LOSS,
  PAINT_SHARE,
  basePaint,
  litLevel,
  loadLabLight,
  paintGain,
  useLabLight,
  wallPaint,
} from '../src/render/LabLight.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const file = readFileSync(resolve(root, 'public/light/lab_light.bin'));
const sim = new Simulation();
const MAPS = { albedo: null, normal: null, orm: null, emissive: null };

const compile = (material, lib = THREE.ShaderLib.physical) => {
  const shader = { uniforms: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
  material.onBeforeCompile(shader, null);
  return shader;
};
/** How often the light map is looked up: calls of labLight, not its definition. */
const reads = (source) => source.split('labLight(').length - 1 - source.split('float labLight(').length + 1;
const ok = (bytes) => async () => ({ ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('loading the baked light', () => {
  it('starts neutral: one texel of 1 everywhere, and nothing switched on', () => {
    const lab = createLabUniforms();
    const { image, type } = lab.uLightMap.value;
    expect(type).toBe(THREE.HalfFloatType);
    expect([image.width, image.height]).toEqual([1, 1]);
    expect([...image.data].map((v) => THREE.DataUtils.fromHalfFloat(v))).toEqual([1, 1, 1, 1]);
    expect(lab.uLightOn.value).toBe(0);
    expect(lab.uLightLook.value.toArray()).toEqual([LIGHT_LOOK.strength, LIGHT_LOOK.direct, LIGHT_LOOK.warmth, LIGHT_LOOK.floor]);
  });

  it('puts the map into a filtered, clamped half-float texture and switches it on', async () => {
    const lab = createLabUniforms();
    const map = await loadLabLight(sim.rooms, sim.corridors, { fetcher: ok(file) });
    expect(map).not.toBeNull();
    useLabLight(lab, map);
    const tex = lab.uLightMap.value;
    expect([tex.image.width, tex.image.height, tex.type, tex.format]).toEqual([map.width, map.height, THREE.HalfFloatType, THREE.RGBAFormat]);
    expect([tex.magFilter, tex.minFilter, tex.generateMipmaps]).toEqual([THREE.LinearFilter, THREE.LinearFilter, false]);
    expect([tex.wrapS, tex.wrapT]).toEqual([THREE.ClampToEdgeWrapping, THREE.ClampToEdgeWrapping]);
    for (const k of [0, 4 * (map.width * 500 + 70), map.data.length - 1]) expect(THREE.DataUtils.fromHalfFloat(tex.image.data[k])).toBeCloseTo(map.data[k], 2);
    expect(lab.uLightXform.value.toArray()).toEqual([map.originX, map.originZ, 1 / (map.width * map.texel), 1 / (map.height * map.texel)]);
    expect(lab.uLightOn.value).toBe(1);
  });

  it('gives up quietly, leaving the light neutral, when it cannot have the right file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = (fetcher, rooms = sim.rooms) => loadLabLight(rooms, sim.corridors, { fetcher });
    expect(await load(async () => ({ ok: false, status: 404 }))).toBeNull();
    expect(await load(async () => Promise.reject(new TypeError('offline')))).toBeNull();
    expect(await load(ok(new TextEncoder().encode('<!doctype html><title>not found</title> and then some more')))).toBeNull();
    expect(await load(ok(file.subarray(0, file.length - 9)))).toBeNull();
    // Baked from rooms that have since changed.
    expect(await load(ok(file), sim.rooms.slice(0, -1))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(5);
    vi.stubGlobal('DecompressionStream', undefined);
    const fetcher = vi.fn(ok(file));
    expect(await load(fetcher)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('asks for the file beside the page', async () => {
    const fetcher = vi.fn(ok(file));
    await loadLabLight(sim.rooms, sim.corridors, { fetcher });
    expect(fetcher).toHaveBeenCalledWith(`${import.meta.env.BASE_URL}light/lab_light.bin`);
  });
});

describe('the light in the shaders', () => {
  const surfaces = (mats) => [
    ...['floor', 'wall', 'ceiling', 'block', 'metal', 'metalDark', 'door', 'steel'].map((key) => [key, mats[key]]),
    ['kit', applyGlow(createKitMaterial(), mats.lab)],
    ['instanced kit', applyGlow(createKitMaterial({ instancedAccent: true }), mats.lab)],
    ['Hunter', applyGlow(createHunterMaterial().material, mats.lab)],
  ];

  it('is read once by every lit surface of the lab, with the lab uniforms, on every tier, with or without maps', () => {
    for (const tier of Object.values(TIERS)) {
      for (const maps of [false, true]) {
        const mats = createMaterials(tier);
        if (maps) for (const key of ['floor', 'wall', 'ceiling', 'block']) mats[key].userData.surfaceMaps = MAPS;
        for (const [name, material] of surfaces(mats)) {
          const { fragmentShader, uniforms } = compile(material);
          const at = `${name}, ${tier.name}${maps ? ', maps' : ''}`;
          expect(reads(fragmentShader), at).toBe(1);
          expect(fragmentShader.split('texture2D(uLightMap').length - 1, at).toBe(1);
          expect(fragmentShader.split('uniform sampler2D uLightMap;').length - 1, at).toBe(1);
          expect(fragmentShader.split('uniform vec4 uLabRoom[3];').length - 1, at).toBeLessThanOrEqual(2);
          for (const name of ['uLightMap', 'uLightXform', 'uLightLook', 'uLightOn', 'uLabRoom', 'uLabRoomH']) expect(uniforms[name], `${at}: ${name}`).toBe(mats.lab[name]);
        }
      }
    }
  });

  it('is not read by the lamps, neon, lasers, glass or other unlit things', () => {
    for (const tier of [TIERS.low, TIERS.ultra]) {
      const mats = createMaterials(tier);
      for (const key of ['glass', 'lamp', 'neon', 'red', 'redDim', 'blue', 'green', 'pitFloor']) {
        const lib = mats[key].isMeshBasicMaterial ? THREE.ShaderLib.basic : THREE.ShaderLib.physical;
        const { fragmentShader } = compile(mats[key], lib);
        expect(fragmentShader, key).not.toContain('labLight');
        expect(fragmentShader, key).not.toContain('uLightMap');
      }
    }
  });

  it('dims only the light that falls on a surface, never what the surface gives off', () => {
    for (const [name, material] of surfaces(createMaterials(TIERS.ultra))) {
      const { fragmentShader } = compile(material);
      const block = /\{\s*float labLit = labLight\([\s\S]*?#endif\s*\}/.exec(fragmentShader)?.[0];
      expect(block, name).toBeTruthy();
      expect(block, name).not.toMatch(/Emissive|outgoingLight|diffuseColor/);
      for (const part of ['indirectDiffuse', 'indirectSpecular', 'directDiffuse', 'directSpecular']) expect(block, name).toContain(`reflectedLight.${part} *=`);
      for (const part of ['clearcoatSpecularDirect', 'clearcoatSpecularIndirect']) expect(block, name).toContain(`${part} *=`);
      // Before the light is added up.
      expect(fragmentShader.indexOf(block), name).toBeGreaterThan(fragmentShader.indexOf('#include <lights_fragment_end>'));
      expect(fragmentShader.indexOf(block), name).toBeLessThan(fragmentShader.indexOf('vec3 totalDiffuse'));
    }
  });

  it('changes no shader when the light arrives: only the uniforms and the texture', async () => {
    const mats = createMaterials(TIERS.high);
    const sources = () => surfaces(mats).map(([name, m]) => [name, m.customProgramCacheKey(), compile(m).fragmentShader, compile(m).vertexShader, m.version]);
    const before = sources();
    useLabLight(mats.lab, await decodeLight(file));
    expect(sources()).toEqual(before);
  });

  it('keeps the light of a bench top from being read off the edge, into the shade beside it', () => {
    const mats = createMaterials(TIERS.high);
    const { vertexShader, fragmentShader } = compile(mats.block);
    expect(vertexShader).toContain('varying vec4 vLabBox;');
    expect(fragmentShader).toContain('clamp(vWPos.xz, vLabBox.xy, vLabBox.zw)');
    expect(compile(mats.floor).vertexShader).not.toContain('vLabBox');
  });
});

describe('the look of the baked light', () => {
  const look = { strength: 1, floor: 0.62 };

  it('is as baked in the middle, never murky below, and off at strength 0', () => {
    expect(litLevel(1, look)).toBe(1);
    expect(litLevel(1.4, look)).toBeCloseTo(1.4, 9);
    expect(litLevel(0.8, look)).toBeCloseTo(0.8, 9);
    let before = 0;
    for (let v = 0; v <= 1.7; v += 0.01) {
      const now = litLevel(v, look);
      expect(now).toBeGreaterThanOrEqual(look.floor);
      expect(now).toBeGreaterThanOrEqual(before);
      // No kink where the floor takes over.
      if (v > 0.015) expect(now - before).toBeLessThan(0.0101);
      before = now;
    }
    for (const v of [0, 0.5, 1.6]) expect(litLevel(v, { strength: 0, floor: look.floor })).toBe(1);
    expect(litLevel(1.4, { strength: 1.5, floor: look.floor })).toBeCloseTo(1.6, 9);
  });

  const mean = (from, to, at) => {
    let sum = 0;
    const n = 2000;
    for (let i = 0; i < n; i++) sum += at(from + ((i + 0.5) / n) * (to - from));
    return sum / n;
  };
  const whole = { lower: 1, toFloor: 1, cornice: 1, bench: 1 };

  it('knows what the painted shade takes off a wall and a bench on average', () => {
    const loss = (paint, from, to) => 1 - mean(from, to, paint);
    expect(loss((y) => wallPaint(y, 5, { ...whole, toFloor: 0, cornice: 0 }), 0, 5)).toBeCloseTo(PAINT_LOSS.lower, 3);
    expect(loss((y) => wallPaint(y, 5, { ...whole, lower: 0, cornice: 0 }), 0, 5)).toBeCloseTo(PAINT_LOSS.toFloor, 3);
    expect(loss((y) => wallPaint(y, 5, { ...whole, lower: 0, toFloor: 0 }), 0, 5)).toBeCloseTo(PAINT_LOSS.cornice, 3);
    expect(loss((y) => basePaint(y, 1), 0, 1.1)).toBeCloseTo(PAINT_LOSS.bench, 3);
  });

  it('keeps walls and benches as bright on average when the painted shade is turned down', () => {
    const kept = PAINT_SHARE;
    const wall = mean(0, 5, (y) => wallPaint(y, 5, kept)) * paintGain(kept).wall;
    expect(wall / mean(0, 5, (y) => wallPaint(y, 5, whole))).toBeCloseTo(1, 2);
    const bench = mean(0, 1.1, (y) => basePaint(y, kept.bench)) * paintGain(kept).bench;
    expect(bench / mean(0, 1.1, (y) => basePaint(y, 1))).toBeCloseTo(1, 2);
    // All of the paint, as it is before the light arrives: nothing to make up for.
    expect(paintGain(whole).wall).toBeCloseTo(1, 9);
    expect(paintGain(whole).bench).toBeCloseTo(1, 9);
  });

  it('fades the painted shade by uniforms that leave it whole until the light is there', () => {
    const mats = createMaterials(TIERS.high);
    expect(mats.lab.uLightPaint.value.toArray()).toEqual([PAINT_SHARE.lower, PAINT_SHARE.toFloor, PAINT_SHARE.cornice, PAINT_SHARE.corners]);
    expect(mats.lab.uLightPaint2.value.toArray().slice(0, 2)).toEqual([PAINT_SHARE.contact, PAINT_SHARE.bench]);
    const wall = compile(mats.wall).fragmentShader;
    const floor = compile(mats.floor).fragmentShader;
    const block = compile(mats.block).fragmentShader;
    expect(wall).toContain('#define labPaintK (uLightOn * clamp(uLightLook.x, 0.0, 1.0))');
    for (const part of ['labKeep.x', 'labKeep.y', 'labKeep.z']) expect(wall).toContain(part);
    for (const source of [wall, block]) expect(source).toContain('mix(1.0, uLightPaint.w, labPaintK)');
    expect(floor).toContain('mix(1.0, uLightPaint2.x, labPaintK)');
    expect(block).toContain('mix(1.0, uLightPaint2.y, labPaintK)');
  });
});

describe('what ships', () => {
  /** Every module reached from `entry` by import, static or not. */
  function reached(entry) {
    const seen = new Set();
    const visit = (path) => {
      if (seen.has(path)) return;
      seen.add(path);
      const source = readFileSync(path, 'utf8');
      for (const [, spec] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
        const next = resolve(dirname(path), spec.split('?')[0]);
        if (/\.js$/.test(next) && existsSync(next)) visit(next);
      }
    };
    visit(entry);
    return [...seen].map((p) => p.replaceAll('\\', '/'));
  }

  it('leaves the baker out of the game', () => {
    const modules = reached(resolve(root, 'src/main.js'));
    expect(modules.some((m) => m.endsWith('src/render/LabLight.js'))).toBe(true);
    expect(modules.some((m) => m.endsWith('src/render/LightFile.js'))).toBe(true);
    expect(modules.filter((m) => m.includes('LightBake'))).toEqual([]);
  });
});
