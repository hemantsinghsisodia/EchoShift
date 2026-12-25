import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial } from '../src/render/PropKit.js';
import { createObjectView, createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { NodeView } from '../src/render/EnergyViews.js';
import {
  FADE,
  REACTOR,
  REACTOR_PARTS,
  ReactorView,
  createReactorMaterial,
  isReactor,
  reactorDrive,
  reactorTime,
} from '../src/render/ReactorView.js';
import { applyGlow } from '../src/render/GlowMap.js';
import { createLabUniforms } from '../src/render/LabMap.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials, energyShared } from '../src/render/EnergyMaterials.js';
import { ceilingPanels } from '../src/render/CeilingPanels.js';
import { KIT_CATALOG, planRoom, decorFootprint, mulberry32 } from '../src/render/LabDecor.js';
import { buildRunGeometry } from '../src/render/FittingRuns.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { COLORS, TICK_RATE } from '../src/core/config.js';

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

/** A kit that lacks `name`, as an older or damaged file would. */
const without = (name) => ({
  has: (n) => n !== name && kit.has(n),
  geometry: (n) => (n === name ? null : kit.geometry(n)),
  anchor: (n) => (n === name ? null : kit.anchor(n)),
  merged: (key, build) => kit.merged(key, build),
});

/** Room 8 of a fresh game, with its reactor's view. */
const stage = () => {
  const sim = new Simulation();
  sim.roomManager.begin(7);
  const room = sim.rooms[7];
  const node = room.byId.reactor;
  const ctx = { ...baseCtx(), kit };
  const view = createObjectView(node, ctx);
  return { sim, room, node, ctx, view };
};

/** Start the reactor and show it `seconds` later. */
const started = ({ room, node, view }, seconds, dt = 0) => {
  node.activated = true;
  node.activatedTick = 0;
  room.clock = Math.round(seconds * TICK_RATE);
  view.update(0, 1, dt);
};

const idle = ({ node, view }, dt = 1 / 60) => {
  node.activated = false;
  node.activatedTick = -Infinity;
  view.update(0, 1, dt);
};

describe('reactor drive', () => {
  const samples = (from, to, step = 1 / 240) => Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => from + i * step);

  it('idles until the node is started', () => {
    expect(reactorDrive(null)).toEqual({ speed: 1, light: 0.55, surge: 0 });
    expect(reactorDrive(0)).toEqual({ speed: 1, light: 0.55, surge: 0 });
  });

  it('lasts as long as the ending takes to fade the lab out', () => {
    expect(FADE).toBe(1.5);
  });

  it('only rises through the surge, to nine times the speed, 1.6 light and a full surge', () => {
    let last = reactorDrive(0);
    for (const t of samples(0, FADE)) {
      const now = reactorDrive(t);
      for (const key of ['speed', 'light', 'surge']) expect(now[key], `${key} at ${t}`).toBeGreaterThanOrEqual(last[key]);
      last = now;
    }
    expect(last.speed).toBeCloseTo(9, 6);
    expect(last.light).toBeCloseTo(1.6, 6);
    expect(last.surge).toBeCloseTo(1, 6);
    expect(reactorDrive(1.3).light).toBeCloseTo(1.6, 6);
    // The speed eases up: slow at first.
    expect(reactorDrive(FADE / 2).speed).toBeCloseTo(3, 6);
  });

  it('goes out as the blackout lands and stays out, while the rings coast down', () => {
    let last = reactorDrive(FADE);
    for (const t of samples(FADE, 1.6)) {
      const now = reactorDrive(t);
      for (const key of ['light', 'surge', 'speed']) expect(now[key], `${key} at ${t}`).toBeLessThanOrEqual(last[key]);
      last = now;
    }
    for (const t of [1.6, 1.7, 2.5, 4, 30, 1000]) {
      expect(reactorDrive(t).light, `${t}`).toBe(0);
      expect(reactorDrive(t).surge, `${t}`).toBe(0);
      expect(reactorDrive(t + 0.5).speed).toBeLessThanOrEqual(reactorDrive(t).speed);
    }
    expect(reactorDrive(FADE + 1.8).speed).toBeCloseTo(9 / Math.E, 1);
    expect(reactorDrive(30).speed).toBeLessThan(0.001);
  });

  it('never jumps', () => {
    let last = reactorDrive(0);
    for (const t of samples(0, 8)) {
      const now = reactorDrive(t);
      expect(Math.abs(now.speed - last.speed), `speed at ${t}`).toBeLessThan(0.06);
      expect(Math.abs(now.light - last.light), `light at ${t}`).toBeLessThan(0.11);
      expect(Math.abs(now.surge - last.surge), `surge at ${t}`).toBeLessThan(0.07);
      last = now;
    }
  });

  it('is never NaN, and writes into what it is given', () => {
    for (const t of [null, undefined, -Infinity, -1, 0, NaN, 1e9, Infinity]) {
      for (const value of Object.values(reactorDrive(t))) expect(Number.isFinite(value), `${t}`).toBe(true);
    }
    const out = {};
    expect(reactorDrive(1, out)).toBe(out);
    expect(out.speed).toBeGreaterThan(1);
  });
});

