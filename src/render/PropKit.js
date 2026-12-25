import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { energyShared } from './EnergyMaterials.js';
import { COLORS } from '../core/config.js';

/** Material names in lab_kit.glb, and the per-vertex kind the shared kit material reads each one as. */
export const KIT_KINDS = { Kit_Metal: 0, Kit_Paint: 1, Kit_Emissive: 2, Kit_Brass: 3, Kit_Steel: 4, Kit_Orange: 5, Kit_State: 6 };

/** How much of the room's accent the off-white paint picks up. More than this turns cabinets lilac beside the walls. */
const PAINT_TINT = 0.03;

/**
 * How the details on the wall machines move. The kit material's vertex shader is written from these, and the codes match
 * MOTION in tools/build_lab_kit.py. Rates are in radians a second.
 */
export const KIT_MOTION = {
  kinds: { wave: 1, bar: 2, needle: 3, blink: 4, level: 5 },
  /**
   * Everything is still at this uPower and below, and moves in full at 1. The ending never takes uPower lower (see
   * EndingFX), so that the dark screens still show.
   */
  still: 0.3,
  /** The lit screens' brightness, and how far it wavers at 0.8 Hz. */
  screen: { level: 0.78, flicker: 0.05 },
  /**
   * Graph lines travel at rate / (waves per metre): 0.23 m/s on the wall display, under 0.1 m/s on the small screens.
   * `shift` is phase per metre of amplitude, which puts the display's two traces out of step.
   */
  wave: { rate: 2, shift: -35 },
  /** Bar graphs: the share of their modelled height they move between, and the two rates that make up the motion. */
  bar: { low: 0.35, high: 1, rates: [0.9, 1.7] },
  /** The tanks' sight glass: the same, in one slow swell of `period` seconds. */
  level: { low: 0.6, high: 1, period: 20 },
  /** Dial needles: the furthest they turn (rad), two slow swings and a twitch now and then. */
  needle: { swing: (14 * Math.PI) / 180, rates: [0.73, 1.93], twitch: { every: 0.47, rate: 7.3 } },
  /** Indicator lamps: the darkest they go, and the slowest and quickest they blink (Hz). */
  blink: { low: 0.35, hz: [0.2, 0.6] },
};

/** What each kind looks like, in kind order: linear colour, roughness, metalness. */
const LOOK = [
  { color: [0.024, 0.028, 0.037], roughness: 0.45, metalness: 0.6 }, // charcoal metal
  { color: [0.8, 0.77, 0.7], roughness: 0.5, metalness: 0.02 }, // off-white paint
  { color: [0, 0, 0], roughness: 0.22, metalness: 0.35 }, // lit screen: takes the accent
  { color: [0.6, 0.4, 0.14], roughness: 0.35, metalness: 0.85 }, // brass
  { color: [0.42, 0.43, 0.45], roughness: 0.4, metalness: 0.7 }, // brushed steel
  { color: [0.85, 0.22, 0.02], roughness: 0.45, metalness: 0 }, // orange enamel
  { color: [0.02, 0.15, 1.0], roughness: 0.3, metalness: 0 }, // state parts, which the views give glow materials
];

/** The parts of lab_kit.glb as ready-to-draw geometry. Each one is built once and shared. */
export class PropKit {
  constructor(scene) {
    scene.updateMatrixWorld(true);
    this.nodes = new Map();
    scene.traverse((node) => {
      if (node !== scene && !this.nodes.has(node.name)) this.nodes.set(node.name, node);
    });
    this.cache = new Map();
  }

  has(name) {
    return this.geometry(name) !== null;
  }

  /**
   * A part in its own space, with `aKind` (which look) and `aShade` (baked shading, 1 = open) per vertex, and `aMotion`
   * (see motionData) on a part with moving details. Null when the file has no such part.
   */
  geometry(name) {
    if (!this.cache.has(name)) {
      let geo = null;
      try {
        geo = partGeometry(this.nodes.get(name));
      } catch {
        geo = null;
      }
      this.cache.set(name, geo);
    }
    return this.cache.get(name);
  }

  /**
   * A geometry assembled from parts (a door frame, a post cut to height), built once per `key` and kept as long as
   * the kit. Keys hold a ':', which no part name does.
   */
  merged(key, build) {
    if (!this.cache.has(key)) this.cache.set(key, build());
    return this.cache.get(key);
  }

  /** Where the file hangs a part: the lever's hinge, the lens seat, the orb's centre. */
  anchor(name) {
    const node = this.nodes.get(name);
    return node ? { position: node.position.clone(), quaternion: node.quaternion.clone() } : null;
  }
}

