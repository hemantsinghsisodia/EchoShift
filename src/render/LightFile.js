import { CORRIDOR_HEIGHT } from '../puzzle/LabLayout.js';
import { DOOR_WIDTH, WALL_THICKNESS } from '../core/config.js';
import { ceilingPanels, corridorLamp } from './CeilingPanels.js';

/**
 * The baked light of the whole lab, shared by the baker (LightBake) and the game (LabLight): what it was baked from, the
 * file it is kept in, and the JS mirror of how the shaders read it. No Three.js.
 *
 * A top-down map, four numbers per texel, all relative irradiance (1 = the average of its kind of surface):
 * R = light on the up-facing surface there (the floor, or the top of the block over it);
 * G, B, A = light on an upright surface standing there, 0.4 m over the floor, half way up and 0.4 m under the ceiling.
 * Out in the open, where nothing upright stands that near the ceiling, A is the light on the ceiling itself.
 */

/** Everything the bake is made with. Bump `version` when the baker itself changes, so old files are refused. */
export const LIGHT_SETTINGS = Object.freeze({
  version: 2,
  texel: 0.25,
  albedo: Object.freeze({ floor: 0.5, wall: 0.75, ceiling: 0.65, block: 0.6 }),
  bounces: 3,
  /** Size (m) of a patch that throws bounced light, and of the grid the bounced light is received on. */
  patch: 1,
  receiver: 0.5,
  /** Points each lamp is checked at for what hides it. */
  lampSamples: 89,
  /** Light above `knee` times the average is eased so that it never passes `limit`: a lamp right by a wall glares. */
  glare: Object.freeze({ knee: 1.2, limit: 1.65 }),
  /** A stretch of floor darker than `under` times its room's average keeps only `keep` of its shortfall: the lab stays bright. */
  lift: Object.freeze({ under: 0.85, keep: 0.3, reach: 1.5 }),
});

/** Stored values are whole 1024ths: 12 bits, 0 to just under 4. */
export const LIGHT_SCALE = 1024;
const MAX_CODE = 4095;
/** The knots of the upright curve: this far over the floor and under the ceiling (m). */
export const KNOT_INSET = 0.4;
/** Half a wall's thickness (m): how far in from a room's bounds its walls' inner faces are. */
export const WALL_HALF = WALL_THICKNESS / 2;
/** How far into a doorway's wall the texels that hold the corridor's knots reach (m): half a texel. */
export const SILL = LIGHT_SETTINGS.texel / 2;
/** An upright surface reads this far out from itself (m), clear of the texels inside its own wall. */
export const LIGHT_STEP = 0.3;
/** How far out of the room the curve is followed, in half-spans, before it holds. */
export const CURVE_REACH = 1.3;
/** The share of its light a down-facing surface takes: the rest is the average. */
export const CEILING_SHARE = 0.5;
/** Within this of the ceiling height a down-facing surface is the ceiling; anything lower is an underside (m). */
export const ROOF_BAND = 0.15;
/** The ceiling reads at least this far in from its room's bounds, clear of the texels that hold the walls' light (m). */
export const ROOF_INSET = 1.25;
/** A lamp's face hangs this far under its ceiling (m): see addLamp in RoomBuilder. */
const LAMP_DROP = 0.055;

export const lightKnots = (h) => [KNOT_INSET, h / 2, h - KNOT_INSET];

/** The smooth curve (one quadratic, so no kink) through the three upright values, at height `y` in a room `h` tall. */
export function uprightCurve(y, h, low, mid, high) {
  const s = Math.min(CURVE_REACH, Math.max(-CURVE_REACH, (y - h / 2) / (h / 2 - KNOT_INSET)));
  return mid + 0.5 * s * (high - low) + 0.5 * s * s * (high + low - 2 * mid);
}

/**
 * How an upright surface's read at (x, z) is laid out: the ceiling height the curve is spread over, and the z to read at.
 * A doorway is the corridor's right through the wall it is cut in, and its reads keep to its own half of that wall's
 * texels, so the room's knots never mix into them: the change falls at the corner where the jamb ends. The shaders'
 * labFrame is this. `rooms`: `{ bounds, h }`.
 */
