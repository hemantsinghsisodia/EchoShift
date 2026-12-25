import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { KINDS } from '../src/render/LabSurfaces.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { createMaterials, stateMaterial, useSurfaceMaps, PANEL_PEAK, LAMP_GLOW } from '../src/render/Materials.js';
import { TIERS } from '../src/render/Quality.js';
import { buildLab } from '../src/puzzle/LabLayout.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { createGeometries } from '../src/render/Geometries.js';
import { Simulation } from '../src/core/Simulation.js';
import { LabEnvironment } from '../src/render/LabEnvironment.js';
import { planDecor, KIT_CATALOG, mulberry32, decorFootprint } from '../src/render/LabDecor.js';
import { createObjectView, createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { createEnergyMaterials } from '../src/render/EnergyMaterials.js';
import { COLORS } from '../src/core/config.js';
import { LASER_CORE } from '../src/render/LaserViews.js';
import { SmoothSSAOEffect, aoBlurRow, BLOOM_THRESHOLD, useValueThreshold, useHalfResLuminance } from '../src/render/PostFX.js';
import { BloomEffect, SSAOEffect } from 'postprocessing';
import { bakeLabMap, createLabUniforms } from '../src/render/LabMap.js';
import { GlowMap } from '../src/render/GlowMap.js';

/** The fragment shader a material would compile, with or without surface maps. */
const fragmentOf = (mat, maps) => {
  if (maps) mat.userData.surfaceMaps = { albedo: null, normal: null, orm: null, emissive: null };
  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
  mat.onBeforeCompile(shader, null);
  return shader.fragmentShader;
};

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

/** The vertex shader a material would compile. */
const vertexOf = (mat) => {
  const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
  mat.onBeforeCompile(shader, null);
  return shader.vertexShader;
};

const dirSize = (dir) => fs.readdirSync(dir).reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0);

describe('surface textures', () => {
  it('ships every surface map it loads, and no unused ones', () => {
    expect(Object.keys(KINDS).sort()).toEqual(['ceiling', 'floor', 'plate', 'wall']);
    for (const [kind, maps] of Object.entries(KINDS)) {
      // The walls' plates read their colour alone; the benches still take the whole wall set.
      expect(maps, kind).toEqual(kind === 'plate' ? ['albedo'] : ['albedo', 'normal', 'orm']);
      for (const map of maps) {
        for (const size of ['1k', '512']) {
          const file = `public/textures/${kind}_${map}_${size}.webp`;
          expect(fs.existsSync(file), file).toBe(true);
        }
      }
    }
    expect(fs.readdirSync('public/textures').filter((f) => f.includes('emissive'))).toEqual([]);
    expect(dirSize('public/textures') + dirSize('public/models')).toBeLessThan(3 * 1024 * 1024);
  });
});

describe('ceiling lamps', () => {
  it('fits lamps inside every room without overlaps', () => {
    const { rooms } = buildLab(ROOM_CONFIGS);
    expect(rooms).toHaveLength(9);
    for (const room of rooms) {
      const { minX, maxX, minZ, maxZ } = room.bounds;
      const lamps = ceilingPanels(room.bounds);
      expect(lamps.length, room.cfg.name).toBeGreaterThanOrEqual(1);
      lamps.forEach((a, i) => {
        expect(a.w, room.cfg.name).toBeGreaterThan(0.5);
        expect(a.d, room.cfg.name).toBeGreaterThan(0.5);
        expect(a.x - a.w / 2, room.cfg.name).toBeGreaterThanOrEqual(minX + 0.6 - 1e-9);
        expect(a.x + a.w / 2, room.cfg.name).toBeLessThanOrEqual(maxX - 0.6 + 1e-9);
        expect(a.z - a.d / 2, room.cfg.name).toBeGreaterThanOrEqual(minZ + 0.6 - 1e-9);
        expect(a.z + a.d / 2, room.cfg.name).toBeLessThanOrEqual(maxZ - 0.6 + 1e-9);
        for (const b of lamps.slice(i + 1)) {
          const apart = Math.abs(a.x - b.x) >= (a.w + b.w) / 2 || Math.abs(a.z - b.z) >= (a.d + b.d) / 2;
          expect(apart, `${room.cfg.name} lamps overlap`).toBe(true);
        }
      });
    }
    expect(ceilingPanels({ minX: -10, maxX: 10, minZ: -8, maxZ: 8 }).length).toBeGreaterThanOrEqual(6);
  });

  it('shrinks the lamp to fit a small room', () => {
    const [lamp] = ceilingPanels({ minX: 0, maxX: 3, minZ: 0, maxZ: 2.4 });
    expect(lamp.w).toBeCloseTo(1.8);
    expect(lamp.d).toBeCloseTo(1.2);
  });
});

