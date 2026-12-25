import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial, KIT_KINDS, KIT_MOTION } from '../src/render/PropKit.js';
import { KIT_CATALOG, planDecor, buildDecor, mulberry32 } from '../src/render/LabDecor.js';
import { energyShared } from '../src/render/EnergyMaterials.js';
import { EndingFX } from '../src/render/EndingFX.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { buildLab } from '../src/puzzle/LabLayout.js';

const FILE = 'public/models/lab_kit.glb';

const PUZZLE_NODES = [
  'door_post', 'door_header', 'door_leaf', 'door_post_state', 'door_header_state',
  'plate_base', 'plate_disc_state', 'plate_line_state',
  'console_body', 'console_screen_state', 'console_back_state', 'console_lever', 'console_button_state', 'console_segment',
  'laser_post_low', 'laser_post_tall', 'laser_header', 'laser_lens_state',
  'node_base', 'node_ring', 'node_orb',
  'furnace_base', 'furnace_grate', 'platform_deck',
  'trim_roundel', 'trim_stud', 'trim_bracket',
  'reactor_ring_outer', 'reactor_ring_outer_state', 'reactor_ring_mid', 'reactor_ring_inner', 'reactor_ring_inner_state',
  'reactor_crown',
  'clock_case', 'clock_hand', 'clock_ring_state',
  'window_frame', 'control_room', 'control_chair', 'control_plan_state',
  'dock_frame', 'dock_shell',
  'crane_rail', 'crane_trolley', 'crane_load', 'crane_beacon_state',
  'vault_frame', 'vault_jaw_side', 'vault_jaw_top', 'vault_strip_state',
  'skylight_collar', 'skylight_frame',
  'triad_plate', 'triad_rings', 'triad_strip_state',
  'fan_guard', 'fan_housing', 'fan_rotor',
];

const PROP_NODES = [
  'decor_pipe', 'decor_elbow', 'decor_cable', 'decor_rack', 'decor_console', 'decor_vent', 'decor_vent_fan',
  'decor_conduit', 'decor_placard', 'decor_crate', 'decor_canister', 'decor_pillar', 'decor_duct', 'decor_truss',
  'decor_ceiling_vent', 'decor_bank', 'decor_tanks', 'decor_display', 'decor_cabinet', 'decor_bench_unit',
  'decor_run_clamp', 'decor_run_flange', 'decor_run_elbow', 'decor_run_tee', 'decor_tray', 'decor_tray_rod',
  'decor_tray_end', 'decor_tray_bend', 'decor_tray_tie',
];

const parse = () =>
  new Promise((resolve, reject) => {
    const data = fs.readFileSync(FILE);
    const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    new GLTFLoader().parse(buffer, '', resolve, reject);
  });

let gltf;
let kit;

beforeAll(async () => {
  gltf = await parse();
  kit = createPropKit(gltf);
});

const boxOf = (name) => {
  const g = kit.geometry(name);
  g.computeBoundingBox();
  return g.boundingBox;
};

