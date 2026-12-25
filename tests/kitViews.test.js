import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit } from '../src/render/PropKit.js';
import { createObjectView, createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials } from '../src/render/EnergyMaterials.js';
import { SceneView } from '../src/render/SceneView.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { Door } from '../src/objects/Door.js';
import { PressurePlate } from '../src/objects/PressurePlate.js';
import { Switch } from '../src/objects/Switch.js';
import { TimedButton } from '../src/objects/TimedButton.js';
import { Laser } from '../src/objects/Laser.js';
import { EnergyNode } from '../src/objects/EnergyNode.js';
import { EchoFurnace } from '../src/objects/EchoFurnace.js';
import { circleOverlapsRect } from '../src/physics/Collision.js';
import { COLORS, PLAYER } from '../src/core/config.js';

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

const sim = new Simulation();
const everyObject = sim.rooms.flatMap((room) => room.objects);
const ofType = (type) => everyObject.filter((o) => o instanceof type);

const usesKit = (view) => {
  let found = false;
  view.group.traverse((o) => {
    if (o.isMesh && o.geometry.getAttribute('aKind')) found = true;
  });
  return found;
};

/** Solid lit meshes (not the glowing state parts, beams or cones), in world space. */
const solidMeshes = (view) => {
  const out = [];
  view.group.updateMatrixWorld(true);
  view.group.traverse((o) => {
    if (o.isMesh && o.material.isMeshStandardMaterial) out.push(o);
  });
  return out;
};

const vertices = (mesh) => {
  const position = mesh.geometry.getAttribute('position');
  return Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld));
};

/** What a view says about its object's state: the one glow material its indicators share, or the node orb's colour. */
const stateShown = (view) => {
  if (view.indicators) {
    const shown = new Set(view.indicators.map((m) => m.material));
    expect(shown.size).toBe(1);
    return [...shown][0];
  }
  return view.core.material.uniforms.uColor.value.getHex();
};

/** The states each kind of object can be in, as simulation state. */
function statesOf(obj) {
  if (obj instanceof PressurePlate) return [{ signal: false }, { signal: true }];
  if (obj instanceof Switch || obj instanceof TimedButton) return [{ signal: false }, { signal: true }];
  if (obj instanceof Door) {
    const closed = { sealed: false, locked: false, openAmount: 0, wantOpen: false };
    return [closed, { ...closed, openAmount: 1, wantOpen: true }, { ...closed, locked: true }, { ...closed, sealed: true }, { ...closed, role: 'exit' }];
  }
  if (obj instanceof Laser) return [{ active: true }, { active: false }];
  if (obj instanceof EnergyNode) return [{ enabled: false, activated: false }, { enabled: true, activated: false }, { enabled: true, activated: true }];
  if (obj instanceof EchoFurnace) return [{ lit: false }, { lit: true }];
  return [{}];
}

/** Put `obj` in a state for the length of `fn`, then give it back what it had. */
function inState(obj, state, fn) {
  const before = Object.fromEntries(Object.keys(state).map((k) => [k, obj[k]]));
  Object.assign(obj, state);
  try {
    fn();
  } finally {
    Object.assign(obj, before);
  }
}

describe('object views from the kit', () => {
  it('show every object in every state exactly as the primitive views do', () => {
    const ctx = baseCtx();
    let kitViews = 0;
    for (const obj of everyObject) {
      const plain = createObjectView(obj, ctx);
      const dressed = createObjectView(obj, { ...ctx, kit });
      expect(!!dressed, obj.id).toBe(!!plain);
      if (!plain) continue;
      expect(usesKit(plain), obj.id).toBe(false);
      if (usesKit(dressed)) kitViews++;
      for (const state of statesOf(obj)) {
        inState(obj, state, () => {
          plain.update(1, 1, 1 / 60);
          dressed.update(1, 1, 1 / 60);
          if (obj.constructor.name === 'MovingPlatform') return;
          expect(stateShown(dressed), `${obj.id} ${JSON.stringify(state)}`).toBe(stateShown(plain));
        });
      }
    }
    // Every object is dressed from the kit: doors, plates, consoles, nodes, lasers, furnaces and platforms.
    expect(kitViews).toBe(everyObject.length);
  });

  it('uses primitives for just the objects whose parts the file lacks', () => {
    const ctx = { ...baseCtx(), kit: without('plate_base') };
    expect(usesKit(createObjectView(ofType(PressurePlate)[0], ctx))).toBe(false);
    expect(usesKit(createObjectView(ofType(Door)[0], ctx))).toBe(true);
    expect(usesKit(createObjectView(ofType(Switch)[0], ctx))).toBe(true);
  });
});

