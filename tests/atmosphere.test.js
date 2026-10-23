import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { HeightFog, heightFogMultiplier, installHeightFog } from '../src/render/HeightFog.js';
import { coneInfluence, coneVolume, createLightCone } from '../src/render/LightCones.js';
import { pickGodRaySource } from '../src/render/GodRaySources.js';
import { TIER_ORDER, TIERS } from '../src/render/Quality.js';

describe('height fog', () => {
  it('strength 0 is the plain exponential fog at any altitude', () => {
    for (const y of [0, 1.7, 4, 12]) expect(heightFogMultiplier(y, 0)).toBe(1);
  });

  it('is densest at the floor and thins toward the ceiling', () => {
    const floor = heightFogMultiplier(0, 1);
    const eye = heightFogMultiplier(1.7, 1);
    const ceiling = heightFogMultiplier(5, 1);
    expect(floor).toBeGreaterThan(eye);
    expect(eye).toBeGreaterThan(ceiling);
    expect(floor).toBeLessThan(2);
    expect(ceiling).toBeGreaterThan(0.6);
    // Below the floor (pits) is clamped to the floor value.
    expect(heightFogMultiplier(-6, 1)).toBe(floor);
  });

  it('carries density in near and strength in far so three uploads them as Fog uniforms', () => {
    const fog = new HeightFog(0x05060d, 0.03, 1);
    expect(fog.isFog).toBe(true);
    expect(fog.isFogExp2).toBeUndefined();
    expect(fog.density).toBe(0.03);
    expect(fog.near).toBe(0.03);
    fog.strength = 0;
    expect(fog.far).toBe(0);
    fog.color.set(0x1c0306);
    expect(fog.color.getHex()).toBe(0x1c0306);
  });

  it('patches the fog shader chunks once, keeping the exp2 branch', () => {
    installHeightFog();
    installHeightFog();
    expect(THREE.ShaderChunk.fog_vertex).toContain('vFogY');
    expect(THREE.ShaderChunk.fog_pars_fragment).toContain('varying float vFogY');
    expect(THREE.ShaderChunk.fog_fragment).toContain('fogDensity * fogDensity');
    expect(THREE.ShaderChunk.fog_fragment).toContain('fogNear');
  });
});

describe('cone volumes', () => {
  const geos = { cone: new THREE.ConeGeometry(0.5, 1, 8, 1, true) };

  it('derives tip, height and base radius from a createLightCone mesh', () => {
    const mesh = createLightCone(geos, new THREE.MeshBasicMaterial(), { x: 3, y: 5.9, z: -2 }, 5.9, 2.4);
    const vol = coneVolume(mesh.position, mesh.scale);
    expect(vol).toEqual({ x: 3, topY: 5.9, z: -2, height: 5.9, radius: 2.4 });
  });

  const vol = { x: 0, topY: 6, z: 0, height: 6, radius: 2 };

  it('lights points inside the cone and not outside it', () => {
    expect(coneInfluence(vol, 0, 3, 0)).toBeCloseTo(1, 5);
    expect(coneInfluence(vol, 0.3, 4, 0.2)).toBeGreaterThan(0.9);
    expect(coneInfluence(vol, 3, 3, 0)).toBe(0);
    expect(coneInfluence(vol, 0, 7, 0)).toBe(0); // above the tip
  });

  it('narrows toward the tip and fades out at the base and floor', () => {
    // Half way down the cone is 1m wide: 0.9m off axis is outside, 0.2m is inside.
    expect(coneInfluence(vol, 0.9, 3, 0)).toBeLessThan(0.2);
    expect(coneInfluence(vol, 0.2, 3, 0)).toBeGreaterThan(0.9);
    expect(coneInfluence(vol, 0, 0.05, 0)).toBeLessThan(0.3);
    expect(coneInfluence(vol, 0, -1, 0)).toBe(0);
  });
});

describe('god ray sources', () => {
  it('shines from the skylight in the escape chamber', () => {
    const room = { kind: 'escape', origin: { x: 5, z: -200 }, h: 6, cfg: {}, objects: [] };
    const src = pickGodRaySource(room);
    expect(src).toMatchObject({ shape: 'disc', x: 5, z: -200 });
    expect(src.y).toBeGreaterThan(5);
    expect(src.y).toBeLessThan(6);
  });

  it('shines from the objective node of a reactor-themed room', () => {
    const room = {
      kind: 'puzzle',
      origin: { x: 0, z: 0 },
      h: 6,
      cfg: { decor: { theme: 'reactor' } },
      objects: [
        { type: 'node', objective: false, pos: { x: 1, y: 0, z: 1 } },
        { type: 'door', pos: { x: 9, y: 0, z: 9 } },
        { type: 'node', objective: true, pos: { x: -8.5, y: 0, z: -10.5 } },
      ],
    };
    expect(pickGodRaySource(room)).toMatchObject({ shape: 'sphere', x: -8.5, y: 1.5, z: -10.5 });
  });

  it('has no source in other rooms', () => {
    const room = { kind: 'puzzle', origin: { x: 0, z: 0 }, h: 6, cfg: { decor: { theme: 'lab' } }, objects: [] };
    expect(pickGodRaySource(room)).toBeNull();
    expect(pickGodRaySource({ ...room, cfg: {} })).toBeNull();
  });
});

describe('atmosphere tiers', () => {
  it('is off on Low and on from Medium up', () => {
    expect(TIERS.low.atmosphere).toBe(false);
    for (const name of TIER_ORDER.slice(1)) expect(TIERS[name].atmosphere).toBe(true);
  });

  it('god rays only on tiers with the atmosphere pass', () => {
    for (const name of TIER_ORDER) {
      if (TIERS[name].godRays) expect(TIERS[name].atmosphere).toBe(true);
    }
  });
});
