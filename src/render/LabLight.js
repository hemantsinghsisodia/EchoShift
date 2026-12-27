import * as THREE from 'three';
import { CORRIDOR_HEIGHT } from '../puzzle/LabLayout.js';
import {
  CEILING_SHARE,
  CURVE_REACH,
  KNOT_INSET,
  LIGHT_STEP,
  ROOF_BAND,
  ROOF_INSET,
  SILL,
  WALL_HALF,
  decodeLight,
  lightFingerprint,
} from './LightFile.js';

/**
 * The game's side of the baked light (see LightFile): the uniforms every lit surface shares, the file's way into a
 * texture, and the GLSL that reads it. One look-up per pixel. Until the file arrives, and if it never does, the map is a
 * single texel of 1 and the painted shading stays whole, so the lab looks as it did without it.
 */

/**
 * Live in `uLightLook`: how far the baked light is followed (0 flat, 1 as baked, more exaggerates), the share of that
 * put on the lamps' direct light too, how warm the shaded parts lean, and the darkest value anything falls to.
 */
export const LIGHT_LOOK = Object.freeze({ strength: 1.8, direct: 0.8, warmth: 0.8, floor: 0.5 });

/**
 * The shade painted on before there was baked light, and the share of each kept beside it. Live in `uLightPaint`
 * (lower, toFloor, cornice, corners) and `uLightPaint2` (contact, bench).
 */
export const PAINT_SHARE = Object.freeze({ lower: 0.35, toFloor: 0.35, cornice: 0.4, corners: 0.3, contact: 0.6, bench: 0.4 });

/** The painted shade itself: how dark at its darkest, and between which heights (m; the cornice's, below the top). */
export const PAINT = Object.freeze({
  lower: Object.freeze({ dark: 0.79, from: 2.44, to: 2.56 }),
  toFloor: Object.freeze({ dark: 0.7, from: 0, to: 0.8 }),
  cornice: Object.freeze({ dark: 0.86, from: 0.7, to: 0.1 }),
  bench: Object.freeze({ dark: 0.72, from: 0, to: 0.6 }),
});
/** What each takes off the average of a 5 m wall, or of a bench's 1.1 m side, painted in full. */
export const PAINT_LOSS = Object.freeze({ lower: 0.105, toFloor: 0.024, cornice: 0.0112, bench: 0.0764 });
const PAINT_CORNICE_ABOVE = 3.4;

/** Values ease onto the darkest one from this far above it, so there is no line where they reach it. */
const TOE = 0.12;
/** The colour deeply shaded parts lean to, at full warmth. */
const WARM = [1.02, 0.995, 0.955];

const smooth = (a, b, v) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const mix = (a, b, t) => a + (b - a) * t;

/** The JS mirror of what labLight makes of a baked value. */
export function litLevel(value, { strength, floor }) {
  const level = 1 + (value - 1) * strength;
  const knee = floor + TOE;
  return level < knee ? floor + TOE * Math.exp((level - knee) / TOE) : level;
}

/** The JS mirrors of the painted shade, with `keep` the share of each: up a wall `top` tall, and up a bench's side. */
export function wallPaint(y, top, keep) {
  const { lower, toFloor, cornice } = PAINT;
  const below = mix(1, mix(lower.dark, 1, smooth(lower.from, lower.to, y)), keep.lower);
  const foot = mix(1, mix(toFloor.dark, 1, smooth(toFloor.from, toFloor.to, y)), keep.toFloor);
  const head = top > PAINT_CORNICE_ABOVE ? mix(1, mix(1, cornice.dark, smooth(top - cornice.from, top - cornice.to, y)), keep.cornice) : 1;
  return below * foot * head;
}

export const basePaint = (y, keep) => mix(1, mix(PAINT.bench.dark, 1, smooth(PAINT.bench.from, PAINT.bench.to, y)), keep);

/** What to multiply a wall and a bench by so that, with only `keep` of the paint, each is as bright on average as with all. */
export function paintGain(keep) {
  const gain = (parts) => parts.reduce((g, [loss, share]) => (g * (1 - loss)) / (1 - loss * share), 1);
  return {
    wall: gain(['lower', 'toFloor', 'cornice'].map((k) => [PAINT_LOSS[k], keep[k]])),
    bench: gain([[PAINT_LOSS.bench, keep.bench]]),
  };
}