describe('plates', () => {
  it('keeps the lit disc inside the square trigger', () => {
    const ctx = { ...baseCtx(), kit };
    for (const plate of ofType(PressurePlate)) {
      const view = createObjectView(plate, ctx);
      view.group.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(view.disc);
      const reach = plate.size / 2 + 0.1;
      expect(box.max.x - plate.pos.x).toBeLessThanOrEqual(reach);
      expect(plate.pos.x - box.min.x).toBeLessThanOrEqual(reach);
      expect(box.max.z - plate.pos.z).toBeLessThanOrEqual(reach);
      expect(plate.pos.z - box.min.z).toBeLessThanOrEqual(reach);
      // And the disc is most of what a player sees: it is not a token dot in a wide ring.
      expect(box.max.x - box.min.x).toBeGreaterThan(plate.size * 0.8);
    }
  });

  it('keeps the round base clear of walls, blocks and doors', () => {
    const ctx = { ...baseCtx(), kit };
    for (const room of sim.rooms) {
      const solid = [...room.geometry.walls, ...room.geometry.blocks, ...room.geometry.glass, ...room.doors.map((d) => d.box)];
      for (const plate of room.objects.filter((o) => o instanceof PressurePlate)) {
        const view = createObjectView(plate, ctx);
        const box = new THREE.Box3().setFromObject(view.group);
        const radius = (box.max.x - box.min.x) / 2;
        // Only what stands beside it: a plate on a ledge rests on the block below.
        const beside = solid.filter((b) => b.max[1] > plate.pos.y + 0.01 && b.min[1] < plate.pos.y + 0.1);
        for (const b of beside) expect(circleOverlapsRect(plate.pos.x, plate.pos.z, radius, b), `${room.cfg.name} ${plate.id}`).toBe(false);
      }
    }
  });

  it('sinks the disc when pressed, also in a view built while someone is on it', () => {
    const plate = ofType(PressurePlate)[0];
    const ctx = { ...baseCtx(), kit };
    const idle = createObjectView(plate, ctx);
    idle.update(0, 1, 1);
    inState(plate, { signal: true }, () => {
      const late = createObjectView(plate, ctx);
      late.update(0, 1, 0);
      expect(late.disc.position.y).toBeCloseTo(idle.disc.position.y - 0.03, 5);
    });
  });
});

/** A door on its own, at the origin. */
const loneDoor = (width, axis) => new Door({ id: 'd', type: 'door', pos: [0, 0, 0], width, axis }, { toWorld: (x, y, z) => ({ x, y, z }), clock: 0 });

