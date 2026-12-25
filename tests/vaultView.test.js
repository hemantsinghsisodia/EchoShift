import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createPropKit, createKitMaterial, KIT_KINDS } from '../src/render/PropKit.js';
import { createNodeConeMaterials } from '../src/render/ObjectViews.js';
import { VAULT, VAULT_MOVE, VAULT_PARTS, VaultView, vaultPlace } from '../src/render/VaultView.js';
import { LaserView } from '../src/render/LaserViews.js';
import { SceneView } from '../src/render/SceneView.js';
import { createMaterials } from '../src/render/Materials.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createEnergyMaterials, energyShared } from '../src/render/EnergyMaterials.js';
import { KIT_CATALOG, planRoom, mulberry32 } from '../src/render/LabDecor.js';
import { buildRunGeometry } from '../src/render/FittingRuns.js';
import { TRIM_PARTS, roomArea, roomTrim } from '../src/render/RoomTrim.js';
import { wallSteel } from '../src/render/WallSteel.js';
import { lightFingerprint } from '../src/render/LightFile.js';
import { TIERS } from '../src/render/Quality.js';
import { Simulation } from '../src/core/Simulation.js';
import { ROOM_CONFIGS } from '../src/rooms/index.js';
import { COLORS, PLAYER, TICK_RATE } from '../src/core/config.js';

const FRAME = 1 / TICK_RATE;
/** Room 3. */
const THREE_ = 2;
/** The laser's opening and the wall it is in, room-local, as room 3 has them. */
const OPENING = { x: 0, z: -3, half: 1.2, height: 3.2 };
const FACES = { south: -2.8, north: -3.2 };
/** What nothing of the vault may come inside. */
const CLEAR = { x: OPENING.half + 0.04, y: OPENING.height + 0.04 };
const BUDGETS = { vault_frame: 550, vault_jaw_side: 178, vault_jaw_top: 156, vault_strip_state: 16 };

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

/** Room 3 of a fresh game, the player in it, and its vault. */
function stage({ on = true } = {}) {
  const sim = new Simulation();
  sim.roomManager.begin(THREE_);
  const room = sim.rooms[THREE_];
  const laser = room.byId.grid;
  laser.active = on;
  const ctx = { ...baseCtx(), kit, kitMaterial: createKitMaterial() };
  const view = new VaultView(sim, room, ctx);
  return { sim, room, laser, ctx, view };
}

/** `seconds` of frames; `look` sees the time after each. */
function run(view, seconds, step = FRAME, look = () => {}) {
  const steps = Math.round(seconds / step);
  for (let i = 1; i <= steps; i++) {
    view.update(i * step, 1, step);
    look(i * step);
  }
}

/** Holds the jaws `open` of the way back (0 shut, 1 open). */
function hold(view, open) {
  view.open = open;
  view.pose();
  view.group.updateMatrixWorld(true);
}

const solids = (view) => [view.frame, view.left, view.right, view.top];
const everything = (view) => [...solids(view), view.strip];

/** The corners of every triangle of `meshes`, room-local, with the mean of its vertex normals. */
function triangles(room, meshes) {
  const origin = new THREE.Vector3(room.origin.x, 0, room.origin.z);
  const out = [];
  for (const mesh of meshes) {
    mesh.updateWorldMatrix(true, false);
    const position = mesh.geometry.getAttribute('position');
    const normal = mesh.geometry.getAttribute('normal');
    const index = mesh.geometry.index;
    const turn = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
    const corners = Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld).sub(origin));
    const normals = Array.from({ length: position.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(normal, i).applyMatrix3(turn).normalize());
    for (let i = 0; i < (index ? index.count : position.count); i += 3) {
      const at = [0, 1, 2].map((k) => (index ? index.getX(i + k) : i + k));
      const tri = at.map((k) => corners[k]);
      tri.normal = at.reduce((sum, k) => sum.add(normals[k]), new THREE.Vector3()).normalize();
      out.push(tri);
    }
  }
  return out;
}

const boundsOf = (tris) => new THREE.Box3().setFromPoints(tris.flat());
/** Which face of the wall a triangle is on. */
const side = (tri) => (tri[0].z + tri[1].z + tri[2].z) / 3 > OPENING.z ? 'south' : 'north';

