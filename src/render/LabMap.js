import * as THREE from 'three';
import { ceilingPanels, corridorLamp } from './CeilingPanels.js';
import { createGlowUniforms } from './GlowMap.js';
import { createLightUniforms } from './LabLight.js';
import { dataTexture as texture } from './ViewParts.js';

/**
 * A top-down map of the whole lab, baked once when it is built and sampled by the panel shaders. It gives every tier,
 * Low included, contact shading (darker floor beside walls and under benches, darker walls in corners) and lets the
 * floor reflect the ceiling lamps without a second render pass.
 *
 * Channels: R = walls that stand on the floor, G = blocks that stand on the floor, B = ceiling lamps, each blurred.
 */
export const LAB_TEXEL = 0.15;
/** How far the contact shading and the lamp reflection spread (m, gaussian sigma). */
const CONTACT_SIGMA = 0.22;
const LAMP_SIGMA = 0.2;
const MARGIN = 1;

/** Lintels and raised walls hang above the floor, so they neither shade it nor block a doorway. */
const standsOnFloor = (b) => b.min[1] <= 0.1 && b.max[1] > 0.2;

/** Add the share of every texel covered by the rectangle, so a wall thinner than a texel is not lost. */
function cover(plane, map, x0, z0, x1, z1) {
  const { width, height, originX, originZ, texel } = map;
  const i1 = Math.min(width - 1, Math.floor((x1 - originX) / texel));
  const j1 = Math.min(height - 1, Math.floor((z1 - originZ) / texel));
  for (let j = Math.max(0, Math.floor((z0 - originZ) / texel)); j <= j1; j++) {
    const cz = originZ + j * texel;
    const dz = Math.max(0, Math.min(z1, cz + texel) - Math.max(z0, cz)) / texel;
    for (let i = Math.max(0, Math.floor((x0 - originX) / texel)); i <= i1; i++) {
      const cx = originX + i * texel;
      const dx = Math.max(0, Math.min(x1, cx + texel) - Math.max(x0, cx)) / texel;
      const k = j * width + i;
      plane[k] = Math.min(1, plane[k] + dx * dz);
    }
  }
}

/** Separable gaussian blur, `sigma` in texels. */
function blur(plane, width, height, sigma) {
  const radius = Math.ceil(3 * sigma);
  const kernel = Array.from({ length: radius * 2 + 1 }, (_, i) => Math.exp(-((i - radius) ** 2) / (2 * sigma * sigma)));
  const sum = kernel.reduce((a, b) => a + b, 0);
  const pass = (from, to, lines, length, step, stride) => {
    for (let line = 0; line < lines; line++) {
      const start = line * stride;
      for (let i = 0; i < length; i++) {
        let v = 0;
        for (let k = -radius; k <= radius; k++) {
          const n = Math.min(length - 1, Math.max(0, i + k));
          v += from[start + n * step] * kernel[k + radius];
        }
        to[start + i * step] = v / sum;
      }
    }
  };
  const tmp = new Float32Array(plane.length);
  pass(plane, tmp, height, width, 1, width);
  pass(tmp, plane, width, height, width, 1);
}

/**
 * Bake the map of every room and corridor. `sample(x, z)` reads it back the way the shader does (bilinear, 0..1).
 * `standing` are more boxes to shade the floor around, with nothing solid about them: the equipment against the walls.
 */
