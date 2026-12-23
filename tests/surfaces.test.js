import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { BloomEffect, SMAAEffect, SMAAPreset } from 'postprocessing';
import { createMaterials, glassMaterial, litMaterial } from '../src/render/Materials.js';
import { TIERS } from '../src/render/Quality.js';
import { BLOOM_THRESHOLD, useValueThreshold, useHalfResLuminance, useSrgbEdgeDetection } from '../src/render/PostFX.js';
import { NeonToneMapEffect } from '../src/render/PostEffects.js';
import { createLightCone } from '../src/render/LightCones.js';
import { NO_REFLECTION_LAYER } from '../src/render/FloorReflector.js';
import { LightRig } from '../src/render/LightRig.js';

/** A fake shader with the real three physical/standard source so the chunk patches can be checked. */
const physicalShader = () => ({
  uniforms: {},
  vertexShader: THREE.ShaderLib.physical.vertexShader,
  fragmentShader: THREE.ShaderLib.physical.fragmentShader,
});

const CHUNKS = {
  vertex: ['common', 'worldpos_vertex'],
  fragment: ['common', 'color_fragment', 'roughnessmap_fragment', 'metalnessmap_fragment', 'emissivemap_fragment', 'normal_fragment_maps', 'opaque_fragment'],
};

describe('physical materials by tier', () => {
  it('builds standard materials below High and physical clearcoat ones from High', () => {
    for (const tier of [null, TIERS.low, TIERS.medium]) {
      const mats = createMaterials(tier);
      for (const key of ['floor', 'wall', 'block', 'door', 'metal', 'metalDark']) {
        expect(mats[key].isMeshPhysicalMaterial, `${tier?.name} ${key}`).toBeUndefined();
        expect(mats[key].isMeshStandardMaterial).toBe(true);
      }
    }
    for (const tier of [TIERS.high, TIERS.ultra]) {
      const mats = createMaterials(tier);
      // High's walls drop the (barely visible) coat: plain standard material is a good chunk cheaper per pixel.
      const coated = tier.wallClearcoat > 0 ? ['floor', 'wall', 'block', 'door', 'metal', 'metalDark'] : ['floor', 'block', 'door', 'metal', 'metalDark'];
      for (const key of coated) {
        expect(mats[key].isMeshPhysicalMaterial, `${tier.name} ${key}`).toBe(true);
        expect(mats[key].clearcoat).toBeGreaterThan(0);
      }
      if (!tier.wallClearcoat) expect(mats.wall.isMeshPhysicalMaterial).toBeUndefined();
    }
  });

  it('keeps the ceiling a plain standard material (never visible up close, never worth a coat)', () => {
    expect(createMaterials(TIERS.ultra).ceiling.isMeshPhysicalMaterial).toBeUndefined();
  });

  it('only asks for a clearcoat when coat > 0', () => {
    expect(litMaterial({}, { physical: true, clearcoat: 0 }).isMeshPhysicalMaterial).toBeUndefined();
    expect(litMaterial({}, { physical: false, clearcoat: 1 }).isMeshPhysicalMaterial).toBeUndefined();
    expect(litMaterial({}, { physical: true, clearcoat: 0.5 }).clearcoat).toBe(0.5);
  });

  it('uses refractive glass only on Ultra and keeps both variants out of the SSAO pre-pass', () => {
    const cheap = glassMaterial(false);
    const fancy = glassMaterial(true);
    expect(cheap.isMeshPhysicalMaterial).toBeUndefined();
    expect(fancy.isMeshPhysicalMaterial).toBe(true);
    expect(fancy.transmission).toBeGreaterThan(0.5);
    expect(createMaterials(TIERS.high).glass.transmission).toBeUndefined();
    expect(createMaterials(TIERS.ultra).glass.transmission).toBeGreaterThan(0);
    // SceneNormalPass skips transparent materials; transmissive glass must stay flagged transparent.
    expect(cheap.transparent).toBe(true);
    expect(fancy.transparent).toBe(true);
  });

  it('the panel shader patches chunks that exist in the physical shader, with and without surface maps', () => {
    const base = physicalShader();
    for (const name of CHUNKS.vertex) expect(base.vertexShader, `vertex ${name}`).toContain(`#include <${name}>`);
    for (const name of CHUNKS.fragment) expect(base.fragmentShader, `fragment ${name}`).toContain(`#include <${name}>`);

    for (const withMaps of [false, true]) {
      const mats = createMaterials(TIERS.high);
      if (withMaps) mats.floor.userData.surfaceMaps = { albedo: null, normal: null, orm: null, emissive: null };
      const shader = physicalShader();
      mats.floor.onBeforeCompile(shader, null);
      expect(shader.vertexShader).toContain('vWPos');
      expect(shader.fragmentShader).toContain('vWPos');
      expect(shader.fragmentShader).toContain(withMaps ? 'uSurfNormal' : 'seam');
      expect(shader.uniforms.uPanel.value).toBeInstanceOf(THREE.Vector2);
    }
  });
});

