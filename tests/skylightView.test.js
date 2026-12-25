import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial } from '../src/render/PropKit.js';
import { createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { SKYLIGHT, lidGeometry, skylightPlace, spandrelGeometry } from '../src/render/Skylight.js';
import { PATCH, SKY, SKYLIGHT_PARTS, SkylightView } from '../src/render/SkylightView.js';
import { SceneView } from '../src/render/SceneView.js';
import { buildLabGeometry } from '../src/render/RoomBuilder.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials } from '../src/render/EnergyMaterials.js';
import { EndingFX } from '../src/render/EndingFX.js';
import { BLOOM_THRESHOLD } from '../src/render/PostFX.js';
import { NO_REFLECTION_LAYER } from '../src/render/FloorReflector.js';
import { createGodRayMesh, pickGodRaySource } from '../src/render/GodRaySources.js';
import { KIT_CATALOG, decorFootprint, planRoom, mulberry32 } from '../src/render/LabDecor.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { fixedKeepOuts } from '../src/render/RoomKeepOuts.js';
import { lightFingerprint } from '../src/render/LightFile.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { COLORS } from '../src/core/config.js';

/** Room 9, the escape chamber. */
const NINE = 8;
const RADIUS = 1.35;
/** How far out from the middle anything of the skylight may reach: the ceiling lamps' corners are just past it. */
const CLEAR = 1.55;

let kit;

beforeAll(async () => {
  const data = fs.readFileSync('public/models/lab_kit.glb');
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(buffer, '', resolve, reject));
  kit = createPropKit(gltf);
});

const baseCtx = () => ({
  mats: createMaterials(TIERS.high),
  geos: createGeometries(),
  energy: createEnergyMaterials(COLORS),
  ...createNodeConeMaterials(),
});

/** The room 9 of a fresh game and its skylight, with a stand-in for the lid. */
function stage() {
  const sim = new Simulation();
  sim.roomManager.begin(NINE);
  const room = sim.rooms[NINE];
  const ctx = { ...baseCtx(), kit, kitMaterial: createKitMaterial() };
  const lid = new THREE.Object3D();
  const view = new SkylightView(sim, room, ctx, lid);
  view.group.updateMatrixWorld(true);
  return { sim, room, ctx, lid, view };
}

/** A fresh game whose escape chamber has no skylight. */
const plainGame = () => new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 9 ? { ...cfg, decor: { theme: cfg.decor.theme } } : cfg)) });

const fakeCanvasDocument = { createElement: () => ({ getContext: () => ({ fillRect() {}, fillText() {} }) }) };
function buildStubbedLab(sim, mats = createMaterials(TIERS.high)) {
  vi.stubGlobal('document', fakeCanvasDocument);
  try {
    return buildLabGeometry(sim, mats, createGeometries());
  } finally {
    vi.unstubAllGlobals();
  }
}

function instanceBoxes(mesh) {
  const m = new THREE.Matrix4();
  return Array.from({ length: mesh.count }, (_, i) => {
    mesh.getMatrixAt(i, m);
    const e = m.elements;
    const size = [e[0], e[5], e[10]];
    const at = [e[12], e[13], e[14]];
    return { min: at.map((v, k) => v - size[k] / 2), max: at.map((v, k) => v + size[k] / 2) };
  });
}

/** A mesh's triangles in world space, as three corners each. */
function triangles(mesh) {
  mesh.updateMatrixWorld(true);
  const position = mesh.geometry.getAttribute('position');
  const { index } = mesh.geometry;
  const corner = (i) => new THREE.Vector3().fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(mesh.matrixWorld);
  return Array.from({ length: (index ? index.count : position.count) / 3 }, (_, t) => [corner(3 * t), corner(3 * t + 1), corner(3 * t + 2)]);
}

/** Is (x, z) inside the triangle, seen from above? */
function covers([a, b, c], x, z) {
  const side = (p, q) => (q.x - p.x) * (z - p.z) - (q.z - p.z) * (x - p.x);
  const [u, v, w] = [side(a, b), side(b, c), side(c, a)];
  return (u >= 0 && v >= 0 && w >= 0) || (u <= 0 && v <= 0 && w <= 0);
}

