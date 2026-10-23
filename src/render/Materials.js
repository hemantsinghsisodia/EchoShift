import * as THREE from 'three';
import { COLORS } from '../core/config.js';

/**
 * Adds procedural metal panel seams + per-panel tint/roughness variation using world-space
 * coordinates, so any box (including instanced, non-uniformly scaled ones) gets consistent panels.
 */
const PANEL_VARYINGS = `#include <common>
varying vec3 vWPos;
varying vec3 vWNorm;`;

const PANEL_WORLD = `#include <worldpos_vertex>
        vec4 wp4 = vec4(transformed, 1.0);
        vec3 n4 = objectNormal;
        #ifdef USE_INSTANCING
          wp4 = instanceMatrix * wp4;
          n4 = mat3(instanceMatrix) * n4;
        #endif
        wp4 = modelMatrix * wp4;
        vWPos = wp4.xyz;
        vWNorm = normalize(mat3(modelMatrix) * n4);`;

/** World-space panel coordinate. Floor uses xz, X-facing walls use zy, the rest use xy. */
const PUV_FN = `
vec2 labPuv() {
  vec3 an = abs(vWNorm);
  return an.y > 0.5 ? vWPos.xz : (an.x > 0.5 ? vWPos.zy : vWPos.xy);
}`;

export function applyPanels(mat, sizeX, sizeY, seamDark = 0.6) {
  const seam = seamDark.toFixed(3);
  mat.onBeforeCompile = (shader) => {
    const maps = mat.userData.surfaceMaps;
    shader.uniforms.uPanel = { value: new THREE.Vector2(sizeX, sizeY) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', PANEL_VARYINGS)
      .replace('#include <worldpos_vertex>', PANEL_WORLD);
    if (!maps) {
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\nvarying vec3 vWPos;\nvarying vec3 vWNorm;\nuniform vec2 uPanel;`)
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
        vec3 an = abs(vWNorm);
        vec2 puv = an.y > 0.5 ? vWPos.xz : (an.x > 0.5 ? vWPos.zy : vWPos.xy);
        vec2 cell = floor(puv / uPanel);
        vec2 local = abs(fract(puv / uPanel) - 0.5) * uPanel;
        vec2 edge = 0.5 * uPanel - local;
        // Derivative-aware seam: widen the falloff by the pixel footprint (fw, from the continuous panel
        // coordinate, not the fract'd one) so it stays anti-aliased, and as the footprint outgrows the seam
        // fade its contrast to the average seam coverage so distant seams do not flicker or crawl.
        vec2 pw = fwidth(puv);
        float fw = max(pw.x, pw.y);
        float seamW = 0.035;
        float seamLine = 1.0 - smoothstep(0.0, seamW + fw, min(edge.x, edge.y));
        float seamAvg = min(1.0, 0.5 * seamW * (1.0 / uPanel.x + 1.0 / uPanel.y));
        float seam = mix(seamAvg, seamLine, 1.0 - smoothstep(seamW, 4.0 * seamW, fw));
        float hsh = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
        diffuseColor.rgb *= (0.78 + 0.4 * hsh) * (1.0 - seam * ${seam});`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor * (0.7 + 0.6 * hsh) + seam * 0.3, 0.05, 1.0);`,
        );
      return;
    }
    shader.uniforms.uAlbedo = { value: maps.albedo };
    shader.uniforms.uSurfNormal = { value: maps.normal };
    shader.uniforms.uOrm = { value: maps.orm };
    shader.uniforms.uEmissive = { value: maps.emissive };
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vWPos;
        varying vec3 vWNorm;
        uniform vec2 uPanel;
        uniform sampler2D uAlbedo;
        uniform sampler2D uSurfNormal;
        uniform sampler2D uOrm;
        uniform sampler2D uEmissive;
        ${PUV_FN}`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        {
          vec3 N = normalize(vWNorm);
          vec3 an2 = abs(N);
          vec3 T = an2.y > 0.5 ? vec3(1.0, 0.0, 0.0) : (an2.x > 0.5 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0));
          vec3 B = an2.y > 0.5 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
          if (dot(cross(T, B), N) < 0.0) B = -B;
          vec2 puvN = labPuv();
          vec2 cellN = floor(puvN / uPanel);
          vec2 tuvN = fract(puvN / uPanel);
          float hshN = fract(sin(dot(cellN, vec2(12.9898, 78.233))) * 43758.5453);
          float h2N = fract(hshN * 13.37);
          vec2 flip = vec2(hshN > 0.5 ? -1.0 : 1.0, h2N > 0.5 ? -1.0 : 1.0);
          tuvN = mix(tuvN, 1.0 - tuvN, vec2(step(0.5, hshN), step(0.5, h2N)));
          vec2 nGx = dFdx(puvN / uPanel) * flip;
          vec2 nGy = dFdy(puvN / uPanel) * flip;
          vec3 tN = textureGrad(uSurfNormal, tuvN, nGx, nGy).xyz * 2.0 - 1.0;
          tN.xy *= flip;
          normal = normalize(mat3(viewMatrix) * normalize(T * tN.x + B * tN.y + N * tN.z));
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec2 puv = labPuv();
        vec2 cell = floor(puv / uPanel);
        vec2 tuv = fract(puv / uPanel);
        float hsh = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
        float h2 = fract(hsh * 13.37);
        vec2 tFlip = mix(vec2(1.0), vec2(-1.0), vec2(step(0.5, hsh), step(0.5, h2)));
        tuv = mix(tuv, 1.0 - tuv, vec2(step(0.5, hsh), step(0.5, h2)));
        // Mip selection uses gradients of the continuous panel coordinate: the fract/flip jump at each cell
        // border would otherwise give huge derivatives and a 1px line of the coarsest mip along every seam.
        vec2 tGx = dFdx(puv / uPanel) * tFlip;
        vec2 tGy = dFdy(puv / uPanel) * tFlip;
        diffuseColor.rgb *= textureGrad(uAlbedo, tuv, tGx, tGy).rgb * 2.0 * (0.9 + 0.2 * hsh);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor * textureGrad(uOrm, tuv, tGx, tGy).g, 0.04, 1.0);`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        metalnessFactor = clamp(metalnessFactor * textureGrad(uOrm, tuv, tGx, tGy).b, 0.0, 1.0);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        totalEmissiveRadiance += textureGrad(uEmissive, tuv, tGx, tGy).rgb * step(0.82, hsh) * 1.2;`,
      );
  };
  mat.customProgramCacheKey = () => `panels-${sizeX}-${sizeY}-${seamDark}-${mat.userData.surfaceMaps ? 'tex3' : 'flat2'}`;
  return mat;
}

