import * as THREE from 'three';
import { COLORS } from '../core/config.js';
import { COOLANT_PARS } from './Coolant.js';
import { energyShared } from './EnergyMaterials.js';
import { nodeColour } from './EnergyViews.js';
import { LIGHT_PARS, lightApply } from './LabLight.js';
import { isReactor, reactorDrive, reactorTime } from './ReactorView.js';
import { accentColors, dataTexture } from './ViewParts.js';

/**
 * The coloured light that lasers, plates, nodes and lit edges throw on what is around them, as a top-down map of the
 * whole lab that the surface shaders sample (`labGlow`). It costs one texture read per pixel on every tier, where a real
 * light for each source would cost every pixel a light.
 *
 * Channels: rgb = the light arriving at floor level (square root of linear colour, so dim light keeps its steps),
 * a = how tall its sources are (0 a plate on the floor, 1 a sheet from floor to 3 m).
 */
export const GLOW_TEXEL = 0.25;
/**
 * The light added to a surface, and how far its lit colour is pulled toward the glow's hue. Without the pull, red added
 * to a pale wall is only a pink wash. Live in `uGlowLook.x` and `.y`.
 */
export const GLOW_ADD = 0.9;
export const GLOW_TINT = 0.6;

/** How bright each kind of source is at its brightest, and how far across the floor (m) it reaches. */
const KIND = {
  sheet: { strength: 1, reach: 3.5 },
  beam: { strength: 0.7, reach: 1.6 },
  plate: { strength: 1.1, reach: 2.6 },
  node: { strength: 0.7, reach: 3 },
  furnace: { strength: 0.8, reach: 2.6 },
  strip: { strength: 0.35, reach: 1.2 },
  reactor: { strength: 0.85, reach: 7 },
};

/** How fast a switched light comes up or dies (1/s), and how close it gets before it lands. */
const EASE_RATE = 14;
const SNAP = 1 / 255;
/** Height (m) of the floor points the light is worked out for. */
const LIFT = 0.02;
const MARGIN = 1;

const DARK = new THREE.Color(0, 0, 0);
const [RED, GREEN, BLUE, AMBER] = [COLORS.red, COLORS.green, COLORS.blue, COLORS.amber].map((hex) => new THREE.Color(hex));
const NODE_LIGHT = { blue: BLUE, amber: AMBER, green: GREEN };

/** Positions spread evenly inside a..b, about `pitch` apart. */
function spread(a, b, pitch) {
  const n = Math.max(1, Math.ceil((b - a) / pitch));
  return Array.from({ length: n }, (_, i) => a + ((i + 0.5) / n) * (b - a));
}

/** A thin beam is sampled along its line; a sheet at four heights as well; a volume up its four sides. */
function laserLight(laser) {
  const { min, max } = laser.box;
  const [sx, sy, sz] = [0, 1, 2].map((i) => max[i] - min[i]);
  const [midX, midY, midZ] = [0, 1, 2].map((i) => (min[i] + max[i]) / 2);
  const colour = () => (laser.active ? RED : DARK);
  const line = (y) => (sx >= sz ? spread(min[0], max[0], 0.6).map((x) => [x, y, midZ]) : spread(min[2], max[2], 0.6).map((z) => [midX, y, z]));
  if (sy <= 0.6) return { ...KIND.beam, tall: 0, colour, points: line(midY) };
  const heights = [1, 3, 5, 7].map((k) => min[1] + (k / 8) * sy);
  const volume = sx > 0.5 && sz > 0.5;
  const points = heights.flatMap((y) =>
    volume
      ? [
          ...spread(min[0], max[0], 0.7).flatMap((x) => [[x, y, min[2]], [x, y, max[2]]]),
          ...spread(min[2], max[2], 0.7).flatMap((z) => [[min[0], y, z], [max[0], y, z]]),
        ]
      : line(y),
  );
  return { ...KIND.sheet, tall: Math.min(1, sy / 3), colour, points };
}

/** A disc of points just above the plate. */
function plateLight(plate) {
  const { x, y, z } = plate.pos;
  const r = plate.size * 0.35;
  const points = [[x, y + 0.12, z]];
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    points.push([x + Math.cos(a) * r, y + 0.12, z + Math.sin(a) * r]);
  }
  return { ...KIND.plate, tall: 0, colour: () => (plate.signal ? GREEN : BLUE), points };
}