export function bakeLabMap(rooms, corridors, texel = LAB_TEXEL, standing = []) {
  const walls = [...rooms.flatMap((r) => r.geometry.walls), ...corridors.flatMap((c) => c.walls)].filter(standsOnFloor);
  const blocks = [...rooms.flatMap((r) => r.geometry.blocks), ...standing].filter(standsOnFloor);
  const lamps = [...rooms.flatMap((r) => ceilingPanels(r.bounds)), ...corridors.map(corridorLamp)];
  const boxes = [...walls, ...blocks];
  const originX = Math.min(...boxes.map((b) => b.min[0])) - MARGIN;
  const originZ = Math.min(...boxes.map((b) => b.min[2])) - MARGIN;
  const width = Math.ceil((Math.max(...boxes.map((b) => b.max[0])) + MARGIN - originX) / texel);
  const height = Math.ceil((Math.max(...boxes.map((b) => b.max[2])) + MARGIN - originZ) / texel);
  const map = { originX, originZ, width, height, texel };

  const planes = [0, 1, 2].map(() => new Float32Array(width * height));
  for (const b of walls) cover(planes[0], map, b.min[0], b.min[2], b.max[0], b.max[2]);
  for (const b of blocks) cover(planes[1], map, b.min[0], b.min[2], b.max[0], b.max[2]);
  for (const l of lamps) cover(planes[2], map, l.x - l.w / 2, l.z - l.d / 2, l.x + l.w / 2, l.z + l.d / 2);
  blur(planes[0], width, height, CONTACT_SIGMA / texel);
  blur(planes[1], width, height, CONTACT_SIGMA / texel);
  blur(planes[2], width, height, LAMP_SIGMA / texel);

  const data = new Uint8Array(width * height * 4);
  for (let k = 0; k < width * height; k++) {
    for (let c = 0; c < 3; c++) data[k * 4 + c] = Math.round(planes[c][k] * 255);
    data[k * 4 + 3] = 255;
  }

  const sample = (x, z) => {
    const u = Math.min(width - 1, Math.max(0, (x - originX) / texel - 0.5));
    const v = Math.min(height - 1, Math.max(0, (z - originZ) / texel - 0.5));
    const i = Math.min(width - 2, Math.floor(u));
    const j = Math.min(height - 2, Math.floor(v));
    const [fu, fv] = [u - i, v - j];
    const read = (c) => {
      const at = (a, b) => data[(b * width + a) * 4 + c] / 255;
      return (at(i, j) * (1 - fu) + at(i + 1, j) * fu) * (1 - fv) + (at(i, j + 1) * (1 - fu) + at(i + 1, j + 1) * fu) * fv;
    };
    return { walls: read(0), blocks: read(1), lamps: read(2) };
  };
  return { ...map, data, sample };
}

/** The uniforms every panel material of one lab shares. Empty (no shading, no reflections) until a map is set. */
export function createLabUniforms() {
  return {
    uLabMap: { value: texture(new Uint8Array([0, 0, 0, 255]), 1, 1) },
    /** origin x, origin z, 1 / width, 1 / depth (metres). */
    uLabXform: { value: new THREE.Vector4(0, 0, 1, 1) },
    /** The rooms in view as (minX, minZ, maxX, maxZ) and their ceiling heights: a reflection stays inside its room. */
    uLabRoom: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
    uLabRoomH: { value: new THREE.Vector3() },
    /** Lamp reflections die with the power... */
    uLampGain: { value: 1 },
    /** ...and are off while the planar floor reflection already mirrors the lamps (Ultra). */
    uLampMirror: { value: 1 },
    /** The coloured light around lasers, plates and nodes. */
    ...createGlowUniforms(),
    /** The baked light of the ceiling lamps. */
    ...createLightUniforms(),
  };
}

export function useLabMap(uniforms, map) {
  uniforms.uLabMap.value.dispose();
  uniforms.uLabMap.value = texture(map.data, map.width, map.height);
  uniforms.uLabXform.value.set(map.originX, map.originZ, 1 / (map.width * map.texel), 1 / (map.height * map.texel));
}

/** `rooms`: up to three rooms around the player (missing ones may be undefined). */
export function setLabRooms(uniforms, rooms) {
  for (let i = 0; i < 3; i++) {
    const room = rooms[i];
    if (room) uniforms.uLabRoom.value[i].set(room.bounds.minX, room.bounds.minZ, room.bounds.maxX, room.bounds.maxZ);
    else uniforms.uLabRoom.value[i].set(0, 0, 0, 0);
    uniforms.uLabRoomH.value.setComponent(i, room?.h ?? 0);
  }
}
