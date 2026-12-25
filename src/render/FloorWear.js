import * as THREE from 'three';

/**
 * The wear of the floors: uneven polish and fine scuffs, so that reflections break up as you walk. It is one small
 * texture made at load: R = how dull the floor is (0.5 = average), G = scuffs (0 = none). `wearAt` reads it at two
 * sizes; the floor's panel shader turns that into roughness, shade and how bright the lamps' reflection is.
 */
export const WEAR_SIZE = 256;

/**
 * Live in the uniform uWearLook. `rough` is the share the roughness moves by, `lamp` and `scuff` how much of the lamp
 * reflection the dullness and the scuffs take, and `tone` how much darker the dullest floor is.
 */
export const WEAR_LOOK = { rough: 0.3, lamp: 0.42, scuff: 0.35, tone: 0.05 };
/** What a full scuff adds to the roughness, and takes off the colour. */
export const SCUFF_ROUGH = 0.18;
export const SCUFF_TONE = 0.06;

/** Metres a tile covers in each of the two samples. */
const TILE = 5.3;
const FINE_TILE = 2.1;
/** The second sample is turned (rad) and shifted (tiles), so that the two never line up. */
const TURN = (37 * Math.PI) / 180;
const SHIFT = [0.37, 0.61];

/** The noise's octaves as [lattice points across the tile, weight], and the standard deviation it is stretched to. */
const OCTAVES = [[5, 1], [11, 0.55], [23, 0.3]];
const SPREAD = 0.18;

const SCUFFS = 90;
/** Scuff lengths (m), as the fine sample lays them out. The coarse one draws them larger, so it shows them fainter. */
const SCUFF_SHORT = 0.03;
const SCUFF_LONG = 0.25;

/** A small seeded random source (mulberry32): the floor is worn the same way every time. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fade = (t) => t * t * (3 - 2 * t);

/** Add an octave of value noise that repeats over the tile: the lattice wraps round. */
function addNoise(out, size, cells, weight, rng) {
  const lattice = Float32Array.from({ length: cells * cells }, () => rng());
  const at = (i, j) => lattice[(j % cells) * cells + (i % cells)];
  for (let y = 0; y < size; y++) {
    const v = (y * cells) / size;
    const j = Math.floor(v);
    const fy = fade(v - j);
    for (let x = 0; x < size; x++) {
      const u = (x * cells) / size;
      const i = Math.floor(u);
      const fx = fade(u - i);
      const low = at(i, j) + (at(i + 1, j) - at(i, j)) * fx;
      const high = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * fx;
      out[y * size + x] += weight * (low + (high - low) * fy);
    }
  }
}

/** Draw one short stroke or arc with soft ends into `out`, wrapping round the borders. */
function addScuff(out, size, rng) {
  // More short ones than long, and more faint ones than strong.
  const length = ((SCUFF_SHORT + (SCUFF_LONG - SCUFF_SHORT) * rng() ** 2) / FINE_TILE) * size;
  const strength = 0.25 + 0.75 * rng() ** 1.5;
  const radius = 0.4 + 0.5 * rng();
  let x = rng() * size;
  let y = rng() * size;
  let heading = rng() * 2 * Math.PI;
  const sweep = rng() < 0.5 ? 0 : (rng() * 2 - 1) * 1.6;
  const steps = Math.ceil(length * 2);
  const reach = Math.ceil(radius + 0.5);
  const wrap = (i) => ((i % size) + size) % size;
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const ink = strength * Math.min(1, 4 * Math.min(t, 1 - t));
    for (let j = Math.round(y) - reach; j <= Math.round(y) + reach; j++) {
      for (let i = Math.round(x) - reach; i <= Math.round(x) + reach; i++) {
        const cover = Math.min(1, Math.max(0, radius + 0.5 - Math.hypot(i - x, j - y)));
        const at = wrap(j) * size + wrap(i);
        out[at] = Math.max(out[at], ink * cover);
      }
    }
    heading += sweep / steps;
    x += (Math.cos(heading) * length) / steps;
    y += (Math.sin(heading) * length) / steps;
  }
}

/** The texture's bytes, two a texel. */
export function wearData(size = WEAR_SIZE, seed = 7) {
  const rng = random(seed);
  const noise = new Float32Array(size * size);
  for (const [cells, weight] of OCTAVES) addNoise(noise, size, cells, weight, rng);
  const scuffs = new Float32Array(size * size);
  for (let k = 0; k < SCUFFS; k++) addScuff(scuffs, size, rng);

  let sum = 0;
  let squares = 0;
  for (const v of noise) {
    sum += v;
    squares += v * v;
  }
  const mean = sum / noise.length;
  const stretch = SPREAD / Math.sqrt(squares / noise.length - mean * mean);

  const data = new Uint8Array(size * size * 2);
  for (let i = 0; i < noise.length; i++) {
    data[i * 2] = Math.round(Math.min(1, Math.max(0, 0.5 + (noise[i] - mean) * stretch)) * 255);
    data[i * 2 + 1] = Math.round(scuffs[i] * 255);
  }
  return data;
}

/** Every lab's floor wears the same, so the bytes are made once. */
let made = null;

export function createWearUniforms() {
  made ??= wearData();
  const map = new THREE.DataTexture(made, WEAR_SIZE, WEAR_SIZE, THREE.RGFormat);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.magFilter = THREE.LinearFilter;
  // Far floors average out to the plain floor in place of shimmering.
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.anisotropy = 4;
  map.needsUpdate = true;
  const { rough, lamp, scuff, tone } = WEAR_LOOK;
  return { uWearMap: { value: map }, uWearLook: { value: new THREE.Vector4(rough, lamp, scuff, tone) } };
}

const num = (v) => v.toFixed(4);
const [cos, sin] = [Math.cos(TURN), Math.sin(TURN)];

export const WEAR_PARS = /* glsl */ `uniform sampler2D uWearMap;
uniform vec4 uWearLook;
// How brightly the floor mirrors, for whoever draws a reflection in it: labWear is the wear read in main.
#define LAB_WEAR_SHINE clamp(1.0 - uWearLook.y * labWear.x - uWearLook.z * labWear.y, 0.2, 1.8)
// x: how much duller than average the floor is here (-1..1), y: scuffs (0..1). The second sample is at another size
// and turned, so that no repeat shows.
vec2 wearAt(vec2 xz) {
  vec2 wearA = texture2D(uWearMap, xz / ${num(TILE)}).rg;
  #ifdef LAB_LOW
    return vec2(2.0 * wearA.r - 1.0, 0.5 * wearA.g);
  #else
    vec2 wearB = texture2D(uWearMap, mat2(${num(cos)}, ${num(sin)}, ${num(-sin)}, ${num(cos)}) * xz / ${num(FINE_TILE)} + vec2(${num(SHIFT[0])}, ${num(SHIFT[1])})).rg;
    return vec2(wearA.r + wearB.r - 1.0, max(0.5 * wearA.g, wearB.g));
  #endif
}`;
