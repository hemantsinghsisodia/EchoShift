import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import {
  COOLANT_Y,
  COOLANT_WAVES,
  COOLANT_PARS,
  coolantSlope,
  causticAt,
  createCoolantMaterial,
  setCoolantDetail,
} from '../src/render/Coolant.js';
import { KILL_Y } from '../src/core/config.js';
import { GLOW_PARS, applyGlow } from '../src/render/GlowMap.js';
import { createLabUniforms } from '../src/render/LabMap.js';
import { energyShared } from '../src/render/EnergyMaterials.js';
import { createKitMaterial } from '../src/render/PropKit.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { NO_REFLECTION_LAYER } from '../src/render/FloorReflector.js';
import { Simulation } from '../src/core/Simulation.js';
import { TIERS } from '../src/render/Quality.js';

const fakeCanvasDocument = { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }) }) };

/** The whole lab's static geometry, built without a real canvas. */
const buildStubbedLab = (mats = createMaterials(TIERS.high)) => {
  vi.stubGlobal('document', fakeCanvasDocument);
  try {
    const sim = new Simulation();
    return { sim, mats, lab: buildLabGeometry(sim, mats, createGeometries()) };
  } finally {
    vi.unstubAllGlobals();
  }
};

const compile = (material) => {
  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
  material.onBeforeCompile(shader, null);
  return shader;
};

/** The height of the surface: the sum the slope and the caustic are taken from. */
const height = (x, z, t) => COOLANT_WAVES.reduce((h, w) => h + w.amp * Math.sin(w.k * (w.x * x + w.z * z) - w.speed * t + w.phase), 0);

/** The caustic over a 200 x 200 grid of 12 m x 12 m. */
const causticGrid = (t) => {
  const values = new Float64Array(200 * 200);
  for (let j = 0; j < 200; j++) for (let i = 0; i < 200; i++) values[j * 200 + i] = causticAt(-6 + (i * 12) / 199, -6 + (j * 12) / 199, t);
  return values;
};

describe('coolant waves', () => {
  it('lies at the height where a fall kills', () => {
    expect(COOLANT_Y).toBe(KILL_Y);
  });

  it('is six gentle waves spread round the circle, none against another', () => {
    expect(COOLANT_WAVES).toHaveLength(6);
    expect(Object.isFrozen(COOLANT_WAVES)).toBe(true);
    for (const w of COOLANT_WAVES) {
      expect(Object.isFrozen(w)).toBe(true);
      expect(Math.abs(Math.hypot(w.x, w.z) - 1)).toBeLessThan(1e-6);
      expect(w.k).toBeGreaterThanOrEqual(1.6);
      expect(w.k).toBeLessThanOrEqual(7);
    }
    expect(COOLANT_WAVES.reduce((sum, w) => sum + w.amp * w.k, 0)).toBeLessThanOrEqual(0.35);
    const angles = COOLANT_WAVES.map((w) => Math.atan2(w.z, w.x)).sort((a, b) => a - b);
    angles.forEach((a, i) => expect((angles[(i + 1) % 6] - a + 2 * Math.PI) % (2 * Math.PI)).toBeLessThan((2 * Math.PI) / 3));
    // Two waves running head on would stand still.
    COOLANT_WAVES.forEach((a, i) => {
      for (const b of COOLANT_WAVES.slice(i + 1)) expect(a.x * b.x + a.z * b.z).toBeGreaterThan(-0.99);
    });
  });

  it('has the slope of its height', () => {
    const e = 1e-4;
    for (const [x, z, t] of [
      [0, 0, 0],
      [1.3, -2.7, 0.4],
      [-5.1, 4.4, 3],
      [8.8, 0.2, 7.5],
      [-0.6, -9.3, 61],
    ]) {
      const slope = coolantSlope(x, z, t);
      expect(Math.abs(slope.x - (height(x + e, z, t) - height(x - e, z, t)) / (2 * e))).toBeLessThan(1e-3);
      expect(Math.abs(slope.z - (height(x, z + e, t) - height(x, z - e, t)) / (2 * e))).toBeLessThan(1e-3);
    }
  });
});

describe('caustic', () => {
  it('is bright threads on a dim ground, and always a number from 0 to 2', () => {
    for (const t of [0, 7]) {
      const values = causticGrid(t);
      expect(values.every((v) => Number.isFinite(v) && v >= 0 && v <= 2)).toBe(true);
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      expect(mean).toBeGreaterThan(0.1);
      expect(mean).toBeLessThan(0.6);
      const sorted = [...values].sort((a, b) => a - b);
      const at = (q) => sorted[Math.floor(q * (sorted.length - 1))];
      expect(at(0.98)).toBeGreaterThan(2.5 * at(0.5));
    }
  });

  it('moves', () => {
    const before = causticGrid(0);
    const after = causticGrid(0.5);
    const change = before.reduce((sum, v, i) => sum + Math.abs(after[i] - v), 0) / before.length;
    expect(change).toBeGreaterThan(0.01);
  });

  it('is written out for the shaders, with fewer waves on Low', () => {
    for (const name of ['vec2 coolSlope(vec2 p, float t)', 'float coolCaustic(vec2 p, float t)', 'vec3 coolLight(vec3 p, vec3 n, float t)']) {
      expect(COOLANT_PARS).toContain(name);
    }
    expect(COOLANT_PARS).toContain('COOL_LOW');
    // Every wave is in the slope and in the focus, with its own numbers.
    for (const w of COOLANT_WAVES) expect(COOLANT_PARS.split(w.phase.toFixed(6)).length - 1).toBeGreaterThanOrEqual(2);
  });
});

