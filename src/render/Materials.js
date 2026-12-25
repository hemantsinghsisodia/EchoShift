import * as THREE from 'three';
import { COLORS } from '../core/config.js';
import { applyLineWiden, GROOVE_SOFT_PX, GROOVE_SHARP_PX } from './LineWiden.js';
import { createLabUniforms } from './LabMap.js';
import { GLOW_PARS, glowApply, applyGlow } from './GlowMap.js';
import { LIGHT_PARS, PAINT, PAINT_LOSS, lightApply } from './LabLight.js';
import { WEAR_PARS, SCUFF_ROUGH, SCUFF_TONE, createWearUniforms } from './FloorWear.js';
import { WALL_PANEL, WALL_CELL, POST_PITCH, POST_WIDTH, PLATE_GAP, createPlateLook, platePars, plateColor, PLATE_NORMAL } from './WallPlates.js';

export { WALL_PANEL, WALL_CELL, POST_PITCH, POST_WIDTH };

/**
 * Adds procedural panel seams (or the baked surface maps) with a little per-panel tint/roughness variation using
 * world-space coordinates, so any box (including instanced, non-uniformly scaled ones) gets consistent panels.
 */
const PANEL_VARYINGS = `#include <common>
varying vec3 vWPos;
varying vec3 vWNorm;`;

/** The height of the top of this wall instance (a unit box scaled into place), for the cornice under the ceiling. */
const CORNICE_VERTEX = `
        vLabTop = 0.0;
        #ifdef USE_INSTANCING
          vLabTop = (modelMatrix * instanceMatrix * vec4(0.0, 0.5, 0.0, 1.0)).y;
        #endif`;

/** The lab's static geometry is instanced, nothing that moves is: see labGlow's `mapped`. */
const STATIC_VERTEX = `
        vLabStatic = 0.0;
        #ifdef USE_INSTANCING
          vLabStatic = 1.0;
        #endif`;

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

/** Shared by everything drawn on the panels: how much of a pixel lies inside a band, or inside the nearest seam. */
const PANEL_FNS = `float labBand(float y, float a, float b, float w) {
  return clamp((min(y + 0.5 * w, b) - max(y - 0.5 * w, a)) / w, 0.0, 1.0);
}
// An exact box filter over the pixel's footprint, so a seam thinner than a pixel fades toward its average coverage
// instead of breaking into dashes or shimmering; far away, where a pixel spans whole panels, it is the average.
float labSeamAxis(float p, float size, float width) {
  float f = max(fwidth(p), 1e-5) * 1.15;
  float d = abs(fract(p / size + 0.5) - 0.5) * size;
  float line = clamp((min(d + 0.5 * f, 0.5 * width) - max(d - 0.5 * f, -0.5 * width)) / f, 0.0, 1.0);
  return mix(line, width / size, smoothstep(0.3, 0.6, f / size));
}`;

const MAP_DECL = `uniform sampler2D uLabMap;
uniform vec4 uLabXform;
#define LAB_ROOMS
uniform vec4 uLabRoom[3];
uniform vec3 uLabRoomH;
uniform float uLampGain;
uniform float uLampMirror;
vec4 labMapAt(vec2 xz) {
  return texture2D(uLabMap, (xz - uLabXform.xy) * uLabXform.zw);
}`;

/** The mid-height rail on the walls (m). Brass trim sits on it, and wall props stay clear of it. */
export const RAIL = { lo: 2.43, hi: 2.57 };
/** The heights of the skirting and the cornice (m). Only a wall taller than CORNICE_ABOVE, up to a ceiling, has a cornice. */
export const SKIRTING = 0.14;
export const CORNICE = 0.12;
export const CORNICE_ABOVE = 3.4;
/** The walls' steel: skirting, rail, cornice and posts, the painted ones and the real ones (WallSteel) alike. */
export const WALL_STEEL = 0x6e6a65;
export const STEEL_ROUGHNESS = 0.45;
export const STEEL_METALNESS = 0.6;

