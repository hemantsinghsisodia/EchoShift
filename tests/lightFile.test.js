import { describe, it, expect } from 'vitest';
import { deflateSync } from 'node:zlib';
import {
  LIGHT_SCALE, LIGHT_STEP, CEILING_SHARE, frameAt, ROOF_INSET, decodeLight, encodeLight, lightAt, lightFingerprint, lightKnots,
  lightScene, sampleLight, uprightCurve,
} from '../src/render/LightFile.js';
import { Simulation } from '../src/core/Simulation.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';

const deflate = (bytes) => deflateSync(bytes, { level: 9 });

/** A small map with smooth, different values in each channel. */
function sampleMap(width = 40, height = 30) {
  const data = new Float32Array(width * height * 4);
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      for (let c = 0; c < 4; c++) data[(j * width + i) * 4 + c] = 1 + 0.5 * Math.sin(i * 0.2 + c) * Math.cos(j * 0.15 - c);
    }
  }
  return { originX: -3.25, originZ: 7.5, texel: 0.25, width, height, data };
}

describe('the height curve', () => {
  it('has a knot 0.4 m over the floor, half way up and 0.4 m under the ceiling', () => {
    expect(lightKnots(5)).toEqual([0.4, 2.5, 4.6]);
    expect(lightKnots(3.6)).toEqual([0.4, 1.8, 3.2]);
    expect(lightKnots(7)).toEqual([0.4, 3.5, 6.6]);
  });

  it('passes through the three values at the knots', () => {
    for (const h of [3.6, 5, 7]) {
      const [low, mid, high] = lightKnots(h);
      expect(uprightCurve(low, h, 0.7, 1.2, 0.9)).toBeCloseTo(0.7, 10);
      expect(uprightCurve(mid, h, 0.7, 1.2, 0.9)).toBeCloseTo(1.2, 10);
      expect(uprightCurve(high, h, 0.7, 1.2, 0.9)).toBeCloseTo(0.9, 10);
    }
  });

  it('is flat where the three values are equal and has no kink anywhere from the floor to the ceiling', () => {
    for (let y = 0; y <= 5; y += 0.1) expect(uprightCurve(y, 5, 1.1, 1.1, 1.1)).toBeCloseTo(1.1, 10);
    // The slope never jumps: the second difference stays as small as a quadratic's.
    const step = 0.01;
    const f = (y) => uprightCurve(y, 5, 0.6, 1.2, 0.8);
    let worst = 0;
    for (let y = 0; y <= 5 - 2 * step; y += step) worst = Math.max(worst, Math.abs(f(y + 2 * step) - 2 * f(y + step) + f(y)));
    expect(worst).toBeLessThan(2e-4);
  });

  it('holds its value far outside the room instead of running away', () => {
    expect(uprightCurve(20, 5, 0.6, 1.2, 0.8)).toBe(uprightCurve(30, 5, 0.6, 1.2, 0.8));
    expect(uprightCurve(-9, 5, 0.6, 1.2, 0.8)).toBe(uprightCurve(-6, 5, 0.6, 1.2, 0.8));
  });
});