/**
 * What moves each vertex, from the file's vertex colour: red is the baked shading, and on a moving vertex alpha is the
 * motion's code / 8 (a still one has 1) and green and blue its two parameters. Out, per vertex: x the code (0 = still; a
 * wave adds 8 x its half width), y and z what the shader works with: a wave's side x amplitude (m) and waves (rad/m), a
 * needle's offset from its dial's centre (m), a bar's height to give up (m, 0 at its foot) and seed, a lamp's seed (z).
 */
function motionData(geometry) {
  const colour = geometry.getAttribute('color');
  const data = new Float32Array(geometry.getAttribute('position').count * 3);
  let moves = false;
  for (let i = 0; colour?.itemSize === 4 && i < colour.count; i++) {
    const code = colour.getW(i) * 8;
    const kind = Math.round(code);
    if (kind >= 8) continue;
    let y = colour.getY(i);
    let z = colour.getZ(i);
    if (kind === KIT_MOTION.kinds.wave) [y, z] = [y - 0.5, z * 64];
    else if (kind === KIT_MOTION.kinds.needle) [y, z] = [y - 0.5, z - 0.5];
    data.set([code, y, z], 3 * i);
    moves = true;
  }
  return { data, moves };
}

function partGeometry(node) {
  if (!node) return null;
  const toPart = node.matrixWorld.clone().invert();
  const meshes = [];
  node.traverse((mesh) => mesh.isMesh && meshes.push(mesh));
  const motions = meshes.map((mesh) => motionData(mesh.geometry));
  // Only a part with something that moves carries `aMotion`: the others get merged with each other and must match.
  const moves = motions.some((m) => m.moves);
  const parts = meshes.map((mesh, at) => {
    const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const source = mesh.geometry.clone();
    source.applyMatrix4(new THREE.Matrix4().multiplyMatrices(toPart, mesh.matrixWorld));
    const count = source.getAttribute('position').count;
    const baked = source.getAttribute('color');
    const kinds = new Float32Array(count).fill(KIT_KINDS[material?.name] ?? KIT_KINDS.Kit_Metal);
    const shade = new Float32Array(count).fill(1);
    if (baked) for (let i = 0; i < count; i++) shade[i] = baked.getX(i);
    // The baked colour is not carried over as vertex colour: it would multiply into an instance's accent.
    const geo = new THREE.BufferGeometry();
    geo.setIndex(source.index);
    geo.setAttribute('position', source.getAttribute('position'));
    geo.setAttribute('normal', source.getAttribute('normal'));
    geo.setAttribute('aKind', new THREE.BufferAttribute(kinds, 1));
    geo.setAttribute('aShade', new THREE.BufferAttribute(shade, 1));
    if (moves) geo.setAttribute('aMotion', new THREE.BufferAttribute(motions[at].data, 3));
    return geo;
  });
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
}

/** Null when there is no file: callers then keep their primitive shapes. */
export function createPropKit(gltf) {
  return gltf?.scene ? new PropKit(gltf.scene) : null;
}

const float = (x) => x.toFixed(4);
/** The looks as GLSL tables, for the kit material and for the control room's own (see ControlRoomView). */
export const KIT_TABLES = /* glsl */ `
  const vec3 KIT_COLOR[${LOOK.length}] = vec3[](${LOOK.map((l) => `vec3(${l.color.map(float).join(', ')})`).join(', ')});
  const vec2 KIT_PBR[${LOOK.length}] = vec2[](${LOOK.map((l) => `vec2(${float(l.roughness)}, ${float(l.metalness)})`).join(', ')});
`;

/**
 * The moving details (see KIT_MOTION), worked out per vertex. Every movement is an offset in the part's own upright plane,
 * scaled by `drive`, which runs out with the lab's power, so the machines stop in the blackout. `vLevel` is how brightly a
 * lit surface glows. It reads `aMotion`, `uTime` and `uPower`, and moves `transformed`.
 */