/** Every position the jaws take, the overshoot too. */
const STATES = Array.from({ length: 22 }, (_, i) => i * 0.05);

describe('where the vault is', () => {
  it('is round room 3’s laser alone, its place and size the laser’s', () => {
    expect(ROOM_CONFIGS[THREE_].decor.vault).toEqual({ laser: 'grid' });
    const sim = new Simulation();
    for (const room of sim.rooms) if (room.index !== THREE_) expect(vaultPlace(room)).toBeNull();
    const place = vaultPlace(sim.rooms[THREE_]);
    expect(place.x).toBeCloseTo(OPENING.x, 6);
    expect(place.z).toBeCloseTo(OPENING.z, 6);
    expect(place.width).toBeCloseTo(2 * OPENING.half, 6);
    expect(place.height).toBeCloseTo(OPENING.height, 6);
    expect(place.faces.map((f) => f.z)).toEqual([expect.closeTo(FACES.south, 6), expect.closeTo(FACES.north, 6)]);
    expect(place.faces.map((f) => f.ry)).toEqual([0, Math.PI]);
    // The kit's parts are modelled round exactly this opening.
    expect(VAULT.opening).toEqual({ width: place.width, height: place.height });
    expect(VAULT.margin).toBeCloseTo(0.04, 9);
  });

  it('changes no collision and no baked light', () => {
    const sim = new Simulation();
    const plain = new Simulation({ roomConfigs: ROOM_CONFIGS.map((cfg) => (cfg.id === 3 ? { ...cfg, decor: { theme: cfg.decor.theme } } : cfg)) });
    expect(sim.rooms[THREE_].geometry).toEqual(plain.rooms[THREE_].geometry);
    expect(lightFingerprint(sim.rooms, sim.corridors)).toBe(lightFingerprint(plain.rooms, plain.corridors));
  });
});

describe('the vault’s parts', () => {
  const count = (name) => {
    const geo = kit.geometry(name);
    return (geo.index ?? geo.getAttribute('position')).count / 3;
  };
  const kinds = (name) => new Set(kit.geometry(name).getAttribute('aKind').array);

  it('come from the kit within their budgets, 900 triangles together', () => {
    expect(VAULT_PARTS).toEqual(Object.keys(BUDGETS));
    let all = 0;
    for (const [name, most] of Object.entries(BUDGETS)) {
      expect(kit.has(name), name).toBe(true);
      expect(count(name), name).toBeLessThanOrEqual(most);
      expect(count(name), name).toBeGreaterThan(most / 3);
      all += count(name);
    }
    expect(all).toBeLessThanOrEqual(900);
  });

  it('are a charcoal frame with steel and brass, steel jaws with brass wear plates, and a strip of state', () => {
    const { Kit_Metal, Kit_Brass, Kit_Steel, Kit_State, Kit_Emissive } = KIT_KINDS;
    expect(kinds('vault_strip_state')).toEqual(new Set([Kit_State]));
    for (const name of ['vault_frame', 'vault_jaw_side', 'vault_jaw_top']) {
      const used = kinds(name);
      expect(used.has(Kit_Steel), name).toBe(true);
      expect(used.has(Kit_Brass), name).toBe(true);
      expect(used.has(Kit_State) || used.has(Kit_Emissive), name).toBe(false);
    }
    expect(kinds('vault_frame').has(Kit_Metal)).toBe(true);
  });
});