/** A half-float texture, filtered and clamped, without mips. */
function lightTexture(data, width, height) {
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

/** The light's uniforms, part of every lab's (see createLabUniforms). Neutral until useLabLight. */
export function createLightUniforms() {
  const one = THREE.DataUtils.toHalfFloat(1);
  const { strength, direct, warmth, floor } = LIGHT_LOOK;
  const { lower, toFloor, cornice, corners, contact, bench } = PAINT_SHARE;
  return {
    uLightMap: { value: lightTexture(new Uint16Array([one, one, one, one]), 1, 1) },
    /** origin x, origin z, 1 / width, 1 / depth (metres). */
    uLightXform: { value: new THREE.Vector4(0, 0, 1, 1) },
    uLightLook: { value: new THREE.Vector4(strength, direct, warmth, floor) },
    /** 1 once there is baked light: only then does the painted shade step back. */
    uLightOn: { value: 0 },
    uLightPaint: { value: new THREE.Vector4(lower, toFloor, cornice, corners) },
    uLightPaint2: { value: new THREE.Vector4(contact, bench, 0, 0) },
  };
}

/** Put a decoded map into the uniforms. Nothing recompiles. */
export function useLabLight(uniforms, map) {
  const data = new Uint16Array(map.data.length);
  for (let i = 0; i < data.length; i++) data[i] = THREE.DataUtils.toHalfFloat(map.data[i]);
  uniforms.uLightMap.value.dispose();
  uniforms.uLightMap.value = lightTexture(data, map.width, map.height);
  uniforms.uLightXform.value.set(map.originX, map.originZ, 1 / (map.width * map.texel), 1 / (map.height * map.texel));
  uniforms.uLightOn.value = 1;
}

/**
 * Fetch and unpack the baked light. Resolves to null, leaving the light neutral, if this browser cannot unpack it, the
 * file cannot be had, or it was baked from other rooms than these. `onProgress(fraction)` follows the steps.
 */
export function loadLabLight(rooms, corridors, { url = `${import.meta.env.BASE_URL}light/lab_light.bin`, fetcher = (from) => fetch(from), onProgress } = {}) {
  if (typeof DecompressionStream === 'undefined') return Promise.resolve(null);
  // Taken now, before play can have touched anything.
  const expected = lightFingerprint(rooms, corridors);
  return fetcher(url)
    .then((response) => {
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      onProgress?.(0.3);
      return response.arrayBuffer();
    })
    .then((buffer) => {
      onProgress?.(0.7);
      return decodeLight(buffer);
    })
    .then((map) => {
      if (map.fingerprint !== expected) throw new Error('baked from other rooms: run tools/bake_light.mjs');
      onProgress?.(1);
      return map;
    })
    .catch((error) => {
      console.warn('[light] the lab keeps its even light:', error.message);
      return null;
    });
}

const n = (v) => v.toFixed(4);

/**
 * For a fragment shader, after `#include <common>`. labFrame and labInward are frameAt and the ceiling's clear reading
 * of LightFile; labLight is lightAt, then the look. The room rects may already be declared by the panels (LAB_ROOMS).
 */
export const LIGHT_PARS = /* glsl */ `#ifndef LAB_ROOMS
#define LAB_ROOMS
uniform vec4 uLabRoom[3];
uniform vec3 uLabRoomH;
#endif
uniform sampler2D uLightMap;
uniform vec4 uLightXform;
uniform vec4 uLightLook;
uniform float uLightOn;
uniform vec4 uLightPaint;
uniform vec4 uLightPaint2;
#define labPaintK (uLightOn * clamp(uLightLook.x, 0.0, 1.0))
vec2 labFrame(vec2 q) {
  for (int i = 0; i < 3; i++) {
    vec4 r = uLabRoom[i];
    float deep = min(q.y - r.y, r.w - q.y);
    if (q.x < r.x || q.x > r.z || deep < 0.0) continue;
    if (deep >= ${n(WALL_HALF)}) return vec2(uLabRoomH[i], q.y);
    float kept = min(deep, ${n(SILL)});
    return vec2(${n(CORRIDOR_HEIGHT)}, q.y - r.y < r.w - q.y ? r.y + kept : r.w - kept);
  }
  return vec2(${n(CORRIDOR_HEIGHT)}, q.y);
}
vec2 labInward(vec2 q) {
  for (int i = 0; i < 3; i++) {
    vec4 r = uLabRoom[i];
    if (q.x >= r.x && q.x <= r.z && q.y >= r.y && q.y <= r.w) return clamp(q, r.xy + ${n(ROOF_INSET)}, r.zw - ${n(ROOF_INSET)});
  }
  return q;
}
float labLight(vec3 p, vec3 n) {
  if (p.y < -0.05) return 1.0;
  vec2 q = p.xz + n.xz * ${n(LIGHT_STEP)};
  vec2 frame = labFrame(q);
  bool roof = n.y < -0.5 && p.y > frame.x - ${n(ROOF_BAND)};
  if (abs(n.y) < 0.5) q.y = frame.y;
  else if (roof) q = labInward(q);
  vec4 v = texture2D(uLightMap, (q - uLightXform.xy) * uLightXform.zw);
  float s = clamp((p.y - 0.5 * frame.x) / (0.5 * frame.x - ${n(KNOT_INSET)}), -${n(CURVE_REACH)}, ${n(CURVE_REACH)});
  float upright = v.b + 0.5 * s * (v.a - v.g) + 0.5 * s * s * (v.a + v.g - 2.0 * v.b);
  float level = n.y > 0.0 ? v.r : mix(1.0, roof ? v.a : v.r, ${n(CEILING_SHARE)});
  float up = n.y * n.y;
  float light = 1.0 + (mix(upright, level, up * up) - 1.0) * uLightLook.x;
  float knee = uLightLook.w + ${n(TOE)};
  return light < knee ? uLightLook.w + ${n(TOE)} * exp((light - knee) / ${n(TOE)}) : light;
}
vec3 labWarm(float light) {
  return mix(vec3(1.0), vec3(${WARM.map(n).join(', ')}), uLightLook.z * clamp((1.0 - light) * 3.0, 0.0, 1.0));
}`;

/**
 * Takes the place of `#include <lights_fragment_end>`: the light that falls on the surface is multiplied by the baked
 * one, the indirect in full, its highlights by half as much and the lamps' direct by its share. What the surface gives
 * off itself is added later and never touched. `position` and `normal` are labLight's arguments, as GLSL.
 */
export const lightApply = (position, normal) => `#include <lights_fragment_end>
        {
          float labLit = labLight(${position}, ${normal});
          float labSoft = mix(1.0, labLit, 0.5);
          float labSun = mix(1.0, labLit, uLightLook.y);
          reflectedLight.indirectDiffuse *= labLit * labWarm(labLit);
          reflectedLight.indirectSpecular *= labSoft;
          reflectedLight.directDiffuse *= labSun;
          reflectedLight.directSpecular *= labSun;
          #ifdef USE_CLEARCOAT
            clearcoatSpecularIndirect *= labSoft;
            clearcoatSpecularDirect *= labSun;
          #endif
        }`;