describe('bright materials', () => {
  it('is bright even without textures', () => {
    for (const tier of [null, TIERS.ultra]) {
      const mats = createMaterials(tier);
      for (const key of ['wall', 'floor', 'ceiling']) {
        const { r, g, b } = mats[key].color;
        expect(Math.min(r, g, b), key).toBeGreaterThan(0.3);
      }
      const dark = mats.metalDark.color;
      expect(Math.max(dark.r, dark.g, dark.b)).toBeLessThan(0.08);
    }
  });

  it('switches to the texture tint when the surface maps arrive', () => {
    const mats = createMaterials(TIERS.high);
    const flat = mats.wall.color.getHex();
    useSurfaceMaps(mats.wall, { albedo: null, normal: null, orm: null, emissive: null });
    expect(mats.wall.color.getHex()).toBe(mats.wall.userData.mapTint);
    expect(mats.wall.color.getHex()).not.toBe(flat);
    expect(mats.wall.userData.surfaceMaps).toBeTruthy();
  });

  it('draws skirting, rail and contact shading in the wall shader only', () => {
    for (const maps of [false, true]) {
      expect(fragmentOf(createMaterials(TIERS.high).wall, maps)).toContain('#define LAB_WALL_TRIM');
      expect(fragmentOf(createMaterials(TIERS.high).floor, maps)).not.toContain('#define LAB_WALL_TRIM');
    }
    const mats = createMaterials(TIERS.low);
    expect(mats.wall.customProgramCacheKey()).not.toBe(mats.floor.customProgramCacheKey());
    expect(mats.wall.customProgramCacheKey()).toContain('trim');
  });

  it('keeps lit panels under the bloom threshold, so white walls never glow', () => {
    for (const maps of [false, true]) {
      const mats = createMaterials(TIERS.high);
      for (const key of ['wall', 'floor', 'ceiling']) {
        const fragment = fragmentOf(mats[key], maps);
        // After the colour is written out, so that a floor reflection added before it is covered too.
        expect(fragment.indexOf('labPeak'), key).toBeGreaterThan(fragment.indexOf('#include <opaque_fragment>'));
      }
    }
    expect(PANEL_PEAK).toBeLessThan(BLOOM_THRESHOLD);
  });
});

