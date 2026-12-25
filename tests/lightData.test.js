// The shipped light file itself: baked from the rooms as they are now, whole, and as described.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, statSync } from 'node:fs';
import { Simulation } from '../src/core/Simulation.js';
import { bakeLight } from '../src/render/LightBake.js';
import { decodeLight, lightAt, lightFingerprint, lightScene, sampleLight } from '../src/render/LightFile.js';

const file = new URL('../public/light/lab_light.bin', import.meta.url);
const BAKE = 'run `node tools/bake_light.mjs` and commit public/light/lab_light.bin';

const { rooms, corridors } = new Simulation();
const scene = lightScene(rooms, corridors);
let map;
beforeAll(async () => {
  map = await decodeLight(readFileSync(file));
});

const solids = [...rooms.flatMap((r) => [...r.geometry.walls, ...r.geometry.blocks]), ...corridors.flatMap((c) => c.walls)];
const buried = (x, y, z) => solids.some((b) => x > b.min[0] && x < b.max[0] && y > b.min[1] && y < b.max[1] && z > b.min[2] && z < b.max[2]);
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

/** What the shader reads over a room's floor, and over the inner faces of its walls. */
function readings(room) {
  const { minX, maxX, minZ, maxZ } = room.bounds;
  const floor = [];
  const walls = [];
  for (let x = minX + 0.21; x < maxX - 0.2; x += 0.2) {
    for (let z = minZ + 0.21; z < maxZ - 0.2; z += 0.2) {
      const pit = room.geometry.pits.some((p) => x > p.min[0] && x < p.max[0] && z > p.min[2] && z < p.max[2]);
      if (!pit && !buried(x, 0.01, z)) floor.push(lightAt(map, rooms, [x, 0, z], [0, 1, 0]));
    }
  }
  for (const box of room.geometry.walls) {
    for (const [axis, sign] of [[0, 1], [0, -1], [2, 1], [2, -1]]) {
      const at = sign > 0 ? box.max[axis] : box.min[axis];
      const [lo, hi] = axis === 0 ? [minX, maxX] : [minZ, maxZ];
      if (at + sign * 0.05 <= lo || at + sign * 0.05 >= hi) continue;
      const other = 2 - axis;
      const [from, to] = other === 0 ? [minX, maxX] : [minZ, maxZ];
      for (let u = box.min[other] + 0.05; u < box.max[other]; u += 0.2) {
        if (u <= from + 0.2 || u >= to - 0.2) continue;
        for (let y = Math.max(0.05, box.min[1] + 0.05); y < Math.min(room.h, box.max[1]); y += 0.2) {
          const p = [0, y, 0];
          p[axis] = at;
          p[other] = u;
          const q = [...p];
          q[axis] += sign * 0.02;
          const n = [0, 0, 0];
          n[axis] = sign;
          if (!buried(...q)) walls.push(lightAt(map, rooms, p, n));
        }
      }
    }
  }
  return { floor, walls };
}

describe('the baked light file', () => {
  it('was baked from the rooms as they are now', () => {
    expect(map.fingerprint, `the rooms, lamps or bake settings have changed: ${BAKE}`).toBe(lightFingerprint(rooms, corridors));
  });

  it('matches a quick bake of the first room, so the baker has not changed under it', () => {
    const fresh = bakeLight(scene, { targets: [0] });
    expect([fresh.width, fresh.height, fresh.originX, fresh.originZ]).toEqual([map.width, map.height, map.originX, map.originZ]);
    const { minX, maxX, minZ, maxZ } = rooms[0].bounds;
    let worst = 0;
    // Clear of the doorway, where the corridor (not baked here) has a say.
    for (let x = minX; x <= maxX; x += 0.25) {
      for (let z = minZ + 2.5; z <= maxZ; z += 0.25) {
        const a = sampleLight(fresh, x, z);
        sampleLight(map, x, z).forEach((v, c) => (worst = Math.max(worst, Math.abs(v - a[c]))));
      }
    }
    expect(worst, BAKE).toBeLessThan(0.02);
  });

  it('stays small', () => {
    expect(statSync(file).size).toBeLessThan(400 * 1024);
  });

  it('holds a finite, positive value in every texel a shader can read from inside a room or corridor', () => {
    const bad = [];
    for (const { bounds: b } of scene.spaces) {
      for (let x = b.minX + 0.01; x < b.maxX; x += 0.125) {
        for (let z = b.minZ + 0.01; z < b.maxZ; z += 0.125) {
          const values = sampleLight(map, x, z);
          if (!values.every((v) => v > 0.02 && v < 2)) bad.push([x, z, ...values]);
        }
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('averages 1 over the floor and over the walls of every room', () => {
    for (const room of rooms) {
      const { floor, walls } = readings(room);
      expect(mean(floor), `floor of room ${room.cfg.id}`).toBeGreaterThan(0.96);
      expect(mean(floor), `floor of room ${room.cfg.id}`).toBeLessThan(1.04);
      expect(mean(walls), `walls of room ${room.cfg.id}`).toBeGreaterThan(0.95);
      expect(mean(walls), `walls of room ${room.cfg.id}`).toBeLessThan(1.12);
    }
  });

  it('has no step where a corridor meets a room, in the numbers or on the surfaces that run through', () => {
    const worst = { numbers: 0, jambs: 0, lintel: 0, through: 0 };
    const track = (key, from, to, read) => {
      let before = null;
      for (let t = from; t <= to + 1e-6; t += 0.05) {
        const now = read(t);
        if (before !== null) worst[key] = Math.max(worst[key], Math.abs(now - before));
        before = now;
      }
    };
    for (const c of corridors) {
      for (const [end, into] of [[c.z0, -1], [c.z1, 1]]) {
        const at = (t) => end + into * t;
        // The floor, 0.4 m up and half way up. Not the fourth number: in the corridor it is the light 3.2 m up, and in a
        // room that tall or more, the light near its ceiling.
        for (const dx of [-0.6, 0, 0.6]) for (const i of [0, 1, 2]) track('numbers', -1.2, 1.2, (t) => sampleLight(map, c.x + dx, at(t))[i]);
        // As the shader reads them, on the jambs (which end at the room's inner face, 0.2 m in from the wall's middle)
        // and for what walks through. The curve changes over to the room's at that inner face, where no still surface
        // runs on; something moving through steps by under a tenth there.
        for (const side of [-1, 1]) {
          const jamb = (y) => (t) => lightAt(map, rooms, [c.x + side * 1.2, y, at(t)], [-side, 0, 0]);
          for (const y of [0.1, 0.4, 1.2, 2, 2.8]) track('jambs', -0.19, 1.2, jamb(y));
          // Right under the lintel its own soft shadow ends, over a quarter of a metre: real light, not a line.
          track('lintel', -0.19, 1.2, jamb(3.1));
          for (const y of [0.4, 1.2, 2]) track('through', -1.2, 1.2, (t) => lightAt(map, rooms, [c.x, y, at(t)], [side, 0, 0]));
        }
      }
    }
    expect(worst.numbers, 'numbers').toBeLessThan(0.07);
    expect(worst.jambs, 'jambs').toBeLessThan(0.04);
    expect(worst.lintel, 'lintel').toBeLessThan(0.06);
    expect(worst.through, 'through').toBeLessThan(0.1);
  });
});