describe('lab kit file', () => {
  it('stays small', () => {
    expect(fs.statSync(FILE).size).toBeLessThan(1488 * 1024);
  });

  it('has every part', () => {
    for (const name of [...PUZZLE_NODES, ...PROP_NODES]) {
      expect(kit.has(name), name).toBe(true);
      expect(kit.geometry(name), name).not.toBeNull();
    }
  });

  it('keeps every prop inside its catalogue footprint, so props without collision stay out of the way', () => {
    const slack = 0.02;
    for (const [name, spec] of Object.entries(KIT_CATALOG)) {
      expect(kit.has(name), name).toBe(true);
      const { min, max } = boxOf(name);
      expect(min.x, name).toBeGreaterThanOrEqual(-spec.width / 2 - slack);
      expect(max.x, name).toBeLessThanOrEqual(spec.width / 2 + slack);
      expect(min.z, name).toBeGreaterThanOrEqual(-slack);
      expect(max.z, name).toBeLessThanOrEqual(spec.depth + slack);
      if (spec.slot === 'ceiling') {
        expect(min.y, name).toBeGreaterThanOrEqual(-spec.hang - slack);
        expect(max.y, name).toBeLessThanOrEqual(slack);
      } else {
        expect(min.y, name).toBeGreaterThanOrEqual(-slack);
        expect(max.y, name).toBeLessThanOrEqual(spec.top + slack);
      }
    }
  });

  it('closes the rack dial rings, so no side of them vanishes at an angle', () => {
    const g = kit.geometry('decor_rack');
    const position = g.getAttribute('position');
    const kind = g.getAttribute('aKind');
    const index = g.index?.array ?? [...Array(position.count).keys()];
    const [a, b, c] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    // Dial centres on the unit faces (decor_rack in tools/build_lab_kit.py).
    for (const [x, y] of [[-0.12, 0.621], [0.12, 0.621], [0.12, 1.291]]) {
      const faces = { out: 0, in: 0 };
      for (let i = 0; i < index.length; i += 3) {
        if (kind.getX(index[i]) !== KIT_KINDS.Kit_Brass) continue;
        a.fromBufferAttribute(position, index[i]);
        b.fromBufferAttribute(position, index[i + 1]);
        c.fromBufferAttribute(position, index[i + 2]);
        const at = a.clone().add(b).add(c).divideScalar(3);
        const radial = new THREE.Vector2(at.x - x, at.y - y);
        // Between the knob and the rim, proud of the unit's face.
        if (radial.length() < 0.055 || radial.length() > 0.095 || at.z < 0.215) continue;
        const normal = b.sub(a).cross(c.sub(a)).normalize();
        const lean = radial.normalize().dot(new THREE.Vector2(normal.x, normal.y));
        if (lean > 0.3) faces.out++;
        if (lean < -0.3) faces.in++;
      }
      // An outer wall and an inner wall, each two triangles a segment, of at least ten segments.
      expect(faces.out).toBeGreaterThanOrEqual(20);
      expect(faces.in).toBe(faces.out);
    }
  });

  it('keeps the vent fan inside its housing', () => {
    const at = kit.anchor('decor_vent_fan').position;
    const fan = boxOf('decor_vent_fan').clone().translate(at);
    const housing = boxOf('decor_vent');
    expect(fan.min.x).toBeGreaterThanOrEqual(housing.min.x);
    expect(fan.max.x).toBeLessThanOrEqual(housing.max.x);
    expect(fan.min.y).toBeGreaterThanOrEqual(housing.min.y);
    expect(fan.max.y).toBeLessThanOrEqual(housing.max.y);
    expect(fan.max.z).toBeLessThanOrEqual(KIT_CATALOG.decor_vent.depth);
  });

  it('keeps the door frame out of the doorway', () => {
    // Drawn as the left post: the doorway is toward +x.
    expect(boxOf('door_post').max.x).toBeLessThanOrEqual(0.15 + 1e-6);
    expect(boxOf('door_post_state').max.x).toBeLessThanOrEqual(0.15);
    const header = boxOf('door_header');
    expect(header.max.x - header.min.x).toBeLessThanOrEqual(2.4 + 1e-6);
  });

  it('keeps the plate low enough to walk over', () => {
    const { min, max } = boxOf('plate_base');
    expect(max.y).toBeLessThanOrEqual(0.1 + 1e-6);
    expect(Math.max(max.x, max.z, -min.x, -min.z)).toBeLessThanOrEqual(1 + 1e-6);
  });

  it('puts the laser lens at the height of the low beam, facing +x', () => {
    const beam = ROOM_CONFIGS.flatMap((c) => c.objects ?? []).find((o) => o.type === 'laser' && o.max[1] < 1);
    const at = kit.anchor('laser_lens_state').position;
    expect(at.y).toBeCloseTo((beam.min[1] + beam.max[1]) / 2, 2);
    expect(at.x).toBeGreaterThan(0.08);
    expect(Math.abs(at.z)).toBeLessThan(1e-6);
    // The head, and so the lens, is the top of the post.
    const top = boxOf('laser_post_low').max.y;
    expect(top).toBeGreaterThan(at.y + 0.1);
    expect(top).toBeLessThanOrEqual(0.44);
  });
});

