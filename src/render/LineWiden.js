/**
 * Screen-space width clamp for thin glowing lines (neon floor strips, floor conduits).
 *
 * A strip a few centimetres wide, seen across the floor at a grazing angle, is a fraction of a pixel
 * thick. Without MSAA the rasteriser then hits it on some pixels and misses it on others, so it breaks
 * into dashes that crawl as the camera moves (and the half-resolution floor reflection, whose pixels
 * are twice as big, does the same to its mirror image). SMAA cannot repair that: there is no edge to
 * find in a feature that is not there.
 *
 * Like a line renderer, the vertex shader measures how thick the box is on screen (its thin axes,
 * perpendicular to its long axis, projected with the real perspective foreshortening) and, when that
 * is under `LINE_MIN_PX`, scales the thin axes up so the strip is always at least that wide. The colour
 * is multiplied by the inverse of the widening, so the strip carries the same energy: it fades toward
 * the background as it thins out instead of breaking up, and close up (scale 1, gain 1) nothing changes.
 *
 * The JS functions below mirror the GLSL one for one; they exist so the maths is unit-tested.
 */

/** Minimum on-screen thickness (px of the buffer being drawn) a line is widened to. */
export const LINE_MIN_PX = 1.25;
/** Cap on the widening, so a line seen almost edge-on does not balloon into a world-space wall. */
export const LINE_MAX_SCALE = 12;
/** Aspect (longest / middle axis) below which a box is a blob or plate, not a line, and above which it is fully a line. */
const LINE_ASPECT_LO = 2;
const LINE_ASPECT_HI = 4;
/** A long axis shorter than this on screen (px) is treated as end-on: thickness falls back to the thin axes' lengths. */
const END_ON_PX = 1e-3;
const MIN_DEPTH = 0.05;

/** Pixels per view-space unit at depth 1, for a projection scale `proj11` (projectionMatrix[1][1]) and viewport height in px. */
export function focalPixels(proj11, viewHeightPx) {
  return proj11 * 0.5 * viewHeightPx;
}

/**
 * Screen-space displacement (px) of moving view-space point `p` by view-space vector `a` (first-order perspective
 * projection: x/depth with the depth change included, so axes along the view direction foreshorten correctly).
 */
export function axisScreenVector(p, a, focal) {
  const d = Math.max(-p.z, MIN_DEPTH);
  const k = focal / d;
  return { x: k * (a.x + (p.x * a.z) / d), y: k * (a.y + (p.y * a.z) / d) };
}

/** Thickness (px) of a box whose long axis is `longVec` on screen and whose other two axes are `thin`: their extent across the line. */
export function lineThicknessPx(longVec, thin) {
  const len = Math.hypot(longVec.x, longVec.y);
  if (len < END_ON_PX) return thin.reduce((sum, v) => sum + Math.hypot(v.x, v.y), 0);
  const nx = -longVec.y / len;
  const ny = longVec.x / len;
  return thin.reduce((sum, v) => sum + Math.abs(v.x * nx + v.y * ny), 0);
}

/** Factor (>= 1) the thin axes grow by so a line `thicknessPx` thick reaches `minPx`. */
export function widenScale(thicknessPx, minPx = LINE_MIN_PX, maxScale = LINE_MAX_SCALE) {
  return Math.min(maxScale, Math.max(1, minPx / Math.max(thicknessPx, 1e-6)));
}

/**
 * How much a box counts as a line (0..1) from its three axis lengths: long and thin in both other directions is a line;
 * a blob, a plate or a short stub is left alone. Smooth in the aspect ratio so nothing pops.
 */
export function lineWeight(lengths) {
  const [l0, l1] = [...lengths].sort((a, b) => b - a);
  const t = Math.min(1, Math.max(0, (l0 / Math.max(l1, 1e-6) - LINE_ASPECT_LO) / (LINE_ASPECT_HI - LINE_ASPECT_LO)));
  return t * t * (3 - 2 * t);
}

/**
 * Widening of a box at view-space `center` with full-extent view-space `axes` (three vectors). `long` is the
 * index of the longest axis (the line), `scale` how much the other two grow, `gain` the energy-preserving
 * colour multiplier (1 / scale).
 */
export function widenLine(center, axes, focal, minPx = LINE_MIN_PX, maxScale = LINE_MAX_SCALE) {
  const lengths = axes.map((a) => Math.hypot(a.x, a.y, a.z));
  const long = lengths.indexOf(Math.max(...lengths));
  const screen = axes.map((a) => axisScreenVector(center, a, focal));
  const thin = screen.filter((_, i) => i !== long);
  const thickness = lineThicknessPx(screen[long], thin);
  const scale = 1 + (widenScale(thickness, minPx, maxScale) - 1) * lineWeight(lengths);
  return { long, thickness, scale, gain: 1 / scale };
}