describe('the light file', () => {
  it('comes back as it went in, within half a step of 1/1024', async () => {
    const map = sampleMap();
    const bytes = encodeLight(map, 'abcdef0123456789', deflate);
    const back = await decodeLight(bytes);
    expect(back.width).toBe(map.width);
    expect(back.height).toBe(map.height);
    expect(back.originX).toBe(map.originX);
    expect(back.originZ).toBe(map.originZ);
    expect(back.texel).toBe(map.texel);
    expect(back.fingerprint).toBe('abcdef0123456789');
    expect(LIGHT_SCALE).toBe(1024);
    let worst = 0;
    for (let k = 0; k < map.data.length; k++) worst = Math.max(worst, Math.abs(back.data[k] - map.data[k]));
    expect(worst).toBeLessThanOrEqual(0.5 / LIGHT_SCALE + 1e-6);
  });

  it('keeps 0 and clamps to what 12 bits can hold', async () => {
    const map = sampleMap(2, 1);
    map.data.set([0, 9, -1, 1, 3.999, 2, 0.001, 0.0002]);
    const { data } = await decodeLight(encodeLight(map, '0'.repeat(16), deflate));
    expect([...data.slice(0, 4)]).toEqual([0, 4095 / 1024, 0, 1]);
    expect(data[6]).toBeCloseTo(0.001, 3);
  });

  it('is far smaller than the raw numbers for smooth light', () => {
    const map = sampleMap(200, 150);
    expect(encodeLight(map, '0'.repeat(16), deflate).length).toBeLessThan(200 * 150 * 8 * 0.3);
  });

  it('gives the same bytes for the same map', () => {
    expect(encodeLight(sampleMap(), 'a'.repeat(16), deflate)).toEqual(encodeLight(sampleMap(), 'a'.repeat(16), deflate));
  });

  it('refuses what is not a light file, or is cut short', async () => {
    const bytes = encodeLight(sampleMap(), '0'.repeat(16), deflate);
    await expect(decodeLight(new Uint8Array(100))).rejects.toThrow(/light file/);
    await expect(decodeLight(bytes.slice(0, 20))).rejects.toThrow();
    await expect(decodeLight(bytes.slice(0, bytes.length - 40))).rejects.toThrow();
    const wrongVersion = bytes.slice();
    wrongVersion[4] += 1;
    await expect(decodeLight(wrongVersion)).rejects.toThrow(/version/);
  });
});

describe('the map read as the shader reads it', () => {
  const map = sampleMap();
  const at = (i, j, c) => map.data[(j * map.width + i) * 4 + c];

  it('is bilinear between texel centres and clamped outside', () => {
    const x = (i) => map.originX + (i + 0.5) * map.texel;
    const z = (j) => map.originZ + (j + 0.5) * map.texel;
    const [r, g] = sampleLight(map, x(3), z(4));
    expect(r).toBeCloseTo(at(3, 4, 0), 10);
    expect(g).toBeCloseTo(at(3, 4, 1), 10);
    const [mid] = sampleLight(map, (x(3) + x(4)) / 2, z(4));
    expect(mid).toBeCloseTo((at(3, 4, 0) + at(4, 4, 0)) / 2, 6);
    expect(sampleLight(map, -100, -100)[0]).toBeCloseTo(at(0, 0, 0), 10);
    expect(sampleLight(map, 100, 100)[0]).toBeCloseTo(at(map.width - 1, map.height - 1, 0), 10);
  });

  it('takes R on top of things, the curve a step out from upright ones, and half of A underneath', () => {
    const flat = { originX: 0, originZ: 0, texel: 1, width: 4, height: 4, data: new Float32Array(64) };
    for (let k = 0; k < 16; k++) flat.data.set([1.4, 0.6, 1.2, 0.8], k * 4);
    const tall = [{ bounds: { minX: -9, maxX: 9, minZ: -9, maxZ: 9 }, h: 5 }];
    const near = (p, n, value) => expect(lightAt(flat, tall, p, n)).toBeCloseTo(value, 6);
    near([2, 0, 2], [0, 1, 0], 1.4);
    near([2, 0.4, 2], [1, 0, 0], 0.6);
    near([2, 2.5, 2], [0, 0, -1], 1.2);
    near([2, 4.6, 2], [-1, 0, 0], 0.8);
    expect(CEILING_SHARE).toBe(0.5);
    near([2, 5, 2], [0, -1, 0], 1 + (0.8 - 1) * 0.5);
    // A bevel half way between up and upright stays mostly with the upright face.
    near([2, 2.5, 2], [Math.SQRT1_2, Math.SQRT1_2, 0], 1.2 + (1.4 - 1.2) / 4);
    // Nothing below the floor: the pits are left alone.
    near([2, -0.5, 2], [1, 0, 0], 1);
  });

  it('gives an underside the floor\'s light, and the ceiling its own, read clear of the walls', () => {
    // R runs 0, 1, 2... and A the same, one texel a metre.
    const ramp = { originX: 0, originZ: 0, texel: 1, width: 8, height: 8, data: new Float32Array(256) };
    for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) ramp.data.set([i, 1, 1, i], (j * 8 + i) * 4);
    const room = [{ bounds: { minX: 0, maxX: 8, minZ: 0, maxZ: 8 }, h: 5 }];
    // Under a ledge: half of R where it is.
    expect(lightAt(ramp, room, [0.5, 1, 4], [0, -1, 0])).toBeCloseTo(1 + (0 - 1) * 0.5, 6);
    // The ceiling by the west wall: A from ROOF_INSET in, not the wall's own numbers.
    expect(ROOF_INSET).toBe(1.25);
    expect(lightAt(ramp, room, [0.5, 5, 4], [0, -1, 0])).toBeCloseTo(1 + (0.75 - 1) * 0.5, 6);
    expect(lightAt(ramp, room, [4.5, 5, 4], [0, -1, 0])).toBeCloseTo(1 + (4 - 1) * 0.5, 6);
  });

  it('reads an upright face a step out from itself', () => {
    expect(LIGHT_STEP).toBe(0.3);
    const ramp = { originX: 0, originZ: 0, texel: 1, width: 8, height: 2, data: new Float32Array(64) };
    for (let j = 0; j < 2; j++) for (let i = 0; i < 8; i++) ramp.data.set([0, i, i, i], (j * 8 + i) * 4);
    const tall = [{ bounds: { minX: -9, maxX: 9, minZ: -9, maxZ: 9 }, h: 5 }];
    expect(lightAt(ramp, tall, [3, 2.5, 1], [1, 0, 0])).toBeCloseTo(2.8, 6);
  });

  it('knows the ceiling of the room a point is in, and the corridor height between rooms', () => {
    const rooms = [{ bounds: { minX: -5, maxX: 5, minZ: 0, maxZ: 8 }, h: 7 }];
    expect(frameAt(rooms, 0, 4)).toEqual([7, 4]);
    expect(frameAt(rooms, 0, -1)).toEqual([3.6, -1]);
  });

  it('takes a doorway as the corridor, right through its wall and clear of the room\'s texels', () => {
    const rooms = [{ bounds: { minX: -5, maxX: 5, minZ: 0, maxZ: 8 }, h: 7 }];
    // Up to half a texel in from the wall's middle it reads where it is; past that, no further than there.
    expect(frameAt(rooms, 0, 0.1)).toEqual([3.6, 0.1]);
    expect(frameAt(rooms, 0, 0.18)).toEqual([3.6, 0.125]);
    expect(frameAt(rooms, 0, 7.82)).toEqual([3.6, 7.875]);
    expect(frameAt(rooms, 0, 0.2)).toEqual([7, 0.2]);
  });
});