/**
 * Wall trim drawn in the shader, so it needs no geometry and no ambient occlusion (the Low tier has none): a steel
 * skirting, rail and cornice, a lower wall a shade darker than the upper and a soft darkening toward the floor.
 * The real steel stands in front of the painted one (WallSteel), which fills in wherever that is cut away.
 * `labBand` is the share of a pixel's footprint that lies inside a band, so a band thinner than a pixel fades instead
 * of breaking into dashes. Benches (and every block) get a charcoal strip alone.
 */
const TRIM_DECL = {
  wall: `#define LAB_WALL_TRIM
#define LAB_CORNICE
varying float vLabTop;
float labSteel = 0.0;`,
  base: `#define LAB_BASE_TRIM
float labSkirt = 0.0;
float labRail = 0.0;
varying vec4 vLabBox;
vec3 labTopAt() {
  vec2 at = vWNorm.y > 0.5 ? clamp(vWPos.xz, vLabBox.xy, vLabBox.zw) : vWPos.xz;
  return vec3(at.x, vWPos.y, at.y);
}`,
};

/**
 * Where baked light may be read on a bench top: far enough in that the shade on the floor beside it is not picked up.
 * A box under 0.9 m across reads at its middle.
 */
const BOX_VERTEX = `
        vLabBox = vec4(-1e5, -1e5, 1e5, 1e5);
        #ifdef USE_INSTANCING
        {
          mat4 labBoxAt = modelMatrix * instanceMatrix;
          vec2 labReach = max(0.5 * vec2(length(labBoxAt[0].xyz), length(labBoxAt[2].xyz)) - 0.45, 0.0);
          vLabBox = vec4(labBoxAt[3].xz - labReach, labBoxAt[3].xz + labReach);
        }
        #endif`;

/** A painted shade as GLSL: 1 above its `to`, `dark` below its `from`. */
const paintBand = ({ dark, from, to }) => `mix(${dark.toFixed(3)}, 1.0, smoothstep(${from.toFixed(2)}, ${to.toFixed(2)}, vWPos.y))`;
/** What the whole of each paint takes off the average, and the share left of it: see paintGain in LabLight. */
const lost = (part, keep) => `(1.0 - ${PAINT_LOSS[part].toFixed(4)} * ${keep})`;
const whole = (...parts) => parts.reduce((g, part) => g * (1 - PAINT_LOSS[part]), 1).toFixed(6);

/** Only upright faces at or above the floor: the walls of the pits (below y = 0) carry no trim. */
const TRIM_COLOR = {
  wall: `
        {
          float labFy = max(fwidth(vWPos.y), 1e-4);
          if (abs(vWNorm.y) < 0.5 && vWPos.y >= 0.0) {
            labSteel = max(labBand(vWPos.y, -1.0, ${SKIRTING.toFixed(2)}, labFy), labBand(vWPos.y, ${RAIL.lo.toFixed(2)}, ${RAIL.hi.toFixed(2)}, labFy));
            // The painted shade steps back where baked light does its work, and the wall stays as bright on average.
            vec4 labKeep = mix(vec4(1.0), uLightPaint, labPaintK);
            diffuseColor.rgb *= mix(1.0, ${paintBand(PAINT.lower)}, labKeep.x) * mix(1.0, ${paintBand(PAINT.toFloor)}, labKeep.y)
              * ${whole('lower', 'toFloor', 'cornice')} / (${lost('lower', 'labKeep.x')} * ${lost('toFloor', 'labKeep.y')} * ${lost('cornice', 'labKeep.z')});
            // Shade just under the rail, so the steel seems to stand off the wall.
            diffuseColor.rgb *= 1.0 - uPlateFinish.w * smoothstep(${(RAIL.lo - 0.1).toFixed(2)}, ${RAIL.lo.toFixed(2)}, vWPos.y)
              * (1.0 - smoothstep(${RAIL.lo.toFixed(2)}, ${RAIL.hi.toFixed(2)}, vWPos.y));
            // The cornice where the wall meets the ceiling, with the shade gathered under it. Rooms differ in height,
            // so it hangs from the top of the wall itself (walls lower than a corridor have none).
            if (vLabTop > ${CORNICE_ABOVE.toFixed(2)}) {
              diffuseColor.rgb *= mix(1.0, mix(1.0, ${PAINT.cornice.dark.toFixed(3)}, smoothstep(vLabTop - ${PAINT.cornice.from.toFixed(2)}, vLabTop - ${PAINT.cornice.to.toFixed(2)}, vWPos.y)), labKeep.z);
              labSteel = max(labSteel, labBand(vWPos.y, vLabTop - ${CORNICE.toFixed(2)}, vLabTop + 1.0, labFy));
            }
            diffuseColor.rgb = mix(diffuseColor.rgb, ${glslColor(WALL_STEEL)}, labSteel);
          }
        }`,
  base: `
        {
          float labFy = max(fwidth(vWPos.y), 1e-4);
          if (abs(vWNorm.y) < 0.5 && vWPos.y >= 0.0) {
            labSkirt = labBand(vWPos.y, -1.0, 0.16, labFy);
            float labKeep = mix(1.0, uLightPaint2.y, labPaintK);
            diffuseColor.rgb *= mix(1.0, ${paintBand(PAINT.bench)}, labKeep) * ${whole('bench')} / ${lost('bench', 'labKeep')};
            diffuseColor.rgb = mix(diffuseColor.rgb, ${glslColor(0x2b2f36)}, labSkirt);
          }
        }`,
};

