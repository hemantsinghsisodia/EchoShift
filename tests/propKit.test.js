import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial, KIT_KINDS } from '../src/render/PropKit.js';
import { KIT_CATALOG, planDecor, buildDecor, mulberry32 } from '../src/render/LabDecor.js';
import { energyShared } from '../src/render/EnergyMaterials.js';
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
    expect(fs.statSync(FILE).size).toBeLessThan(1024 * 1024);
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