export const kitMotion = ({ kinds, still, screen, wave, bar, level, needle, blink }) => /* glsl */ `
  {
    float drive = max(uPower - ${float(still)}, 0.0) / ${float(1 - still)};
    float instance = float(gl_InstanceID);
    int motion = int(aMotion.x + 0.5);
    vec2 shift = vec2(0.0);
    vLevel = ${float(screen.level)} + ${float(screen.flicker)} * sin(uTime * 5.0 + instance);
    if (motion == ${kinds.wave}) {
      // A sine running along a strip modelled flat: y is side x amplitude, z the waves per metre.
      float amplitude = abs(aMotion.y);
      float angle = aMotion.z * position.x - ${float(wave.rate)} * uTime + ${float(wave.shift)} * amplitude + 1.7 * instance;
      float slope = amplitude * aMotion.z * cos(angle);
      float halfWidth = (aMotion.x - float(motion)) / 8.0;
      // The two edges stand further apart on the slopes, so the line keeps its thickness.
      shift.y = amplitude * sin(angle) + sign(aMotion.y) * halfWidth * (sqrt(1.0 + slope * slope) - 1.0);
    } else if (motion == ${kinds.bar}) {
      // y is the height this vertex can give up (0 at the foot), z a seed.
      float phase = 6.2832 * aMotion.z + 2.1 * instance;
      float swing = 0.6 * sin(uTime * ${float(bar.rates[0])} + phase) + 0.4 * sin(uTime * ${float(bar.rates[1])} + 2.0 * phase);
      shift.y = aMotion.y * (mix(${float(bar.low)}, ${float(bar.high)}, 0.5 + 0.5 * swing) - 1.0);
    } else if (motion == ${kinds.level}) {
      float swing = sin(uTime * ${float((2 * Math.PI) / level.period)} + 6.2832 * aMotion.z + 2.4 * instance);
      shift.y = aMotion.y * (mix(${float(level.low)}, ${float(level.high)}, 0.5 + 0.5 * swing) - 1.0);
    } else if (motion == ${kinds.needle}) {
      // y and z are the offset from the dial's centre. The centre gives each dial its own phase: smoothly, as the
      // vertices of one needle only agree on it to the file's precision.
      vec2 offset = aMotion.yz;
      float phase = dot(position.xy - offset, vec2(11.3, 7.9)) + 1.9 * instance;
      float twitch = pow(max(sin(uTime * ${float(needle.twitch.every)} + 2.9 * phase), 0.0), 12.0) * sin(uTime * ${float(needle.twitch.rate)});
      float turn = ${float(needle.swing)} * (0.5 * sin(uTime * ${float(needle.rates[0])} + phase)
        + 0.25 * sin(uTime * ${float(needle.rates[1])} + 1.7 * phase) + 0.25 * twitch);
      shift = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * offset - offset;
    } else if (motion == ${kinds.blink}) {
      float lamp = fract(aMotion.z + 0.382 * instance);
      float beat = sin(6.2832 * (mix(${float(blink.hz[0])}, ${float(blink.hz[1])}, lamp) * uTime + 7.0 * lamp));
      vLevel *= mix(1.0, mix(${float(blink.low)}, 1.0, smoothstep(-0.3, 0.3, beat)), drive);
    }
    transformed.xy += drive * shift;
  }`;

/**
 * The one material for every solid kit part: the vertex kind picks colour, roughness and metalness, and the baked
 * shading darkens the colour and the reflections. With `instancedAccent` the instance colour is the room's accent,
 * which barely tints the paint and lights the screens; without it the screens are cyan. Its vertex shader also moves the
 * details on the wall machines (see kitMotion).
 * Bind it to the lab environment so its reflections follow the lab's power.
 */
export function createKitMaterial({ instancedAccent = false } = {}) {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45, metalness: 0.3, envMapIntensity: 0.7 });
  const uAccent = { value: new THREE.Color(COLORS.cyan) };
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = energyShared.uTime;
    shader.uniforms.uPower = energyShared.uPower;
    shader.uniforms.uAccent = uAccent;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aKind;
        attribute float aShade;
        // What moves (see motionData). Parts without it read zero, which is still.
        attribute vec3 aMotion;
        uniform float uTime;
        uniform float uPower;
        varying float vKind;
        varying float vShade;
        varying float vLevel;`,
      )
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvKind = aKind;\nvShade = aShade;${kitMotion(KIT_MOTION)}`);
    const accent = instancedAccent
      ? `#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
          vec3 accent = vColor.rgb;
        #else
          vec3 accent = uAccent;
        #endif`
      : 'vec3 accent = uAccent;';
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\nvarying float vKind;\nvarying float vShade;\nvarying float vLevel;\nuniform float uPower;\nuniform vec3 uAccent;\n${KIT_TABLES}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        ${accent}
        int kitKind = int(vKind + 0.5);
        diffuseColor.rgb = KIT_COLOR[kitKind];
        ${instancedAccent ? `if (kitKind == ${KIT_KINDS.Kit_Paint}) diffuseColor.rgb = mix(diffuseColor.rgb, accent, ${float(PAINT_TINT)});` : ''}
        if (kitKind == ${KIT_KINDS.Kit_Emissive}) diffuseColor.rgb = accent * 0.2;
        diffuseColor.rgb *= vShade;`,
      )
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = KIT_PBR[kitKind].x;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = KIT_PBR[kitKind].y;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        totalEmissiveRadiance = vec3(0.0);
        if (kitKind == ${KIT_KINDS.Kit_Emissive}) {
          // Squared, like the lamps, so the screens fail with the lab's power and do not glow through the blackout.
          totalEmissiveRadiance = accent * (1.8 * vLevel * uPower * uPower);
        }`,
      )
      .replace('#include <aomap_fragment>', '#include <aomap_fragment>\nreflectedLight.indirectSpecular *= vShade;');
  };
  mat.customProgramCacheKey = () => (instancedAccent ? 'lab-kit-v2-accent' : 'lab-kit-v2');
  return mat;
}
