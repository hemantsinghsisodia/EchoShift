import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { LightRig } from '../src/render/LightRig.js';
import { TIERS } from '../src/render/Quality.js';

const anchor = (x, z) => ({ pos: new THREE.Vector3(x, 4.3, z), color: new THREE.Color(0x2a6cff) });
/** Depth of `point` in front of the light's shadow camera, along its axis. */
const shadowDepth = (light, point) => -point.clone().applyMatrix4(light.shadow.camera.matrixWorldInverse).z;
const roomInfo = () => ({
  room: { bounds: { minX: -10, maxX: 10, minZ: -8, maxZ: 8 } },
  lights: [anchor(-5, 3), anchor(5, -3), anchor(0.5, -2)],
});

describe('LightRig shadow pool', () => {
  it('sizes the spot pool from the boot tier and never from the room', () => {
    const counts = Object.fromEntries(
      Object.entries(TIERS).map(([name, tier]) => [name, new LightRig(new THREE.Scene(), tier).spots.length]),
    );
    expect(counts).toEqual({ low: 0, medium: 0, high: 1, ultra: 2 });
  });

  it('puts the key spot on the anchor nearest the room centre and dims that point light', () => {
    const rig = new LightRig(new THREE.Scene(), TIERS.high);
    rig.assign(roomInfo(), null);
    const [spot] = rig.spots;
    expect(spot.point).toBe(2);
    expect(spot.light.position.x).toBeCloseTo(0.5);
    expect(spot.base).toBeGreaterThan(0);
    expect(rig.lights[2].base).toBeLessThan(rig.lights[0].base);
    // Deepest room corner along the tilted axis (-10, floor, 8) is 7.28 m away, plus 3 m of slack.
    expect(spot.light.shadow.camera.far).toBeCloseTo(10.28, 2);
  });

  it('keeps the whole floor inside the shadow far plane of an off-centre, tilted lamp', () => {
    const rig = new LightRig(new THREE.Scene(), TIERS.high);
    const bounds = { minX: -9, maxX: 9, minZ: -11, maxZ: 11 };
    rig.assign({ room: { bounds, h: 5 }, lights: [anchor(-6, 7)] }, null);
    const { light } = rig.spots[0];
    light.updateMatrixWorld();
    light.shadow.updateMatrices(light);
    const { far } = light.shadow.camera;
    let deepest = 0;
    for (const x of [bounds.minX, bounds.maxX]) {
      for (const z of [bounds.minZ, bounds.maxZ]) {
        const depth = shadowDepth(light, new THREE.Vector3(x, 0, z));
        expect(depth).toBeLessThan(far);
        deepest = Math.max(deepest, depth);
      }
    }
    // The far floor really is beyond the old lamp-height-plus-slack plane, and the new one is not wildly loose.
    expect(deepest).toBeGreaterThan(4.3 + 3);
    expect(far).toBeLessThan(deepest + 3 + 5);
  });

  it('spreads a second spot to the farthest remaining anchor', () => {
    const rig = new LightRig(new THREE.Scene(), TIERS.ultra);
    rig.assign(roomInfo(), null);
    expect(rig.spots.map((s) => s.point)).toEqual([2, 0]);
  });

  it('toggles shadows live without changing the light count', () => {
    const scene = new THREE.Scene();
    const rig = new LightRig(scene, TIERS.ultra);
    const lights = () => scene.children.filter((o) => o.isLight).length;
    const before = lights();
    expect(rig.applyTier(TIERS.high)).toBe(1);
    expect(rig.spots.map((s) => s.light.castShadow)).toEqual([true, false]);
    expect(rig.applyTier(TIERS.low)).toBe(0);
    expect(rig.spots.some((s) => s.light.castShadow)).toBe(false);
    expect(rig.applyTier(TIERS.ultra)).toBe(2);
    expect(rig.spots[0].light.shadow.mapSize.x).toBe(TIERS.ultra.shadows.mapSize);
    expect(lights()).toBe(before);
  });

  it('clamps a richer tier to the boot pool', () => {
    const rig = new LightRig(new THREE.Scene(), TIERS.high);
    expect(rig.applyTier(TIERS.ultra)).toBe(1);
  });

  it('keeps all lights lit by update() and dims them with power', () => {
    const rig = new LightRig(new THREE.Scene(), TIERS.high);
    rig.assign(roomInfo(), null);
    rig.update(1);
    const lit = rig.spots[0].light.intensity;
    expect(lit).toBeGreaterThan(0);
    rig.power = 0.02;
    rig.update(1.1);
    expect(rig.spots[0].light.intensity).toBeLessThan(lit * 0.1);
  });
});