/** The orb, spread a little so that shadows have soft edges. */
function nodeLight(node) {
  const { x, y, z } = node.pos;
  const points = [[0, 0], [-0.2, 0], [0.2, 0], [0, -0.2], [0, 0.2]].map(([dx, dz]) => [x + dx, y + 1.5, z + dz]);
  return { ...KIND.node, tall: 0.5, colour: () => NODE_LIGHT[nodeColour(node)], points };
}

/** The reactor's column, from over the orb to the crown: dark until it surges. */
function reactorLight(node) {
  const { x, y, z } = node.pos;
  const up = [[0.25, 2, 0], [0, 2.8, 0.25], [-0.25, 3.6, 0], [0, 4.4, -0.25], [0, 5, 0]];
  const points = up.map(([dx, h, dz]) => [x + dx, y + h, z + dz]);
  const drive = {};
  const shown = new THREE.Color();
  const colour = () => shown.copy(GREEN).multiplyScalar(reactorDrive(reactorTime(node), drive).surge);
  return { ...KIND.reactor, tall: 1, colour, points };
}

function furnaceLight(furnace) {
  const { x, y, z } = furnace.pos;
  const [w, d] = furnace.size;
  const points = [-0.3, 0, 0.3].flatMap((u) => [-0.3, 0, 0.3].map((v) => [x + u * w, y + 0.6, z + v * d]));
  return { ...KIND.furnace, tall: 0.4, colour: () => (furnace.lit ? GREEN : RED), points };
}

/** The lit strips round the top of a bench or ledge, sampled just outside its edge. Always on. */
function stripLight(box, hex) {
  const { min, max } = box;
  const colour = new THREE.Color(hex);
  const y = max[1] - 0.025;
  const out = 0.05;
  const points = [
    ...spread(min[0], max[0], 0.6).flatMap((x) => [[x, y, min[2] - out], [x, y, max[2] + out]]),
    ...spread(min[2], max[2], 0.6).flatMap((z) => [[min[0] - out, y, z], [max[0] + out, y, z]]),
  ];
  return { ...KIND.strip, tall: Math.min(1, max[1] / 3), colour: () => colour, points, box };
}

const LIGHT_OF = { plate: plateLight, node: nodeLight, furnace: furnaceLight, laser: laserLight };

/**
 * Every light of the lab that colours what is around it, read from the simulation: where it is sampled from, how strong,
 * how far it reaches, how tall it is, and `colour()`, the linear colour it should show now (black when off).
 */
export function glowSources(rooms) {
  return rooms.flatMap((room, index) => {
    const [, strip] = accentColors(room.cfg.accent);
    return [
      ...room.objects.filter((o) => LIGHT_OF[o.type]).map((obj) => ({ room: index, obj, ...LIGHT_OF[obj.type](obj) })),
      ...room.objects.filter((o) => isReactor(o)).map((obj) => ({ room: index, obj, ...reactorLight(obj) })),
      ...room.geometry.blocks.map((box) => ({ room: index, ...stripLight(box, strip) })),
    ];
  });
}

/** 1 at the source, easing down to exactly 0 at `reach`. */
export function falloff(distance, reach) {
  if (distance >= reach) return 0;
  const q = (distance / reach) ** 2;
  return (1 - q) ** 2 / (1 + 3 * q);
}

const from = [0, 0, 0];
const along = [0, 0, 0];

/** Whether the straight line from a sample to a point (x, y, z) passes into any of the boxes. */
function blocked(point, x, y, z, boxes) {
  for (let axis = 0; axis < 3; axis++) from[axis] = point[axis];
  along[0] = x - from[0];
  along[1] = y - from[1];
  along[2] = z - from[2];
  for (const { min, max } of boxes) {
    let enter = 0;
    let exit = 1;
    for (let axis = 0; axis < 3 && enter < exit; axis++) {
      if (along[axis] === 0) {
        if (from[axis] <= min[axis] || from[axis] >= max[axis]) exit = 0;
        continue;
      }
      const a = (min[axis] - from[axis]) / along[axis];
      const b = (max[axis] - from[axis]) / along[axis];
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
    }
    if (enter < exit) return true;
  }
  return false;
}

const covers = ({ min, max }, x, z) => x > min[0] && x < max[0] && z > min[2] && z < max[2];

/** The height of what a texel's light falls on: the top of the highest block over it, else the floor. */
const surfaceAt = (x, z, blocks) => blocks.reduce((top, b) => (covers(b, x, z) ? Math.max(top, b.max[1]) : top), 0);

