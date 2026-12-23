import * as THREE from 'three';
import { COLORS } from '../core/config.js';
import { applyLineWiden, GROOVE_SOFT_PX, GROOVE_SHARP_PX } from './LineWiden.js';

/**
 * Adds procedural panel seams (or the baked surface maps) with a little per-panel tint/roughness variation using
 * world-space coordinates, so any box (including instanced, non-uniformly scaled ones) gets consistent panels.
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

/**
 * Panel-groove softening (floor only: `applyFloorReflection` sets the LAB_REFL_TILT define). The grooves in the floor normal
 * map are only a few pixels wide on screen at mid range; used at full strength they make the specular highlight glint on some
 * pixels and not others and, bent into the planar reflection lookup (0.11 * tilt, tens of reflection texels), make neighbouring
 * pixels sample unrelated parts of the mirror image: dark lines with bright dashes beside them that crawl as you move. So the
 * normal blends toward the normal map sampled LAB_TILT_BLUR times coarser as a groove narrows on screen (per axis:
 * `grooveSoftWeight` in LineWiden.js, the same numbers): under ~2.5 px wide it is the blurred one, over ~5 px (close up) the
 * sharp one. LAB_GROOVE_TEXELS is the groove width in the 1k normal map. `labReflTilt` is the tilt for the reflection lookup; it
 * comes from the coarse normal only, scaled by the sharpness weight and capped at LAB_TILT_MAX, so it can never tear the
 * reflection; it is declared everywhere (zero) so the reflection patch always compiles.
 * LAB_NORMAL_AA scales the Toksvig roughness boost applied to every textured panel (see the normal block in applyPanels).
 */
const REFL_TILT_DECL = `#define LAB_NORMAL_AA 0.5
#define LAB_TILT_BLUR 4.0
#define LAB_TILT_MAX 0.06
#define LAB_GROOVE_TEXELS 6.0
#define LAB_GROOVE_SOFT_PX ${GROOVE_SOFT_PX.toFixed(2)}
#define LAB_GROOVE_SHARP_PX ${GROOVE_SHARP_PX.toFixed(2)}
vec2 labReflTilt = vec2(0.0);`;

/** A colour as a GLSL linear-space vec3 literal. */
const glslColor = (hex) => `vec3(${new THREE.Color(hex).toArray().map((v) => v.toFixed(4)).join(', ')})`;

/**
 * Wall trim drawn in the shader, so it needs no geometry and no ambient occlusion (the Low tier has none): a charcoal
 * skirting, a brushed-grey rail at mid height and a soft darkening toward the floor. `labBand` is the share of a
 * pixel's footprint that lies inside a band, so a band thinner than a pixel fades instead of breaking into dashes.
 */
const TRIM_DECL = `#define LAB_WALL_TRIM
float labSkirt = 0.0;
float labRail = 0.0;
float labBand(float y, float a, float b, float w) {
  return clamp((min(y + 0.5 * w, b) - max(y - 0.5 * w, a)) / w, 0.0, 1.0);
}`;

/** Only upright faces at or above the floor: the walls of the pits (below y = 0) stay as they are. */
const TRIM_COLOR = `
        {
          float labFy = max(fwidth(vWPos.y), 1e-4);
          if (abs(vWNorm.y) < 0.5 && vWPos.y >= 0.0) {
            labSkirt = labBand(vWPos.y, -1.0, 0.14, labFy);
            labRail = labBand(vWPos.y, 2.46, 2.54, labFy);
            diffuseColor.rgb *= mix(0.8, 1.0, smoothstep(0.0, 0.7, vWPos.y));
            diffuseColor.rgb = mix(diffuseColor.rgb, ${glslColor(0x2b2f36)}, labSkirt);
            diffuseColor.rgb = mix(diffuseColor.rgb, ${glslColor(0x8d929b)}, labRail);
          }
        }`;

/** Applied after every map has had its say: the trim is its own material and has no panel grooves. */
const TRIM_SURFACE = `roughnessFactor = mix(mix(roughnessFactor, 0.55, labSkirt), 0.38, labRail);
        metalnessFactor = mix(mix(metalnessFactor, 0.3, labSkirt), 0.7, labRail);
        normal = normalize(mix(normal, nonPerturbedNormal, max(labSkirt, labRail)));
        #include <lights_physical_fragment>`;

/**
 * `flush` marks the ceiling: the lamps sit in it, so they cannot light it directly. Without this, the point-light
 * anchors just below would burn white discs into it and set off the bloom.
 */
const FLUSH_LIGHT = `#include <lights_fragment_end>
        reflectedLight.directDiffuse *= 0.06;
        reflectedLight.directSpecular *= 0.06;`;

/**
 * The brightest a lit panel may get. A lamp's light anchor hangs close enough to some walls to lift a patch of plain
 * white past the bloom threshold, which showed as a soft pink orb on the wall. Above the knee the light is rolled off
 * toward this ceiling; the tone curve flattens that range so much that only the false glow disappears.
 */