/** The seams themselves: the baked maps' grooves are too faint to read from across a room. */
const seamColor = (width, dark) => `
        {
          float labSeam = max(labSeamAxis(puv.x, uPanel.x, ${width.toFixed(4)}), labSeamAxis(puv.y, uPanel.y, ${width.toFixed(4)}));
          diffuseColor.rgb *= 1.0 - labSeam * ${dark.toFixed(3)};
        }`;

/**
 * Contact shading from the baked lab map (every tier). On the floor: beside walls and under and beside benches, and a
 * darkening close to the camera, as a polished floor seen from above shows. On walls and bench sides: the corners.
 * On the ceiling: the line where it meets the walls.
 */
const CONTACT_COLOR = {
  floor: `
        if (vWNorm.y > 0.5 && vWPos.y < 0.05) {
          vec4 labM = labMapAt(vWPos.xz);
          // Beside baked light only part of the soft shade is kept, and the rest is drawn tight: the line where things
          // meet the floor stays crisp.
          float labC = max(labM.r, labM.g);
          float labKeep = mix(1.0, uLightPaint2.x, labPaintK);
          diffuseColor.rgb *= (1.0 - 0.55 * labKeep * smoothstep(0.02, 0.55, labC)) * (1.0 - 0.55 * (1.0 - labKeep) * smoothstep(0.3, 0.5, labC));
          diffuseColor.rgb *= mix(1.0, 0.66, smoothstep(0.1, 0.45, normalize(cameraPosition - vWPos).y));
        }`,
  upright: `
        if (abs(vWNorm.y) < 0.5 && vWPos.y >= 0.0) {
          vec4 labM = labMapAt(vWPos.xz + normalize(vWNorm).xz * 0.35);
          float labOcc = vWPos.y < 1.2 ? max(labM.r, labM.g) : labM.r;
          diffuseColor.rgb *= 1.0 - 0.35 * mix(1.0, uLightPaint.w, labPaintK) * smoothstep(0.08, 0.45, labOcc);
        }
        // Pits fall into shadow, so the drop reads at once although their faces are the same pale panels.
        if (vWPos.y < -0.01) diffuseColor.rgb *= mix(0.45, 0.08, smoothstep(0.0, 2.5, -vWPos.y));`,
  ceiling: `
        if (vWNorm.y < -0.5) {
          diffuseColor.rgb *= 1.0 - 0.3 * smoothstep(0.02, 0.5, labMapAt(vWPos.xz).r);
        }`,
};

