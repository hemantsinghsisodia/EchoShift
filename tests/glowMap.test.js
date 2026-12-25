import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { GlowMap, glowSources, falloff, applyGlow, GLOW_ADD, GLOW_TINT } from '../src/render/GlowMap.js';
import { createLabUniforms } from '../src/render/LabMap.js';
import { createMaterials } from '../src/render/Materials.js';
import { createKitMaterial } from '../src/render/PropKit.js';
import { createObjectView, createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { createEnergyMaterials } from '../src/render/EnergyMaterials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { EndingFX } from '../src/render/EndingFX.js';
import { FOG_COLOR } from '../src/render/Renderer.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { Room } from '../src/puzzle/Room.js';
import { wallX, block } from '../src/rooms/helpers.js';
import { COLORS } from '../src/core/config.js';

/** Room 6 (index 5) has sheet lasers, a thin beam, a plate, a node, benches and a full wall beside the alcove. */
const ALCOVE = 5;

const sourceOf = (sources, obj) => sources.find((s) => s.obj === obj);
/** A point of a room, in world space. */
const at = (room, x, z) => [room.origin.x + x, room.origin.z + z];

/** A source's own weight at a room-local point (the texel holding it), before strength and colour. */
function weightAt(map, source, room, x, z) {
  const [wx, wz] = at(room, x, z);
  const i = Math.floor((wx - map.originX) / map.texel) - source.i0;
  const j = Math.floor((wz - map.originZ) / map.texel) - source.j0;
  if (i < 0 || j < 0 || i >= source.cols || j >= source.rows) return 0;
  return source.weights[j * source.cols + i];
}

/** The most a source puts on the texels over a box: what its top gets. */
function weightOn(map, source, { min, max }) {
  let most = 0;
  for (let k = 0; k < source.weights.length; k++) {
    const x = map.originX + (source.i0 + (k % source.cols) + 0.5) * map.texel;
    const z = map.originZ + (source.j0 + Math.floor(k / source.cols) + 0.5) * map.texel;
    if (x > min[0] && x < max[0] && z > min[2] && z < max[2]) most = Math.max(most, source.weights[k]);
  }
  return most;
}

const bakedMap = (sim, room) => {
  const map = new GlowMap(sim.rooms, createLabUniforms());
  map.update(room, 0);
  return map;
};

const frames = (map, room, n) => {
  for (let i = 0; i < n; i++) map.update(room, 1 / 60);
};

describe('glow sources', () => {
  const { rooms } = new Simulation();
  const sources = glowSources(rooms);
  const room = rooms[ALCOVE];
  const [l1, l2, l3] = ['l1', 'l2', 'l3'].map((id) => room.byId[id]);
  const plate = room.byId.pA;
  const shown = (obj, state) => {
    Object.assign(obj, state);
    return sourceOf(sources, obj).colour().getHex();
  };

  it('glows red under a live laser and not at all under a dead one', () => {
    for (const laser of [l1, l2, l3]) {
      expect(shown(laser, { active: true })).toBe(COLORS.red);
      expect(shown(laser, { active: false })).toBe(0);
    }
  });

  it('glows blue from a plate and green while it is pressed', () => {
    expect(shown(plate, { signal: false })).toBe(COLORS.blue);
    expect(shown(plate, { signal: true })).toBe(COLORS.green);
  });

  it('takes the colour the node view takes, in every state', () => {
    const node = room.byId.core;
    const ctx = { mats: createMaterials(TIERS.high), geos: createGeometries(), energy: createEnergyMaterials(COLORS), ...createNodeConeMaterials() };
    const view = createObjectView(node, ctx);
    for (const [state, colour] of [
      [{ enabled: false, activated: false }, COLORS.blue],
      [{ enabled: true, activated: false }, COLORS.amber],
      [{ enabled: true, activated: true }, COLORS.green],
    ]) {
      expect(shown(node, state)).toBe(colour);
      view.update(0, 1, 1 / 60);
      expect(view.core.material.uniforms.uColor.value.getHex()).toBe(colour);
    }
  });

  it('glows red from a furnace and green once it is lit', () => {
    const furnace = rooms[4].byId.furnace;
    expect(shown(furnace, { lit: false })).toBe(COLORS.red);
    expect(shown(furnace, { lit: true })).toBe(COLORS.green);
  });

  it('gives each bench a weak light in its edge strips, always on and just outside the bench', () => {
    const benches = sources.filter((s) => s.room === ALCOVE && s.box);
    expect(benches).toHaveLength(2);
    for (const source of benches) {
      // Room 6 is purple, so its strips are the second accent colour: blue.
      expect(source.colour().getHex()).toBe(COLORS.blue);
      expect(source.strength).toBeLessThan(0.5);
      const { min, max } = source.box;
      for (const [x, y, z] of source.points) {
        expect(x > min[0] && x < max[0] && z > min[2] && z < max[2]).toBe(false);
        expect(y).toBeGreaterThan(max[1] - 0.1);
        expect(y).toBeLessThanOrEqual(max[1]);
      }
    }
  });

  it('makes a sheet tall, a thin beam low and weaker, and a plate low', () => {
    const [sheet, beam, pad] = [l1, l3, plate].map((o) => sourceOf(sources, o));
    expect(sheet.tall).toBe(1);
    const heights = sheet.points.map((p) => p[1]);
    expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThan(2);
    expect(beam.tall).toBe(0);
    expect(beam.strength).toBeLessThan(sheet.strength);
    for (const [, y] of beam.points) expect(y).toBeCloseTo(0.3);
    expect(pad.tall).toBe(0);
    for (const [x, y, z] of pad.points) {
      expect(y).toBeGreaterThan(plate.pos.y);
      expect(y).toBeLessThan(plate.pos.y + 0.2);
      expect(Math.hypot(x - plate.pos.x, z - plate.pos.z)).toBeLessThanOrEqual(plate.size / 2);
    }
  });

  it('lights a laser that fills a volume from its four sides', () => {
    const field = rooms[3].byId.field;
    const { min, max } = field.box;
    const { points } = sourceOf(sources, field);
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    const sides = [(p) => near(p[0], min[0]), (p) => near(p[0], max[0]), (p) => near(p[2], min[2]), (p) => near(p[2], max[2])];
    for (const side of sides) expect(points.filter(side).length).toBeGreaterThan(3);
    for (const p of points) expect(sides.some((side) => side(p))).toBe(true);
  });
});

describe('glow footprints', () => {
  it('falls smoothly to exactly nothing at its reach', () => {
    expect(falloff(0, 3)).toBe(1);
    let last = 1;
    for (let d = 0.25; d < 3; d += 0.25) {
      expect(falloff(d, 3)).toBeLessThan(last);
      last = falloff(d, 3);
    }
    expect(falloff(2.999, 3)).toBeLessThan(1e-5);
    expect(falloff(3, 3)).toBe(0);
    expect(falloff(4, 3)).toBe(0);
  });

  it('peaks at 1 and lights nothing beyond its reach', () => {
    const sim = new Simulation();
    const map = bakedMap(sim, ALCOVE);
    for (const source of map.sources.filter((s) => s.room === ALCOVE)) {
      let peak = 0;
      for (let k = 0; k < source.weights.length; k++) {
        const w = source.weights[k];
        if (w === 0) continue;
        peak = Math.max(peak, w);
        const x = map.originX + (source.i0 + (k % source.cols) + 0.5) * map.texel;
        const z = map.originZ + (source.j0 + Math.floor(k / source.cols) + 0.5) * map.texel;
        expect(Math.min(...source.points.map((p) => Math.hypot(p[0] - x, p[2] - z)))).toBeLessThan(source.reach);
      }
      expect(peak).toBeCloseTo(1, 5);
    }
  });

  it('is stopped by a full wall', () => {
    const sim = new Simulation();
    const map = bakedMap(sim, ALCOVE);
    const room = sim.rooms[ALCOVE];
    // The alcove wall runs along z = 0 from x = -10 to -6; sheet l2 stands at its end.
    const sheet = sourceOf(map.sources, room.byId.l2);
    expect(weightAt(map, sheet, room, -7, -0.7)).toBeGreaterThan(0);
    expect(weightAt(map, sheet, room, -5, 0.7)).toBeGreaterThan(0);
    expect(weightAt(map, sheet, room, -7, 0.7)).toBe(0);
    const pad = sourceOf(map.sources, room.byId.pA);
    expect(weightAt(map, pad, room, -5.75, -2.5)).toBeGreaterThan(0);
    expect(weightAt(map, pad, room, -8, -0.4)).toBeGreaterThan(0);
    expect(weightAt(map, pad, room, -8, 0.4)).toBe(0);
  });

  it('is stopped by a bench under a low light, but not above it from a sheet', () => {
    const bench = block(-2.5, 0, 0.5, 2.5, 1.1, 0.8);
    const build = (extra) => {
      const room = new Room(
        {
          id: 1,
          name: 'BENCH',
          w: 10,
          d: 10,
          objects: [
            { type: 'laser', id: 'sheet', min: [-2, 0, -0.05], max: [2, 3.2, 0.05] },
            { type: 'laser', id: 'beam', min: [-2, 0.22, -0.05], max: [2, 0.38, 0.05] },
          ],
          ...extra,
        },
        0,
        { x: 0, z: 0 },
      );
      const map = new GlowMap([room], createLabUniforms());
      map.update(0, 0);
      const behind = (id) => weightAt(map, sourceOf(map.sources, room.byId[id]), room, 0, 1.4);
      return { sheet: behind('sheet'), beam: behind('beam') };
    };
    const open = build({});
    const benched = build({ blocks: [bench] });
    const walled = build({ walls: wallX(0.65, -5, 5) });
    expect(benched.sheet).toBeGreaterThan(0);
    expect(benched.sheet).toBeLessThan(open.sheet);
    expect(open.beam).toBeGreaterThan(0);
    expect(benched.beam).toBe(0);
    expect(walled).toEqual({ sheet: 0, beam: 0 });
  });
});

describe('glow on raised surfaces', () => {
  it('lights the ledge or deck a raised source stands on', () => {
    // Room 2's plate on its ledge, and room 5's node on the upper deck.
    for (const [index, id, x, z, channel] of [
      [1, 'pA', -5.6, 4.5, 'b'],
      [4, 'core', 7.9, 9, 'r'],
    ]) {
      const sim = new Simulation();
      const map = bakedMap(sim, index);
      const room = sim.rooms[index];
      expect(weightAt(map, sourceOf(map.sources, room.byId[id]), room, x, z), id).toBeGreaterThan(0.2);
      expect(map.sample(...at(room, x, z))[channel], id).toBeGreaterThan(0.1);
    }
  });

  it('keeps texels inside a wall that stands on a raised surface dark', () => {
    const sim = new Simulation();
    const map = bakedMap(sim, 4);
    const room = sim.rooms[4];
    const core = sourceOf(map.sources, room.byId.core);
    // The deck's wall runs along x = 6.5, with a doorway round z = 9.
    expect(weightAt(map, core, room, 6.5, 7.5)).toBe(0);
    expect(weightAt(map, core, room, 7.2, 7.5)).toBeGreaterThan(0);
    expect(weightAt(map, core, room, 6.5, 9)).toBeGreaterThan(0);
  });

  it('lights a bench top from a sheet above it, but not from a beam below it or its own strips', () => {
    const sim = new Simulation();
    const map = bakedMap(sim, ALCOVE);
    const room = sim.rooms[ALCOVE];
    const [south, north] = room.geometry.blocks;
    // The sheets stand well off from the benches here: only the far edge of l1's reach touches the north one.
    expect(weightOn(map, sourceOf(map.sources, room.byId.l1), north)).toBeGreaterThan(0);
    // l3 runs low beside the south bench.
    expect(weightOn(map, sourceOf(map.sources, room.byId.l3), south)).toBe(0);
    for (const strip of map.sources.filter((s) => s.room === ALCOVE && s.box)) expect(weightOn(map, strip, strip.box)).toBe(0);
  });

  it('gives a bench top nothing from a floor plate beside it', () => {
    // The bench's near face lies just short of a texel centre, where a line up from its strip would clear the edge.
    const bench = block(1.11, 0, -1.125, 2.5, 1.1, 0.875);
    const room = new Room(
      {
        id: 1,
        name: 'BENCH',
        w: 10,
        d: 10,
        objects: [
          { type: 'plate', id: 'pad', pos: [0, 0, 0] },
          { type: 'laser', id: 'sheet', min: [-0.05, 0, -1], max: [0.05, 3.2, 1] },
        ],
        blocks: [bench],
      },
      0,
      { x: 0, z: 0 },
    );
    const map = new GlowMap([room], createLabUniforms());
    map.update(0, 0);
    const [pad, sheet] = ['pad', 'sheet'].map((id) => sourceOf(map.sources, room.byId[id]));
    const strip = map.sources.find((s) => s.box);
    const top = room.geometry.blocks[0];
    expect(weightAt(map, pad, room, -1.2, 0)).toBeGreaterThan(0);
    expect(weightOn(map, pad, top)).toBe(0);
    expect(weightOn(map, sheet, top)).toBeGreaterThan(0);
    expect(weightAt(map, strip, room, 0.875, 0.125)).toBeGreaterThan(0);
    expect(weightOn(map, strip, top)).toBe(0);
  });
});

describe('glow map over time', () => {
  /** Beside the low beam l3, and out of reach of every other red light. */
  const BESIDE_BEAM = [0, 3.4];
  const redBesideBeam = (map, room) => map.sample(...at(room, ...BESIDE_BEAM)).r;

  it('starts at the targets, with no fade-in', () => {
    const sim = new Simulation();
    const uniforms = createLabUniforms();
    const map = new GlowMap(sim.rooms, uniforms);
    map.update(ALCOVE, 0);
    expect(uniforms.uGlowMap.value).toBe(map.texture);
    expect(uniforms.uGlowXform.value.toArray()).toEqual([map.originX, map.originZ, 1 / (map.width * map.texel), 1 / (map.height * map.texel)]);
    expect(map.texture.magFilter).toBe(THREE.LinearFilter);
    expect(redBesideBeam(map, sim.rooms[ALCOVE])).toBeGreaterThan(0.2);
  });

  it('bakes a room only once it is within one room of the player', () => {
    const sim = new Simulation();
    const map = bakedMap(sim, 0);
    const baked = new Set(map.sources.filter((s) => s.weights).map((s) => s.room));
    expect([...baked].sort()).toEqual([0, 1]);
  });

  it('uploads nothing while nothing changes, and eases a switched light', () => {
    const sim = new Simulation();
    const room = sim.rooms[ALCOVE];
    const map = bakedMap(sim, ALCOVE);
    frames(map, ALCOVE, 2);
    const still = map.texture.version;
    const full = redBesideBeam(map, room);
    frames(map, ALCOVE, 5);
    expect(map.texture.version).toBe(still);

    room.byId.l3.active = false;
    // Paused: nothing moves.
    map.update(ALCOVE, 0);
    expect(map.texture.version).toBe(still);
    map.update(ALCOVE, 1 / 60);
    expect(map.texture.version).toBe(still + 1);
    const partway = redBesideBeam(map, room);
    expect(partway).toBeLessThan(full);
    expect(partway).toBeGreaterThan(0.05);

    frames(map, ALCOVE, 60);
    expect(redBesideBeam(map, room)).toBeLessThan(0.01);
    const settled = map.texture.version;
    frames(map, ALCOVE, 5);
    expect(map.texture.version).toBe(settled);

    room.byId.l3.active = true;
    frames(map, ALCOVE, 60);
    expect(redBesideBeam(map, room)).toBeCloseTo(full, 2);
  });

  it('ends up with exactly what a fresh map would hold', () => {
    const sim = new Simulation();
    const room = sim.rooms[ALCOVE];
    const map = bakedMap(sim, ALCOVE);
    room.byId.pA.signal = true;
    room.byId.l1.active = false;
    room.byId.core.enabled = true;
    frames(map, ALCOVE, 60);
    expect(map.data).toEqual(bakedMap(sim, ALCOVE).data);
  });

  it('keeps how tall the light is with it', () => {
    const sim = new Simulation();
    const map = bakedMap(sim, ALCOVE);
    const room = sim.rooms[ALCOVE];
    // Right beside sheet l2, and on the plate.
    expect(map.sample(...at(room, -5.6, -3.5)).a).toBeGreaterThan(0.6);
    room.byId.l1.active = room.byId.l2.active = false;
    frames(map, ALCOVE, 60);
    expect(map.sample(...at(room, -8, -2.5)).a).toBeLessThan(0.1);
  });
});

describe('reactor glow', () => {
  const stage = () => {
    const sim = new Simulation();
    const room = sim.rooms[7];
    const node = room.byId.reactor;
    /** Started `seconds` ago. */
    const after = (seconds) => Object.assign(node, { activated: true, activatedTick: room.clock - Math.round(seconds * 60) });
    return { sim, room, node, after };
  };

  it('is a second, tall source up the column, black until the surge and green in it', () => {
    const { sim, node, after } = stage();
    const own = glowSources(sim.rooms).filter((s) => s.obj === node);
    expect(own).toHaveLength(2);
    const [orb, column] = own;
    expect(orb.reach).toBe(3);
    expect(column).toMatchObject({ strength: 0.85, reach: 7, tall: 1 });
    expect(column.points.length).toBeLessThanOrEqual(8);
    const heights = column.points.map((p) => p[1] - node.pos.y);
    expect(Math.min(...heights)).toBeGreaterThan(1.7);
    expect(Math.max(...heights)).toBeLessThan(5.3);
    expect(Math.max(...heights) - Math.min(...heights)).toBeGreaterThan(2);
    for (const [x, , z] of column.points) expect(Math.hypot(x - node.pos.x, z - node.pos.z)).toBeLessThan(0.3);
    expect(column.colour().getHex()).toBe(0);
    after(1.45);
    expect(column.colour().getHex()).toBe(COLORS.green);
    after(3);
    expect(column.colour().getHex()).toBe(0);
  });

  it('lights the room green around the reactor in the surge, and is gone soon after the collapse', () => {
    const { sim, room, node, after } = stage();
    const map = bakedMap(sim, 7);
    // Out of reach of the orb's own light.
    const beside = () => map.sample(node.pos.x + 4, node.pos.z).g;
    expect(beside()).toBeLessThan(0.01);
    after(1.45);
    frames(map, 7, 30);
    expect(beside()).toBeGreaterThan(0.1);
    after(1.6);
    frames(map, 7, 21);
    expect(beside()).toBeLessThan(0.01);
    frames(map, 7, 10);
    expect(map.data).toEqual(bakedMap(sim, 7).data);
  });

  it('leaves the other lights byte for byte as they were', () => {
    const lit = stage();
    const plain = stage();
    plain.room.cfg = { ...plain.room.cfg, decor: { theme: 'lab' } };
    expect(glowSources(plain.sim.rooms)).toHaveLength(glowSources(lit.sim.rooms).length - 1);
    expect(bakedMap(lit.sim, 7).data).toEqual(bakedMap(plain.sim, 7).data);
    for (const each of [lit, plain]) each.after(3);
    expect(bakedMap(lit.sim, 7).data).toEqual(bakedMap(plain.sim, 7).data);
  });
});

const compile = (material) => {
  const shader = {
    uniforms: {},
    vertexShader: THREE.ShaderLib.physical.vertexShader,
    fragmentShader: THREE.ShaderLib.physical.fragmentShader,
  };
  material.onBeforeCompile(shader, null);
  return shader;
};

describe('glow shader', () => {
  const MAPS = { albedo: null, normal: null, orm: null, emissive: null };

  it('starts from the named strengths, over an empty map', () => {
    const lab = createLabUniforms();
    expect([GLOW_ADD, GLOW_TINT]).toEqual([0.9, 0.6]);
    expect(lab.uGlowLook.value.toArray()).toEqual([GLOW_ADD, GLOW_TINT, 1]);
    expect([...lab.uGlowMap.value.image.data]).toEqual([0, 0, 0, 0]);
  });

  it('colours the floor, walls and benches before the output, and never the ceiling', () => {
    for (const maps of [false, true]) {
      const mats = createMaterials(TIERS.high);
      for (const key of ['floor', 'wall', 'block']) {
        if (maps) mats[key].userData.surfaceMaps = MAPS;
        const { fragmentShader, uniforms } = compile(mats[key]);
        expect(fragmentShader, key).toContain('uniform sampler2D uGlowMap;');
        for (const name of ['uGlowMap', 'uGlowXform', 'uGlowLook', 'uGlowRise']) expect(uniforms[name], name).toBe(mats.lab[name]);
        const hook = fragmentShader.indexOf('labGlow(vWPos, normalize(vWNorm), vLabStatic > 0.5)');
        expect(hook, key).toBeGreaterThan(0);
        expect(hook).toBeLessThan(fragmentShader.indexOf('#include <opaque_fragment>'));
        // So the panel's roll-off covers it too.
        expect(fragmentShader.indexOf('labPeak')).toBeGreaterThan(hook);
      }
      // The lamps' reflection goes on top, so the tint does not colour it.
      const floor = compile(mats.floor).fragmentShader;
      expect(floor.indexOf('labLamp +=')).toBeGreaterThan(floor.indexOf('labGlow(vWPos'));
      if (maps) mats.ceiling.userData.surfaceMaps = MAPS;
      expect(compile(mats.ceiling).fragmentShader).not.toContain('labGlow');
    }
  });

  it('takes the map whole only on floors and bench tops of the static lab, never on what moves or stands on it', () => {
    const mats = createMaterials(TIERS.high);
    for (const key of ['floor', 'wall', 'block']) {
      const { vertexShader, fragmentShader } = compile(mats[key]);
      // The lab's static geometry is instanced; the plain lift, which shares the block material, is not.
      expect(vertexShader, key).toMatch(/vLabStatic = 0\.0;\s*#ifdef USE_INSTANCING\s*vLabStatic = 1\.0;\s*#endif/);
      for (const source of [vertexShader, fragmentShader]) expect(source, key).toContain('varying float vLabStatic;');
      expect(fragmentShader, key).toContain('mapped && n.y > 0.5 ? 1.0 : mix(exp(-1.4 * p.y)');
      // Below the floor the map says nothing: the pits are lit by the coolant alone.
      expect(fragmentShader, key).toContain('if (p.y < -0.05) light = coolLight(p, n, uGlowTime);');
    }
    expect(compile(mats.ceiling).vertexShader).not.toContain('vLabStatic');
  });

  it('tints only the light a surface receives, not its own', () => {
    const fragment = compile(createMaterials(TIERS.high).wall).fragmentShader;
    expect(fragment).toContain('(outgoingLight - totalEmissiveRadiance) * ');
  });

  it('colours kit parts, metal and doors, with their own world position and normal', () => {
    const mats = createMaterials(TIERS.high);
    const patched = [
      ...['metal', 'metalDark', 'door'].map((key) => [key, mats[key]]),
      ['kit', applyGlow(createKitMaterial(), mats.lab)],
      ['instanced kit', applyGlow(createKitMaterial({ instancedAccent: true }), mats.lab)],
    ];
    for (const [name, material] of patched) {
      const { vertexShader, fragmentShader, uniforms } = compile(material);
      expect(uniforms.uGlowMap, name).toBe(mats.lab.uGlowMap);
      for (const source of [vertexShader, fragmentShader]) {
        expect(source, name).toContain('varying vec3 vGlowPos;');
        expect(source, name).toContain('varying vec3 vGlowNorm;');
      }
      // Instanced parts are placed by their instance matrix.
      expect(vertexShader, name).toContain('instanceMatrix * glowPos');
      expect(fragmentShader, name).toContain('labGlow(vGlowPos, normalize(vGlowNorm), false)');
      expect(material.customProgramCacheKey(), name).toContain('glow');
    }
    expect(mats.door.customProgramCacheKey()).toContain('panels-');
  });

  it('leaves kit materials without the uniforms as they were', () => {
    const plain = createKitMaterial();
    expect(compile(plain).fragmentShader).not.toContain('labGlow');
    expect(applyGlow(createKitMaterial(), createLabUniforms()).customProgramCacheKey()).not.toBe(plain.customProgramCacheKey());
  });

  it('follows the lab power the way the energy materials do', () => {
    const lab = createLabUniforms();
    const fx = new EndingFX({
      lightRig: {},
      mats: {
        ...Object.fromEntries(
          ['blue', 'blueDim', 'green', 'amber', 'purple', 'cyan', 'wireOn', 'wireOff', 'neon'].map((k) => [
            k,
            { color: new THREE.Color(), userData: { baseColor: new THREE.Color() } },
          ]),
        ),
        lab,
      },
      scene: { fog: { color: new THREE.Color(FOG_COLOR) }, background: new THREE.Color(FOG_COLOR) },
      shake: {},
      coneMats: {},
    });
    fx.start();
    fx.update(1 / 60, 0, 2);
    expect(lab.uGlowLook.value.z).toBeCloseTo(0.3);
    fx.reset();
    expect(lab.uGlowLook.value.toArray()).toEqual([GLOW_ADD, GLOW_TINT, 1]);
  });
});