/** Every mesh under `node`. */
function meshes(node) {
  const out = [];
  node.traverse((o) => {
    if (o.isMesh) out.push(o);
  });
  return out;
}

const vertices = (geometry) => {
  const position = geometry.getAttribute('position');
  return Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, i));
};

describe('where the skylight is', () => {
  it('is in the middle of the escape chamber\'s ceiling, and nowhere else', () => {
    const sim = new Simulation();
    const room = sim.rooms[NINE];
    expect(skylightPlace(room)).toEqual({ x: room.origin.x, z: room.origin.z, y: 6, top: 6 + SKYLIGHT.depth, radius: RADIUS });
    expect(SKYLIGHT.depth).toBeCloseTo(2.4);
    expect(sim.rooms.filter((r) => skylightPlace(r)).map((r) => r.cfg.id)).toEqual([9]);
    expect(ROOM_CONFIGS.filter((c) => c.decor?.skylight)).toHaveLength(1);
  });

  it('keeps its collar clear of the four ceiling lamps and their frames', () => {
    const room = new Simulation().rooms[NINE];
    expect(RADIUS + SKYLIGHT.collar).toBeLessThanOrEqual(CLEAR);
    const lamps = ceilingPanels(room.bounds);
    expect(lamps).toHaveLength(4);
    for (const lamp of lamps) {
      // The frame round a lamp reaches 4 cm past its face (see RoomBuilder).
      const dx = Math.max(Math.abs(lamp.x - room.origin.x) - lamp.w / 2 - 0.04, 0);
      const dz = Math.max(Math.abs(lamp.z - room.origin.z) - lamp.d / 2 - 0.04, 0);
      expect(Math.hypot(dx, dz)).toBeGreaterThan(RADIUS + SKYLIGHT.collar);
    }
  });

  it('is well clear of the walls, where the sign and the trim are', () => {
    const room = new Simulation().rooms[NINE];
    expect(SKYLIGHT.beam.bottom).toBeLessThan(Math.min(room.w, room.d) / 2 - 1);
    const reach = RADIUS + SKYLIGHT.collar;
    for (const { min, max } of fixedKeepOuts(room)) {
      const dx = Math.max(min[0] - room.origin.x, room.origin.x - max[0], 0);
      const dz = Math.max(min[2] - room.origin.z, room.origin.z - max[2], 0);
      expect(Math.hypot(dx, dz)).toBeGreaterThan(reach + 1);
    }
  });

  it('changes nothing of the room that is played, or of its baked light', () => {
    const sim = new Simulation();
    const plain = plainGame();
    expect(JSON.stringify(sim.rooms.map((r) => r.geometry))).toBe(JSON.stringify(plain.rooms.map((r) => r.geometry)));
    expect(lightFingerprint(sim.rooms, sim.corridors)).toBe('806e5fe909d4bc33');
  });
});