/** Unlit HDR colour (values > 1 feed the bloom pass). */
export function glow(hex, intensity = 3, opts = {}) {
  const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(intensity), ...opts });
  m.userData.baseColor = m.color.clone();
  return m;
}

/**
 * Shared base properties for the lit lab materials. On tiers with `physicalMaterials` the metals,
 * floors, blocks and doors become MeshPhysicalMaterial with a clearcoat: the base keeps the panel
 * normal map and roughness while the coat stays smooth, so neon reflects crisply on top of the
 * detail (a wet/polished look). The panel `onBeforeCompile` patches chunks that physical shares
 * with standard (common, worldpos_vertex, color_fragment, normal_fragment_maps, ...).
 */
export function litMaterial(params, { physical = false, clearcoat = 0, clearcoatRoughness = 0.1 } = {}) {
  if (!physical || clearcoat <= 0) return new THREE.MeshStandardMaterial(params);
  return new THREE.MeshPhysicalMaterial({ ...params, clearcoat, clearcoatRoughness });
}

/**
 * Glass pane material. Ultra gets real refraction (`transmission`); the rest keep the cheap
 * additive-looking translucent standard material. Either way it stays `transparent` so the
 * SSAO normal pre-pass skips it.
 */
export function glassMaterial(transmission = false) {
  if (transmission) {
    return new THREE.MeshPhysicalMaterial({
      color: 0xbfe3ff,
      metalness: 0,
      // Low roughness keeps the view through the pane crisp: rooms use glass to show a plate or laser you must read.
      roughness: 0.015,
      transmission: 0.94,
      thickness: 0.2,
      ior: 1.45,
      attenuationColor: new THREE.Color(0x6fb8ff),
      attenuationDistance: 1.2,
      transparent: true,
      opacity: 1,
      envMapIntensity: 1.6,
    });
  }
  return new THREE.MeshStandardMaterial({
    color: 0x9fd8ff,
    metalness: 0.1,
    roughness: 0.05,
    transparent: true,
    opacity: 0.14,
    depthWrite: false,
    envMapIntensity: 1.5,
  });
}