describe('lab geometry', () => {
  /** Enough of a canvas for the room signs. */
  const fakeDocument = { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }) }) };

  it('hangs the lamps in every room and keeps light shafts to the escape chamber', () => {
    vi.stubGlobal('document', fakeDocument);
    try {
      const sim = new Simulation();
      const lab = buildLabGeometry(sim, createMaterials(TIERS.high), createGeometries());
      const lamps = sim.rooms.reduce((n, room) => n + ceilingPanels(room.bounds).length, 0) + sim.corridors.length;
      expect(lab.meshes.fixtures.count).toBe(lamps);
      for (const info of lab.roomInfo) {
        expect(info.cones.length, info.room.cfg.name).toBe(info.room.kind === 'escape' ? 1 : 0);
        expect(info.lights).toHaveLength(3);
        for (const light of info.lights) expect(light.color.getHex()).toBe(0xfff6ea);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('light anchors and ceiling dressing', () => {
  const fakeDocument = { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }) }) };

  it('never puts a light against a wall or block that reaches up to it', () => {
    vi.stubGlobal('document', fakeDocument);
    try {
      const lab = buildLabGeometry(new Simulation(), createMaterials(TIERS.high), createGeometries());
      for (const { room, lights } of lab.roomInfo) {
        for (const { pos } of lights) {
          const tall = [...room.geometry.walls, ...room.geometry.blocks].filter((b) => b.max[1] > pos.y - 1);
          for (const b of tall) {
            const gap = Math.hypot(Math.max(b.min[0] - pos.x, 0, pos.x - b.max[0]), Math.max(b.min[2] - pos.z, 0, pos.z - b.max[2]));
            expect(gap, `${room.cfg.name} light at ${pos.x},${pos.z}`).toBeGreaterThanOrEqual(1);
          }
          expect(pos.x).toBeGreaterThan(room.bounds.minX);
          expect(pos.x).toBeLessThan(room.bounds.maxX);
          expect(pos.z).toBeGreaterThan(room.bounds.minZ);
          expect(pos.z).toBeLessThan(room.bounds.maxZ);
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps ceiling dressing off the lamp faces', () => {
    let ceilingPieces = 0;
    for (const room of new Simulation().rooms) {
      const { cfg } = room;
      const lamps = ceilingPanels({ minX: -cfg.w / 2, maxX: cfg.w / 2, minZ: -cfg.d / 2, maxZ: cfg.d / 2 });
      for (const p of planDecor(room, KIT_CATALOG, mulberry32(cfg.id))) {
        if (p.slot !== 'ceiling') continue;
        ceilingPieces++;
        const box = decorFootprint(p, KIT_CATALOG[p.name]);
        for (const l of lamps) {
          const clear = box.minX >= l.x + l.w / 2 || box.maxX <= l.x - l.w / 2 || box.minZ >= l.z + l.d / 2 || box.maxZ <= l.z - l.d / 2;
          expect(clear, `${cfg.name} ${p.name} covers a lamp`).toBe(true);
        }
      }
    }
    // The dressing moves aside; it does not vanish.
    expect(ceilingPieces).toBeGreaterThan(10);
  });
});

describe('readable hazards and objectives', () => {
  const viewCtx = () => ({ mats: createMaterials(TIERS.high), geos: createGeometries(), energy: createEnergyMaterials(COLORS), ...createNodeConeMaterials() });
  const amber = new THREE.Color(COLORS.amber);

  it('marks objectives in amber', () => {
    const mats = createMaterials(TIERS.high);
    expect(COLORS.amber).toBe(0xffb020);
    expect(mats.amber).toBeDefined();
    expect(stateMaterial(mats, 'objective')).toBe(mats.amber);
  });

  it('shows the closed exit door in amber', () => {
    const exit = new Simulation().rooms[0].objects.find((o) => o.role === 'exit');
    const ctx = viewCtx();
    const view = createObjectView(exit, ctx);
    view.update(0, 1, 1 / 60);
    for (const m of view.indicators) expect(m.material).toBe(ctx.mats.amber);
  });

  it('shows a ready energy node, its core and its light in amber', () => {
    const node = new Simulation().rooms[0].nodes.find((n) => n.objective);
    node.enabled = true;
    const ctx = viewCtx();
    const view = createObjectView(node, ctx);
    view.update(0, 1, 1 / 60);
    for (const part of [view.ring, view.cage, view.cage2]) expect(part.material).toBe(ctx.mats.amber);
    expect(view.core.material.uniforms.uColor.value.getHex()).toBe(amber.getHex());
    expect(view.cone.material.uniforms.uColor.value.getHex()).toBe(amber.getHex());
  });

  it('never draws lasers, node lights or furnaces with additive blending', () => {
    const sim = new Simulation();
    const lasers = sim.rooms.flatMap((r) => r.lasers);
    const sheet = lasers.find((l) => l.box.max[1] - l.box.min[1] > 0.6);
    const beam = lasers.find((l) => l.box.max[1] - l.box.min[1] <= 0.6);
    const node = sim.rooms[0].nodes[0];
    const furnace = sim.rooms.flatMap((r) => r.objects).find((o) => o.constructor.name === 'EchoFurnace');
    for (const obj of [sheet, beam, node, furnace]) {
      expect(obj).toBeDefined();
      createObjectView(obj, viewCtx()).group.traverse((o) => {
        if (o.isMesh) expect(o.material.blending, obj.constructor.name).not.toBe(THREE.AdditiveBlending);
      });
    }
  });
});

describe('ambient occlusion on pale walls', () => {
  it('shows a smoothed copy of the occlusion, so sampling speckle does not dirty the walls', () => {
    const ao = new SmoothSSAOEffect(new THREE.PerspectiveCamera(), new THREE.Texture(), { resolutionScale: 0.5 });
    ao.setSize(800, 600);
    const targets = [];
    ao.update({ setRenderTarget: (t) => targets.push(t), render() {}, capabilities: {} }, { texture: null }, 0);
    const shown = ao.uniforms.get('aoBuffer').value;
    expect(shown).not.toBe(ao.renderTarget.texture);
    expect(targets.at(-1).texture).toBe(shown);
    // The depth-aware upsample addresses texels by the buffer's size, so the copy must match it.
    expect([targets.at(-1).width, targets.at(-1).height]).toEqual([ao.renderTarget.width, ao.renderTarget.height]);
    expect(ao.renderTarget.width).toBe(400);
  });

  // The library only asks for the float-target extensions.
  const renderer = { getContext: () => ({ getExtension: () => true }) };
  const gameCamera = () => new THREE.PerspectiveCamera(75, 2, 0.05, 160);

  it('smooths by depth, and keeps each texel its view depth beside its occlusion', () => {
    const camera = gameCamera();
    const ao = new SmoothSSAOEffect(camera, new THREE.Texture(), { resolutionScale: 0.5 });
    ao.setSize(800, 600);
    ao.initialize(renderer, false, THREE.HalfFloatType);

    const shown = ao.uniforms.get('aoBuffer').value;
    expect(shown.type).toBe(THREE.HalfFloatType);
    expect([shown.minFilter, shown.magFilter]).toEqual([THREE.NearestFilter, THREE.NearestFilter]);
    const depth = ao.uniforms.get('normalDepthBuffer').value;
    expect(depth).toBeTruthy();
    const { uniforms } = ao.blurRows.fullscreenMaterial;
    expect(uniforms.normalDepthBuffer.value).toBe(depth);
    expect(uniforms.cameraNearFar.value.toArray()).toEqual([0.05, 160]);
    ao.mainCamera = new THREE.PerspectiveCamera(75, 2, 0.1, 50);
    expect(uniforms.cameraNearFar.value.toArray()).toEqual([0.1, 50]);
  });

  it('upsamples by depth instead of taking one texel, and otherwise keeps the library shader', () => {
    const camera = gameCamera();
    const shader = new SmoothSSAOEffect(camera, new THREE.Texture(), { resolutionScale: 0.5 }).getFragmentShader();
    const library = new SSAOEffect(camera, new THREE.Texture(), { resolutionScale: 0.5 }).getFragmentShader();
    // Fails if a library update moves the chunk that is replaced.
    expect(shader).not.toContain('aoNearest');
    expect(shader).toContain('texelFetch(aoBuffer');
    // A lowp sampler may not hold a view depth.
    expect(shader).toContain('uniform mediump sampler2D aoBuffer;');
    // Tinting by luminance and intensity, and the output alpha, are the library's own.
    const tail = (s) => s.slice(s.indexOf('float l=luminance'));
    expect(tail(library).length).toBeGreaterThan(100);
    expect(tail(shader)).toBe(tail(library));
  });

  it('keeps the farthest depth of each 2x2 block, so a narrow slot stays in the half-resolution depth', () => {
    const { fragmentShader } = new SmoothSSAOEffect(gameCamera(), new THREE.Texture(), { resolutionScale: 0.5 }).depthDownsamplingPass.fullscreenMaterial;
    // Fails if a library update moves the line that is replaced.
    expect(fragmentShader).not.toContain('index=findBestDepth(d)');
    expect(fragmentShader).toContain('if(d[i]>d[index])index=i;');
  });

  it('also compares the upsample with the pixel-centre depth when the tier has one', () => {
    const centreDepth = new THREE.DepthTexture(4, 4);
    const ao = new SmoothSSAOEffect(gameCamera(), new THREE.Texture(), { resolutionScale: 0.5, depthAwareUpsampling: true, centreDepth });
    expect(ao.defines.has('AO_CENTRE_DEPTH')).toBe(true);
    expect(ao.uniforms.get('aoCentreDepth').value).toBe(centreDepth);
    expect(ao.getFragmentShader()).toContain('getViewZ(texture2D(aoCentreDepth, uv).r)');
    const plain = new SmoothSSAOEffect(gameCamera(), new THREE.Texture(), { resolutionScale: 0.5, depthAwareUpsampling: true });
    expect(plain.defines.has('AO_CENTRE_DEPTH')).toBe(false);
  });

  it('runs at full resolution too', () => {
    const ao = new SmoothSSAOEffect(gameCamera(), new THREE.Texture(), { resolutionScale: 1, depthAwareUpsampling: false });
    ao.setSize(800, 600);
    ao.initialize(renderer, false, THREE.HalfFloatType);
    expect([ao.uniforms.get('aoBuffer').value.image.width, ao.renderTarget.width]).toEqual([800, 800]);
    expect(ao.defines.has('DEPTH_AWARE_UPSAMPLING')).toBe(false);
  });

  describe('depth weighting of the blur', () => {
    const near = 0.05;
    const far = 160;
    /** The depth buffer's value for a view depth: linear on screen across a flat surface. */
    const raw = (z) => (far / (far - near)) * (1 - near / z);
    const metres = (z) => (z * z * (far - near)) / (near * far);
    /** The occlusion the middle of five texels comes out with. */
    const blur = (ao, depths) => aoBlurRow(ao, depths.map(raw), metres(depths[2]), depths[2]);

    it('averages all the taps of a flat surface, however steeply it is seen', () => {
      const ao = [0, 0.1, 0.2, 0.3, 0.4];
      expect(blur(ao, [1, 1, 1, 1, 1])).toBeCloseTo(0.2, 10);
      // A floor 10 m away, 17 cm deeper from each AO texel to the next; a half-resolution depth texel samples up to a
      // quarter of a texel off its centre.
      const step = raw(10.17) - raw(10);
      const floor = [-2, -1, 0, 1, 2].map((i) => raw(10) + i * step);
      expect(aoBlurRow(ao, floor, metres(10), 10)).toBeCloseTo(0.2, 3);
      const jittered = floor.map((v, i) => v + [0.25, -0.25, 0, 0.25, -0.25][i] * step);
      expect(Math.abs(aoBlurRow(ao, jittered, metres(10), 10) - 0.2)).toBeLessThan(0.03);
    });

    it('keeps a frame 2 cm in front of the wall at 1 m and the wall behind it apart', () => {
      expect(blur([0, 0, 0.6, 0.6, 0.6], [1, 1, 1.02, 1.02, 1.02])).toBeCloseTo(0.6, 1);
      expect(blur([0.6, 0.6, 0, 0, 0], [1.02, 1.02, 1, 1, 1])).toBeLessThan(0.03);
    });

    it('keeps the occlusion where two walls meet', () => {
      expect(blur([0.5, 0.5, 0.5, 0.5, 0.5], [0.96, 0.98, 1, 0.98, 0.96])).toBeCloseTo(0.5, 5);
    });

    it('leaves a slot or bar up to two texels wide unoccluded, which half resolution would draw as dashes', () => {
      const full = [0.5, 0.5, 0.5, 0.5, 0.5];
      expect(blur(full, [1, 1, 1.02, 1, 1])).toBe(0);
      expect(blur(full, [1, 1, 1.02, 1.02, 1])).toBeLessThan(0.05);
      expect(blur(full, [1.02, 1.02, 1, 1.02, 1.02])).toBe(0);
      // Three texels wide is enough to be sampled along its whole length.
      expect(blur(full, [1, 1.02, 1.02, 1.02, 1])).toBeCloseTo(0.5, 5);
      // The second pass works on 1/z, which falls with distance.
      expect(aoBlurRow(full, [1, 1, 1.02, 1, 1].map((z) => 1 / z), -(1.02 ** 2), 1.02)).toBe(0);
    });
  });
});

describe('reflections and power', () => {
  it('dims reflections with the power and restores them exactly', () => {
    const env = Object.create(LabEnvironment.prototype);
    Object.assign(env, { scene: { environmentIntensity: 0.75 }, bound: [], target: null });
    const materials = [{ envMapIntensity: 0.5 }, { envMapIntensity: 0.9 }];
    env.bind(materials);
    env.bind(materials);
    for (let i = 0; i < 3; i++) {
      env.setPower(0.02);
      expect(env.scene.environmentIntensity).toBeCloseTo(0.015, 10);
      expect(materials[0].envMapIntensity).toBeCloseTo(0.01, 10);
      expect(materials[1].envMapIntensity).toBeCloseTo(0.018, 10);
      env.setPower(1);
      expect(env.scene.environmentIntensity).toBe(0.75);
      expect(materials.map((m) => m.envMapIntensity)).toEqual([0.5, 0.9]);
    }
  });
});

describe('baked contact and lamp map', () => {
  const sim = new Simulation();
  const map = bakeLabMap(sim.rooms, sim.corridors);
  const room = sim.rooms[5];
  const at = (x, z) => map.sample(room.origin.x + x, room.origin.z + z);

  it('marks the floor beside walls and under benches, and leaves open floor and doorways clear', () => {
    expect(at(-9.75, 6).walls).toBeGreaterThan(0.3);
    expect(at(0, 5).walls).toBeLessThan(0.05);
    // The inner wall's doorway has only a lintel above it.
    expect(at(0, -5).walls).toBeLessThan(0.15);
    expect(at(4, 1.5).blocks).toBeGreaterThan(0.85);
    expect(at(4, 4).blocks).toBeLessThan(0.05);
  });

  it('lays out the ceiling lamps for the floor to reflect', () => {
    const lamps = ceilingPanels(room.bounds);
    for (const lamp of lamps) expect(map.sample(lamp.x, lamp.z).lamps).toBeGreaterThan(0.8);
    expect(map.sample((lamps[0].x + lamps[1].x) / 2, lamps[0].z).lamps).toBeLessThan(0.1);
  });
});

describe('depth on the pale surfaces', () => {
  it('draws panel seams and contact shading with and without the surface maps, on the lowest tier too', () => {
    for (const tier of [TIERS.low, TIERS.high]) {
      for (const maps of [false, true]) {
        const mats = createMaterials(tier);
        for (const key of ['wall', 'floor', 'ceiling', 'block']) {
          // The walls' plates have their own seams, of mixed widths (WallPlates).
          const seams = key === 'wall' ? 'labSeamU(puv.x)' : 'labSeamAxis(puv.x';
          expect(fragmentOf(mats[key], maps), `${tier.name} ${key} seams`).toContain(seams);
        }
        for (const key of ['wall', 'floor', 'block']) {
          expect(fragmentOf(mats[key], maps), `${tier.name} ${key} contact`).toContain('labMapAt(');
        }
      }
    }
  });

  it('hangs a cornice from the top of each wall, whatever the room height', () => {
    const mats = createMaterials(TIERS.low);
    expect(vertexOf(mats.wall)).toContain('vLabTop = (modelMatrix * instanceMatrix * vec4(0.0, 0.5, 0.0, 1.0)).y');
    expect(fragmentOf(mats.wall, false)).toContain('#define LAB_CORNICE');
    expect(fragmentOf(mats.wall, false)).toContain('vLabTop - ');
    for (const key of ['floor', 'ceiling', 'block']) expect(fragmentOf(createMaterials(TIERS.low)[key], false)).not.toContain('#define LAB_CORNICE');

    // The walls the cornice hangs from reach the ceiling in every room height and in the corridors.
    const { lab } = buildStubbedLab();
    const m = new THREE.Matrix4();
    const tops = new Set();
    for (let i = 0; i < lab.meshes.walls.count; i++) {
      lab.meshes.walls.getMatrixAt(i, m);
      tops.add(Number((m.elements[13] + m.elements[5] / 2).toFixed(2)));
    }
    for (const h of [3.6, 5, 6, 7]) expect(tops, `walls up to ${h}`).toContain(h);
  });

  it('gives benches a charcoal base strip', () => {
    const fragment = fragmentOf(createMaterials(TIERS.low).block, false);
    expect(fragment).toContain('#define LAB_BASE_TRIM');
    expect(fragment).not.toContain('#define LAB_WALL_TRIM');
  });

  it('takes no mirror highlights from the point lights on the floor', () => {
    for (const maps of [false, true]) {
      expect(fragmentOf(createMaterials(TIERS.high).floor, maps)).toContain('reflectedLight.directSpecular *= 0.00');
    }
  });
});

describe('ceiling lamps as the light source', () => {
  it('glow white, yet are kept out of the bloom by their zero alpha', () => {
    const { sim, mats, lab } = buildStubbedLab();
    // Enough to read as white, little enough for MSAA: at 5.5 a quarter-covered edge pixel still tone-mapped to white.
    expect(LAMP_GLOW).toBeGreaterThanOrEqual(2.5);
    expect(LAMP_GLOW).toBeLessThanOrEqual(3);
    expect(lab.meshes.lamps.material).toBe(mats.lamp);
    expect(lab.meshes.lamps.count).toBe(sim.rooms.reduce((n, r) => n + ceilingPanels(r.bounds).length, 0) + sim.corridors.length);
    // NoBlending keeps three from forcing alpha to 1.
    expect(mats.lamp.blending).toBe(THREE.NoBlending);
    expect(mats.lamp.opacity).toBe(0);
    expect(mats.lamp.transparent).toBe(false);

    const full = new BloomEffect({ luminanceThreshold: BLOOM_THRESHOLD });
    useValueThreshold(full);
    // Not 0.5: MSAA gives a partly covered lamp-edge pixel an alpha in between, and it must not bloom either.
    expect(full.luminanceMaterial.fragmentShader).toContain('step(0.99,texel.a)');
    useHalfResLuminance(full);
    expect(full.luminanceMaterial.fragmentShader).toContain('step(0.99,t.a)');
  });
});

describe('pits against a pale sky', () => {
  it('closes the sides of a pit right up to the room walls, and lets it fall into shadow', () => {
    const mats = createMaterials(TIERS.high);
    const { sim, lab } = buildStubbedLab(mats);
    const pits = sim.rooms.flatMap((r) => r.geometry.pits);
    expect(pits.length).toBeGreaterThan(0);
    const m = new THREE.Matrix4();
    const boxes = Array.from({ length: lab.meshes.walls.count }, (_, i) => {
      lab.meshes.walls.getMatrixAt(i, m);
      const e = m.elements;
      return { x: e[12], y1: e[13] + e[5] / 2, y0: e[13] - e[5] / 2, z: e[14] };
    });
    for (const p of pits) {
      // No floor slab runs along the sides, so these walls have to reach floor level themselves.
      for (const x of [p.min[0] - 0.1, p.max[0] + 0.1]) {
        const side = boxes.find((b) => Math.abs(b.x - x) < 1e-3 && Math.abs(b.z - (p.min[2] + p.max[2]) / 2) < 1e-3);
        expect(side.y1).toBeCloseTo(0, 5);
      }
    }
    expect(fragmentOf(mats.wall, false)).toContain('if (vWPos.y < -0.01)');
  });
});

describe('lasers on pale walls', () => {
  const viewCtx = () => ({ mats: createMaterials(TIERS.high), geos: createGeometries(), energy: createEnergyMaterials(COLORS), ...createNodeConeMaterials() });
  const lasers = new Simulation().rooms.flatMap((r) => r.lasers);
  const tall = (l) => l.box.max[1] - l.box.min[1] > 0.6;

  it('draws the sheet as a grid of thin wires, never additive, with almost clear cells', () => {
    const view = createObjectView(lasers.find(tall), viewCtx());
    const sheet = view.beams[0];
    expect(sheet.material.blending).toBe(THREE.NormalBlending);
    expect(sheet.material.uniforms.uSize.value.x).toBeGreaterThan(1);
    expect(sheet.material.uniforms.uCells.value.x).toBeGreaterThan(3);
    expect(sheet.material.uniforms.uCells.value.y).toBeGreaterThan(3);
    expect(sheet.material.fragmentShader).toContain('fwidth(');
    expect(sheet.material.fragmentShader).toContain('0.04');
  });

  it('colours the floor under a beam, and stops when the beam goes out', () => {
    const sim = new Simulation();
    // The sheet in room 3's doorway and the low beam across room 6, each with no other red light near.
    for (const laser of [sim.rooms[2].byId.grid, sim.rooms[5].byId.l3]) {
      const { index } = laser.room;
      const glow = new GlowMap(sim.rooms, createLabUniforms());
      const x = (laser.box.min[0] + laser.box.max[0]) / 2;
      const z = laser.box.max[2] + 0.4;
      glow.update(index, 0);
      expect(glow.sample(x, z).r).toBeGreaterThan(0.2);
      laser.active = false;
      for (let i = 0; i < 60; i++) glow.update(index, 1 / 60);
      expect(glow.sample(x, z).r).toBeLessThan(0.01);
      // The glow map replaces the painted strip the view used to lay on the floor.
      expect(createObjectView(laser, viewCtx()).group.getObjectByName('laserSheen')).toBeUndefined();
    }
  });

  /** A sheet, and a low beam's halo and solid cylinder. */
  const beams = () => {
    const sheet = createObjectView(lasers.find(tall), viewCtx()).beams[0];
    const low = createObjectView(lasers.find((l) => !tall(l)), viewCtx()).beams;
    return { sheet, solid: low.find((b) => b.material.uniforms.uCore), halo: low.find((b) => !b.material.uniforms.uCore) };
  };

  it('gives the beams a white-hot core that feeds the bloom no more than the red did', () => {
    const { sheet, solid } = beams();
    const peak = (c) => Math.max(c.r, c.g, c.b);
    for (const { material } of [sheet, solid]) {
      const { uColor, uCore } = material.uniforms;
      expect(material.blending).toBe(THREE.NormalBlending);
      expect(peak(uCore.value)).toBeLessThanOrEqual(peak(uColor.value));
      // Nearly white, a touch warm.
      expect(uCore.value.b).toBeGreaterThan(0.7 * uCore.value.r);
      expect(uCore.value.g).toBeGreaterThan(uCore.value.b);
      expect(material.fragmentShader).toContain('mix(uColor, uCore, core)');
    }
  });

  it('shows the core only on a beam wide on screen, with red either side of it', () => {
    const { sheet, solid, halo } = beams();
    const { wire, beam } = LASER_CORE;
    const range = (a, b) => `smoothstep(${a.toFixed(4)}, ${b.toFixed(4)}, `;
    // Off at the least width either is drawn at.
    expect(wire.fromPx).toBeGreaterThanOrEqual(wire.minPx);
    expect(beam.from).toBeGreaterThan(1);
    expect(sheet.material.fragmentShader).toContain(`${range(wire.fromPx, wire.fullPx)}w / f)`);
    expect(solid.material.fragmentShader).toContain(`${range(beam.from, beam.full)}wide)`);
    expect(wire.share).toBeLessThanOrEqual(0.4);
    // Across a cylinder the facing is sqrt(1 - s^2), so this leaves the outer half of the width red.
    expect(beam.facing[0]).toBeGreaterThanOrEqual(Math.sqrt(0.75));
    // The halo is drawn first (the sort falls back to creation order), or it would wash the centre red.
    expect(halo.id).toBeLessThan(solid.id);
    expect(halo.renderOrder).toBe(solid.renderOrder);
    expect(halo.material.blending).toBe(THREE.NormalBlending);
  });

  it('marks the ends of a sheet, so it is not lost seen edge-on', () => {
    const ctx = viewCtx();
    const view = createObjectView(lasers.find(tall), ctx);
    const edges = view.emitterStrips.filter((m) => m.name === 'laserEdge');
    expect(edges).toHaveLength(2);
    for (const e of edges) expect(e.scale.y).toBeGreaterThan(2);
  });
});