describe('reactor time', () => {
  it('is nothing until the node is started, then counts on through the ending while the player stays', () => {
    const { sim, node } = stage();
    expect(reactorTime(node)).toBeNull();
    for (let i = 0; i < 10; i++) sim.step();
    node.interact({ kind: 'player' }, sim.ctx);
    expect(sim.state).toBe('ending');
    expect(reactorTime(node)).toBe(0);
    for (let i = 0; i < 2 * TICK_RATE; i++) sim.step();
    expect(reactorTime(node)).toBeCloseTo(2, 6);
  });

  it('cannot be left mid-surge: the exit stays shut until the column is out', () => {
    // The room's clock stops once the player leaves it, which would hold the reactor as it was.
    const exit = new Simulation().rooms[7].exitDoor;
    expect(reactorDrive(exit.delayTicks / TICK_RATE).light).toBe(0);
  });

  it('picks out the objective node of the reactor room alone', () => {
    const everyObject = new Simulation().rooms.flatMap((room) => room.objects);
    expect(everyObject.filter((o) => isReactor(o)).map((o) => [o.room.index, o.id])).toEqual([[7, 'reactor']]);
  });
});

describe('the reactor view', () => {
  const nodes = () => new Simulation().rooms.flatMap((room) => room.nodes);

  it('dresses room 8’s reactor and leaves every other node as it was', () => {
    const ctx = { ...baseCtx(), kit };
    for (const node of nodes()) {
      const view = createObjectView(node, ctx);
      expect(view.constructor, `${node.room.index}:${node.id}`).toBe(node.id === 'reactor' ? ReactorView : NodeView);
    }
  });

  it('is a plain node without a kit, or with one that lacks any of its parts', () => {
    const node = nodes().find((n) => n.id === 'reactor');
    expect(createObjectView(node, baseCtx()).constructor).toBe(NodeView);
    expect(REACTOR_PARTS).toHaveLength(6);
    for (const name of [...REACTOR_PARTS, 'node_orb']) {
      expect(createObjectView(node, { ...baseCtx(), kit: without(name) }).constructor, name).toBe(NodeView);
    }
  });

  it('adds only a handful of meshes, all its own group’s, with the solid ones casting shadows', () => {
    const { node, ctx, view } = stage();
    const meshes = (v) => {
      const out = [];
      v.group.traverse((o) => o.isMesh && out.push(o));
      return out;
    };
    const plain = createObjectView(node, { ...ctx, kit: without('reactor_crown') });
    expect(meshes(view).length - meshes(plain).length).toBeLessThanOrEqual(8);
    const solid = meshes(view).filter((m) => m.material === view.material);
    expect(solid).toHaveLength(4);
    for (const m of solid) {
      expect(m.castShadow).toBe(true);
      expect(m.receiveShadow).toBe(true);
    }
    for (const m of meshes(view).filter((m) => !m.material.isMeshStandardMaterial)) expect(m.castShadow).toBe(false);
  });

  it('wears the material the scene gives it, when it is given one', () => {
    const node = nodes().find((n) => n.id === 'reactor');
    const reactorMaterial = createReactorMaterial();
    const view = createObjectView(node, { ...baseCtx(), kit, reactorMaterial });
    expect(view.material).toBe(reactorMaterial);
  });
});