/**
 * Groove softness for the floor reflection's normal-map distortion (see `applyPanels` / `REFL_TILT_DECL`). A panel groove
 * a pixel or two wide, bent into the mirror lookup at full strength, makes neighbouring pixels sample unrelated parts of
 * the mirror image: the same dash/dot breakup as a sub-pixel line, so below `GROOVE_SOFT_PX` the lookup uses a
 * footprint-blurred normal, above `GROOVE_SHARP_PX` the sharp one (close up, nothing changes), smoothly in between.
 * `widthPx` is the groove's width on screen along the axis it varies in.
 */
export const GROOVE_SOFT_PX = 2.5;
export const GROOVE_SHARP_PX = 5;
export function grooveSoftWeight(widthPx) {
  const t = Math.min(1, Math.max(0, (widthPx - GROOVE_SOFT_PX) / (GROOVE_SHARP_PX - GROOVE_SOFT_PX)));
  return 1 - t * t * (3 - 2 * t);
}

/** Uniforms shared by every widened material: the height (px) of the buffer being drawn right now, and the clamp. */
export const lineWidenShared = {
  uLineViewH: { value: 1 },
  uLineMinPx: { value: LINE_MIN_PX },
  uLineMaxScale: { value: LINE_MAX_SCALE },
};

/** Tell the widened materials the height (px) of the buffer the next draw goes into (main buffer, or the half-res reflection). */
export function setLineViewHeight(heightPx) {
  lineWidenShared.uLineViewH.value = Math.max(1, heightPx);
}

const VERT_DECL = `#include <common>
uniform float uLineViewH;
uniform float uLineMinPx;
uniform float uLineMaxScale;
varying float vLineGain;`;

// Mirrors widenLine() above. Works for instanced and plain boxes (unit cube, local axes = matrix columns).
const VERT_BODY = `#include <begin_vertex>
{
  mat4 lwM = modelViewMatrix;
  #ifdef USE_INSTANCING
    lwM = modelViewMatrix * instanceMatrix;
  #endif
  vec3 lwAx = lwM[0].xyz;
  vec3 lwAy = lwM[1].xyz;
  vec3 lwAz = lwM[2].xyz;
  vec3 lwP = (lwM * vec4(position, 1.0)).xyz;
  float lwD = max(-lwP.z, 0.05);
  float lwK = projectionMatrix[1][1] * 0.5 * uLineViewH / lwD;
  vec2 lwSx = lwK * (lwAx.xy + lwP.xy * lwAx.z / lwD);
  vec2 lwSy = lwK * (lwAy.xy + lwP.xy * lwAy.z / lwD);
  vec2 lwSz = lwK * (lwAz.xy + lwP.xy * lwAz.z / lwD);
  vec3 lwLen = vec3(length(lwAx), length(lwAy), length(lwAz));
  float lwMax = max(lwLen.x, max(lwLen.y, lwLen.z));
  vec3 lwLong = vec3(step(lwMax, lwLen.x), step(lwMax, lwLen.y), step(lwMax, lwLen.z));
  lwLong.y *= 1.0 - lwLong.x;
  lwLong.z *= (1.0 - lwLong.x) * (1.0 - lwLong.y);
  vec2 lwL = lwSx * lwLong.x + lwSy * lwLong.y + lwSz * lwLong.z;
  float lwLl = length(lwL);
  vec3 lwThin = vec3(1.0) - lwLong;
  float lwT;
  if (lwLl < 1e-3) {
    lwT = length(lwSx) * lwThin.x + length(lwSy) * lwThin.y + length(lwSz) * lwThin.z;
  } else {
    vec2 lwN = vec2(-lwL.y, lwL.x) / lwLl;
    lwT = abs(dot(lwSx, lwN)) * lwThin.x + abs(dot(lwSy, lwN)) * lwThin.y + abs(dot(lwSz, lwN)) * lwThin.z;
  }
  float lwMid = lwLen.x + lwLen.y + lwLen.z - lwMax - min(lwLen.x, min(lwLen.y, lwLen.z));
  float lwA = clamp((lwMax / max(lwMid, 1e-6) - 2.0) / 2.0, 0.0, 1.0);
  float lwR = 1.0 + (clamp(uLineMinPx / max(lwT, 1e-6), 1.0, uLineMaxScale) - 1.0) * lwA * lwA * (3.0 - 2.0 * lwA);
  transformed = position * (lwLong + lwThin * lwR);
  vLineGain = 1.0 / lwR;
}`;

/**
 * Patch a MeshBasicMaterial used on box geometry (unit cube, plain or instanced) so thin boxes keep a minimum
 * on-screen width with their energy preserved. Chains any existing `onBeforeCompile` and `customProgramCacheKey`.
 */
export function applyLineWiden(material) {
  const previous = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey?.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    previous?.call(material, shader, renderer);
    Object.assign(shader.uniforms, lineWidenShared);
    shader.vertexShader = shader.vertexShader.replace('#include <common>', VERT_DECL).replace('#include <begin_vertex>', VERT_BODY);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vLineGain;')
      .replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb *= vLineGain;');
  };
  material.customProgramCacheKey = () => `${previousKey ? previousKey() : ''}-linewiden2`;
  material.needsUpdate = true;
  return material;
}