/**
 * Wear on the floor tops (see FloorWear): it is read along with the colour, ahead of the lighting, and `labWear` then
 * roughens the surface and dims the lamps' reflection. The texture is read on every pixel of the floor's material, so
 * that its mip level never breaks at an edge, and thrown away off the floor tops.
 */
const WEAR_COLOR = `
        vec2 labWear = wearAt(vWPos.xz);
        if (!(vWNorm.y > 0.5 && vWPos.y < 0.05)) labWear = vec2(0.0);
        diffuseColor.rgb *= 1.0 - uWearLook.w * labWear.x - ${SCUFF_TONE.toFixed(3)} * labWear.y;`;
/** After the surface's own roughness, from its map or its constant. */
const WEAR_ROUGHNESS = `
        roughnessFactor = clamp(roughnessFactor + uWearLook.x * labWear.x * roughnessFactor + ${SCUFF_ROUGH.toFixed(3)} * labWear.y, 0.04, 1.0);`;
const WEAR_LAMP = ' * LAB_WEAR_SHINE';

/**
 * The floor's reflection of the ceiling lamps, worked out from the lab map: follow the mirrored view ray up to the
 * ceiling and ask whether a lamp is there. Several weighted taps along the ray draw it out into the soft streak a
 * polished floor shows. It takes the place of the point lights' highlights, which were round white blobs no lamp could make.
 * `gain` is a further GLSL factor on its brightness.
 */
const lampReflection = (gain) => `
        #ifdef LAB_LOWER
          #define LAB_LAMP_WEIGHT 13.0
        #else
          #define LAB_LAMP_WEIGHT 25.0
        #endif
        if (vWNorm.y > 0.5 && vWPos.y < 0.05) {
          vec3 labV = normalize(cameraPosition - vWPos);
          vec3 labR = vec3(-labV.x, max(labV.y, 0.02), -labV.z);
          float labLamp = 0.0;
          for (int i = 0; i < 3; i++) {
            vec4 rc = uLabRoom[i];
            if (vWPos.x < rc.x || vWPos.x > rc.z || vWPos.z < rc.y || vWPos.z > rc.w) continue;
            float reach = uLabRoomH[i] / labR.y;
            #ifdef LAB_LOWER
              // Every other tap of the same streak; the weights (5 - |k|) then add up to 13, not 25.
              for (int k = -4; k <= 4; k += 2) {
            #else
              for (int k = -4; k <= 4; k++) {
            #endif
              vec2 hit = vWPos.xz + labR.xz * reach * (1.0 + 0.035 * float(k));
              float inside = step(rc.x, hit.x) * step(hit.x, rc.z) * step(rc.y, hit.y) * step(hit.y, rc.w);
              labLamp += inside * labMapAt(hit).b * (5.0 - abs(float(k))) / LAB_LAMP_WEIGHT;
            }
          }
          float fres = 0.08 + 0.92 * pow(1.0 - clamp(labV.y, 0.0, 1.0), 3.0);
          outgoingLight += vec3(1.0, 0.95, 0.88) * labLamp * fres * 0.55 * uLampGain * uLampMirror${gain};
        }
        #include <opaque_fragment>`;

/** Applied after every map has had its say: the trim is its own material and has no panel grooves. */
const TRIM_SURFACE = `roughnessFactor = mix(mix(roughnessFactor, 0.55, labSkirt), 0.38, labRail);
        metalnessFactor = mix(mix(metalnessFactor, 0.3, labSkirt), 0.7, labRail);
        normal = normalize(mix(normal, nonPerturbedNormal, max(labSkirt, labRail)));
        #include <lights_physical_fragment>`;

/** The same for the steel painted on the walls. */
const WALL_STEEL_SURFACE = `roughnessFactor = mix(roughnessFactor, ${STEEL_ROUGHNESS.toFixed(2)}, labSteel);
        metalnessFactor = mix(metalnessFactor, ${STEEL_METALNESS.toFixed(2)}, labSteel);
        normal = normalize(mix(normal, nonPerturbedNormal, labSteel));
        #include <lights_physical_fragment>`;