describe('coolant light on the surfaces', () => {
  it('runs on the clock of the energy materials', () => {
    expect(createLabUniforms().uGlowTime).toBe(energyShared.uTime);
  });

  it('comes through the glow below the floor, on panels and other lit materials alike', () => {
    // In place of the map's light below the floor, and still under the lab's power.
    expect(GLOW_PARS).toContain('if (p.y < -0.05) light = coolLight(p, n, uGlowTime);');
    expect(GLOW_PARS).toContain('return light * uGlowLook.z;');
    expect(GLOW_PARS.indexOf('vec3 coolLight(')).toBeLessThan(GLOW_PARS.indexOf('vec3 labGlow('));
    expect(GLOW_PARS).toContain('uniform float uGlowTime;');
    const mats = createMaterials(TIERS.high);
    const kit = compile(applyGlow(createKitMaterial(), mats.lab));
    expect(kit.uniforms.uGlowTime).toBe(mats.lab.uGlowTime);
    expect(kit.fragmentShader).toContain('coolLight(');
    // A platform without the model kit is drawn with the benches' panel material.
    for (const key of ['block', 'wall', 'floor']) {
      const shader = compile(mats[key]);
      expect(shader.uniforms.uGlowTime, key).toBe(mats.lab.uGlowTime);
      expect(shader.fragmentShader, key).toContain('coolLight(');
    }
  });
});

describe('coolant surface', () => {
  it('fills each pit at the kill height, and takes the place of the floor far below', () => {
    const { sim, lab } = buildStubbedLab();
    lab.group.updateMatrixWorld(true);
    const surfaces = lab.group.children.filter((o) => o.material === lab.pitMat);
    const pits = sim.rooms.flatMap((r) => r.geometry.pits);
    expect(surfaces).toHaveLength(2);
    expect(pits).toHaveLength(2);
    surfaces.forEach((surface, i) => {
      const box = new THREE.Box3().setFromObject(surface);
      expect(box.min.y).toBeCloseTo(COOLANT_Y, 5);
      expect(box.max.y).toBeCloseTo(COOLANT_Y, 5);
      expect([box.min.x, box.min.z, box.max.x, box.max.z].map((v) => v.toFixed(5))).toEqual(
        [pits[i].min[0], pits[i].min[2], pits[i].max[0], pits[i].max[2]].map((v) => v.toFixed(5)),
      );
      expect(surface.layers.mask).toBe(1 << NO_REFLECTION_LAYER);
    });
    expect(lab.group.children.filter((o) => Math.abs(o.position.y + 5.8) < 0.1)).toHaveLength(0);
  });

  it('is opaque, fogged, and shares the lab uniforms', () => {
    const lab = createLabUniforms();
    const material = createCoolantMaterial(lab);
    for (const name of ['uLabMap', 'uLabXform', 'uLabRoom', 'uLabRoomH', 'uGlowTime', 'uGlowLook']) expect(material.uniforms[name], name).toBe(lab[name]);
    for (const name of ['fogColor', 'fogNear', 'fogFar', 'fogDensity']) expect(material.uniforms[name], name).toBeDefined();
    expect(material.fog).toBe(true);
    expect(material.transparent).toBe(false);
    for (const chunk of ['#include <fog_pars_vertex>', '#include <fog_vertex>']) expect(material.vertexShader).toContain(chunk);
    for (const chunk of ['#include <fog_pars_fragment>', '#include <fog_fragment>']) expect(material.fragmentShader).toContain(chunk);
  });

  it('fades with the power of the lab, its lamps fastest, and never passes 4', () => {
    const { fragmentShader } = createCoolantMaterial(createLabUniforms());
    expect(fragmentShader).toContain('clamp(mix(body, seen, sheen) * uGlowLook.z, 0.0, 4.0)');
    expect(fragmentShader).toContain('.b * 5.000000 * uGlowLook.z)');
  });

  it('takes fewer waves on Low, recompiling only on a change', () => {
    const material = createCoolantMaterial(createLabUniforms());
    const version = () => material.version;
    const first = version();
    setCoolantDetail(material, TIERS.high);
    expect(version()).toBe(first);
    expect('COOL_LOW' in material.defines).toBe(false);
    setCoolantDetail(material, TIERS.low);
    expect('COOL_LOW' in material.defines).toBe(true);
    expect(version()).toBe(first + 1);
    setCoolantDetail(material, TIERS.low);
    expect(version()).toBe(first + 1);
    setCoolantDetail(material, TIERS.medium);
    expect('COOL_LOW' in material.defines).toBe(false);
    expect(version()).toBe(first + 2);
  });
});