describe('the hole in the ceiling', () => {
  const mats = createMaterials(TIERS.high);
  const build = () => {
    const sim = new Simulation();
    const lab = buildStubbedLab(sim, mats);
    return { sim, room: sim.rooms[NINE], lab };
  };

  it('is cut out of room 9\'s ceiling boxes alone, as a square round the opening', () => {
    const { room, lab } = build();
    const drawn = instanceBoxes(lab.meshes.ceilings);
    const whole = instanceBoxes(buildStubbedLab(plainGame(), mats).meshes.ceilings);
    const after = drawn.map((b) => JSON.stringify(b));
    const before = whole.map((b) => JSON.stringify(b));
    expect(before.filter((b) => !after.includes(b))).toHaveLength(1);
    expect(after.filter((b) => !before.includes(b))).toHaveLength(4);
    expect(after).toHaveLength(before.length + 3);
    const holds = (b, x, z) => x > b.min[0] && x < b.max[0] && z > b.min[2] && z < b.max[2];
    const half = RADIUS + SKYLIGHT.cut;
    for (let x = -half + 0.005; x < half; x += 0.0999) {
      for (let z = -half + 0.005; z < half; z += 0.0999) {
        expect(drawn.some((b) => b.min[1] < 6.1 && holds(b, room.origin.x + x, room.origin.z + z)), `${x} ${z}`).toBe(false);
      }
    }
  });

  it('is filled round the circle by a flat of the ceiling, and in it by a lid: no gap, and nothing twice', () => {
    const { room, lab } = build();
    const ceiling = lab.group.children.filter((o) => o.isMesh && !o.isInstancedMesh && o.material === mats.ceiling);
    expect(ceiling).toHaveLength(2);
    const lid = lab.lids[NINE];
    expect(ceiling).toContain(lid);
    expect(Object.keys(lab.lids)).toEqual([String(NINE)]);
    expect(lid.visible).toBe(true);
    const spandrel = ceiling.find((o) => o !== lid);
    const flats = [triangles(spandrel), triangles(lid)];
    for (const [a, b, c] of flats.flat()) {
      // Flat at the ceiling's height, and facing down.
      for (const p of [a, b, c]) expect(p.y).toBeCloseTo(room.h, 5);
      const normal = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
      expect(normal.y).toBeLessThan(0);
    }
    for (const geometry of [spandrel.geometry, lid.geometry]) {
      const normal = geometry.getAttribute('normal');
      for (let i = 0; i < normal.count; i++) expect(normal.getY(i)).toBe(-1);
    }
    const half = RADIUS + SKYLIGHT.cut;
    // A step that no corner or spoke of the fan falls on.
    for (let x = -half + 0.0031; x < half; x += 0.0517) {
      for (let z = -half + 0.0017; z < half; z += 0.0493) {
        const at = flats.map((list) => list.filter((t) => covers(t, room.origin.x + x, room.origin.z + z)).length);
        expect(at[0] + at[1], `${x} ${z}`).toBe(1);
        const r = Math.hypot(x, z);
        if (r < RADIUS - 0.01) expect(at[1]).toBe(1);
        if (r > RADIUS + 0.001) expect(at[0]).toBe(1);
      }
    }
  });

  it('has its rim where the shaft has its foot', () => {
    for (const geometry of [spandrelGeometry(RADIUS, RADIUS + 0.01), lidGeometry(RADIUS)]) {
      const rim = vertices(geometry).filter((v) => Math.abs(Math.hypot(v.x, v.z) - RADIUS) < 1e-6);
      expect(rim.length).toBeGreaterThanOrEqual(SKYLIGHT.segments);
    }
    const corners = vertices(spandrelGeometry(RADIUS, 1.36)).filter((v) => Math.abs(Math.abs(v.x) - 1.36) < 1e-6 && Math.abs(Math.abs(v.z) - 1.36) < 1e-6);
    expect(corners.length).toBeGreaterThanOrEqual(4);
  });
});

describe('the dressing round it', () => {
  const plan = (room, density = 1) => planRoom(room, KIT_CATALOG, mulberry32(room.cfg.id), { density });
  const footprint = (p) => decorFootprint(p, KIT_CATALOG[p.name]);
  const under = (p) => {
    const box = footprint(p);
    const dx = Math.max(box.minX, -box.maxX, 0);
    const dz = Math.max(box.minZ, -box.maxZ, 0);
    return p.slot === 'ceiling' && Math.hypot(dx, dz) < CLEAR;
  };

  it('has nothing on the ceiling where the skylight is', () => {
    for (const density of [1, 0.6]) {
      const room = new Simulation().rooms[NINE];
      expect(plan(room, density).pieces.filter(under)).toEqual([]);
    }
    // The grille that hung there has moved aside, and nothing else has.
    const bare = plan(plainGame().rooms[NINE]).pieces;
    expect(bare.filter(under).map((p) => p.name)).toEqual(['decor_ceiling_vent']);
    const pieces = plan(new Simulation().rooms[NINE]).pieces;
    const others = (list) => list.filter((p) => p.name !== 'decor_ceiling_vent');
    expect(others(pieces)).toEqual(others(bare));
    expect(pieces.length).toBeLessThanOrEqual(bare.length);
  });
});