/**
 * Scales the light that comes straight from the lamps' point lights. The ceiling takes almost none (the lamps sit in
 * it); walls take part, so a light anchor close to one does not burn a hot spot into it; the floor takes no highlight.
 */
const directScale = ({ diffuse, specular }) => `#include <lights_fragment_end>
        reflectedLight.directDiffuse *= ${diffuse.toFixed(2)};
        reflectedLight.directSpecular *= ${specular.toFixed(2)};
        #ifdef USE_CLEARCOAT
          clearcoatSpecularDirect *= ${specular.toFixed(2)};
        #endif`;

/** A surface that keeps less of the lamps' highlight than this shows next to none of it. */
const FAINT_HIGHLIGHT = 0.1;

/**
 * Leaves the point lights' highlights out where their scale throws them away: the floor takes none on any tier,
 * and on Low and Medium the walls and ceiling drop the trace they keep. The lamps' diffuse light is exactly what
 * three computes; only the costly microfacet highlight is skipped.
 */
const NO_HIGHLIGHT = `#if defined( LAB_NO_HIGHLIGHT ) || ( defined( LAB_LOWER ) && defined( LAB_FAINT_HIGHLIGHT ) )
        #undef RE_Direct
        #define RE_Direct( L, P, N, V, CN, M, R ) R.directDiffuse += saturate( dot( N, L.direction ) ) * L.color * BRDF_Lambert( M.diffuseContribution ) * ( 1.0 - F_Schlick( M.specularColor, M.specularF90, saturate( dot( V, normalize( L.direction + V ) ) ) ) )
        #endif
        #include <lights_fragment_begin>`;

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

/** The wall's fragment shader: the plates, with one albedo map at most and no normal or ORM map. */
function patchPlates(shader, { maps, look, gap, decl, paint }) {
  Object.assign(shader.uniforms, { uPlateEdge: look.edge, uPlateFinish: look.finish });
  if (maps) shader.uniforms.uAlbedo = { value: maps.albedo };
  const steel = { postHalf: POST_WIDTH / 2, postPitch: POST_PITCH, railHalf: (RAIL.hi - RAIL.lo) / 2, skirting: SKIRTING, cornice: CORNICE, corniceAbove: CORNICE_ABOVE };
  shader.fragmentShader = shader.fragmentShader
    .replace(
      '#include <common>',
      `#include <common>
        varying vec3 vWPos;
        varying vec3 vWNorm;
        ${maps ? 'uniform sampler2D uAlbedo;' : ''}
        ${platePars(gap)}
        ${decl}
        ${PUV_FN}`,
    )
    .replace('#include <color_fragment>', `#include <color_fragment>${plateColor({ maps: !!maps, ...steel })}${paint}`)
    .replace('#include <normal_fragment_maps>', PLATE_NORMAL)
    .replace(
      '#include <roughnessmap_fragment>',
      `#include <roughnessmap_fragment>
        // No roughness map of its own: the constant the cheaper tiers take for a map, and duller in the gaps.
        roughnessFactor = clamp(roughnessFactor * 0.88 + labSeam * 0.3, 0.04, 1.0);`,
    );
}

/**
 * Options: `seamWidth` (m); `trim` 'wall' (plates in place of square panels, see WallPlates, with skirting, rail and
 * cornice; `seamDark` and `vary` then start the live look in userData.look) or 'base' (a bench's charcoal strip); `lab`
 * the lab map's uniforms, with `contact` 'floor', 'upright' or 'ceiling' saying how this surface is shaded by it (all
 * but the ceiling also take the coloured glow, see GlowMap); `direct` the share of the point lights' light it takes;
 * `wear` the floor wear's uniforms (see FloorWear), for square panels that lie flat.
 */