describe('bloom threshold', () => {
  it('picks bright pixels by the strongest channel so saturated neon blooms', () => {
    const bloom = new BloomEffect({ luminanceThreshold: BLOOM_THRESHOLD });
    expect(bloom.luminanceMaterial.fragmentShader).toContain('luminance(texel.rgb)');
    useValueThreshold(bloom);
    const src = bloom.luminanceMaterial.fragmentShader;
    expect(src).not.toContain('luminance(texel.rgb)');
    expect(src).toContain('max(texel.r,max(texel.g,texel.b))');
  });
});

describe('half-resolution bloom luminance', () => {
  it('thresholds each full-resolution texel before averaging, at half the pixels', () => {
    const bloom = new BloomEffect({ luminanceThreshold: BLOOM_THRESHOLD, luminanceSmoothing: 0.35 });
    useValueThreshold(bloom);
    expect(useHalfResLuminance(bloom)).toBe(true);
    const mat = bloom.luminanceMaterial;
    // Four taps, each thresholded by the strongest channel, then averaged (a thin bright line keeps its energy).
    expect(mat.fragmentShader.match(/lumaTap\(vUv/g)).toHaveLength(4);
    expect(mat.fragmentShader).toContain('smoothstep(threshold,threshold+smoothing,l)');
    expect(mat.uniforms.uTexel.value).toBeInstanceOf(THREE.Vector2);
    expect(bloom.luminancePass.resolution.scale).toBe(0.5);
    expect(bloom.luminancePass.halfRes).toBe(true);
  });
});

describe('SMAA edge detection', () => {
  it('compares display (sRGB) values, so dark edges in the linear buffer are not missed', () => {
    const smaa = new SMAAEffect({ preset: SMAAPreset.ULTRA });
    const material = smaa.edgeDetectionMaterial;
    const reads = (src) => src.match(/texture2D\(inputBuffer,vUv\d?\)/g) ?? [];
    const before = reads(material.fragmentShader).length;
    expect(before).toBeGreaterThanOrEqual(7);
    const blend = smaa.getFragmentShader();
    expect(useSrgbEdgeDetection(smaa)).toBe(true);
    const src = material.fragmentShader;
    // No raw sample is left: the only read of the input is the one inside the encoding helper.
    expect(reads(src)).toHaveLength(0);
    expect(src.match(/texture2D\(inputBuffer/g)).toHaveLength(1);
    expect(src.match(/edgeSample\(vUv\d?\)/g)).toHaveLength(before);
    expect(src.indexOf('vec3 edgeSample(vec2 uv)')).toBeGreaterThan(src.indexOf('uniform sampler2D inputBuffer;'));
    expect(src.indexOf('vec3 edgeSample(vec2 uv)')).toBeLessThan(src.indexOf('void main()'));
    // Blending is untouched.
    expect(smaa.getFragmentShader()).toBe(blend);
  });

  it('reports false and leaves the shader alone when the library shader no longer matches', () => {
    const smaa = new SMAAEffect();
    smaa.edgeDetectionMaterial.fragmentShader = 'void main(){}';
    expect(useSrgbEdgeDetection(smaa)).toBe(false);
    expect(smaa.edgeDetectionMaterial.fragmentShader).toBe('void main(){}');
  });
});

describe('neon tone mapping', () => {
  it('exposes exposure and keep uniforms', () => {
    const fx = new NeonToneMapEffect({ exposure: 1.2, keep: 0.8 });
    expect(fx.uniforms.get('uExposure').value).toBe(1.2);
    expect(fx.uniforms.get('uKeep').value).toBe(0.8);
  });
});

describe('floor reflection layer', () => {
  it('keeps cones off the mirror camera but on the main camera', () => {
    const cone = createLightCone({ cone: new THREE.ConeGeometry() }, new THREE.MeshBasicMaterial(), { x: 0, y: 4, z: 0 }, 4, 1);
    const main = new THREE.PerspectiveCamera();
    main.layers.enable(NO_REFLECTION_LAYER);
    const mirror = new THREE.PerspectiveCamera();
    mirror.layers.set(0);
    expect(cone.layers.test(main.layers)).toBe(true);
    expect(cone.layers.test(mirror.layers)).toBe(false);
    expect(new THREE.Mesh().layers.test(mirror.layers)).toBe(true);
  });
});

describe('escape chamber lamps', () => {
  it('scales a point light slot by the anchor gain and defaults to 1', () => {
    const rig = new LightRig(new THREE.Scene(), TIERS.high);
    const anchor = (gain) => ({ pos: new THREE.Vector3(0, 5, 0), color: new THREE.Color(0xffffff), gain });
    const info = (gain) => ({ room: { bounds: { minX: -4, maxX: 4, minZ: -4, maxZ: 4 } }, lights: [anchor(gain)] });
    rig.assign(info(1), null);
    const normal = rig.baseIntensity;
    rig.assign(info(1.8), null);
    expect(rig.lights[0].gain).toBe(1.8);
    // The anchor also hosts the key spot, which keeps a quarter of the point light.
    expect(rig.spots[0].base).toBeCloseTo(normal * 1.15 * 1.8);
    rig.assign({ ...info(1), lights: [{ pos: new THREE.Vector3(), color: new THREE.Color() }] }, null);
    expect(rig.lights[0].gain).toBe(1);
  });
});