export const PANEL_PEAK = 1.65;
const PANEL_KNEE = 1.4;
const PANEL_ROLL_OFF = `#include <opaque_fragment>
        {
          float labPeak = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b));
          if (labPeak > ${PANEL_KNEE.toFixed(2)}) {
            float labOver = labPeak - ${PANEL_KNEE.toFixed(2)};
            gl_FragColor.rgb *= (${PANEL_KNEE.toFixed(2)} + labOver / (1.0 + labOver / ${(PANEL_PEAK - PANEL_KNEE).toFixed(2)})) / labPeak;
          }
        }`;

export function applyPanels(mat, sizeX, sizeY, seamDark = 0.6, { trim = false, flush = false } = {}) {
  const seam = seamDark.toFixed(3);
  mat.onBeforeCompile = (shader) => {
    const maps = mat.userData.surfaceMaps;
    // Appended to the colour chunk, the common chunk and just before the material is assembled.
    const trimDecl = trim ? TRIM_DECL : '';
    const trimColor = trim ? TRIM_COLOR : '';
    if (trim) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_physical_fragment>', TRIM_SURFACE);
    if (flush) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_end>', FLUSH_LIGHT);
    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', PANEL_ROLL_OFF);
    shader.uniforms.uPanel = { value: new THREE.Vector2(sizeX, sizeY) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', PANEL_VARYINGS)
      .replace('#include <worldpos_vertex>', PANEL_WORLD);
    if (!maps) {
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\nvarying vec3 vWPos;\nvarying vec3 vWNorm;\nuniform vec2 uPanel;
${REFL_TILT_DECL}
${trimDecl}`)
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
        diffuseColor.rgb *= (0.985 + 0.03 * hsh) * (1.0 - seam * ${seam});${trimColor}`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor * (0.92 + 0.16 * hsh) + seam * 0.3, 0.05, 1.0);`,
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
        ${REFL_TILT_DECL}
        ${trimDecl}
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
          // Specular anti-aliasing (Toksvig): where the filtered normal map has averaged opposing groove walls its length drops
          // below 1; widen the highlight by that lost length so a groove thinner than a pixel stops glinting and crawling.
          // Full-length normals (close up, flat panel faces) add nothing.
          float tnLen = length(tN);
          roughnessFactor = clamp(sqrt(roughnessFactor * roughnessFactor + LAB_NORMAL_AA * max(0.0, 1.0 - tnLen) / max(tnLen, 0.05)), 0.04, 1.0);
          normal = normalize(mat3(viewMatrix) * normalize(T * tN.x + B * tN.y + N * tN.z));
          #ifdef LAB_REFL_TILT
          {
            // Fade each panel groove toward the flat panel as it narrows below a few pixels on screen: blend the sharp normal
            // toward the normal map sampled LAB_TILT_BLUR times coarser, per axis, by how wide the groove is in pixels
            // (grooveSoftWeight in LineWiden.js uses the same numbers). A groove a pixel or two wide otherwise glints on some
            // pixels and not others (dashes that crawl) and, bent into the mirror lookup, samples unrelated parts of the
            // reflection. Wide grooves (close up) keep the sharp normal, so nothing changes there.
            vec3 tS = textureGrad(uSurfNormal, tuvN, nGx * LAB_TILT_BLUR, nGy * LAB_TILT_BLUR).xyz * 2.0 - 1.0;
            tS.xy *= flip;
            vec2 texSz = vec2(textureSize(uSurfNormal, 0));
            vec2 fpTexels = (abs(nGx) + abs(nGy)) * texSz;
            vec2 grooveW = vec2(LAB_GROOVE_TEXELS) / max(fpTexels, vec2(1e-4));
            vec2 soft = 1.0 - smoothstep(vec2(LAB_GROOVE_SOFT_PX), vec2(LAB_GROOVE_SHARP_PX), grooveW);
            vec3 tM = vec3(mix(tN.xy, tS.xy, soft), 0.0);
            tM.z = sqrt(max(0.0, 1.0 - dot(tM.xy, tM.xy)));
            normal = normalize(mat3(viewMatrix) * normalize(T * tM.x + B * tM.y + N * tM.z));
            // The mirror distortion is driven by the coarse normal only, scaled by the same sharpness weight, so it goes to zero
            // where a groove is fading (a blend weight that changes across a groove would hand neighbouring pixels very different
            // tilts and tear the reflected strips into zig-zags), and is capped so no groove can throw the lookup far.
            vec3 tR = vec3(tS.xy * (1.0 - soft), 0.0);
            tR.z = sqrt(max(0.0, 1.0 - dot(tR.xy, tR.xy)));
            vec3 nR = normalize(mat3(viewMatrix) * normalize(T * tR.x + B * tR.y + N * tR.z));
            vec2 rt = (nR - nonPerturbedNormal).xy;
            labReflTilt = rt * min(1.0, LAB_TILT_MAX / max(length(rt), 1e-5));
          }
          #endif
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
        diffuseColor.rgb *= textureGrad(uAlbedo, tuv, tGx, tGy).rgb * (0.985 + 0.03 * hsh);${trimColor}`,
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
  mat.customProgramCacheKey = () =>
    `panels-${sizeX}-${sizeY}-${seamDark}-${trim ? 'trim-' : ''}${flush ? 'flush-' : ''}${mat.userData.surfaceMaps ? 'tex12' : 'flat5'}`;
  return mat;
}

/**
 * Surface colours. `flat` stands in while the maps are missing and looks like the textured surface; `tint` multiplies
 * the albedo map once it is there (the map already carries the true colour).
 */
const SURFACES = {
  floor: { flat: 0xa3a19d, tint: 0xb0b0b0 },
  wall: { flat: 0xeee7db, tint: 0xffffff },
  ceiling: { flat: 0xedeae4, tint: 0xffffff },
  block: { flat: 0xa8a7a2, tint: 0xb4b8bd },
};

/** Switch a panel material to its baked surface set. */
export function useSurfaceMaps(mat, set) {
  mat.userData.surfaceMaps = set;
  if (mat.userData.mapTint !== undefined) mat.color.setHex(mat.userData.mapTint);
  mat.needsUpdate = true;
}

/**
 * Unlit HDR colour (values > 1 feed the bloom pass). Long thin meshes (strips, rails, conduits, beams) keep a minimum
 * on-screen width with their energy preserved, so they fade instead of breaking into dashes when sub-pixel (see LineWiden);
 * round or plate-like meshes are untouched.
 */
export function glow(hex, intensity = 3, opts = {}) {
  const m = applyLineWiden(new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(intensity), ...opts }));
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
  /** A surface material in its flat colour, remembering the tint its maps will want. */
  const surface = (kind, mat) => {
    mat.color.setHex(SURFACES[kind].flat);
    mat.userData.mapTint = SURFACES[kind].tint;
    return mat;
  };
  // Coats are thin: a strong one on a pale surface mirrors the ceiling lamps as harsh white slabs.
  const m = {
    // Polished light grey floor: soft reflections of the lamps and walls.
    floor: applyPanels(
      surface('floor', lit({ metalness: 0.05, roughness: 0.36, envMapIntensity: 0.5 }, { clearcoat: 0.2, clearcoatRoughness: 0.15 })),
      2, 2, 0.8,
    ),
    // Warm off-white ceramic. Matte: a glossier wall turns each light anchor into a tinted hot spot.
    wall: applyPanels(
      surface('wall', lit({ metalness: 0, roughness: 0.85, envMapIntensity: 0.5 }, { clearcoat: (tier?.wallClearcoat ?? 0.25) * 0.4, clearcoatRoughness: 0.4 })),
      2.5, 2.5, 0.6, { trim: true },
    ),
    ceiling: applyPanels(
      surface('ceiling', new THREE.MeshStandardMaterial({ metalness: 0, roughness: 0.85, envMapIntensity: 0.8 })),
      2.5, 2.5, 0.5, { flush: true },
    ),
    block: applyPanels(surface('block', lit({ metalness: 0.35, roughness: 0.45, envMapIntensity: 0.6 }, { clearcoat: 0.15, clearcoatRoughness: 0.2 })), 1.1, 1.1, 0.65),
    door: applyPanels(lit({ color: 0xc3c5c8, metalness: 0.4, roughness: 0.42, envMapIntensity: 0.7 }, { clearcoat: 0.15, clearcoatRoughness: 0.2 }), 0.6, 0.8, 0.5),
    metal: lit({ color: 0x8d929b, metalness: 0.8, roughness: 0.38, envMapIntensity: 0.9 }, { clearcoat: 0.2, clearcoatRoughness: 0.2 }),
    // Charcoal: frames, plinths and posts.
    metalDark: lit({ color: 0x2b2f36, metalness: 0.5, roughness: 0.5, envMapIntensity: 0.6 }, { clearcoat: 0.1, clearcoatRoughness: 0.3 }),
    pitFloor: new THREE.MeshBasicMaterial({ color: 0x050208 }),
    glass: glassMaterial(tier?.transmission ?? false),
    // Thin floor/ceiling/wall strips (a few cm wide): widened to >= ~1 px on screen so they fade instead of dashing (see LineWiden).
    neon: applyLineWiden(new THREE.MeshBasicMaterial({ color: 0xffffff })),

    blue: glow(COLORS.blue, 1.7),
    blueDim: glow(COLORS.blue, 0.8),
    wireOff: glow(COLORS.blue, 0.5),
    wireOn: glow(COLORS.green, 0.9),
    green: glow(COLORS.green, 1.35),
    red: glow(COLORS.red, 1.9),
    redDim: glow(COLORS.red, 0.75),
    amber: glow(COLORS.amber, 2.0),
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
      return mats.amber;
    case 'off':
      return mats.off;
    default:
      return mats.blue;
  }
}