export function applyPanels(mat, sizeX, sizeY, seamDark = 0.6, { seamWidth = 0.024, vary = 0.03, trim = null, lab = null, contact = null, direct = null, wear = null } = {}) {
  const plates = trim === 'wall';
  if (plates) mat.userData.look = createPlateLook(seamDark, vary);
  if (wear) mat.userData.wear = wear;
  mat.onBeforeCompile = (shader) => {
    const maps = mat.userData.surfaceMaps;
    // Appended to the colour chunk, the common chunk and just before the material is assembled.
    const highlight = !direct || direct.specular >= FAINT_HIGHLIGHT ? '' : direct.specular > 0 ? '#define LAB_FAINT_HIGHLIGHT' : '#define LAB_NO_HIGHLIGHT';
    // Walls and ceiling: rough, and lit from all around.
    const matte = contact === 'ceiling' || trim === 'wall' ? '#define LAB_MATTE' : '';
    const glows = !!lab && (contact === 'floor' || contact === 'upright');
    // The painted shade asks the light's uniforms how far to step back, so it needs them even without the lab map.
    const light = lab || trim ? LIGHT_PARS : '';
    const decl = `${PANEL_FNS}\n${lab ? MAP_DECL : ''}\n${light}\n${glows ? `varying float vLabStatic;\n${GLOW_PARS}` : ''}\n${trim ? TRIM_DECL[trim] : ''}\n${wear ? WEAR_PARS : ''}\n${highlight}\n${matte}`;
    if (highlight) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_begin>', NO_HIGHLIGHT);
    const paint = `${plates ? '' : seamColor(seamWidth, seamDark)}${trim ? TRIM_COLOR[trim] : ''}${lab && contact ? CONTACT_COLOR[contact] : ''}${wear ? WEAR_COLOR : ''}`;
    const worn = wear ? WEAR_ROUGHNESS : '';
    if (trim) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_physical_fragment>', plates ? WALL_STEEL_SURFACE : TRIM_SURFACE);
    if (direct) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_end>', directScale(direct));
    if (lab) {
      const at = trim === 'base' ? 'labTopAt()' : 'vWPos';
      shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_end>', lightApply(at, 'normalize(vWNorm)'));
    }
    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', PANEL_ROLL_OFF);
    // Before the lamps' reflection, which the tint must not colour.
    if (glows) {
      const hook = `${glowApply('vWPos', 'normalize(vWNorm)', 'vLabStatic > 0.5')}\n        #include <opaque_fragment>`;
      shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', hook);
    }
    // Ahead of the colour being written out, so it goes through the same ceiling as the rest.
    if (lab && contact === 'floor') shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', lampReflection(wear ? WEAR_LAMP : ''));
    if (lab) Object.assign(shader.uniforms, lab);
    if (wear) Object.assign(shader.uniforms, wear);
    shader.uniforms.uPanel = { value: new THREE.Vector2(sizeX, sizeY) };
    const varyings = `${PANEL_VARYINGS}${trim === 'wall' ? '\nvarying float vLabTop;' : ''}${trim === 'base' ? '\nvarying vec4 vLabBox;' : ''}${glows ? '\nvarying float vLabStatic;' : ''}`;
    const world = `${PANEL_WORLD}${trim === 'wall' ? CORNICE_VERTEX : ''}${trim === 'base' ? BOX_VERTEX : ''}${glows ? STATIC_VERTEX : ''}`;
    shader.vertexShader = shader.vertexShader.replace('#include <common>', varyings).replace('#include <worldpos_vertex>', world);
    if (plates) {
      patchPlates(shader, { maps, look: mat.userData.look, gap: seamWidth, decl, paint });
      return;
    }
    if (!maps) {
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\nvarying vec3 vWPos;\nvarying vec3 vWNorm;\nuniform vec2 uPanel;
${REFL_TILT_DECL}
${decl}`)
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
        vec3 an = abs(vWNorm);
        vec2 puv = an.y > 0.5 ? vWPos.xz : (an.x > 0.5 ? vWPos.zy : vWPos.xy);
        vec2 cell = floor(puv / uPanel);
        float hsh = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
        float seam = max(labSeamAxis(puv.x, uPanel.x, ${seamWidth.toFixed(4)}), labSeamAxis(puv.y, uPanel.y, ${seamWidth.toFixed(4)}));
        diffuseColor.rgb *= ${(1 - vary / 2).toFixed(3)} + ${vary.toFixed(3)} * hsh;${paint}`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor * (0.92 + 0.16 * hsh) + seam * 0.3, 0.05, 1.0);${worn}`,
        );
      return;
    }
    shader.uniforms.uAlbedo = { value: maps.albedo };
    shader.uniforms.uSurfNormal = { value: maps.normal };
    shader.uniforms.uOrm = { value: maps.orm };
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
        ${REFL_TILT_DECL}
        ${decl}
        ${PUV_FN}`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        #ifndef LAB_LOW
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
        }
        #endif`,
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
        diffuseColor.rgb *= textureGrad(uAlbedo, tuv, tGx, tGy).rgb * (${(1 - vary / 2).toFixed(3)} + ${vary.toFixed(3)} * hsh);${paint}`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        #if defined( LAB_LOW ) || ( defined( LAB_LOWER ) && defined( LAB_MATTE ) )
          // The map's mean: its scratches only show where a surface reflects.
          roughnessFactor = clamp(roughnessFactor * 0.88, 0.04, 1.0);
        #else
          roughnessFactor = clamp(roughnessFactor * textureGrad(uOrm, tuv, tGx, tGy).g, 0.04, 1.0);
        #endif${worn}`,
      );
    // The metalness channel of the ORM map is 1 everywhere and there is no emissive map, so neither is read.
  };
  mat.customProgramCacheKey = () =>
    `panels-${sizeX}-${sizeY}-${seamDark}-${seamWidth}-${vary}-${trim ? `trim-${trim}-` : ''}${plates ? 'plates-' : ''}${lab ? `${contact}-` : ''}` +
    `${direct ? `${direct.diffuse}-${direct.specular}-` : ''}${wear ? 'wear-' : ''}${mat.userData.surfaceMaps ? 'tex15' : 'flat8'}`;
  return mat;
}

