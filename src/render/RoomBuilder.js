import * as THREE from 'three';
import { COLORS } from '../core/config.js';
import { createConeMaterial, createLightCone } from './LightCones.js';
import { CORRIDOR_HEIGHT } from '../puzzle/LabLayout.js';
import { NO_REFLECTION_LAYER } from './FloorReflector.js';
import { ceilingPanels, clearOfWalls, corridorLamp } from './CeilingPanels.js';
import { bakeLabMap, useLabMap } from './LabMap.js';
import { accentColors } from './ViewParts.js';
import { buildWallSteel } from './WallSteel.js';
import { labAreas } from './RoomTrim.js';
import { contactBoxes } from './LabDecor.js';
import { COOLANT_Y, createCoolantMaterial } from './Coolant.js';
import { splitWall, windowOpening } from './ControlWindow.js';
import { dockOpening } from './HunterDock.js';
import { fanOpening } from './WallFan.js';
import { SKYLIGHT, lidGeometry, skylightCut, skylightPlace, spandrelGeometry } from './Skylight.js';

/** Lamp strength multiplier for the escape chamber. Below 1: it is small, so its walls sit close to the lamps. */
const ESCAPE_LIGHT_GAIN = 0.55;

/** Ceiling lamps: a white face (mats.lamp) in a slim charcoal frame, and the colour of the light they give. */
const LAMP_LIGHT = 0xfff6ea;
const FRAME_BORDER = 0.04;
const FRAME_DEPTH = 0.05;

/** Collects boxes and emits a single InstancedMesh (optionally with per-instance HDR colours). */
class InstanceBatch {
  constructor() {
    this.items = [];
  }

  add(x0, y0, z0, x1, y1, z1, color = null, intensity = 1) {
    this.items.push({ x0, y0, z0, x1, y1, z1, color, intensity });
  }

  addBox(b, color = null, intensity = 1) {
    this.add(b.min[0], b.min[1], b.min[2], b.max[0], b.max[1], b.max[2], color, intensity);
  }

  build(geometry, material) {
    const n = this.items.length;
    const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, n));
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    const c = new THREE.Color();
    this.items.forEach((it, i) => {
      p.set((it.x0 + it.x1) / 2, (it.y0 + it.y1) / 2, (it.z0 + it.z1) / 2);
      s.set(Math.max(0.001, it.x1 - it.x0), Math.max(0.001, it.y1 - it.y0), Math.max(0.001, it.z1 - it.z0));
      m.compose(p, q, s);
      mesh.setMatrixAt(i, m);
      if (it.color !== null) mesh.setColorAt(i, c.set(it.color).multiplyScalar(it.intensity));
    });
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    return mesh;
  }
}

