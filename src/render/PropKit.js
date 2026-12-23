import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { energyShared } from './EnergyMaterials.js';
import { COLORS } from '../core/config.js';

/** Material names in lab_kit.glb, and the per-vertex kind the shared kit material reads each one as. */
export const KIT_KINDS = { Kit_Metal: 0, Kit_Paint: 1, Kit_Emissive: 2, Kit_Brass: 3, Kit_Steel: 4, Kit_Orange: 5, Kit_State: 6 };

/** How much of the room's accent the off-white paint picks up. More than this turns cabinets lilac beside the walls. */
const PAINT_TINT = 0.03;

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
   * A part in its own space, with `aKind` (which look) and `aShade` (baked shading, 1 = open) per vertex.
   * Null when the file has no such part.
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

function partGeometry(node) {
  if (!node) return null;
  const toPart = node.matrixWorld.clone().invert();
  const parts = [];
  node.traverse((mesh) => {
    if (!mesh.isMesh) return;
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
    parts.push(geo);
  });
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
}

/** Null when there is no file: callers then keep their primitive shapes. */
export function createPropKit(gltf) {
  return gltf?.scene ? new PropKit(gltf.scene) : null;
}

const float = (x) => x.toFixed(4);
const KIT_TABLES = /* glsl */ `
  const vec3 KIT_COLOR[${LOOK.length}] = vec3[](${LOOK.map((l) => `vec3(${l.color.map(float).join(', ')})`).join(', ')});
  const vec2 KIT_PBR[${LOOK.length}] = vec2[](${LOOK.map((l) => `vec2(${float(l.roughness)}, ${float(l.metalness)})`).join(', ')});
`;

/**
 * The one material for every solid kit part: the vertex kind picks colour, roughness and metalness, and the baked
 * shading darkens the colour and the reflections. With `instancedAccent` the instance colour is the room's accent,
 * which barely tints the paint and lights the screens; without it the screens are cyan.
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
        '#include <common>\nattribute float aKind;\nattribute float aShade;\nvarying float vKind;\nvarying float vShade;\nvarying float vFlick;',
      )
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvKind = aKind;\nvShade = aShade;\nvFlick = float(gl_InstanceID);');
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
        `#include <common>\nvarying float vKind;\nvarying float vShade;\nvarying float vFlick;\nuniform float uTime;\nuniform float uPower;\nuniform vec3 uAccent;\n${KIT_TABLES}`,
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
          float flick = 0.78 + 0.22 * sin(uTime * 5.0 + vFlick);
          // Squared, like the lamps, so the screens fail with the lab's power and do not glow through the blackout.
          totalEmissiveRadiance = accent * (1.8 * flick * uPower * uPower);
        }`,
      )
      .replace('#include <aomap_fragment>', '#include <aomap_fragment>\nreflectedLight.indirectSpecular *= vShade;');
  };
  mat.customProgramCacheKey = () => (instancedAccent ? 'lab-kit-v1-accent' : 'lab-kit-v1');
  return mat;
}