describe('the reactor model', () => {
  const SHELLS = {
    reactor_ring_outer: [1.8, 2.16],
    reactor_ring_outer_state: [1.8, 2.16],
    reactor_ring_mid: [1.28, 1.66],
    reactor_ring_inner: [0.8, 1.16],
    reactor_ring_inner_state: [0.8, 1.16],
  };

  const points = (geometry, matrix = new THREE.Matrix4()) => {
    const position = geometry.getAttribute('position');
    return Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(matrix));
  };

  it('keeps each ring inside its own shell, so the rings can never touch', () => {
    for (const [name, [inner, outer]] of Object.entries(SHELLS)) {
      for (const p of points(kit.geometry(name))) {
        expect(p.length(), name).toBeGreaterThanOrEqual(inner - 1e-4);
        expect(p.length(), name).toBeLessThanOrEqual(outer + 1e-4);
      }
    }
  });

  it('keeps every ring clear of the crown and high over the floor at any angle', () => {
    const { room, node } = stage();
    const crownLow = node.pos.y + room.h - REACTOR.nozzle;
    for (const ring of REACTOR.rings) {
      // The height over the centre a vertex reaches as the ring turns; swinging round the upright does not change it.
      let reach = 0;
      for (const name of [ring.part, ring.state].filter(Boolean)) {
        for (const p of points(kit.geometry(name))) {
          reach = Math.max(reach, Math.hypot(p.x, p.y) * Math.sin(ring.tilt) + Math.abs(p.z) * Math.cos(ring.tilt));
        }
      }
      expect(node.pos.y + REACTOR.height + reach, ring.part).toBeLessThan(crownLow);
      expect(REACTOR.height - reach, ring.part).toBeGreaterThan(3.6);
    }
  });

  it('hangs the crown from the ceiling, its nozzle where the column ends', () => {
    const g = kit.geometry('reactor_crown');
    g.computeBoundingBox();
    const { min, max } = g.boundingBox;
    expect(max.y).toBeLessThanOrEqual(1e-6);
    expect(min.y).toBeCloseTo(-REACTOR.nozzle, 3);
    expect(Math.max(...points(g).map((p) => Math.hypot(p.x, p.z)))).toBeLessThanOrEqual(0.74 + 1e-4);
    const { room, node, view } = stage();
    view.group.updateMatrixWorld(true);
    const column = new THREE.Box3().setFromObject(view.column);
    // Its foot is inside the glass orb (0.3 m) all the way round, so no gap shows from any side.
    const rim = Math.sqrt(0.3 ** 2 - REACTOR.column.radius ** 2);
    expect(column.min.y).toBeLessThan(kit.anchor('node_orb').position.y + rim);
    expect(column.min.y).toBeGreaterThan(kit.anchor('node_orb').position.y + 0.15);
    expect(column.min.y).toBeCloseTo(node.pos.y + REACTOR.column.from, 2);
    expect(column.max.y).toBeCloseTo(node.pos.y + room.h - REACTOR.nozzle, 3);
  });

  it('stays up in the air and off the chamber walls, idle and all through the ending', () => {
    const set = stage();
    const { room, node, view } = set;
    const walls = room.geometry.walls.map((w) => new THREE.Box3(new THREE.Vector3(...w.min), new THREE.Vector3(...w.max)));
    const machine = [];
    for (const part of [...view.rings.map((r) => r.pivot), view.crown]) part.traverse((o) => o.isMesh && machine.push(o));
    expect(machine).toHaveLength(6);
    const near = walls.filter((w) => w.distanceToPoint(new THREE.Vector3(node.pos.x, REACTOR.height, node.pos.z)) < 4);
    expect(near.length).toBeGreaterThan(1);
    const check = (label) => {
      view.group.updateMatrixWorld(true);
      let low = Infinity;
      let high = -Infinity;
      let gap = Infinity;
      for (const mesh of machine) {
        for (const p of points(mesh.geometry, mesh.matrixWorld)) {
          low = Math.min(low, p.y);
          high = Math.max(high, p.y);
          for (const wall of near) gap = Math.min(gap, wall.distanceToPoint(p));
        }
      }
      expect(low, label).toBeGreaterThanOrEqual(3.6);
      expect(high, label).toBeLessThanOrEqual(room.h + 1e-4);
      expect(gap, label).toBeGreaterThan(0.3);
    };
    for (let i = 0; i < 40; i++) {
      idle(set, 0.73);
      check(`idle ${i}`);
    }
    for (let i = 0; i <= 40; i++) {
      started(set, i * 0.2, 0.2);
      check(`ending ${i}`);
    }
  });

  it('clears the ceiling lamps, trusses, ducts, cable trays and pipes', () => {
    const { room, node } = stage();
    const { cfg } = room;
    const at = { x: node.pos.x - room.origin.x, z: node.pos.z - room.origin.z };
    const crown = kit.geometry('reactor_crown').clone().translate(at.x, room.h, at.z);
    crown.computeBoundingBox();
    const hw = cfg.w / 2;
    const hd = cfg.d / 2;
    for (const lamp of ceilingPanels({ minX: -hw, maxX: hw, minZ: -hd, maxZ: hd })) {
      for (const p of points(crown)) {
        expect(Math.abs(p.x - lamp.x) > lamp.w / 2 || Math.abs(p.z - lamp.z) > lamp.d / 2, `lamp at ${lamp.x}, ${lamp.z}`).toBe(true);
      }
    }
    // All the rings can sweep: a drum about the column.
    const reach = Math.max(...REACTOR.rings.map((r) => Math.max(...points(kit.geometry(r.part)).map((p) => p.length()))));
    const meetsRings = (box) =>
      box.max.y > 3.6 && box.min.y < room.h - REACTOR.nozzle && Math.hypot(Math.max(box.min.x - at.x, 0, at.x - box.max.x), Math.max(box.min.z - at.z, 0, at.z - box.max.z)) < reach;
    for (const density of [1, 0.6]) {
      const plan = planRoom(room, KIT_CATALOG, mulberry32(cfg.id), { density });
      for (const piece of plan.pieces.filter((p) => p.slot === 'ceiling')) {
        const { minX, maxX, minZ, maxZ } = decorFootprint(piece, KIT_CATALOG[piece.name]);
        const box = new THREE.Box3(new THREE.Vector3(minX, room.h - KIT_CATALOG[piece.name].hang, minZ), new THREE.Vector3(maxX, room.h, maxZ));
        expect(box.intersectsBox(crown.boundingBox), piece.name).toBe(false);
        expect(meetsRings(box), piece.name).toBe(false);
      }
      for (const element of plan.elements) {
        const geometry = buildRunGeometry(kit, [element]);
        geometry.computeBoundingBox();
        expect(geometry.boundingBox.intersectsBox(crown.boundingBox), element.group).toBe(false);
        expect(meetsRings(geometry.boundingBox), element.group).toBe(false);
      }
    }
  });

  it('gives the machine its own program, lit by the column, with the lab’s glow on top', () => {
    const material = applyGlow(createReactorMaterial(), createLabUniforms());
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
    material.onBeforeCompile(shader, null);
    for (const name of ['uCore', 'uCoreColor', 'uCoreAt', 'uCoreSpan']) expect(shader.uniforms[name], name).toBe(material.userData.core[name]);
    for (const source of [shader.vertexShader, shader.fragmentShader]) expect(source).toContain('varying vec3 vCorePos;');
    expect(shader.fragmentShader).toContain('clamp(vCorePos.y, uCoreSpan.x, uCoreSpan.y)');
    expect(shader.fragmentShader).toContain('labGlow(');
    expect(shader.fragmentShader).toContain('diffuseColor.rgb *= vShade');
    const kitKey = applyGlow(createKitMaterial(), createLabUniforms()).customProgramCacheKey();
    expect(material.customProgramCacheKey()).not.toBe(kitKey);
    expect(material.customProgramCacheKey()).toContain('reactor');
  });
});