describe('the skylight', () => {
  it('is a sky, a shaft, the steelwork and a patch of sun: four draws', () => {
    const { view } = stage();
    expect(meshes(view.group)).toHaveLength(4);
    expect(new Set(meshes(view.group))).toEqual(new Set([view.sky, view.shaft, view.steel, view.patch]));
  });

  it('runs a pale round shaft up from the opening to the sky', () => {
    const { room, view } = stage();
    const box = new THREE.Box3().setFromObject(view.shaft);
    expect(box.min.y).toBeCloseTo(room.h);
    expect(box.max.y).toBeCloseTo(room.h + SKYLIGHT.depth, 1);
    expect(box.max.x - room.origin.x).toBeCloseTo(RADIUS, 2);
    expect(view.shaft.material.side).toBe(THREE.BackSide);
    const sky = new THREE.Box3().setFromObject(view.sky);
    expect(sky.min.y).toBeGreaterThan(room.h + SKYLIGHT.depth);
    expect(sky.max.y).toBeLessThan(room.h + SKYLIGHT.depth + 1);
    // Wide enough that no line of sight up the shaft goes past it.
    expect(sky.max.x - room.origin.x).toBeGreaterThanOrEqual(RADIUS);
    expect(sky.max.z - room.origin.z).toBeGreaterThanOrEqual(RADIUS);
    // Seen from below.
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(view.sky.getWorldQuaternion(new THREE.Quaternion()));
    expect(normal.y).toBeCloseTo(-1);
  });

  it('keeps its steelwork to the opening: the collar under the ceiling, the frame at the top of the shaft', () => {
    const { room, view } = stage();
    const points = vertices(view.steel.geometry).map((v) => v.applyMatrix4(view.steel.matrixWorld));
    const radius = (v) => Math.hypot(v.x - room.origin.x, v.z - room.origin.z);
    const collar = points.filter((v) => v.y < room.h + 0.5);
    const frame = points.filter((v) => v.y >= room.h + 0.5);
    expect(collar.length).toBeGreaterThan(0);
    expect(frame.length).toBeGreaterThan(0);
    for (const v of collar) {
      expect(radius(v)).toBeGreaterThan(RADIUS - 0.02);
      expect(radius(v)).toBeLessThanOrEqual(RADIUS + SKYLIGHT.collar + 1e-4);
      expect(v.y).toBeLessThanOrEqual(room.h + 1e-4);
      expect(v.y).toBeGreaterThan(room.h - 0.07);
    }
    for (const v of frame) {
      expect(radius(v)).toBeLessThanOrEqual(RADIUS + 0.02);
      // Under the sky, which is just past the shaft's top.
      expect(v.y).toBeLessThan(new THREE.Box3().setFromObject(view.sky).min.y);
      expect(v.y).toBeGreaterThan(room.h + SKYLIGHT.depth - 0.1);
    }
    expect(view.steel.material).toBeDefined();
    const triangleCount = SKYLIGHT_PARTS.reduce((sum, name) => sum + (kit.geometry(name).index?.count ?? kit.geometry(name).getAttribute('position').count) / 3, 0);
    expect(triangleCount).toBeLessThanOrEqual(700);
  });

  it('has a blue sky with white clouds: the blue under the bloom\'s threshold, the clouds barely over it', () => {
    for (const colour of [SKY.zenith, SKY.horizon]) {
      const [r, g, b] = colour;
      expect(b).toBeGreaterThan(2 * r);
      expect(b).toBeGreaterThan(g);
      expect(Math.max(...colour)).toBeLessThan(BLOOM_THRESHOLD);
    }
    expect(Math.max(...SKY.cloud)).toBeGreaterThan(BLOOM_THRESHOLD);
    expect(Math.max(...SKY.cloud)).toBeLessThan(BLOOM_THRESHOLD + 0.3);
    const [r, , b] = SKY.cloud;
    expect(b - r).toBeLessThan(0.2);
    expect(Math.max(...SKY.shade)).toBeLessThan(BLOOM_THRESHOLD);
  });

  it('drifts its clouds by the real clock, so they go on behind the results', () => {
    const { view } = stage();
    expect(view.simTimed).toBeFalsy();
    view.update(12.5, 1, 1 / 60);
    expect(view.sky.material.uniforms.uTime.value).toBe(12.5);
  });

  it('draws the clouds with fewer octaves on Low', () => {
    const { view } = stage();
    const { material } = view.sky;
    expect(material.defines.OCTAVES).toBe(4);
    const version = material.version;
    view.applyTier(TIERS.low);
    expect(material.defines.OCTAVES).toBe(2);
    expect(material.version).toBeGreaterThan(version);
    view.applyTier(TIERS.medium);
    expect(material.defines.OCTAVES).toBe(4);
  });

  it('lays a soft patch of sun on the floor, near the middle', () => {
    const { room, view } = stage();
    const { patch } = view;
    expect(patch.material.blending).toBe(THREE.AdditiveBlending);
    expect(patch.material.transparent).toBe(true);
    expect(patch.material.depthWrite).toBe(false);
    expect(patch.material.polygonOffset).toBe(true);
    expect(patch.material.polygonOffsetFactor).toBeLessThan(0);
    // Flat on the floor, which is Ultra's mirror: it has no part in the mirrored view.
    expect(patch.layers.mask).toBe(1 << NO_REFLECTION_LAYER);
    const box = new THREE.Box3().setFromObject(patch);
    expect(box.min.y).toBeGreaterThan(0);
    expect(box.max.y).toBeLessThanOrEqual(0.01);
    expect(Math.hypot(patch.position.x - room.origin.x, patch.position.z - room.origin.z)).toBeLessThanOrEqual(0.3);
    expect(PATCH.radius).toBeGreaterThanOrEqual(1.35);
    expect(PATCH.radius).toBeLessThanOrEqual(1.65);
    // Warm white, and not enough by itself to bloom.
    const [r, g, b] = PATCH.colour;
    expect(r).toBeGreaterThan(g);
    expect(g).toBeGreaterThan(b);
    expect(r).toBeLessThan(0.6);
  });

  it('stays lit through the blackout and the red emergency, and so does the escape beam', () => {
    const { view, ctx } = stage();
    const lab = buildStubbedLab(new Simulation(), ctx.mats);
    const [beam] = lab.roomInfo[NINE].cones;
    const own = [view.sky, view.shaft, view.patch, beam].map((m) => m.material);
    for (const material of own) expect(material.uniforms.uPower).toBeUndefined();
    const snapshot = () => JSON.stringify(own.map((m) => Object.entries(m.uniforms).filter(([name]) => name !== 'uDepth').map(([name, u]) => [name, u.value])));
    const before = snapshot();
    // As SceneView builds it.
    const fx = new EndingFX({
      lightRig: { power: 1, emergency: 0 },
      mats: ctx.mats,
      scene: { fog: { color: new THREE.Color() }, background: new THREE.Color() },
      shake: { sustained: 0 },
      coneMats: { ...lab.coneMats, coneAmber: ctx.coneAmber, coneGreen: ctx.coneGreen, coneRed: ctx.coneRed },
    });
    fx.apply(0.02, 0, 0);
    expect(snapshot()).toBe(before);
    fx.apply(0.25, 1, 2);
    expect(snapshot()).toBe(before);
  });

  it('takes the lid\'s place, and gives it back', () => {
    const { view, lid } = stage();
    expect(lid.visible).toBe(false);
    view.dispose();
    expect(lid.visible).toBe(true);
  });

  it('disposes its own materials and shapes, and nothing shared', () => {
    const { view, ctx } = stage();
    const own = [view.sky, view.shaft, view.patch].flatMap((m) => [vi.spyOn(m.material, 'dispose'), vi.spyOn(m.geometry, 'dispose')]);
    const shared = [ctx.kitMaterial, view.steel.geometry].map((s) => vi.spyOn(s, 'dispose'));
    view.dispose();
    for (const spy of own) expect(spy).toHaveBeenCalledOnce();
    for (const spy of shared) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe('the light through it', () => {
  it('starts the escape beam at the opening, widening to the floor', () => {
    const sim = new Simulation();
    const room = sim.rooms[NINE];
    const lab = buildStubbedLab(sim);
    const [beam, ...more] = lab.roomInfo[NINE].cones;
    expect(more).toEqual([]);
    beam.updateMatrixWorld(true);
    const points = vertices(beam.geometry).map((v) => v.applyMatrix4(beam.matrixWorld));
    const radius = (v) => Math.hypot(v.x - room.origin.x, v.z - room.origin.z);
    const top = Math.max(...points.map((v) => v.y));
    expect(top).toBeGreaterThan(room.h - 0.1);
    expect(top).toBeLessThan(room.h);
    const at = (y) => Math.max(...points.filter((v) => Math.abs(v.y - y) < 1e-3).map(radius));
    expect(at(top)).toBeGreaterThan(1);
    expect(at(top)).toBeLessThan(RADIUS);
    expect(at(0)).toBeGreaterThan(at(top) + 0.3);
    expect(at(0)).toBeLessThanOrEqual(2.2);
    // Brightest at the top (see LightCones).
    const uv = beam.geometry.getAttribute('uv');
    vertices(beam.geometry).forEach((v, i) => expect(uv.getY(i)).toBeCloseTo(v.y + 0.5));
  });

  it('shines its god rays from up in the shaft, under the sky', () => {
    const { room, view } = stage();
    const spec = pickGodRaySource(room);
    expect(spec).toMatchObject({ shape: 'disc', x: room.origin.x, z: room.origin.z });
    expect(spec.y).toBeGreaterThan(room.h + 1);
    expect(spec.y).toBeLessThan(new THREE.Box3().setFromObject(view.sky).min.y);
    expect(spec.radius).toBeLessThanOrEqual(RADIUS);
    expect(createGodRayMesh(createGeometries(), spec).position.y).toBe(spec.y);
  });
});

describe('the skylight in the scene', () => {
  /** A SceneView's object views, without a renderer. */
  const scene = () => {
    const sim = new Simulation();
    const view = Object.create(SceneView.prototype);
    Object.assign(view, {
      sim,
      viewCtx: baseCtx(),
      renderer: { labEnv: { bind: () => {} }, tier: TIERS.low },
      lab: { roomInfo: sim.rooms.map(() => ({ cones: [] })), plugs: [], lids: sim.rooms.map(() => new THREE.Object3D()) },
      visibleRoom: NINE,
      kit: null,
    });
    view.roomGroups = sim.rooms.map(() => new THREE.Group());
    view.views = sim.rooms.map(() => []);
    return view;
  };
  const skylights = (view) => view.views.flatMap((views, room) => views.filter((v) => v instanceof SkylightView).map((skylight) => ({ room, skylight })));

  it('is put in room 9 when the kit arrives, in the tier\'s detail, and nowhere else', () => {
    const view = scene();
    view.setKit(kit);
    const [{ room, skylight }, ...more] = skylights(view);
    expect(more).toEqual([]);
    expect(room).toBe(NINE);
    expect(view.roomGroups[NINE].children).toContain(skylight.group);
    expect(view.lab.lids[NINE].visible).toBe(false);
    expect(skylight.sky.material.defines.OCTAVES).toBe(2);
    view.setKit(kit);
    expect(skylights(view)).toHaveLength(1);
  });

  it('is left out of a kit that lacks its parts, and the lid stays', () => {
    const view = scene();
    view.setKit({
      has: (n) => n !== 'skylight_frame' && kit.has(n),
      geometry: (n) => (n === 'skylight_frame' ? null : kit.geometry(n)),
      anchor: (n) => kit.anchor(n),
      merged: (key, build) => kit.merged(key, build),
    });
    expect(skylights(view)).toEqual([]);
    expect(view.lab.lids[NINE].visible).toBe(true);
  });
});
