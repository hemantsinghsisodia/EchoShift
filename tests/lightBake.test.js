import { describe, it, expect } from 'vitest';
import { bakeLight } from '../src/render/LightBake.js';
import { lightAt, sampleLight } from '../src/render/LightFile.js';

/* Small made-up labs, baked raw (not normalised), so that the physics can be read off the numbers. */

const box = (x0, y0, z0, x1, y1, z1) => ({ min: [x0, y0, z0], max: [x1, y1, z1] });
/** A lamp face, just under a 5 m ceiling. */
const lamp = (x, z, w = 2.4, d = 1.2) => ({ x, z, w, d, y: 4.945 });

/** A room closed by 0.4 m walls centred on its bounds. */
function space(minX, maxX, minZ, maxZ, { lamps = [], blocks = [], walls = [], h = 5 } = {}) {
  const shell = [
    box(minX - 0.2, 0, minZ - 0.2, maxX + 0.2, h, minZ + 0.2),
    box(minX - 0.2, 0, maxZ - 0.2, maxX + 0.2, h, maxZ + 0.2),
    box(minX - 0.2, 0, minZ, minX + 0.2, h, maxZ),
    box(maxX - 0.2, 0, minZ, maxX + 0.2, h, maxZ),
  ];
  return {
    kind: 'room',
    bounds: { minX, maxX, minZ, maxZ },
    height: h,
    walls: [...shell, ...walls],
    blocks,
    floors: [box(minX, -0.5, minZ, maxX, 0, maxZ)],
    pits: [],
    lamps,
  };
}

const raw = (...spaces) => {
  const map = bakeLight({ spaces }, { normalise: false });
  const rooms = spaces.map((s) => ({ bounds: s.bounds, h: s.height }));
  const read = (p, n) => lightAt(map, rooms, p, n);
  return {
    map,
    floor: (x, z) => read([x, 0, z], [0, 1, 0]),
    top: (x, y, z) => read([x, y, z], [0, 1, 0]),
    upright: (x, y, z, nx, nz) => read([x, y, z], [nx, 0, nz]),
  };
};

/** One room, 5 m tall, round everything. */
const TALL = [{ bounds: { minX: -100, maxX: 100, minZ: -100, maxZ: 100 }, h: 5 }];