export function frameAt(rooms, x, z) {
  for (const { bounds: b, h } of rooms) {
    const deep = Math.min(z - b.minZ, b.maxZ - z);
    if (x < b.minX || x > b.maxX || deep < 0) continue;
    if (deep >= WALL_HALF) return [h, z];
    const kept = Math.min(deep, SILL);
    return [CORRIDOR_HEIGHT, z - b.minZ < b.maxZ - z ? b.minZ + kept : b.maxZ - kept];
  }
  return [CORRIDOR_HEIGHT, z];
}

/** (x, z) moved ROOF_INSET clear of the walls of the room it is in: the shaders' labInward. */
function inward(rooms, x, z) {
  const room = rooms.find(({ bounds: b }) => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ);
  if (!room) return [x, z];
  const { minX, maxX, minZ, maxZ } = room.bounds;
  return [Math.min(maxX - ROOF_INSET, Math.max(minX + ROOF_INSET, x)), Math.min(maxZ - ROOF_INSET, Math.max(minZ + ROOF_INSET, z))];
}

/** The four numbers at (x, z) the way the GPU reads them: bilinear, clamped to the edge. */
export function sampleLight({ data, width, height, originX, originZ, texel }, x, z) {
  const u = Math.min(width - 1, Math.max(0, (x - originX) / texel - 0.5));
  const v = Math.min(height - 1, Math.max(0, (z - originZ) / texel - 0.5));
  const i = Math.max(0, Math.min(width - 2, Math.floor(u)));
  const j = Math.max(0, Math.min(height - 2, Math.floor(v)));
  const fu = u - i;
  const fv = v - j;
  const k = (j * width + i) * 4;
  const right = width > 1 ? 4 : 0;
  const down = height > 1 ? width * 4 : 0;
  return [0, 1, 2, 3].map(
    (c) =>
      (data[k + c] * (1 - fu) + data[k + right + c] * fu) * (1 - fv) +
      (data[k + down + c] * (1 - fu) + data[k + down + right + c] * fu) * fv,
  );
}

/**
 * The baked value labLight (LabLight) reads for a surface at point `p` with unit normal `n`, before its strength, floor
 * and warmth. `rooms`: `{ bounds, h }`, for the ceiling heights.
 */
export function lightAt(map, rooms, [px, py, pz], [nx, ny, nz]) {
  if (py < -0.05) return 1;
  let x = px + nx * LIGHT_STEP;
  let z = pz + nz * LIGHT_STEP;
  const [height, kept] = frameAt(rooms, x, z);
  const roof = ny < -0.5 && py > height - ROOF_BAND;
  // Only the upright curve has knots to keep apart: floors and tops read where they are.
  if (Math.abs(ny) < 0.5) z = kept;
  else if (roof) [x, z] = inward(rooms, x, z);
  const [r, low, mid, high] = sampleLight(map, x, z);
  const upright = uprightCurve(py, height, low, mid, high);
  // Up takes what lands there; an underside is lit by the floor under it, the ceiling by what it holds itself.
  const level = ny > 0 ? r : 1 + ((roof ? high : r) - 1) * CEILING_SHARE;
  // Squared twice, so that a bevel stays with the face it is cut on.
  return upright + (level - upright) * ny ** 4;
}

/**
 * The lab as the bake sees it: rooms and the corridors between them, in order along the way, each with its boxes, its
 * ceiling height and the lamps in that ceiling.
 */
export function lightScene(rooms, corridors) {
  const lamp = (l, height) => ({ x: l.x, z: l.z, w: l.w, d: l.d, y: height - LAMP_DROP });
  const roomSpace = (room) => ({
    kind: 'room',
    bounds: { ...room.bounds },
    height: room.h,
    walls: room.geometry.walls,
    blocks: room.geometry.blocks,
    floors: room.geometry.floors,
    pits: room.geometry.pits,
    lamps: ceilingPanels(room.bounds).map((l) => lamp(l, room.h)),
  });
  const corridorSpace = (c) => ({
    kind: 'corridor',
    bounds: { minX: c.x - DOOR_WIDTH / 2, maxX: c.x + DOOR_WIDTH / 2, minZ: c.z1, maxZ: c.z0 },
    height: CORRIDOR_HEIGHT,
    walls: c.walls,
    blocks: [],
    floors: [c.floor],
    pits: [],
    lamps: [lamp(corridorLamp(c), CORRIDOR_HEIGHT)],
  });
  return { spaces: rooms.flatMap((room, i) => (i ? [corridorSpace(corridors[i - 1]), roomSpace(room)] : [roomSpace(room)])) };
}