/**
 * A lamp face's colour and HDR strength. 3 is enough for the tone curve to show it as white, and low enough for MSAA
 * to smooth its edges: at 5.5 a quarter-covered pixel still tone-mapped to white and stayed a hard step.
 */
const LAMP_FACE = 0xfffefc;
export const LAMP_GLOW = 3;

/**
 * Surface colours. `flat` stands in while the maps are missing and looks like the textured surface; `tint` multiplies
 * the albedo map once it is there (the map already carries the true colour).
 */
const SURFACES = {
  floor: { flat: 0xa89f96, tint: 0xaea7a0 },
  // The plates' texture has no seams in it and their drawn gaps are narrower, so their tint is a little lower than the
  // albedo alone would ask for: the wall stays as bright on average.
  wall: { flat: 0xc9c0b2, tint: 0xd7d2ce },
  ceiling: { flat: 0xb8ada0, tint: 0xc6bdb3 },
  block: { flat: 0xaaa293, tint: 0xb7b2a3 },
};

/** The surfaces that cover the screen, and so the ones worth a shorter shader. */
const PANEL_SURFACES = ['floor', 'wall', 'ceiling', 'block'];

/**
 * What the panel shaders leave out to save time. Low draws without the normal maps (the seams are drawn in colour
 * anyway); Low and Medium take fewer taps for the lamp reflections and drop what the walls and ceiling barely show.
 * Shader defines, so the other tiers pay nothing for the choice.
 */