describe('doors of every size and direction', () => {
  const cases = [2.4, 2.2].flatMap((width) => ['x', 'z'].map((axis) => [width, axis]));

  it.each(cases)('leaves the doorway of a %s m door along %s clear when open', (width, axis) => {
    for (const parts of [kit, null]) {
      const door = loneDoor(width, axis);
      const view = createObjectView(door, { ...baseCtx(), kit: parts });
      door.openAmount = 1;
      view.update(0, 1, 1 / 60);
      view.group.updateMatrixWorld(true);
      const meshes = [];
      view.group.traverse((o) => {
        if (o.isMesh && o.visible) meshes.push(o);
      });
      const ray = new THREE.Raycaster();
      const through = new THREE.Vector3(0, 0, -1).transformDirection(view.group.matrixWorld);
      // Up to 3 m: higher than the top of a jumping player's head, below the cut corners of the header.
      const half = width / 2 - 0.06;
      for (let along = -half; along <= half + 1e-9; along += half / 12) {
        for (let y = 0.05; y < 3; y += 0.15) {
          ray.set(view.group.localToWorld(new THREE.Vector3(along, y, 2)), through);
          expect(ray.intersectObjects(meshes, false), `${width} ${axis} at ${along.toFixed(2)}, ${y.toFixed(2)}`).toHaveLength(0);
        }
      }
    }
  });

  it.each(cases)('closes a %s m door along %s without a gap', (width, axis) => {
    for (const parts of [kit, null]) {
      const view = createObjectView(loneDoor(width, axis), { ...baseCtx(), kit: parts });
      view.update(0, 1, 1 / 60);
      view.group.updateMatrixWorld(true);
      const span = (leaf) => {
        const box = new THREE.Box3();
        for (const m of leaf.children) if (!view.sweeps.includes(m)) box.expandByObject(m);
        return axis === 'x' ? [box.min.x, box.max.x] : [-box.max.z, -box.min.z];
      };
      expect(span(view.right)[0] - span(view.left)[1]).toBeLessThan(0.01);
    }
  });
});

/**
 * Faces of `view` that lie in the same plane as a face of one of `boxes`, look the same way and overlap it: the two
 * fight for the same pixels and flicker. Only upright and level faces can, the boxes being axis-aligned.
 */
function sharedFaces(view, boxes) {
  const found = [];
  view.group.updateMatrixWorld(true);
  view.group.traverse((mesh) => {
    if (!mesh.isMesh || !mesh.visible) return;
    const points = vertices(mesh);
    const index = mesh.geometry.index;
    const count = index ? index.count : points.length;
    for (let i = 0; i < count; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => points[index ? index.getX(i + k) : i + k]);
      const normal = new THREE.Triangle(a, b, c).getNormal(new THREE.Vector3());
      const axis = ['x', 'y', 'z'].findIndex((k) => Math.abs(normal[k]) > 0.999);
      if (axis < 0) continue;
      const k = 'xyz'[axis];
      const [u, v] = ['x', 'y', 'z'].filter((n) => n !== k);
      // Nothing looks up from below the ground floor, so faces turned down there never show.
      if (k === 'y' && normal.y < 0 && a.y < 0.001) continue;
      for (const box of boxes) {
        const plane = normal[k] > 0 ? box.max[axis] : box.min[axis];
        if (Math.abs(a[k] - plane) > 0.002) continue;
        const iu = 'xyz'.indexOf(u);
        const iv = 'xyz'.indexOf(v);
        // Sample the triangle: a point of it strictly inside the box face, with nothing solid just in front of it
        // (a buried face cannot be seen), is a fight.
        const inside = [[1 / 3, 1 / 3], [0.8, 0.1], [0.1, 0.8], [0.1, 0.1], [0.45, 0.45], [0.45, 0.1], [0.1, 0.45]].some(([s, t]) => {
          const p = a.clone().addScaledVector(b.clone().sub(a), s).addScaledVector(c.clone().sub(a), t);
          if (!(p[u] > box.min[iu] + 1e-4 && p[u] < box.max[iu] - 1e-4 && p[v] > box.min[iv] + 1e-4 && p[v] < box.max[iv] - 1e-4)) return false;
          p.addScaledVector(normal, 0.003);
          return !boxes.some((o) => ['x', 'y', 'z'].every((n, j) => p[n] > o.min[j] && p[n] < o.max[j]));
        });
        if (inside) found.push(`${k}=${a[k].toFixed(3)} (${u} ${a[u].toFixed(2)}, ${v} ${a[v].toFixed(2)})`);
      }
    }
  });
  return [...new Set(found)];
}