/** Whether a wall stands on that surface at (x, z), which leaves the texel dark. */
const buried = (x, y, z, walls) => walls.some((w) => covers(w, x, z) && w.min[1] < y && w.max[1] > y);

/** Step `colour` toward `target`, landing on it once within a 255th. Returns whether it moved. */
function ease(colour, target, k) {
  const off = Math.max(Math.abs(target.r - colour.r), Math.abs(target.g - colour.g), Math.abs(target.b - colour.b));
  if (off === 0) return false;
  if (off < SNAP) colour.copy(target);
  else if (k > 0) colour.lerp(target, k);
  else return false;
  return true;
}

/** The uniforms of the glow, part of every lab's (see createLabUniforms). No light until a GlowMap is made. */
export function createGlowUniforms() {
  return {
    uGlowMap: { value: dataTexture(new Uint8Array(4), 1, 1) },
    /** origin x, origin z, 1 / width, 1 / depth (metres). */
    uGlowXform: { value: new THREE.Vector4(0, 0, 1, 1) },
    /** Added light, tint, and the lab's power (EndingFX). */
    uGlowLook: { value: new THREE.Vector3(GLOW_ADD, GLOW_TINT, 1) },
    /** 0..1: how far tall light climbs past the doors, up to the ceiling. The reactor's surge (EndingFX). */
    uGlowRise: { value: 0 },
    /** The energy materials' own clock, for the coolant's ripples. */
    uGlowTime: energyShared.uTime,
  };
}

/**
 * The map and its upkeep. Each source's footprint (how much of it reaches the floor, bench top or deck under each texel,
 * walls and benches in the way) is worked out once, when its room first comes within one room of the player; after that
 * only its colour changes.
 */
export class GlowMap {
  constructor(rooms, uniforms, texel = GLOW_TEXEL) {
    const edge = (pick, key) => pick(...rooms.map((r) => r.bounds[key]));
    this.texel = texel;
    this.originX = edge(Math.min, 'minX') - MARGIN;
    this.originZ = edge(Math.min, 'minZ') - MARGIN;
    this.width = Math.ceil((edge(Math.max, 'maxX') + MARGIN - this.originX) / texel);
    this.height = Math.ceil((edge(Math.max, 'maxZ') + MARGIN - this.originZ) / texel);
    this.sources = glowSources(rooms);
    this.byRoom = rooms.map((_, i) => this.sources.filter((s) => s.room === i));
    /** What light does not pass (doors and glass do not stop it). Blocks also have tops that it lands on. */
    this.walls = rooms.flatMap((r) => r.geometry.walls);
    this.blocks = rooms.flatMap((r) => r.geometry.blocks);
    this.data = new Uint8Array(this.width * this.height * 4);
    this.texture = dataTexture(this.data, this.width, this.height);
    /** Scratch: the sources that overlap the part being redrawn. */
    this.near = [];
    uniforms.uGlowMap.value.dispose();
    uniforms.uGlowMap.value = this.texture;
    uniforms.uGlowXform.value.set(this.originX, this.originZ, 1 / (this.width * texel), 1 / (this.height * texel));
  }

  /** Once a frame: follow the lights of the rooms in view, and redraw only the part of the map they changed. */
  update(current, dt) {
    const k = Math.min(1, Math.max(0, dt) * EASE_RATE);
    let i0 = this.width;
    let j0 = this.height;
    let i1 = -1;
    let j1 = -1;
    for (let room = Math.max(0, current - 1); room <= Math.min(this.byRoom.length - 1, current + 1); room++) {
      for (const source of this.byRoom[room]) {
        if (!source.weights) this.bake(source);
        else if (!ease(source.rgb, source.colour(), k)) continue;
        i0 = Math.min(i0, source.i0);
        j0 = Math.min(j0, source.j0);
        i1 = Math.max(i1, source.i0 + source.cols - 1);
        j1 = Math.max(j1, source.j0 + source.rows - 1);
      }
    }
    if (i1 < 0) return;
    this.composite(i0, j0, i1, j1);
    this.texture.needsUpdate = true;
  }