describe('PropKit', () => {
  it('is nothing without a file, and answers null for unknown parts', () => {
    expect(createPropKit(null)).toBeNull();
    expect(createPropKit(undefined)).toBeNull();
    expect(kit.has('nope')).toBe(false);
    expect(kit.geometry('nope')).toBeNull();
    expect(kit.anchor('nope')).toBeNull();
  });

  it('gives cached geometry with a kind and baked shading per vertex', () => {
    const g = kit.geometry('decor_crate');
    expect(kit.geometry('decor_crate')).toBe(g);
    const n = g.getAttribute('position').count;
    expect(g.getAttribute('aKind').count).toBe(n);
    expect(g.getAttribute('aShade').count).toBe(n);
    // Vertex colour would multiply into the instance's accent colour, so it must be gone.
    expect(g.getAttribute('color')).toBeUndefined();
    const kinds = new Set(g.getAttribute('aKind').array);
    for (const name of ['Kit_Metal', 'Kit_Paint', 'Kit_Brass', 'Kit_Steel']) expect(kinds.has(KIT_KINDS[name]), name).toBe(true);
    const shade = g.getAttribute('aShade').array;
    expect(Math.min(...shade)).toBeGreaterThanOrEqual(0.3);
    expect(Math.max(...shade)).toBeLessThanOrEqual(1.0001);
    expect(Math.max(...shade) - Math.min(...shade)).toBeGreaterThan(0.2);
  });

  it('keeps parts in their own space and reports where to hang them', () => {
    // The orb is modelled about its centre; the node's height comes from the anchor, not the vertices.
    expect(boxOf('node_orb').getCenter(new THREE.Vector3()).length()).toBeLessThan(0.02);
    expect(kit.anchor('node_orb').position.y).toBeGreaterThan(1.2);
    expect(kit.anchor('node_ring').position.y).toBeCloseTo(kit.anchor('node_orb').position.y, 3);
    const lever = kit.anchor('console_lever');
    expect(lever.position.y).toBeGreaterThan(0.9);
    expect(Math.abs(lever.quaternion.x)).toBeGreaterThan(0.1);
  });
});

/** The shaders the kit material would compile. */
const compile = (mat) => {
  const shader = {
    uniforms: {},
    vertexShader: THREE.ShaderLib.physical.vertexShader,
    fragmentShader: THREE.ShaderLib.physical.fragmentShader,
  };
  mat.onBeforeCompile(shader, null);
  return shader;
};

describe('kit material', () => {
  it('reads the look from the kind and darkens it with the baked shading', () => {
    const { vertexShader, fragmentShader, uniforms } = compile(createKitMaterial());
    expect(vertexShader).toContain('attribute float aKind');
    expect(vertexShader).toContain('attribute float aShade');
    expect(fragmentShader).toContain('diffuseColor.rgb *= vShade');
    expect(fragmentShader).toContain('reflectedLight.indirectSpecular *= vShade');
    // The lab's power runs the screens, so they fail in the ending's blackout.
    expect(uniforms.uPower).toBe(energyShared.uPower);
    expect(uniforms.uTime).toBe(energyShared.uTime);
    expect(fragmentShader).toContain('uPower');
  });

  it('tints by the instance only when asked, with its own program', () => {
    const plain = createKitMaterial();
    const instanced = createKitMaterial({ instancedAccent: true });
    expect(compile(instanced).fragmentShader).toContain('vec3 accent = vColor.rgb');
    expect(compile(plain).fragmentShader).not.toContain('vColor.rgb');
    expect(instanced.customProgramCacheKey()).not.toBe(plain.customProgramCacheKey());
  });
});