/**
 * Lab materials. `tier` (a Quality tier, optional) picks the surface model; the choice is made once
 * at boot because a material's class cannot change after it has compiled.
 */
export function createMaterials(tier = null) {
  const physical = tier?.physicalMaterials ?? false;
  const lit = (params, coat) => litMaterial(params, { physical, ...coat });
  const m = {
    // Dark, glossy, slightly wet floor: low base colour, polished clear coat, strong fresnel reflections.
    floor: applyPanels(
      lit({ color: 0x121724, metalness: 0.3, roughness: 0.22, envMapIntensity: 0.5 }, { clearcoat: 0.6, clearcoatRoughness: 0.05 }),
      2, 2, 0.8,
    ),
    wall: applyPanels(lit({ color: 0x1b2131, metalness: 0.62, roughness: 0.42, envMapIntensity: 0.55 }, { clearcoat: tier?.wallClearcoat ?? 0.25, clearcoatRoughness: 0.25 }), 1.6, 1.2, 0.6),
    ceiling: applyPanels(new THREE.MeshStandardMaterial({ color: 0x0a0c13, metalness: 0.6, roughness: 0.6, envMapIntensity: 0.3 }), 2, 2, 0.5),
    block: applyPanels(lit({ color: 0x222839, metalness: 0.65, roughness: 0.34, envMapIntensity: 0.7 }, { clearcoat: 0.45, clearcoatRoughness: 0.1 }), 1, 0.9, 0.65),
    door: applyPanels(lit({ color: 0x38425a, metalness: 0.75, roughness: 0.3, envMapIntensity: 0.9 }, { clearcoat: 0.4, clearcoatRoughness: 0.12 }), 0.6, 0.8, 0.5),
    metal: lit({ color: 0x3b4256, metalness: 0.9, roughness: 0.3, envMapIntensity: 0.8 }, { clearcoat: 0.35, clearcoatRoughness: 0.15 }),
    metalDark: lit({ color: 0x151923, metalness: 0.8, roughness: 0.45, envMapIntensity: 0.55 }, { clearcoat: 0.3, clearcoatRoughness: 0.2 }),
    pitFloor: new THREE.MeshBasicMaterial({ color: 0x050208 }),
    glass: glassMaterial(tier?.transmission ?? false),
    neon: new THREE.MeshBasicMaterial({ color: 0xffffff }),

    blue: glow(COLORS.blue, 1.7),
    blueDim: glow(COLORS.blue, 0.8),
    wireOff: glow(COLORS.blue, 0.5),
    wireOn: glow(COLORS.green, 0.9),
    green: glow(COLORS.green, 1.35),
    red: glow(COLORS.red, 1.9),
    redDim: glow(COLORS.red, 0.75),
    white: glow(COLORS.white, 2.0),
    purple: glow(COLORS.purple, 2.0),
    cyan: glow(COLORS.cyan, 1.8),
    off: glow(0x1a2233, 1),
  };
  m.neon.userData.baseColor = m.neon.color.clone();
  return m;
}

/** Visual-language material for a state name. */
export function stateMaterial(mats, state) {
  switch (state) {
    case 'active':
      return mats.green;
    case 'danger':
      return mats.red;
    case 'objective':
      return mats.white;
    case 'off':
      return mats.off;
    default:
      return mats.blue;
  }
}