/** A charcoal plate with off-white text and an accent line. Lit like any other surface, so it dies with the power. */
function makeSign(lines, accent = '#2a6cff') {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const g = canvas.getContext('2d');
  g.fillStyle = '#2b2f36';
  g.fillRect(0, 0, 512, 128);
  g.fillStyle = accent;
  g.fillRect(28, 110, 456, 7);
  g.fillStyle = '#eee9df';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = 'bold 54px Consolas, "Courier New", monospace';
  g.fillText(lines[0], 256, lines[1] ? 46 : 60);
  if (lines[1]) {
    g.font = '24px Consolas, "Courier New", monospace';
    g.fillText(lines[1], 256, 88);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return new THREE.MeshStandardMaterial({ map: tex, roughness: 0.6, metalness: 0 });
}

/** A flush ceiling lamp: the frame goes into the `fixtures` batch, the glowing face just below it into `lamps`. */
function addLamp(fixtures, lamps, ceilingY, { x, z, w, d }) {
  const under = ceilingY - FRAME_DEPTH;
  const hw = w / 2 + FRAME_BORDER;
  const hd = d / 2 + FRAME_BORDER;
  fixtures.add(x - hw, under, z - hd, x + hw, ceilingY, z + hd);
  lamps.add(x - w / 2, under - 0.005, z - d / 2, x + w / 2, under + 0.005, z + d / 2);
}

/**
 * Builds all static lab geometry as a handful of instanced draw calls:
 * floors, walls, blocks, ceilings, lamps and edge strips; plus signs, the coolant in the pits and the escape chamber's
 * exit beam.
 * Returns per-room light anchor positions for the LightRig, and by room index the plugs of the walls with a hole (a
 * window, a dock or a fan): each fills it until what is behind it is there to be seen (see ControlRoomView).
 */
export function buildLabGeometry(sim, mats, geos) {
  const group = new THREE.Group();
  const floors = new InstanceBatch();
  const walls = new InstanceBatch();
  const blocks = new InstanceBatch();
  const ceilings = new InstanceBatch();
  const neon = new InstanceBatch();
  const fixtures = new InstanceBatch();
  const lamps = new InstanceBatch();
  const glass = new InstanceBatch();
  const roomInfo = [];
  const plugs = [];
  const lids = [];
  const pitMat = createCoolantMaterial(mats.lab);
  // Light shafts would fog a bright room; only the escape chamber keeps one (its exit beam, with its own material).
  const coneMats = {};

  for (const room of sim.rooms) {
    const [c1, c2] = accentColors(room.cfg.accent);
    const { minX, maxX, minZ, maxZ } = room.bounds;
    const h = room.h;
    const info = { room, lights: [], cones: [], signs: [], hasGlass: room.geometry.glass.length > 0 };

    for (const b of room.geometry.floors) floors.addBox(b);
    // A window, a Hunter dock or a fan is a hole in what is drawn alone: the wall a player meets is the whole one.
    const opening = windowOpening(room) ?? dockOpening(room) ?? fanOpening(room);
    const plug = new InstanceBatch();
    for (const b of room.geometry.walls) {
      const pieces = splitWall(b, opening);
      for (const piece of pieces) walls.addBox(piece);
      if (pieces.length === 1) continue;
      // One box of the same wall over the hole, up to the wall's top: its cornice hangs from the top of the box drawn.
      const [x0, x1] = [Math.max(b.min[0], opening.min[0]), Math.min(b.max[0], opening.max[0])];
      const [z0, z1] = [Math.max(b.min[2], opening.min[2]), Math.min(b.max[2], opening.max[2])];
      plug.add(x0, opening.min[1], z0, x1, b.max[1], z1);
    }
    if (plug.items.length) plugs[room.index] = plug.build(geos.box, mats.wall);
    for (const b of room.geometry.glass) {
      glass.addBox(b);
      const alongX = b.max[0] - b.min[0] >= b.max[2] - b.min[2];
      const cx = (b.min[0] + b.max[0]) / 2;
      const cz = (b.min[2] + b.max[2]) / 2;
      for (const y of [b.min[1] + 0.02, b.max[1] - 0.02]) {
        if (alongX) neon.add(b.min[0], y - 0.015, cz - 0.05, b.max[0], y + 0.015, cz + 0.05, COLORS.cyan, 0.9);
        else neon.add(cx - 0.05, y - 0.015, b.min[2], cx + 0.05, y + 0.015, b.max[2], COLORS.cyan, 0.9);
      }
    }
    for (const b of room.geometry.blocks) {
      blocks.addBox(b);
      const t = 0.05;
      const y = b.max[1];
      neon.add(b.min[0], y - t, b.max[2] - t, b.max[0], y + 0.005, b.max[2] + 0.005, c2, 2.2);
      neon.add(b.min[0], y - t, b.min[2] - 0.005, b.max[0], y + 0.005, b.min[2] + t, c2, 2.2);
      neon.add(b.min[0] - 0.005, y - t, b.min[2], b.min[0] + t, y + 0.005, b.max[2], c2, 2.2);
      neon.add(b.max[0] - t, y - t, b.min[2], b.max[0] + 0.005, y + 0.005, b.max[2], c2, 2.2);
    }
    // A skylight is a hole in what is drawn alone, too: its boxes leave a square, a flat of ceiling fills that round the
    // circle, and a lid of the same closes it until the shaft and the sky are there to be seen (see SkylightView).
    const ceiling = { min: [minX - 0.2, h, minZ - 0.2], max: [maxX + 0.2, h + 0.3, maxZ + 0.2] };
    for (const piece of splitWall(ceiling, skylightCut(room, 0.3))) ceilings.addBox(piece);
    const sky = skylightPlace(room);
    if (sky) {
      const flat = (geometry) => {
        const mesh = new THREE.Mesh(geometry, mats.ceiling);
        mesh.position.set(sky.x, h, sky.z);
        group.add(mesh);
        return mesh;
      };
      flat(spandrelGeometry(sky.radius, sky.radius + SKYLIGHT.cut));
      lids[room.index] = flat(lidGeometry(sky.radius));
    }

    for (const p of room.geometry.pits) {
      const mesh = new THREE.Mesh(geos.plane, pitMat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.scale.set(p.max[0] - p.min[0], p.max[2] - p.min[2], 1);
      mesh.position.set((p.min[0] + p.max[0]) / 2, COOLANT_Y, (p.min[2] + p.max[2]) / 2);
      // The floor's mirrored view is clipped at floor level: it can never see down here.
      mesh.layers.set(NO_REFLECTION_LAYER);
      group.add(mesh);
      const t = 0.2;
      walls.add(p.min[0], -6, p.min[2] - t, p.max[0], -0.5, p.min[2]);
      walls.add(p.min[0], -6, p.max[2], p.max[0], -0.5, p.max[2] + t);
      // No floor slab runs along the sides: these reach floor level, or the pale sky shows under the room wall.
      walls.add(p.min[0] - t, -6, p.min[2], p.min[0], 0, p.max[2]);
      walls.add(p.max[0], -6, p.min[2], p.max[0] + t, 0, p.max[2]);
      neon.add(p.min[0], -0.04, p.min[2] - 0.08, p.max[0], 0.005, p.min[2], COLORS.red, 2.5);
      neon.add(p.min[0], -0.04, p.max[2], p.max[0], 0.005, p.max[2] + 0.08, COLORS.red, 2.5);
    }

    for (const lamp of ceilingPanels(room.bounds)) addLamp(fixtures, lamps, h, lamp);

    // The light itself comes from a few anchors, not from every lamp: the point-light pool is fixed.
    const lightDefs = room.cfg.lights ?? [
      { pos: [-room.w / 4, h - 0.7, room.d / 5] },
      { pos: [room.w / 4, h - 0.7, -room.d / 5] },
      { pos: [0, h - 0.7, -room.d / 2 + 2.5] },
    ];
    for (const L of lightDefs) {
      const p = room.toWorld(L.pos[0], L.pos[1], L.pos[2]);
      const tall = [...room.geometry.walls, ...room.geometry.blocks].filter((b) => b.max[1] > p.y - 1);
      Object.assign(p, clearOfWalls(p.x, p.z, tall, room.bounds));
      // The escape chamber is the bright surface-light climax; the exposure boost in SceneView does that part.
      info.lights.push({ pos: new THREE.Vector3(p.x, p.y, p.z), color: new THREE.Color(L.color ?? LAMP_LIGHT), gain: room.kind === 'escape' ? ESCAPE_LIGHT_GAIN : 1 });
    }

    if (room.kind !== 'escape') {
      const code = String(room.cfg.id).padStart(2, '0');
      const signMat = makeSign([`ROOM ${code}`, room.cfg.name], '#' + new THREE.Color(c1).getHexString());
      const sign = new THREE.Mesh(geos.plane, signMat);
      const ex = room.origin.x + (room.cfg.exitX ?? 0);
      sign.scale.set(2.4, 0.6, 1);
      sign.position.set(ex, Math.min(h - 0.5, 4.0), minZ + 0.22);
      group.add(sign);
      info.signs.push(sign);
    } else {
      const signMat = makeSign(['EXIT', 'SURFACE ACCESS'], '#ffb020');
      const sign = new THREE.Mesh(geos.plane, signMat);
      sign.scale.set(2.4, 0.6, 1);
      sign.position.set(room.origin.x, 4.2, minZ + 0.22);
      group.add(sign);
      info.signs.push(sign);
      // The exit beam. Under a skylight it starts as wide as the opening, all but, and widens to the floor. It is the
      // day's light: it is not among the cones the ending puts out.
      const { top, bottom, intensity } = SKYLIGHT.beam;
      const shaft = sky ? { cone: new THREE.CylinderGeometry(top / (2 * bottom), 0.5, 1, 28, 1, true) } : geos;
      const beam = createLightCone(shaft, createConeMaterial(COLORS.white, sky ? intensity : 0.32, 1.15),
        { x: sky?.x ?? room.origin.x, y: h - 0.05, z: sky?.z ?? room.origin.z }, sky ? h - 0.05 : h, sky ? bottom : 2.2);
      group.add(beam);
      info.cones.push(beam);
    }
    roomInfo.push(info);
  }

  for (const c of sim.corridors) {
    floors.addBox(c.floor);
    for (const w of c.walls) walls.addBox(w);
    ceilings.addBox(c.ceiling);
    addLamp(fixtures, lamps, CORRIDOR_HEIGHT, corridorLamp(c));
  }

  const meshes = {
    floors: floors.build(geos.box, mats.floor),
    walls: walls.build(geos.box, mats.wall),
    blocks: blocks.build(geos.box, mats.block),
    ceilings: ceilings.build(geos.box, mats.ceiling),
    neon: neon.build(geos.box, mats.neon),
    fixtures: fixtures.build(geos.box, mats.metalDark),
    lamps: lamps.build(geos.box, mats.lamp),
    // Rails, posts, skirting and cornice, in one mesh. Drawn only: the walls' collision boxes are all there is to touch.
    steel: buildWallSteel(labAreas(sim.rooms, sim.corridors), mats.steel),
  };
  // The floor is shaded round the equipment too, so it does not seem to float.
  useLabMap(mats.lab, bakeLabMap(sim.rooms, sim.corridors, undefined, contactBoxes(sim.rooms)));
  if (glass.items.length) {
    meshes.glass = glass.build(geos.box, mats.glass);
    meshes.glass.renderOrder = 4;
    // Left out of the mirrored view: refractive glass would trigger a second transmission pass there.
    meshes.glass.layers.set(NO_REFLECTION_LAYER);
  }
  // Floors only receive; walls and blocks also cast. Ceilings, neon, fixtures and glass stay out of the shadow pass.
  meshes.floors.receiveShadow = true;
  // The floor is the mirror of the Ultra planar reflection, so the mirrored view must not draw it.
  meshes.floors.layers.set(NO_REFLECTION_LAYER);
  meshes.walls.castShadow = meshes.walls.receiveShadow = true;
  plugs.forEach((plug) => {
    plug.castShadow = plug.receiveShadow = true;
    group.add(plug);
  });
  meshes.blocks.castShadow = meshes.blocks.receiveShadow = true;
  for (const m of Object.values(meshes)) group.add(m);
  return { group, roomInfo, meshes, pitMat, coneMats, plugs, lids };
}