describe('the bake', () => {
  it('pools light on the floor under each lamp', () => {
    const lit = raw(space(-8, 8, -4, 4, { lamps: [lamp(-5, 0), lamp(5, 0)] }));
    expect(lit.floor(-5, 0)).toBeGreaterThan(1.2 * lit.floor(0, 0));
    expect(lit.floor(5, 0)).toBeGreaterThan(1.2 * lit.floor(0, 0));
    // Nothing but the two lamps: the two sides match.
    expect(lit.floor(-5, 0)).toBeCloseTo(lit.floor(5, 0), 2);
  });

  const bench = box(1.5, 0, -2, 2.5, 1.1, 2);
  const room = (lamps, blocks) => raw(space(-6, 6, -4, 4, { lamps, blocks }));
  /** A lamp over the bench, as the real rooms have, and one off to the side of it. */
  const over = { open: room([lamp(2, 0)]), benched: room([lamp(2, 0)], [bench]) };
  const aside = { open: room([lamp(-2, 0)]), benched: room([lamp(-2, 0)], [bench]) };
  const { open, benched } = aside;

  it('shades the floor beside a bench, and behind it', () => {
    // Beside it, on both long sides and at its ends, under a lamp.
    for (const [x, z] of [[1.3, 0], [2.7, 0], [2, 2.2], [2, -2.2]]) {
      expect(over.benched.floor(x, z), `${x} ${z}`).toBeLessThan(0.93 * over.open.floor(x, z));
    }
    // Behind it, where the bench hides the lamp.
    expect(benched.floor(2.7, 0)).toBeLessThan(0.7 * open.floor(2.7, 0));
    // Far from it, almost as it was.
    expect(benched.floor(-4, 0)).toBeGreaterThan(0.93 * open.floor(-4, 0));
  });

  it('lights the top of a bench as a surface of its own, brighter than the floor at its foot', () => {
    expect(over.benched.top(2, 1.1, 0)).toBeGreaterThan(1.2 * over.benched.floor(1.3, 0));
    expect(benched.top(2, 1.1, 0)).toBeGreaterThan(1.5 * benched.floor(2.7, 0));
  });

  it('never lets the bench top or the floor read each other at its foot', () => {
    // Right up against the face, the floor is as shaded as a little further off: no bright line from the lit top.
    expect(benched.floor(2.51, 0)).toBeLessThanOrEqual(benched.floor(2.7, 0) * 1.04);
    expect(benched.floor(1.49, 0)).toBeLessThanOrEqual(benched.floor(1.3, 0) * 1.04);
  });

  it('shades a corner more than the middle of a wall, on the wall and on the floor', () => {
    const room = raw(space(-6, 6, -4, 4, { lamps: [lamp(-3, 0), lamp(3, 0)] }));
    for (const y of [0.4, 1.4, 2.5, 4.6]) {
      expect(room.upright(-5.75, y, -3.8, 0, 1)).toBeLessThan(0.93 * room.upright(-3, y, -3.8, 0, 1));
    }
    expect(room.floor(-5.7, -3.7)).toBeLessThan(0.9 * room.floor(-3, -3.7));
  });

  it('makes walls brighter half way up, near the lamps, than at their foot', () => {
    const room = raw(space(-6, 6, -4, 4, { lamps: [lamp(-3, 0), lamp(3, 0)] }));
    expect(room.upright(3, 2.5, -3.8, 0, 1)).toBeGreaterThan(1.05 * room.upright(3, 0.1, -3.8, 0, 1));
  });

  it('lets nothing through a 0.4 m wall: a closed dark box beside a lit one stays dark', () => {
    const lit = space(-6, 0, -3, 3, { lamps: [lamp(-3, 0)] });
    const dark = space(0, 6, -3, 3);
    const both = raw(lit, dark);
    const bright = both.floor(-3, 0);
    expect(bright).toBeGreaterThan(0.05);
    for (const x of [0.21, 0.3, 0.45, 1, 3, 5.8]) {
      for (const z of [-2.75, -1, 0, 1.3, 2.75]) {
        expect(both.floor(x, z), `floor ${x} ${z}`).toBeLessThan(0.002 * bright);
        expect(both.upright(0.2, 0.1, z, 1, 0), `wall ${z}`).toBeLessThan(0.002 * bright);
        expect(both.upright(0.2, 2.5, z, 1, 0), `wall ${z}`).toBeLessThan(0.002 * bright);
        expect(both.upright(0.2, 4.6, z, 1, 0), `wall ${z}`).toBeLessThan(0.002 * bright);
      }
    }
    // And the lit side of the same wall is lit right up to it.
    expect(both.floor(-0.21, 0)).toBeGreaterThan(0.3 * bright);
  });

  it('stops light at an inner wall too, and lets it through the gap', () => {
    const wall = [box(-6, 0, -0.2, -1.2, 5, 0.2), box(1.2, 0, -0.2, 6, 5, 0.2), box(-1.2, 3.2, -0.2, 1.2, 5, 0.2)];
    const room = raw(space(-6, 6, -5, 5, { lamps: [lamp(0, 2.5)], walls: wall }));
    expect(room.floor(0, -1.5)).toBeGreaterThan(3 * room.floor(-5, -1.5));
    expect(room.floor(-5, -0.3)).toBeLessThan(0.3 * room.floor(-5, 0.3));
  });

  it('is smooth: no noise and no steps along the floor or a wall', () => {
    const room = raw(space(-6, 6, -4, 4, { lamps: [lamp(-3, 0), lamp(3, 0)], blocks: [box(1, 0, 1.5, 4, 1.1, 2.5)] }));
    const worst = (read, from, to) => {
      let most = 0;
      for (let x = from; x < to; x += 0.05) most = Math.max(most, Math.abs(read(x + 0.05) - read(x)) / read(x));
      return most;
    };
    expect(worst((x) => room.floor(x, 0), -5.7, 5.7)).toBeLessThan(0.025);
    expect(worst((x) => room.floor(x, 3), -5.7, 5.7)).toBeLessThan(0.05);
    expect(worst((x) => room.upright(x, 1.2, -3.8, 0, 1), -5.5, 5.5)).toBeLessThan(0.025);
  });

  it('is the same every time, with no NaN or negative value anywhere', () => {
    const scene = () => ({ spaces: [space(-3, 3, -3, 3, { lamps: [lamp(0, 0, 1.2, 1.2)], blocks: [box(0.5, 0, 0.5, 1.5, 0.9, 1.5)] })] });
    const a = bakeLight(scene());
    const b = bakeLight(scene());
    expect(b.data).toEqual(a.data);
    for (const v of a.data) expect(Number.isFinite(v) && v >= 0).toBe(true);
  });

  it('holds back the glare where a lamp hangs right by a wall, so the curve never rings', () => {
    // An inner wall 0.2 m from a lamp: its top takes several times the light of anything else.
    const scene = { spaces: [space(-6, 6, -4, 4, { lamps: [lamp(-3, 0), lamp(3, 0)], walls: [box(-4.5, 0, 0.8, -1.5, 5, 1.2)] })] };
    const unheld = bakeLight(scene, { normalise: false });
    let brightest = 0;
    for (let k = 0; k < unheld.data.length; k += 4) brightest = Math.max(brightest, unheld.data[k + 3]);
    expect(brightest).toBeGreaterThan(3 * sampleLight(unheld, 0, 0)[0]);
    const map = bakeLight(scene);
    for (const v of map.data) expect(v).toBeLessThan(1.7);
    for (let y = 0; y <= 5; y += 0.1) expect(lightAt(map, TALL, [-3, y, 0.8], [0, 0, -1])).toBeGreaterThan(0.2);
  });

  it('lifts a part of a room that no lamp reaches, so it stays dimmer but never murky', () => {
    // A partition with a doorway, as between two gates: beyond it, only the slivers of two lamps that sit on it.
    const partition = [box(-6, 0, -0.2, 2, 5, 0.2), box(4, 0, -0.2, 6, 5, 0.2), box(2, 3.2, -0.2, 4, 5, 0.2)];
    const scene = { spaces: [space(-6, 6, -5, 5, { lamps: [lamp(-3, 2.5), lamp(3, 2.5), lamp(-3, 0.17), lamp(3, 0.17)], walls: partition })] };
    const floorAt = (map, x, z) => sampleLight(map, x, z)[0];
    const unlit = bakeLight(scene, { normalise: false });
    expect(floorAt(unlit, -3, -2.5)).toBeLessThan(0.4 * floorAt(unlit, 0, 2.5));
    const map = bakeLight(scene);
    expect(floorAt(map, -3, -2.5)).toBeGreaterThan(0.55);
    expect(floorAt(map, -3, -2.5)).toBeLessThan(0.85 * floorAt(map, 0, 2.5));
  });

  it('brings each room to an average of 1 over its floor and over its walls', () => {
    const scene = { spaces: [space(-6, 6, -4, 4, { lamps: [lamp(-3, 0), lamp(3, 0)] })] };
    const map = bakeLight(scene);
    const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
    const floor = [];
    for (let x = -5.675; x < 5.8; x += 0.25) for (let z = -3.675; z < 3.8; z += 0.25) floor.push(sampleLight(map, x, z)[0]);
    expect(mean(floor)).toBeCloseTo(1, 1);
    const walls = [];
    for (let x = -5.6; x < 5.7; x += 0.25) for (let y = 0.1; y < 5; y += 0.2) walls.push(lightAt(map, TALL, [x, y, -3.8], [0, 0, 1]), lightAt(map, TALL, [x, y, 3.8], [0, 0, -1]));
    for (let z = -3.6; z < 3.7; z += 0.25) for (let y = 0.1; y < 5; y += 0.2) walls.push(lightAt(map, TALL, [-5.8, y, z], [1, 0, 0]), lightAt(map, TALL, [5.8, y, z], [-1, 0, 0]));
    expect(mean(walls)).toBeCloseTo(1, 1);
  });
});