  /**
   * A source's footprint: `weights` over `cols` x `rows` texels from (i0, j0), 1 at the brightest. Its colour `rgb` starts
   * at what it shows now, so nothing fades in as a room is first seen.
   */
  bake(source) {
    const { originX, originZ, texel } = this;
    const { points, reach } = source;
    const xs = points.map((p) => p[0]);
    const zs = points.map((p) => p[2]);
    const [x0, x1] = [Math.min(...xs) - reach, Math.max(...xs) + reach];
    const [z0, z1] = [Math.min(...zs) - reach, Math.max(...zs) + reach];
    const i0 = Math.max(0, Math.floor((x0 - originX) / texel));
    const j0 = Math.max(0, Math.floor((z0 - originZ) / texel));
    const cols = Math.min(this.width - 1, Math.floor((x1 - originX) / texel)) - i0 + 1;
    const rows = Math.min(this.height - 1, Math.floor((z1 - originZ) / texel)) - j0 + 1;
    const within = (b) => b.max[0] > x0 && b.min[0] < x1 && b.max[2] > z0 && b.min[2] < z1;
    const walls = this.walls.filter(within);
    const blocks = this.blocks.filter(within);
    // Only boxes low enough for a line down from a sample to meet (no lintels).
    const top = Math.max(...points.map((p) => p[1]));
    const boxes = [...walls, ...blocks].filter((b) => b.min[1] < top);

    const weights = new Float32Array(cols * rows);
    let peak = 0;
    for (let j = 0; j < rows; j++) {
      const z = originZ + (j0 + j + 0.5) * texel;
      for (let i = 0; i < cols; i++) {
        const x = originX + (i0 + i + 0.5) * texel;
        const surface = surfaceAt(x, z, blocks);
        const y = surface + LIFT;
        if (buried(x, y, z, walls)) continue;
        let lit = 0;
        for (const point of points) {
          // A light under the surface gives it nothing: a bench's own edge strips, a floor plate beside a bench.
          if (point[1] <= surface) continue;
          // Distance across the floor: how high the light stands is the alpha channel's business.
          const dx = point[0] - x;
          const dz = point[2] - z;
          if (dx * dx + dz * dz >= reach * reach) continue;
          if (!blocked(point, x, y, z, boxes)) lit += falloff(Math.sqrt(dx * dx + dz * dz), reach);
        }
        weights[j * cols + i] = lit;
        peak = Math.max(peak, lit);
      }
    }
    if (peak > 0) for (let n = 0; n < weights.length; n++) weights[n] /= peak;
    Object.assign(source, { i0, j0, cols, rows, weights, rgb: source.colour().clone() });
  }

  /** Add up every baked source over the texels (i0, j0) to (i1, j1) and encode them. */
  composite(i0, j0, i1, j1) {
    const { near, data, width } = this;
    near.length = 0;
    for (const s of this.sources) {
      if (s.weights && s.i0 <= i1 && s.i0 + s.cols > i0 && s.j0 <= j1 && s.j0 + s.rows > j0) near.push(s);
    }
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let light = 0;
        let tall = 0;
        for (const s of near) {
          const u = i - s.i0;
          const v = j - s.j0;
          if (u < 0 || v < 0 || u >= s.cols || v >= s.rows) continue;
          const w = s.weights[v * s.cols + u] * s.strength;
          if (w === 0) continue;
          const c = s.rgb;
          r += c.r * w;
          g += c.g * w;
          b += c.b * w;
          const share = Math.max(c.r, c.g, c.b) * w;
          light += share;
          tall += share * s.tall;
        }
        // Sources that add up past 1 keep their hue.
        const over = Math.max(1, r, g, b);
        const at = (j * width + i) * 4;
        data[at] = Math.round(Math.sqrt(r / over) * 255);
        data[at + 1] = Math.round(Math.sqrt(g / over) * 255);
        data[at + 2] = Math.round(Math.sqrt(b / over) * 255);
        data[at + 3] = light > 0 ? Math.round((tall / light) * 255) : 0;
      }
    }
  }

  /** The map at a world point the way the shader reads it: bilinear, then rgb decoded to linear light. */
  sample(x, z) {
    const { data, width, height, texel } = this;
    const u = Math.min(width - 1, Math.max(0, (x - this.originX) / texel - 0.5));
    const v = Math.min(height - 1, Math.max(0, (z - this.originZ) / texel - 0.5));
    const i = Math.min(width - 2, Math.floor(u));
    const j = Math.min(height - 2, Math.floor(v));
    const [fu, fv] = [u - i, v - j];
    const read = (c) => {
      const at = (a, b) => data[(b * width + a) * 4 + c] / 255;
      return (at(i, j) * (1 - fu) + at(i + 1, j) * fu) * (1 - fv) + (at(i, j + 1) * (1 - fu) + at(i + 1, j + 1) * fu) * fv;
    };
    return { r: read(0) ** 2, g: read(1) ** 2, b: read(2) ** 2, a: read(3) };
  }
}