describe('the view', () => {
  it('is five meshes: the frame, three jaws and the strip, each with both faces’ copies', () => {
    const { view, ctx, room } = stage();
    const meshes = [];
    view.group.traverse((o) => o.isMesh && meshes.push(o));
    expect(meshes).toHaveLength(5);
    expect(meshes).toEqual(expect.arrayContaining(everything(view)));
    for (const mesh of solids(view)) {
      expect(mesh.material).toBe(ctx.kitMaterial);
      expect(mesh.castShadow && mesh.receiveShadow).toBe(true);
    }
    expect(view.strip.castShadow).toBe(false);
    expect(view.strip.material).not.toBe(ctx.mats.red);
    expect(view.simTimed).toBe(true);
    for (const mesh of everything(view)) {
      const tris = triangles(room, [mesh]);
      const faces = tris.map(side);
      expect(faces.filter((f) => f === 'south').length).toBe(tris.length / 2);
    }
    // The left jaws are the ones on the -x side on both faces, the right ones on the +x side.
    for (const tri of triangles(room, [view.left])) for (const p of tri) expect(p.x).toBeLessThan(0);
    for (const tri of triangles(room, [view.right])) for (const p of tri) expect(p.x).toBeGreaterThan(0);
    const [l, r] = [view.left, view.right].map((m) => boundsOf(triangles(room, [m])));
    expect(l.min.x).toBeCloseTo(-r.max.x, 4);
    expect(l.max.x).toBeCloseTo(-r.min.x, 4);
  });

  it('winds every triangle to face the way it is lit, mirrored ones too, and the strip out of the wall', () => {
    const { view, room } = stage();
    for (const [name, mesh] of Object.entries({ frame: view.frame, left: view.left, right: view.right, top: view.top, strip: view.strip })) {
      const wrong = triangles(room, [mesh]).filter(([a, b, c], i, all) => {
        const wound = b.clone().sub(a).cross(c.clone().sub(a));
        return wound.dot(all[i].normal) <= 0;
      });
      expect(wrong.length, name).toBe(0);
    }
    for (const tri of triangles(room, [view.strip])) expect(tri.normal.z * (side(tri) === 'south' ? 1 : -1)).toBeCloseTo(1, 3);
    // Nothing of it looks into the wall it hangs on.
    for (const tri of triangles(room, everything(view))) {
      const face = FACES[side(tri)];
      if (tri.every((p) => Math.abs(p.z - face) < 1e-3)) expect(tri.normal.z * (side(tri) === 'south' ? 1 : -1)).toBeGreaterThan(-0.5);
    }
  });

  it('keeps the opening free, stays within its outline and 0.22 m of the wall, wherever the jaws are', () => {
    const { view, room } = stage();
    // A hair inside what is kept clear: the jaws shut right up to it.
    const opening = new THREE.Box3(new THREE.Vector3(-CLEAR.x + 1e-4, -1, -10), new THREE.Vector3(CLEAR.x - 1e-4, CLEAR.y - 1e-4, 4));
    const tri = new THREE.Triangle();
    for (const open of STATES) {
      hold(view, open);
      for (const corners of triangles(room, everything(view))) {
        expect(opening.intersectsTriangle(tri.set(...corners)), `${open}`).toBe(false);
        const out = side(corners) === 'south' ? 1 : -1;
        for (const p of corners) {
          const depth = (p.z - FACES[side(corners)]) * out;
          expect(depth, `${open}`).toBeGreaterThanOrEqual(-1e-4);
          expect(depth, `${open}`).toBeLessThanOrEqual(VAULT.depth + 1e-4);
          expect(Math.abs(p.x), `${open}`).toBeLessThanOrEqual(VAULT.half + 1e-4);
          expect(p.y, `${open}`).toBeGreaterThanOrEqual(-1e-4);
          expect(p.y, `${open}`).toBeLessThanOrEqual(VAULT.top + 1e-4);
        }
      }
    }
  });

  it('stands about 4.1 by 4 m, thicker toward the opening, the jaws shut right round it', () => {
    const { view, room } = stage();
    hold(view, 0);
    const all = boundsOf(triangles(room, everything(view)));
    expect(all.min.x).toBeCloseTo(-VAULT.half, 2);
    expect(all.max.x).toBeCloseTo(VAULT.half, 2);
    expect(all.max.y).toBeCloseTo(VAULT.top, 2);
    // The inner edges come to the clearance and no further.
    expect(boundsOf(triangles(room, [view.right])).min.x).toBeCloseTo(CLEAR.x, 3);
    expect(boundsOf(triangles(room, [view.left])).max.x).toBeCloseTo(-CLEAR.x, 3);
    expect(boundsOf(triangles(room, [view.top])).min.y).toBeCloseTo(CLEAR.y, 3);
    // The upper corners are cut off.
    const corner = triangles(room, everything(view)).flat().filter((p) => Math.abs(p.x) + p.y > VAULT.half + VAULT.top - VAULT.chamfer + 1e-3);
    expect(corner).toEqual([]);
  });

  it('slides the jaws 0.15 m back into the frame, their bolts through the collars', () => {
    const { view, room } = stage();
    const at = (open) => {
      hold(view, open);
      return [view.left, view.right, view.top].map((m) => boundsOf(triangles(room, [m])));
    };
    const [l0, r0, t0] = at(0);
    const [l1, r1, t1] = at(1);
    expect(VAULT.travel).toBeCloseTo(0.15, 9);
    expect(l1.min.x).toBeCloseTo(l0.min.x - VAULT.travel, 4);
    expect(r1.max.x).toBeCloseTo(r0.max.x + VAULT.travel, 4);
    expect(r1.min.x).toBeCloseTo(CLEAR.x + VAULT.travel, 3);
    expect(t1.min.y).toBeCloseTo(CLEAR.y + VAULT.travel, 3);
    expect(t1.max.y).toBeCloseTo(t0.max.y + VAULT.travel, 4);
    // Shut, a bolt's end stands just past its collar; open, well past it.
    expect(r0.max.x).toBeGreaterThan(1.82);
    expect(r0.max.x).toBeLessThan(1.9);
    expect(t0.max.y).toBeGreaterThan(3.78);
    expect(t0.max.y).toBeLessThan(3.86);
  });

  it('uncovers a lit channel as it opens, which the shut jaws hide', () => {
    const { view, room } = stage();
    const ray = new THREE.Raycaster();
    const origin = new THREE.Vector3(room.origin.x, 0, room.origin.z);
    /** Whether the channel is the first thing seen, looking straight at the south face. */
    const lit = (x, y) => {
      ray.set(new THREE.Vector3(x, y, 0).add(origin), new THREE.Vector3(0, 0, -1));
      return ray.intersectObjects(everything(view))[0]?.object === view.strip;
    };
    const spots = [[1.315, 0.3], [1.315, 1.5], [-1.315, 1.5], [1.315, 3.0], [0, 3.315], [0.7, 3.315]];
    hold(view, 1);
    for (const [x, y] of spots) expect(lit(x, y), `${x} ${y}`).toBe(true);
    hold(view, 0);
    // Through the teeth a little of it may still show; most of it is hidden.
    expect(spots.filter(([x, y]) => lit(x, y)).length).toBeLessThanOrEqual(2);
  });

  it.each([1, 0.6])('touches no fitting, pipe, tray, trim or post, and no laser part (density %d)', (density) => {
    const { view, room, ctx } = stage();
    const origin = new THREE.Vector3(room.origin.x, 0, room.origin.z);
    const local = (min, max) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max)).translate(origin.clone().negate());
    const around = new THREE.Box3(new THREE.Vector3(-VAULT.half, 0, FACES.north - VAULT.depth), new THREE.Vector3(VAULT.half, VAULT.top, FACES.south + VAULT.depth)).expandByScalar(0.8);
    const obstacles = [];
    const add = (name, b) => b.intersectsBox(around) && obstacles.push({ name, box: b });

    for (const s of wallSteel(roomArea(room))) {
      // The rail and the skirting run in behind the frame (below).
      if (s.kind === 'rail' || s.kind === 'skirt') continue;
      const [nx, nz] = s.n;
      const out = s.at + (nx || nz) * s.depth;
      const near = Math.min(s.at, out);
      const far = Math.max(s.at, out);
      add(s.kind, nx ? local([near, s.y0, s.from], [far, s.y1, s.to]) : local([s.from, s.y0, near], [s.to, s.y1, far]));
    }
    for (const t of roomTrim(room)) {
      const { w, h, d } = TRIM_PARTS[t.name];
      const [nx, nz] = t.n;
      const half = new THREE.Vector3(nx ? d : w / 2, h / 2, nz ? d : w / 2);
      add(t.name, local([t.x - half.x, t.y - half.y, t.z - half.z], [t.x + half.x, t.y + half.y, t.z + half.z]));
    }

    const plan = planRoom(room, KIT_CATALOG, mulberry32(room.cfg.id), { density });
    const up = new THREE.Vector3(0, 1, 0);
    for (const p of plan.pieces) {
      const geo = kit.geometry(p.name);
      geo.computeBoundingBox();
      const turn = new THREE.Quaternion().setFromAxisAngle(up, p.rotY);
      add(p.name, geo.boundingBox.clone().applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(p.x, p.y, p.z), turn, new THREE.Vector3(1, 1, 1))));
    }
    // The pipes, trays, their hangers and fittings, triangle by triangle.
    const runs = buildRunGeometry(kit, plan.elements);
    const position = runs.getAttribute('position');
    const index = runs.index;
    for (let i = 0; i < (index ? index.count : position.count); i += 3) {
      const corners = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(position, index ? index.getX(i + k) : i + k));
      add('run', new THREE.Box3().setFromPoints(corners));
    }
    runs.dispose();
    // The laser's own posts, header, sheet and lights.
    const laser = new LaserView(room.byId.grid, ctx);
    laser.group.updateMatrixWorld(true);
    laser.group.traverse((o) => {
      // Its posts, header and lights; the sheet and its haze are light, not things.
      if (o.isMesh && !o.material.isShaderMaterial) add('laser', new THREE.Box3().setFromObject(o).translate(origin.clone().negate()));
    });

    // The equipment beside the door and the pipes over it are near enough to matter.
    expect(obstacles.map((o) => o.name)).toEqual(expect.arrayContaining(['decor_bank', 'decor_cabinet', 'run', 'laser']));
    const tri = new THREE.Triangle();
    const hit = new Set();
    for (const open of [0, 0.5, 1, 1.05]) {
      hold(view, open);
      for (const corners of triangles(room, everything(view))) {
        tri.set(...corners);
        // The laser's merged meshes span the whole gap, which the vault keeps out of by the clearance test above.
        for (const o of obstacles) if (o.name !== 'laser' && o.box.intersectsTriangle(tri)) hit.add(o.name);
      }
    }
    expect([...hit]).toEqual([]);
    for (const o of obstacles.filter((b) => b.name === 'laser')) {
      expect(Math.max(-o.box.min.x, o.box.max.x)).toBeLessThan(CLEAR.x);
      // The header's top is up inside the wall over the gap.
      expect(o.box.max.y).toBeLessThan(CLEAR.y + 0.12);
      expect(o.box.max.z).toBeLessThan(FACES.south);
      expect(o.box.min.z).toBeGreaterThan(FACES.north);
    }
  });

  it('covers the rail and the skirting that run in behind it, with no hole for them to show through', () => {
    const { view, room } = stage();
    view.group.updateMatrixWorld(true);
    const origin = new THREE.Vector3(room.origin.x, 0, room.origin.z);
    const ray = new THREE.Raycaster();
    let looked = 0;
    for (const s of wallSteel(roomArea(room))) {
      if (s.kind !== 'rail' && s.kind !== 'skirt') continue;
      const at = s.at - room.origin.z;
      const face = Object.entries(FACES).find(([, z]) => Math.abs(z - at) < 1e-3);
      if (!face) continue;
      const out = face[0] === 'south' ? 1 : -1;
      for (let x = -VAULT.half + 0.003; x < VAULT.half; x += 0.023) {
        if (x < s.from - room.origin.x || x > s.to - room.origin.x || Math.abs(x) < CLEAR.x) continue;
        for (const y of [s.y0 + 0.003, (s.y0 + s.y1) / 2, s.y1 - 0.003]) {
          ray.set(new THREE.Vector3(x, y, face[1] + out).add(origin), new THREE.Vector3(0, 0, -out));
          const first = ray.intersectObject(view.frame)[0] ?? ray.intersectObject(view.strip)[0];
          expect(first, `${s.kind} at ${x.toFixed(2)} ${y.toFixed(2)}`).toBeDefined();
          expect((first.point.z - room.origin.z - face[1]) * out).toBeGreaterThan(s.depth + 0.004);
          looked++;
        }
      }
    }
    expect(looked).toBeGreaterThan(100);
  });
});