describe('the reactor in play', () => {
  const hex = (colour) => colour.getHex();
  const amber = () => new THREE.Color(COLORS.amber);
  const green = () => new THREE.Color(COLORS.green);
  /** How bright the strips are against the lab's own glow strips of that colour. */
  const strips = ({ view, ctx }, colour) => {
    const base = ctx.mats[colour].userData.baseColor;
    const channel = ['r', 'g', 'b'].reduce((best, c) => (base[c] > base[best] ? c : best));
    return view.strip.color[channel] / base[channel];
  };
  const shown = ({ view }) => [view.core.material.uniforms.uColor, view.column.material.uniforms.uColor, view.material.userData.core.uCoreColor].map((u) => hex(u.value));

  it('stands amber while it waits, its orb, strips and column lit', () => {
    const set = stage();
    idle(set);
    const { view } = set;
    expect(shown(set)).toEqual(Array(3).fill(amber().getHex()));
    expect(strips(set, 'amber')).toBeCloseTo(1, 5);
    expect(view.column.visible).toBe(true);
    expect(view.column.material.uniforms.uGain.value).toBeCloseTo(1.7, 5);
    expect(view.column.scale.x).toBe(1);
    expect(view.core.material.uniforms.uPower.value).toBe(1);
    expect(view.material.userData.core.uCore.value).toBeGreaterThan(0);
    // Its brightness is its own, not the lab's.
    expect(view.core.material.uniforms.uPower).not.toBe(energyShared.uPower);
    expect(view.cone.visible).toBe(true);
  });

  it('flares green as the lab’s power fails', () => {
    const set = stage();
    idle(set);
    const { view } = set;
    const before = view.material.userData.core.uCore.value;
    energyShared.uPower.value = 0.4;
    try {
      started(set, 1.45);
      expect(shown(set)).toEqual(Array(3).fill(green().getHex()));
      expect(strips(set, 'green')).toBeCloseTo(1.6, 5);
      expect(view.core.material.uniforms.uPower.value).toBeCloseTo(1.3, 5);
      expect(view.column.material.uniforms.uGain.value).toBeCloseTo(3.6, 5);
      expect(view.column.scale.x).toBeCloseTo(1.5, 5);
      expect(view.column.scale.z).toBeCloseTo(1.5, 5);
      expect(view.material.userData.core.uCore.value).toBeGreaterThan(2 * before);
    } finally {
      energyShared.uPower.value = 1;
    }
  });

  it('goes dark with the lab, and stays dark when the power comes back', () => {
    const set = stage();
    const { view } = set;
    try {
      for (const power of [0.3, 1]) {
        energyShared.uPower.value = power;
        started(set, 3);
        expect(view.column.visible).toBe(false);
        expect(view.material.userData.core.uCore.value).toBe(0);
        expect(strips(set, 'green')).toBeCloseTo(0.03, 5);
        expect(view.core.material.uniforms.uPower.value).toBeLessThanOrEqual(0.3);
      }
    } finally {
      energyShared.uPower.value = 1;
    }
  });

  it('dims with the lab’s power when it is not surging', () => {
    const set = stage();
    energyShared.uPower.value = 0.5;
    try {
      idle(set);
      expect(strips(set, 'amber')).toBeCloseTo(0.03 + 0.97 * 0.5, 5);
      expect(set.view.core.material.uniforms.uPower.value).toBe(0.5);
    } finally {
      energyShared.uPower.value = 1;
    }
  });

  it('is back to idle after a restart', () => {
    const set = stage();
    started(set, 3, 1 / 60);
    set.sim.newGame();
    set.view.update(0, 1, 1 / 60);
    expect(set.view.column.visible).toBe(true);
    expect(shown(set)).toEqual(Array(3).fill(amber().getHex()));
    expect(strips(set, 'amber')).toBeCloseTo(1, 5);
    expect(set.view.core.material.uniforms.uPower.value).toBe(1);
  });

  const angles = (view) => view.rings.flatMap((r) => [r.pivot.rotation.y, r.ring.rotation.z]);
  /** How far each angle moved, the short way round. */
  const moved = (from, to) => to.map((a, i) => Math.atan2(Math.sin(a - from[i]), Math.cos(a - from[i])));

  it('turns neighbouring rings opposite ways, faster in the surge and slower after', () => {
    const set = stage();
    const { view } = set;
    idle(set, 0);
    const turns = (step) => {
      const from = angles(view);
      step();
      return moved(from, angles(view));
    };
    const waiting = turns(() => idle(set, 0.1));
    for (let k = 0; k < 4; k++) expect(Math.sign(waiting[k])).toBe(-Math.sign(waiting[k + 2]));
    REACTOR.rings.forEach((spec, i) => {
      expect(waiting[2 * i]).toBeCloseTo(0.1 * spec.precession, 6);
      expect(waiting[2 * i + 1]).toBeCloseTo(0.1 * spec.spin, 6);
    });
    const surging = turns(() => started(set, FADE, 0.1));
    surging.forEach((a, i) => expect(a).toBeCloseTo(9 * waiting[i], 5));
    const coasting = turns(() => started(set, 8, 0.1));
    coasting.forEach((a, i) => expect(Math.abs(a)).toBeLessThan(Math.abs(waiting[i])));
  });

  it('does not jump the rings when it is started, and never lets their angles grow without bound', () => {
    const set = stage();
    const { view } = set;
    idle(set, 5);
    const before = angles(view);
    started(set, 0, 1 / 60);
    moved(before, angles(view)).forEach((a) => expect(Math.abs(a)).toBeLessThan(0.45 / 60 + 1e-6));
    for (let i = 0; i < 2000; i++) idle(set, 1);
    for (const a of angles(view)) expect(Math.abs(a)).toBeLessThanOrEqual(2 * Math.PI);
  });
});