/**
 * For a fragment shader, after `#include <common>`. Upright faces read a step out from themselves, clear of the dark
 * texels inside their own wall. Tall light holds to above the doors; low light dies away a metre or so up. Below the
 * floor the map says nothing: there is only the coolant's light, from under the surface itself.
 * `mapped`: part of the static lab. Its level faces are what the map was worked out on, so they take it whole.
 */
export const GLOW_PARS = /* glsl */ `uniform sampler2D uGlowMap;
uniform vec4 uGlowXform;
uniform vec3 uGlowLook;
uniform float uGlowRise;
uniform float uGlowTime;
${COOLANT_PARS}
vec3 labGlow(vec3 p, vec3 n, bool mapped) {
  vec4 g = texture2D(uGlowMap, (p.xz + (abs(n.y) < 0.5 ? n.xz * 0.3 : vec2(0.0)) - uGlowXform.xy) * uGlowXform.zw);
  float fade = mapped && n.y > 0.5 ? 1.0 : mix(exp(-1.4 * p.y), 1.0 - smoothstep(2.4 + 1.2 * uGlowRise, 4.2 + 3.3 * uGlowRise, p.y), g.a);
  vec3 light = g.rgb * g.rgb * fade;
  // No early return here: the Windows shader compiler warns about one that hands back another function's result.
  if (p.y < -0.05) light = coolLight(p, n, uGlowTime);
  return light * uGlowLook.z;
}`;

/**
 * Lights a surface by the map, just before `#include <opaque_fragment>`. `position`, `normal` and `mapped` are labGlow's
 * arguments, as GLSL. The light it receives is pulled toward the glow's hue; its own emission keeps its colour.
 */
export const glowApply = (position, normal, mapped) => `
        {
          vec3 labShine = labGlow(${position}, ${normal}, ${mapped});
          float labHue = max(labShine.r, max(labShine.g, labShine.b));
          if (labHue > 0.001) {
            vec3 labTint = mix(vec3(1.0), labShine / labHue, min(1.0, labHue * uGlowLook.y));
            outgoingLight = (outgoingLight - totalEmissiveRadiance) * labTint + totalEmissiveRadiance;
            outgoingLight += mix(diffuseColor.rgb, vec3(1.0), 0.1) * labShine * uGlowLook.x;
          }
        }`;

const VARYINGS = `#include <common>
varying vec3 vGlowPos;
varying vec3 vGlowNorm;`;

const WORLD = `#include <worldpos_vertex>
        vec4 glowPos = vec4(transformed, 1.0);
        vec3 glowNorm = objectNormal;
        #ifdef USE_INSTANCING
          glowPos = instanceMatrix * glowPos;
          glowNorm = mat3(instanceMatrix) * glowNorm;
        #endif
        vGlowPos = (modelMatrix * glowPos).xyz;
        vGlowNorm = normalize(mat3(modelMatrix) * glowNorm);`;

/** The uniforms of the glow and of the baked light (see createLabUniforms). */
const LIT_UNIFORMS = ['uGlowMap', 'uGlowXform', 'uGlowLook', 'uGlowRise', 'uGlowTime', 'uLightMap', 'uLightXform', 'uLightLook', 'uLightOn', 'uLightPaint', 'uLightPaint2', 'uLabRoom', 'uLabRoomH'];

/**
 * Gives a lit material that is not a panel (kit parts, metals, doors, the Hunter) the glow and the baked light, with its
 * own world position and normal. Chains after whatever the material already patches. `uniforms`: the lab's.
 */
export function applyGlow(material, uniforms) {
  const previous = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    for (const name of LIT_UNIFORMS) shader.uniforms[name] = uniforms[name];
    shader.vertexShader = shader.vertexShader.replace('#include <common>', VARYINGS).replace('#include <worldpos_vertex>', WORLD);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `${VARYINGS}\n${GLOW_PARS}\n${LIGHT_PARS}`)
      .replace('#include <lights_fragment_end>', lightApply('vGlowPos', 'normalize(vGlowNorm)'))
      .replace('#include <opaque_fragment>', `${glowApply('vGlowPos', 'normalize(vGlowNorm)', 'false')}\n        #include <opaque_fragment>`);
  };
  material.customProgramCacheKey = () => `${previousKey()}-glow`;
  material.needsUpdate = true;
  return material;
}