describe('the jaws', () => {
  it('are where the laser says at once when the kit arrives', () => {
    for (const on of [true, false]) {
      const { view } = stage({ on });
      expect(view.open).toBe(on ? 0 : 1);
      expect(view.right.position.x).toBeCloseTo(on ? 0 : VAULT.travel, 9);
      expect(view.left.position.x).toBeCloseTo(on ? 0 : -VAULT.travel, 9);
      expect(view.top.position.y).toBeCloseTo(on ? 0 : VAULT.travel, 9);
      expect(view.frame.position.length()).toBe(0);
      expect(view.strip.position.length()).toBe(0);
    }
  });

  it('open heavily but quickly when the laser goes off, with a tiny overshoot into a soft stop', () => {
    const { view, laser } = stage();
    laser.active = false;
    let most = 0;
    const seen = {};
    run(view, 1.2, FRAME, (t) => {
      most = Math.max(most, view.open);
      for (const at of [0.05, 0.3, 0.45, 1.2]) if (Math.abs(t - at) < FRAME / 2) seen[at] = view.open;
    });
    // Not there at a stroke: it has to get going.
    expect(seen[0.05]).toBeLessThan(0.2);
    expect(seen[0.3]).toBeGreaterThan(0.85);
    expect(seen[0.45]).toBeGreaterThan(0.99);
    expect(most).toBeGreaterThan(1.01);
    expect(most).toBeLessThan(1.05);
    expect(seen[1.2]).toBe(1);
    expect(view.right.position.x).toBeCloseTo(VAULT.travel, 9);
  });

  it('slam shut when it comes back, with one small rebound, never past the shut line', () => {
    const { view, laser } = stage({ on: false });
    laser.active = true;
    let touched = null;
    let rebounds = 0;
    let high = 0;
    let was = view.open;
    run(view, 1.2, 1 / 240, (t) => {
      expect(view.open).toBeGreaterThanOrEqual(0);
      if (touched === null && view.open === 0) touched = t;
      if (touched !== null && was === 0 && view.open > 0) rebounds++;
      if (touched !== null) high = Math.max(high, view.open);
      was = view.open;
    });
    expect(touched).toBeGreaterThan(0.27);
    expect(touched).toBeLessThan(0.33);
    expect(rebounds).toBe(1);
    expect(high).toBeGreaterThan(0.03);
    expect(high).toBeLessThan(0.12);
    expect(view.open).toBe(0);
  });

  it('follow the laser however often it changes, and turn round smoothly part way', () => {
    const { view, laser } = stage();
    let last = view.open;
    const look = () => {
      expect(view.open).toBeGreaterThanOrEqual(0);
      expect(view.open).toBeLessThan(1.06);
      expect(Math.abs(view.open - last)).toBeLessThan(0.13);
      last = view.open;
    };
    for (const [on, seconds] of [[false, 0.12], [true, 0.1], [false, 0.15], [true, 0.33], [false, 0.05], [true, 1.5]]) {
      laser.active = on;
      run(view, seconds, FRAME, look);
    }
    expect(view.open).toBe(0);
    laser.active = false;
    run(view, 1.5, FRAME, look);
    expect(view.open).toBe(1);
  });

  it('move the same at any frame rate', () => {
    for (const on of [false, true]) {
      const [a, b] = [1 / 30, 1 / 144].map((step) => {
        const { view, laser } = stage({ on: !on });
        laser.active = on;
        const at = [];
        run(view, 1 / 6, step);
        at.push(view.open);
        run(view, 1 / 6, step);
        at.push(view.open);
        return at;
      });
      a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 1));
    }
  });

  it('hold still while the game is paused', () => {
    const { view, laser } = stage();
    laser.active = false;
    run(view, 0.1);
    const before = view.open;
    for (let i = 0; i < 30; i++) view.update(100 + i, 1, 0);
    expect(view.open).toBe(before);
    view.update(200, 1, FRAME);
    expect(view.open).toBeGreaterThan(before);
  });

  it('open for an Echo or a player on the plate, and are shut at once after a restart', () => {
    const { sim, room, view } = stage();
    const tick = () => {
      sim.step();
      view.update(sim.tick / TICK_RATE, 1, FRAME);
    };
    tick();
    expect(view.open).toBe(0);
    const plate = room.byId.pA.pos;
    sim.player.teleport(plate.x, plate.y, plate.z, 0);
    for (let i = 0; i < 90; i++) tick();
    expect(room.byId.grid.active).toBe(false);
    expect(view.open).toBe(1);
    expect(sim.restartRoom()).toBe(true);
    tick();
    expect(room.byId.grid.active).toBe(true);
    expect(view.open).toBe(0);
    expect(view.right.position.x).toBeCloseTo(0, 9);
  });

  it('are shut to a player who has to get through: the opening is never narrowed', () => {
    expect(2 * CLEAR.x).toBeGreaterThan(2 * OPENING.half);
    expect(CLEAR.y).toBeGreaterThan(OPENING.height);
    expect(VAULT.depth).toBeLessThan(PLAYER.radius);
  });
});