describe('what was baked from', () => {
  const sim = new Simulation();

  it('lays out every room and corridor in order, with its real lamps under its ceiling', () => {
    const { spaces } = lightScene(sim.rooms, sim.corridors);
    expect(spaces.map((s) => s.kind)).toEqual(
      sim.rooms.flatMap((_, i) => (i ? ['corridor', 'room'] : ['room'])),
    );
    const room = sim.rooms[5];
    const space = spaces[10];
    expect(space.bounds).toEqual(room.bounds);
    expect(space.height).toBe(room.h);
    expect(space.lamps).toHaveLength(ceilingPanels(room.bounds).length);
    for (const lamp of space.lamps) expect(lamp.y).toBeCloseTo(room.h - 0.055, 6);
    expect(spaces[1].height).toBe(3.6);
    expect(spaces[1].lamps).toHaveLength(1);
    expect(spaces[1].bounds).toEqual({ minX: -1.2, maxX: 1.2, minZ: sim.corridors[0].z1, maxZ: sim.corridors[0].z0 });
    expect(spaces[10].blocks).toHaveLength(2);
  });

  it('has a fingerprint that is stable, and changes when anything it was baked from changes', () => {
    const print = lightFingerprint(sim.rooms, sim.corridors);
    expect(print).toMatch(/^[0-9a-f]{16}$/);
    expect(lightFingerprint(new Simulation().rooms, sim.corridors)).toBe(print);
    const changed = (mutate) => {
      const other = new Simulation();
      mutate(other);
      return lightFingerprint(other.rooms, other.corridors);
    };
    expect(changed((s) => (s.rooms[0].geometry.walls[0].max[0] += 0.1))).not.toBe(print);
    expect(changed((s) => (s.rooms[5].geometry.blocks[0].max[1] = 1.3))).not.toBe(print);
    expect(changed((s) => (s.rooms[2].bounds.maxZ += 1))).not.toBe(print);
    expect(changed((s) => (s.rooms[4].geometry.pits[0].min[0] += 0.5))).not.toBe(print);
  });
});