describe('doors and the walls around them', () => {
  const around = [
    ...sim.rooms.flatMap((room) => [...room.geometry.floors, ...room.geometry.walls, ...room.geometry.blocks, ...room.geometry.glass]),
    ...sim.corridors.flatMap((c) => c.boxes),
  ];

  it.each([
    ['kit', () => kit],
    ['fallback', () => null],
  ])('share no visible face on any door in the lab (%s)', (_, parts) => {
    const doors = ofType(Door);
    expect(new Set(doors.map((d) => d.axis))).toEqual(new Set(['x', 'z']));
    expect(new Set(doors.map((d) => d.width)).size).toBeGreaterThan(1);
    for (const door of doors) {
      const view = createObjectView(door, { ...baseCtx(), kit: parts() });
      view.update(0, 1, 1 / 60);
      expect(sharedFaces(view, around), `${door.id} at ${door.pos.x}, ${door.pos.y}, ${door.pos.z}`).toEqual([]);
    }
  });
});

describe('solid shapes match their collision', () => {
  it('keeps consoles and nodes within 0.1 m of their box below 0.9 m, whichever way they face', () => {
    const ctx = { ...baseCtx(), kit };
    const solids = everyObject.filter((o) => o instanceof Switch || o instanceof TimedButton || o instanceof EnergyNode);
    expect(solids.length).toBeGreaterThan(8);
    for (const obj of solids) {
      const view = createObjectView(obj, ctx);
      view.update(0, 1, 1 / 60);
      let checked = 0;
      for (const mesh of solidMeshes(view)) {
        for (const v of vertices(mesh)) {
          if (v.y >= obj.pos.y + 0.9) continue;
          checked++;
          expect(v.x, obj.id).toBeGreaterThanOrEqual(obj.box.min[0] - 0.1);
          expect(v.x, obj.id).toBeLessThanOrEqual(obj.box.max[0] + 0.1);
          expect(v.z, obj.id).toBeGreaterThanOrEqual(obj.box.min[2] - 0.1);
          expect(v.z, obj.id).toBeLessThanOrEqual(obj.box.max[2] + 0.1);
        }
      }
      expect(checked, obj.id).toBeGreaterThan(20);
    }
  });
});

describe('console controls agree with the simulation', () => {
  const press = (obj) => obj.interact({ kind: 'player' }, {});

  it('throws the lever with the state and never shows green for a switch that is off', () => {
    const run = new Simulation();
    const sw = run.rooms.flatMap((r) => r.objects).find((o) => o instanceof Switch && o.mode === 'toggle');
    const ctx = { ...baseCtx(), kit };
    const view = createObjectView(sw, ctx);
    const look = () => {
      view.update(0, 1, 1);
      return { down: view.lever.rotation.x > 0.3, up: view.lever.rotation.x < -0.3, shows: stateShown(view) };
    };
    expect(look()).toEqual({ down: false, up: true, shows: ctx.mats.blue });
    press(sw);
    sw.sense();
    expect(look()).toEqual({ down: true, up: false, shows: ctx.mats.green });
    press(sw);
    sw.sense();
    // The very next frame after switching off: no green flash from the press.
    expect(look()).toEqual({ down: false, up: true, shows: ctx.mats.blue });
  });

  it('is right from the first frame when the kit arrives late, and after a room restart', () => {
    const run = new Simulation();
    const sw = run.rooms.flatMap((r) => r.objects).find((o) => o instanceof Switch && o.mode === 'toggle');
    press(sw);
    sw.sense();
    const ctx = { ...baseCtx(), kit };
    const view = createObjectView(sw, ctx);
    view.update(0, 1, 0);
    expect(view.lever.rotation.x).toBeGreaterThan(0.3);
    expect(stateShown(view)).toBe(ctx.mats.green);
    sw.reset();
    view.update(0, 1, 1);
    expect(view.lever.rotation.x).toBeLessThan(-0.3);
    expect(stateShown(view)).toBe(ctx.mats.blue);
  });

  it('counts a timed button down around its ring of ten', () => {
    const button = ofType(TimedButton)[0];
    const view = createObjectView(button, { ...baseCtx(), kit });
    const lit = () => view.segments.filter((s) => s.material === view.mats.green).length;
    view.update(0, 1, 1 / 60);
    expect(view.segments).toHaveLength(10);
    expect(lit()).toBe(0);
    const clock = button.room.clock;
    inState(button, { activeUntil: clock + button.durationTicks, signal: true }, () => {
      view.update(0, 1, 1 / 60);
      expect(lit()).toBe(10);
      button.activeUntil = clock + button.durationTicks * 0.45;
      view.update(0, 1, 1 / 60);
      expect(lit()).toBe(5);
    });
  });
});