export function setPanelDetail(mats, tier) {
  const wanted = { LAB_LOW: tier?.name === 'low', LAB_LOWER: tier?.name === 'low' || tier?.name === 'medium' };
  for (const key of PANEL_SURFACES) {
    const mat = mats[key];
    if (Object.entries(wanted).every(([name, on]) => !!mat.defines[name] === on)) continue;
    mat.defines = { ...mat.defines };
    for (const [name, on] of Object.entries(wanted)) {
      if (on) mat.defines[name] = 1;
      else delete mat.defines[name];
    }
    mat.needsUpdate = true;
  }
}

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
  const lab = createLabUniforms();
  // Coats are thin: a strong one on a pale surface mirrors the ceiling lamps as harsh white slabs.
  const m = {
    // Polished grey floor, unevenly worn. No highlights from the point lights: its lamp reflections come from the lab map.
    floor: applyPanels(
      surface('floor', lit({ metalness: 0.05, roughness: 0.36, envMapIntensity: 0.5 }, { clearcoat: 0.2, clearcoatRoughness: 0.15 })),
      2, 2, 0.6, { seamWidth: 0.018, lab, contact: 'floor', direct: { diffuse: 0.75, specular: 0 }, wear: createWearUniforms() },
    ),
    // Warm off-white ceramic plates (WallPlates). Matte, and lit mostly from all around: the point lights alone made hot spots.
    wall: applyPanels(
      surface('wall', lit({ metalness: 0, roughness: 0.85, envMapIntensity: 1.0 }, { clearcoat: (tier?.wallClearcoat ?? 0.25) * 0.4, clearcoatRoughness: 0.4 })),
      WALL_PANEL, WALL_PANEL, 0.8, { seamWidth: PLATE_GAP, vary: 0.05, trim: 'wall', lab, contact: 'upright', direct: { diffuse: 0.15, specular: 0.08 } },
    ),
    ceiling: applyPanels(
      surface('ceiling', new THREE.MeshStandardMaterial({ metalness: 0, roughness: 0.85, envMapIntensity: 0.8 })),
      2.5, 2.5, 0.45, { seamWidth: 0.026, lab, contact: 'ceiling', direct: { diffuse: 0.06, specular: 0.06 } },
    ),
    block: applyPanels(
      surface('block', lit({ metalness: 0.35, roughness: 0.45, envMapIntensity: 0.6 }, { clearcoat: 0.15, clearcoatRoughness: 0.2 })),
      1.1, 1.1, 0.5, { seamWidth: 0.014, trim: 'base', lab, contact: 'upright', direct: { diffuse: 0.6, specular: 0.15 } },
    ),
    door: applyPanels(lit({ color: 0xc3c5c8, metalness: 0.4, roughness: 0.42, envMapIntensity: 0.7 }, { clearcoat: 0.15, clearcoatRoughness: 0.2 }), 0.6, 0.8, 0.5, { seamWidth: 0.05 }),
    metal: lit({ color: 0x8d929b, metalness: 0.8, roughness: 0.38, envMapIntensity: 0.9 }, { clearcoat: 0.2, clearcoatRoughness: 0.2 }),
    // Charcoal: frames, plinths and posts.
    metalDark: lit({ color: 0x2b2f36, metalness: 0.5, roughness: 0.5, envMapIntensity: 0.6 }, { clearcoat: 0.1, clearcoatRoughness: 0.3 }),
    pitFloor: new THREE.MeshBasicMaterial({ color: 0x050208 }),
    glass: glassMaterial(tier?.transmission ?? false),
    // The ceiling lamps' faces. Zero alpha marks them for the bloom to skip (PostFX): they are brighter than
    // anything lit, and they cover so much of the screen that blooming them would haze the whole frame.
    lamp: new THREE.MeshBasicMaterial({ color: new THREE.Color(LAMP_FACE).multiplyScalar(LAMP_GLOW), blending: THREE.NoBlending, opacity: 0 }),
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
  // The walls' real steel (WallSteel): rails, posts, skirting and cornice in one mesh, its chamfers lit by vertex colour.
  m.steel = litMaterial({ color: WALL_STEEL, metalness: STEEL_METALNESS, roughness: STEEL_ROUGHNESS, envMapIntensity: 0.9, vertexColors: true });
  setPanelDetail(m, tier);
  // Posts, plinths and doors stand in the coloured light too.
  for (const key of ['metal', 'metalDark', 'door', 'steel']) applyGlow(m[key], lab);
  m.neon.userData.baseColor = m.neon.color.clone();
  m.lamp.userData.baseColor = m.lamp.color.clone();
  m.lab = lab;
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