describe('dressing from the kit', () => {
  const rooms = () => buildLab(ROOM_CONFIGS).rooms;

  it('draws every prop with the one shared material and the kit geometry', () => {
    const decor = buildDecor(gltf, rooms(), 'high');
    expect(decor.material.isMeshStandardMaterial).toBe(true);
    expect(decor.group.children.length).toBeGreaterThan(5);
    for (const mesh of decor.group.children) {
      expect(mesh.material, mesh.name).toBe(decor.material);
      expect(mesh.geometry.getAttribute('aShade'), mesh.name).toBeDefined();
    }
    decor.update(1.5);
  });

  it('puts grilles on the bare ceilings, sparsely', () => {
    let vents = 0;
    for (const room of buildLab(ROOM_CONFIGS).rooms) {
      const { cfg } = room;
      const ceiling = planDecor(room, KIT_CATALOG, mulberry32(cfg.id)).filter((p) => p.slot === 'ceiling');
      expect(ceiling.length, cfg.name).toBeLessThanOrEqual(Math.floor((cfg.w * cfg.d) / 40));
      vents += ceiling.filter((p) => p.name === 'decor_ceiling_vent').length;
    }
    expect(vents).toBeGreaterThan(5);
  });
});

/** Which machines move, and how (see the decor parts in tools/build_lab_kit.py). */
const MOVING = {
  decor_display: ['bar', 'wave'],
  decor_bank: ['bar', 'blink', 'needle', 'wave'],
  decor_bench_unit: ['blink', 'needle', 'wave'],
  decor_tanks: ['level', 'needle'],
  decor_cabinet: ['blink'],
  decor_rack: ['blink'],
  control_room: ['bar', 'wave'],
};
/** The openings of the screens that hold graph lines and bars: [left, right], [bottom, top]. */
const SCREENS = {
  decor_display: { x: [-0.875, 0.875], y: [0.085, 0.915] },
  decor_bank: { x: [-0.235, 0.235], y: [1.445, 1.815] },
  decor_bench_unit: { x: [-0.735, -0.465], y: [1.012, 1.182] },
};
const WAVES = {
  decor_display: [{ amplitude: 0.075, k: 8.6, width: 0.006 }, { amplitude: 0.135, k: 8.6, width: 0.011 }],
  decor_bank: [{ amplitude: 0.05, k: 21, width: 0.01 }],
  decor_bench_unit: [{ amplitude: 0.048, k: 30, width: 0.008 }],
};
/** Dial faces: their radius and centres. */
const DIALS = {
  decor_bank: { face: 0.078 * 0.79, at: [[-0.2, 1.03], [0, 1.03], [0.2, 1.03]] },
  decor_bench_unit: { face: 0.072 * 0.79, at: [[0, 1.06], [0.2, 1.06]] },
  decor_tanks: { face: 0.069, at: [[-0.31, 1.14]] },
};

/** The vertices of a part that move one way, with what the shader is given for each. */
const movingVertices = (name, motion) => {
  const g = kit.geometry(name);
  const [position, data, look] = ['position', 'aMotion', 'aKind'].map((n) => g.getAttribute(n));
  const out = [];
  for (let i = 0; i < position.count; i++) {
    if (Math.round(data.getX(i)) !== KIT_MOTION.kinds[motion]) continue;
    out.push({
      x: position.getX(i), y: position.getY(i), z: position.getZ(i),
      code: data.getX(i), a: data.getY(i), b: data.getZ(i), look: look.getX(i),
    });
  }
  return out;
};

const distinct = (values) => [...new Set(values.map((v) => v.toFixed(3)))];