describe('a laser that fills a volume', () => {
  const field = ofType(Laser).find((l) => l.box.max[0] - l.box.min[0] > 0.5 && l.box.max[2] - l.box.min[2] > 0.5);
  const size = [0, 1, 2].map((i) => field.box.max[i] - field.box.min[i]);

  it.each([true, false])('draws the grid on all four sides of the box (kit: %s)', (dressed) => {
    const view = createObjectView(field, { ...baseCtx(), kit: dressed ? kit : null });
    inState(field, { active: true }, () => view.update(0, 1, 1 / 60));
    const sheets = view.beams.filter((b) => b.name === 'laserSheet');
    expect(sheets).toHaveLength(4);
    const faces = sheets.map((s) => `${s.position.x.toFixed(2)},${s.position.z.toFixed(2)}`).sort();
    const [hx, hz] = [size[0] / 2, size[2] / 2];
    expect(faces).toEqual([[-hx, 0], [hx, 0], [0, -hz], [0, hz]].map(([x, z]) => `${x.toFixed(2)},${z.toFixed(2)}`).sort());
    for (const b of view.beams) expect(b.visible).toBe(true);
    inState(field, { active: false }, () => view.update(0, 1, 1 / 60));
    for (const b of view.beams) expect(b.visible).toBe(false);
  });

  it('marks every spot on the floor where a player would be hit, on and off', () => {
    const view = createObjectView(field, baseCtx());
    const mark = view.group.getObjectByName('laserArea');
    const seen = [];
    for (const active of [true, false]) {
      inState(field, { active }, () => view.update(0, 1, 1 / 60));
      expect(mark.visible).toBe(true);
      seen.push(mark.material.uniforms.uOn.value);
    }
    expect(seen).toEqual([1, 0]);
    expect(mark.material.blending).toBe(THREE.NormalBlending);
    // A player is hit when their body touches the box, so the marked area is wider than the box by their radius.
    expect(mark.scale.x).toBeCloseTo(size[0] + 2 * PLAYER.radius, 5);
    expect(mark.scale.y).toBeCloseTo(size[2] + 2 * PLAYER.radius, 5);
    expect(view.group.position.y + mark.position.y).toBeLessThan(0.03);
    expect(mark.material.uniforms.uRadius.value).toBeCloseTo(PLAYER.radius, 5);
    const probe = (x, z) => field.hits({ pos: { x, y: 0, z }, radius: PLAYER.radius, height: PLAYER.height });
    inState(field, { active: true }, () => {
      const cx = (field.box.min[0] + field.box.max[0]) / 2;
      const cz = (field.box.min[2] + field.box.max[2]) / 2;
      expect(probe(cx + mark.scale.x / 2 - 0.02, cz)).toBe(true);
      expect(probe(cx + mark.scale.x / 2 + 0.02, cz)).toBe(false);
    });
  });
});

describe('laser frames in their walls', () => {
  // Every wall a sheet or beam runs into is 0.4 m thick: posts left at the ends of the box would be buried in it.
  it('stands every kit post where it can be seen, not buried in a wall', () => {
    const ctx = { ...baseCtx(), kit };
    let lasers = 0;
    for (const room of sim.rooms) {
      const inside = (v) =>
        room.geometry.walls.some(
          (w) => v.x > w.min[0] + 0.01 && v.x < w.max[0] - 0.01 && v.z > w.min[2] + 0.01 && v.z < w.max[2] - 0.01 && w.min[1] < v.y,
        );
      for (const laser of room.lasers) {
        lasers++;
        const view = createObjectView(laser, ctx);
        const axis = view.alongX ? 'x' : 'z';
        const ends = [[], []];
        for (const mesh of solidMeshes(view)) {
          for (const v of vertices(mesh)) {
            if (v.y < 1) ends[v[axis] < view.group.position[axis] ? 0 : 1].push(v);
          }
        }
        for (const end of ends) {
          expect(end.length, laser.id).toBeGreaterThan(20);
          // At a wall's free end the post stands half out of it; anywhere else it is wholly clear.
          const shown = end.filter((v) => !inside(v)).length / end.length;
          expect(shown, `${room.cfg.name} ${laser.id}`).toBeGreaterThan(0.4);
        }
      }
    }
    expect(lasers).toBe(6);
  });
});