describe('the strip', () => {
  it('is the lab’s red while the laser is on and the doors’ open green while it is off, at once', () => {
    const { view, laser, ctx } = stage();
    view.update(0, 1, 0);
    expect(view.strip.material.color.equals(ctx.mats.red.userData.baseColor)).toBe(true);
    laser.active = false;
    view.update(0, 1, 0);
    expect(view.strip.material.color.equals(ctx.mats.green.userData.baseColor)).toBe(true);
    laser.active = true;
    view.update(0, 1, FRAME);
    expect(view.strip.material.color.equals(ctx.mats.red.userData.baseColor)).toBe(true);
    // The shared materials are only read.
    expect(ctx.mats.red.color.equals(ctx.mats.red.userData.baseColor)).toBe(true);
    expect(ctx.mats.green.color.equals(ctx.mats.green.userData.baseColor)).toBe(true);
  });

  it('fails with the lab’s power, like the clock’s ring', () => {
    const { view } = stage();
    expect(view.strip.material.isMeshBasicMaterial).toBe(true);
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: THREE.ShaderLib.basic.fragmentShader };
    view.strip.material.onBeforeCompile(shader, null);
    expect(shader.uniforms.uPower).toBe(energyShared.uPower);
    expect(shader.fragmentShader).toContain('diffuseColor.rgb *= uPower');
  });

  it('disposes its own strip material and nothing shared', () => {
    const { view, ctx } = stage();
    const own = vi.spyOn(view.strip.material, 'dispose');
    const shared = [ctx.kitMaterial, ctx.mats.red, ctx.mats.green, ...everything(view).map((m) => m.geometry)].map((s) => vi.spyOn(s, 'dispose'));
    view.dispose();
    expect(own).toHaveBeenCalledOnce();
    for (const spy of shared) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('runs its motion within the numbers it is tuned by', () => {
    expect(VAULT_MOVE.shut.time).toBeCloseTo(0.3, 9);
    expect(VAULT_MOVE.open.damping).toBeGreaterThan(0.65);
    expect(VAULT_MOVE.open.damping).toBeLessThan(1);
    expect(VAULT_MOVE.step).toBeLessThanOrEqual(1 / 120);
  });
});

describe('the vault in the scene', () => {
  /** A SceneView's object views, without a renderer. */
  const scene = () => {
    const sim = new Simulation();
    const view = Object.create(SceneView.prototype);
    Object.assign(view, {
      sim,
      viewCtx: baseCtx(),
      renderer: { labEnv: { bind: () => {} } },
      lab: { roomInfo: sim.rooms.map(() => ({ cones: [] })), plugs: sim.rooms.map(() => new THREE.Object3D()) },
      visibleRoom: THREE_,
      kit: null,
    });
    view.roomGroups = sim.rooms.map(() => new THREE.Group());
    view.views = sim.rooms.map(() => []);
    return view;
  };
  const vaults = (view) => view.views.flatMap((views, room) => views.filter((v) => v instanceof VaultView).map((vault) => ({ room, vault })));

  it('is put in room 3 when the kit arrives, and nowhere else', () => {
    const view = scene();
    view.setKit(kit);
    const [{ room, vault }, ...more] = vaults(view);
    expect(more).toEqual([]);
    expect(room).toBe(THREE_);
    expect(view.roomGroups[THREE_].children).toContain(vault.group);
    view.setKit(kit);
    expect(vaults(view)).toHaveLength(1);
  });

  it('is left out of a kit that lacks its parts', () => {
    const view = scene();
    view.setKit({
      has: (n) => n !== 'vault_jaw_top' && kit.has(n),
      geometry: (n) => (n === 'vault_jaw_top' ? null : kit.geometry(n)),
      anchor: (n) => kit.anchor(n),
      merged: (key, build) => kit.merged(key, build),
    });
    expect(vaults(view)).toEqual([]);
  });
});