/** 32-bit FNV-1a of a string, from a given start. */
function fnv(text, start) {
  let h = start;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** A fingerprint (16 hex digits) of everything the light was baked from: the boxes, the lamps and the bake settings. */
export function lightFingerprint(rooms, corridors) {
  const text = JSON.stringify([LIGHT_SETTINGS, lightScene(rooms, corridors)], (key, value) =>
    typeof value === 'number' ? Math.round(value * 10000) / 10000 : value,
  );
  return fnv(text, 0x811c9dc5) + fnv(text, 0x050c5d1f);
}

/*
 * The file: a header (magic, version, channels, width, height, origin, texel, scale, fingerprint, payload length), then
 * the deflated values. Each value is stored as its difference from what its neighbours to the left and above predict,
 * low bytes first and high bytes after: smooth light is then mostly zeros. Little-endian.
 */
const MAGIC = 'ELIT';
const VERSION = 1;
const HEADER = 44;
const CHANNELS = 4;

/** Where each value sits, plane by plane, and what its neighbours predict for it. */
function eachPredicted(codes, width, height, visit) {
  let n = 0;
  for (let c = 0; c < CHANNELS; c++) {
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++, n++) {
        const k = (j * width + i) * CHANNELS + c;
        const left = i ? codes[k - CHANNELS] : 0;
        const up = j ? codes[k - width * CHANNELS] : 0;
        const corner = i && j ? codes[k - width * CHANNELS - CHANNELS] : 0;
        visit(n, k, i && j ? left + up - corner : left + up);
      }
    }
  }
}

/** `map`: `{ originX, originZ, texel, width, height, data }`. `deflate`: bytes to a zlib stream (node:zlib deflateSync). */
export function encodeLight(map, fingerprint, deflate) {
  const { width, height, data } = map;
  const count = width * height * CHANNELS;
  const codes = Int32Array.from(data, (v) => Math.min(MAX_CODE, Math.max(0, Math.round(v * LIGHT_SCALE))));
  const planes = new Uint8Array(count * 2);
  eachPredicted(codes, width, height, (n, k, predicted) => {
    const d = codes[k] - predicted;
    const folded = d >= 0 ? 2 * d : -2 * d - 1;
    planes[n] = folded & 255;
    planes[count + n] = folded >> 8;
  });
  const payload = deflate(planes);
  const out = new Uint8Array(HEADER + payload.length);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) out[i] = MAGIC.charCodeAt(i);
  out[4] = VERSION;
  out[5] = CHANNELS;
  view.setUint32(8, width, true);
  view.setUint32(12, height, true);
  view.setFloat32(16, map.originX, true);
  view.setFloat32(20, map.originZ, true);
  view.setFloat32(24, map.texel, true);
  view.setFloat32(28, LIGHT_SCALE, true);
  for (let i = 0; i < 8; i++) out[32 + i] = parseInt(fingerprint.slice(i * 2, i * 2 + 2), 16);
  view.setUint32(40, payload.length, true);
  out.set(payload, HEADER);
  return out;
}

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The map out of a light file (an ArrayBuffer or bytes), with its `fingerprint`. Throws on anything else. */
export async function decodeLight(file) {
  const bytes = new Uint8Array(file);
  if (bytes.length < HEADER || String.fromCharCode(...bytes.subarray(0, 4)) !== MAGIC) throw new Error('not a light file');
  if (bytes[4] !== VERSION || bytes[5] !== CHANNELS) throw new Error(`light file of another version (${bytes[4]})`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  const length = view.getUint32(40, true);
  if (!width || !height || width * height > 1 << 22 || HEADER + length !== bytes.length) throw new Error('damaged light file');
  const count = width * height * CHANNELS;
  const planes = await inflate(bytes.subarray(HEADER));
  if (planes.length !== count * 2) throw new Error('damaged light file');
  const codes = new Int32Array(count);
  eachPredicted(codes, width, height, (n, k, predicted) => {
    const folded = planes[n] | (planes[count + n] << 8);
    codes[k] = predicted + (folded & 1 ? -(folded + 1) / 2 : folded / 2);
  });
  const scale = view.getFloat32(28, true);
  return {
    originX: view.getFloat32(16, true),
    originZ: view.getFloat32(20, true),
    texel: view.getFloat32(24, true),
    width,
    height,
    data: Float32Array.from(codes, (v) => v / scale),
    fingerprint: [...bytes.subarray(32, 40)].map((v) => v.toString(16).padStart(2, '0')).join(''),
  };
}