describe('swapping in the kit during play', () => {
  /** A SceneView's object views, without a renderer. */
  const stage = () => {
    const run = new Simulation();
    const ctx = baseCtx();
    const bound = [];
    const view = Object.create(SceneView.prototype);
    Object.assign(view, {
      sim: run,
      viewCtx: ctx,
      renderer: { labEnv: { bind: (m) => bound.push(...m) } },
      lab: { roomInfo: run.rooms.map(() => ({ cones: [] })) },
      visibleRoom: 0,
      kit: null,
    });
    view.roomGroups = run.rooms.map(() => new THREE.Group());
    view.views = run.rooms.map((room, i) =>
      room.objects.flatMap((obj) => {
        const v = createObjectView(obj, ctx);
        if (!v) return [];
        obj.view = v;
        view.roomGroups[i].add(v.group);
        return [v];
      }),
    );
    return { view, run, ctx, bound };
  };

  it('rebuilds every view in place and keeps the pressed, open and charged look', () => {
    const { view, run, ctx, bound } = stage();
    const room = run.rooms[0];
    const plate = room.objects.find((o) => o instanceof PressurePlate) ?? run.rooms[1].objects.find((o) => o instanceof PressurePlate);
    const door = room.exitDoor;
    const node = room.nodes[0];
    plate.signal = true;
    door.openAmount = 1;
    node.enabled = true;
    node.activated = true;
    const old = [plate.view, door.view, node.view];
    view.setKit(kit);
    for (const [obj, previous] of [plate, door, node].map((o, i) => [o, old[i]])) {
      expect(obj.view).not.toBe(previous);
      expect(usesKit(obj.view)).toBe(true);
      const i = obj.room.index;
      expect(view.roomGroups[i].children).toContain(obj.view.group);
      expect(view.roomGroups[i].children).not.toContain(previous.group);
      expect(view.views[i]).toContain(obj.view);
      expect(view.views[i]).not.toContain(previous);
      obj.view.update(0, 1, 0);
    }
    expect(stateShown(plate.view)).toBe(ctx.mats.green);
    expect(stateShown(door.view)).toBe(ctx.mats.green);
    expect(door.view.left.position.x).toBeLessThan(-door.width * 0.6);
    expect(node.view.core.material.uniforms.uColor.value.getHex()).toBe(COLORS.green);
    // The kit's reflections, the reactor's and those on the Hunter asleep in room 6 follow the lab's power.
    expect(bound).toHaveLength(3);
    expect(view.views[5].map((v) => v.material)).toContain(bound[2]);
    const reactor = run.rooms[7].byId.reactor.view;
    expect(reactor.material).toBe(bound[1]);
    expect(reactor.rings[0].ring.castShadow).toBe(true);
    // Its parts take the coloured light around them.
    for (const material of bound) {
      const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.physical.vertexShader, fragmentShader: THREE.ShaderLib.physical.fragmentShader };
      material.onBeforeCompile(shader, null);
      expect(shader.uniforms.uGlowMap).toBe(ctx.mats.lab.uGlowMap);
      expect(shader.fragmentShader).toContain('labGlow(');
    }
    // The node's light shaft that lights the dust is the new view's.
    expect(view.dustCones).toContain(node.view.coneGreen);
    // A second file, or none, changes nothing.
    const now = door.view;
    view.setKit(kit);
    view.setKit(null);
    expect(door.view).toBe(now);
  });
});