describe('moving details on the wall machines', () => {
  it('marks only the machines, so the parts other code merges stay as they were', () => {
    const names = Object.fromEntries(Object.entries(KIT_MOTION.kinds).map(([name, code]) => [code, name]));
    for (const name of [...PUZZLE_NODES, ...PROP_NODES]) {
      const g = kit.geometry(name);
      const data = g.getAttribute('aMotion');
      if (!MOVING[name]) {
        expect(data, name).toBeUndefined();
        continue;
      }
      expect(data.count, name).toBe(g.getAttribute('position').count);
      const found = new Set();
      for (let i = 0; i < data.count; i++) {
        const code = Math.round(data.getX(i));
        if (code) found.add(names[code]);
        else expect([data.getX(i), data.getY(i), data.getZ(i)]).toEqual([0, 0, 0]);
      }
      expect([...found].sort(), name).toEqual(MOVING[name]);
    }
  });

  it('models the graph lines flat, and they stay inside their screens as they run', () => {
    for (const [name, waves] of Object.entries(WAVES)) {
      const vertices = movingVertices(name, 'wave');
      const amplitudes = distinct(vertices.map((v) => Math.abs(v.a))).sort();
      expect(amplitudes, name).toEqual(waves.map((w) => w.amplitude.toFixed(3)));
      for (const { amplitude, k, width } of waves) {
        const line = vertices.filter((v) => Math.abs(Math.abs(v.a) - amplitude) < 1e-3);
        const half = width / 2;
        const middles = [];
        for (const v of line) {
          expect((v.code - KIT_MOTION.kinds.wave) / 8).toBeCloseTo(half, 4);
          expect(v.b).toBeCloseTo(k, 2);
          expect(v.look).toBe(KIT_KINDS.Kit_Emissive);
          middles.push(v.y - Math.sign(v.a) * half);
        }
        // Flat: every vertex sits half a width above or below one height.
        const middle = middles[0];
        for (const m of middles) expect(m).toBeCloseTo(middle, 4);
        expect(line.some((v) => v.a > 0) && line.some((v) => v.a < 0)).toBe(true);
        // The furthest an edge gets: the crest, with the thickness the shader adds on the slopes.
        const reach = amplitude + half * Math.sqrt(1 + (amplitude * k) ** 2);
        const { x, y } = SCREENS[name];
        expect(middle - reach, name).toBeGreaterThan(y[0]);
        expect(middle + reach, name).toBeLessThan(y[1]);
        for (const v of line) {
          expect(v.x).toBeGreaterThan(x[0]);
          expect(v.x).toBeLessThan(x[1]);
        }
      }
      // Slow: a crest crosses a screen at a walking pace at most.
      for (const { k } of waves) {
        const speed = KIT_MOTION.wave.rate / k;
        expect(speed, name).toBeGreaterThan(0.05);
        expect(speed, name).toBeLessThan(0.25);
      }
    }
  });

  it('lets bars and the sight glass drop from their modelled height, never grow past it', () => {
    for (const [name, motion, count] of [['decor_display', 'bar', 6], ['decor_bank', 'bar', 4], ['decor_tanks', 'level', 1]]) {
      const vertices = movingVertices(name, motion);
      const tops = vertices.filter((v) => v.a > 0);
      const feet = vertices.filter((v) => v.a === 0);
      expect(tops.length, name).toBe(2 * count);
      expect(feet.length, name).toBe(2 * count);
      for (const top of tops) {
        const foot = feet.find((f) => Math.abs(f.x - top.x) < 1e-4 && Math.abs(f.z - top.z) < 1e-4 && Math.abs(f.y - (top.y - top.a)) < 1e-3);
        expect(foot, name).toBeDefined();
      }
      // Each moves by its own seed.
      expect(distinct(vertices.map((v) => v.b))).toHaveLength(count);
    }
    for (const { low, high } of [KIT_MOTION.bar, KIT_MOTION.level]) {
      expect(low).toBeGreaterThan(0);
      expect(high).toBeLessThanOrEqual(1);
      expect(low).toBeLessThan(high);
    }
    expect(KIT_MOTION.level.period).toBeCloseTo(20, 0);
  });

  it('turns every dial needle about its own centre, within the face', () => {
    for (const [name, { face, at }] of Object.entries(DIALS)) {
      const used = new Set();
      for (const v of movingVertices(name, 'needle')) {
        const dial = at.findIndex(([x, y]) => Math.hypot(v.x - v.a - x, v.y - v.b - y) < 1e-3);
        expect(dial, name).toBeGreaterThanOrEqual(0);
        used.add(dial);
        // Turning keeps the length, so this holds through any swing.
        expect(Math.hypot(v.a, v.b)).toBeLessThan(face);
      }
      expect(used.size, name).toBe(at.length);
    }
    expect(KIT_MOTION.needle.swing).toBeLessThanOrEqual((14 * Math.PI) / 180 + 1e-9);
  });

  it('blinks only a few small lamps, never a whole screen', () => {
    const seeds = [];
    for (const name of Object.keys(MOVING).filter((n) => MOVING[n].includes('blink'))) {
      const vertices = movingVertices(name, 'blink');
      expect(vertices.length, name).toBeLessThanOrEqual(12);
      for (const seed of distinct(vertices.map((v) => v.b))) {
        const lamp = vertices.filter((v) => v.b.toFixed(3) === seed);
        const span = (axis) => Math.max(...lamp.map((v) => v[axis])) - Math.min(...lamp.map((v) => v[axis]));
        expect(lamp, name).toHaveLength(4);
        expect(span('x'), name).toBeLessThanOrEqual(0.22);
        expect(span('y'), name).toBeLessThanOrEqual(0.05);
        seeds.push(seed);
      }
      for (const v of vertices) expect(v.look).toBe(KIT_KINDS.Kit_Emissive);
    }
    expect(seeds).toHaveLength(7);
    expect(new Set(seeds).size).toBe(7);
  });

  it('moves them in the vertex shader, by as much as the lab has power to spare', () => {
    const { vertexShader, fragmentShader, uniforms } = compile(createKitMaterial({ instancedAccent: true }));
    expect(vertexShader).toContain('attribute vec3 aMotion');
    expect(vertexShader).toContain('gl_InstanceID');
    expect(uniforms.uPower).toBe(energyShared.uPower);
    // Every movement goes through the one offset, which the power scales down to nothing.
    const { still } = KIT_MOTION;
    expect(vertexShader).toContain(`float drive = max(uPower - ${still.toFixed(4)}, 0.0) / ${(1 - still).toFixed(4)};`);
    expect(vertexShader.match(/transformed\S* *[-+*]?= .*$/gm)).toEqual(['transformed.xy += drive * shift;']);
    expect(fragmentShader).toContain('vLevel * uPower * uPower');
  });

  it('has them all still once the ending has shut the lab down', () => {
    const color = () => ({ color: new THREE.Color(), userData: { baseColor: new THREE.Color() } });
    const keys = ['blue', 'blueDim', 'green', 'amber', 'purple', 'cyan', 'wireOn', 'wireOff', 'neon'];
    const fx = new EndingFX({
      lightRig: {},
      mats: Object.fromEntries(keys.map((k) => [k, color()])),
      scene: { fog: { color: new THREE.Color() }, background: new THREE.Color() },
      shake: {},
      coneMats: {},
    });
    fx.start();
    // The dark beat, then the red emergency lighting.
    for (const elapsed of [2, 6]) {
      fx.update(1 / 60, 0, elapsed, false);
      expect(energyShared.uPower.value).toBeLessThanOrEqual(KIT_MOTION.still);
    }
    fx.reset();
    expect(energyShared.uPower.value).toBe(1);
  });

  it('keeps blinking slow and soft, and the screens all but steady', () => {
    const { blink, screen, bar, needle } = KIT_MOTION;
    expect(blink.hz[0]).toBeGreaterThanOrEqual(0.2);
    expect(blink.hz[1]).toBeLessThanOrEqual(0.6);
    expect(blink.low).toBeGreaterThanOrEqual(0.35);
    expect(screen.flicker).toBeLessThanOrEqual(0.05);
    for (const rate of [...bar.rates, ...needle.rates]) expect(rate / (2 * Math.PI)).toBeLessThan(1);
  });
});
