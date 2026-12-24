import * as THREE from 'three';

/**
 * The wall's plates, as in the concept pictures: big pale ceramic plates of mixed widths with bevelled edges and a bolt
 * in each corner, drawn by the wall shader in world metres. Rows are one 2.5 m plate up to the rail and 1.25 m above it;
 * each 2.5 m cell is one plate or two halves, the same in every row, so the vertical seams line up. `plateAt` is the
 * layout in JS; the GLSL below is the same layout on the GPU.
 */

/** The finest a plate is cut (m): half a cell, and the height of the rows above the rail. */
export const WALL_PANEL = 1.25;
/** A cell (m), with a seam on every multiple of it: the brass studs sit on them. */
export const WALL_CELL = 2.5;
/** A steel post stands on every multiple of this (m). */
export const POST_PITCH = 5;
/** ...and is this wide (m). */
export const POST_WIDTH = 0.14;
/** The dark gap at a seam (m). */
export const PLATE_GAP = 0.014;
/** The bevel on each side of the gap (m). */
const BEVEL = 0.022;
/** The bolts: their radius, and how far in from both edges of the plate their centres sit (m). */
const BOLT_RADIUS = 0.018;
const BOLT_INSET = 0.07;
/** Brushed grey, linear. */
const BOLT_GREY = 'vec3(0.32, 0.31, 0.29)';
/** The square of wall one tile of the plate texture covers (m). */
const PLATE_TILE = 1.25;

/**
 * The look, live on the wall material as userData.look. `edge`: the bevel along a plate's top edge (that much brighter),
 * along its bottom edge (that much darker), along its sides (brighter), and the darkness of the seam. `finish`: each
 * plate's own tone (+-), the strength of the bolts, how far the normal tilts across a bevel, and the shade under the rail.
 */
export const createPlateLook = (seamDark, tone) => ({
  edge: { value: new THREE.Vector4(0.22, 0.3, 0.12, seamDark) },
  finish: { value: new THREE.Vector4(tone, 1, 0.45, 0.2) },
});

/** A cell or plate index hashed to [0, 1) with 32-bit integer maths, which JS and GLSL do alike (labHash below). */
export function cellHash(n) {
  let h = Math.imul(n | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca77);
  h ^= h >>> 13;
  return (h >>> 8) / 16777216;
}

/** The plate at wall coordinate `u` and height `y` (m), as `{ u0, u1, y0, y1 }`. */
export function plateAt(u, y) {
  const cell = Math.floor(u / WALL_CELL);
  const width = cellHash(cell) < 0.5 ? WALL_CELL : WALL_PANEL;
  const u0 = cell * WALL_CELL + Math.floor((u - cell * WALL_CELL) / width) * width;
  const [base, height] = y < WALL_CELL ? [0, WALL_CELL] : [WALL_CELL, WALL_PANEL];
  const y0 = base + Math.floor((y - base) / height) * height;
  return { u0, u1: u0 + width, y0, y1: y0 + height };
}

const float = (v) => v.toFixed(4);

/** Declarations for the fragment shader, with the seams' gap (m). */
export const platePars = (gap) => /* glsl */ `uniform vec4 uPlateEdge;
uniform vec4 uPlateFinish;
const float LAB_CELL = ${float(WALL_CELL)};
const float LAB_PANEL = ${float(WALL_PANEL)};
const float LAB_HALF_GAP = ${float(gap / 2)};
const float LAB_BEVEL = ${float(BEVEL)};
vec2 labTilt = vec2(0.0);
// cellHash in JS is this hash: integer maths comes out the same in both, the fraction of a sine does not.
float labHash(int n) {
  highp uint h = uint(n) * 2654435761u;
  h = (h ^ (h >> 15u)) * 2246822519u;
  h ^= h >> 13u;
  return float(h >> 8u) / 16777216.0;
}
float labPlateWidth(float cell) { return labHash(int(cell)) < 0.5 ? LAB_CELL : LAB_PANEL; }
// Signed distance (m) to the nearest vertical seam: every cell border, and the middle of a split cell.
float labSeamU(float u) {
  float cell = floor(u / LAB_CELL);
  float width = labPlateWidth(cell);
  float local = u - cell * LAB_CELL;
  return local - width * floor(local / width + 0.5);
}
// ...and to the nearest horizontal one: every cell height up to the rail, every panel height above it.
float labSeamY(float y) {
  float base = y < LAB_CELL ? 0.0 : LAB_CELL;
  float height = y < LAB_CELL ? LAB_CELL : LAB_PANEL;
  return y - base - height * floor((y - base) / height + 0.5);
}
// Which plate: two columns to a cell (the halves of a split one are two plates), and the row.
ivec2 labPlateId(vec2 p) {
  float cell = floor(p.x / LAB_CELL);
  int column = 2 * int(cell) + (p.x - cell * LAB_CELL >= labPlateWidth(cell) ? 1 : 0);
  int row = p.y < LAB_CELL ? int(floor(p.y / LAB_CELL)) : 1 + int(floor((p.y - LAB_CELL) / LAB_PANEL));
  return ivec2(column, row);
}
// A plate's own tone and warmth, both 0..1.
vec2 labPlateTone(ivec2 id) {
  int n = id.x * 1031 + id.y;
  return vec2(labHash(n), labHash(n + 524287));
}`;

/**
 * The plates themselves, at the colour chunk (they use `labPuv` and `labBand`). With `maps` the plate albedo is read. The
 * sizes (m) of the steel that covers some seams keep the bolts clear of it: the post's and rail's half width, the
 * skirting's and cornice's height, the post pitch and the wall height from which there is a cornice.
 */
export const plateColor = ({ maps, postHalf, postPitch, railHalf, skirting, cornice, corniceAbove }) => /* glsl */ `
        vec2 puv = labPuv();
        float labUp = step(abs(vWNorm.y), 0.5);
        // Signed distances to the nearest seams, and the pixel's footprint on the wall: taken from the continuous
        // coordinate, so nothing jumps at a seam.
        vec2 labS = vec2(labSeamU(puv.x), labSeamY(puv.y));
        vec2 labFw = max(fwidth(puv), vec2(1e-5));
        vec2 labF = labFw * 1.15;
        // Far off, a pixel takes in whole plates, and the seams and bevels become their average share of one.
        vec2 labFar = smoothstep(0.3, 0.6, labF / LAB_PANEL);
        vec2 labPitch = vec2(LAB_CELL / 1.5, puv.y < LAB_CELL ? LAB_CELL : LAB_PANEL);
        vec2 labGap = mix(vec2(labBand(labS.x, -LAB_HALF_GAP, LAB_HALF_GAP, labF.x), labBand(labS.y, -LAB_HALF_GAP, LAB_HALF_GAP, labF.y)),
          2.0 * LAB_HALF_GAP / labPitch, labFar);
        // The bevels on either side of each gap: before the seam (left of it, or under it) and after it.
        float labOut = LAB_HALF_GAP + LAB_BEVEL;
        vec2 labLow = mix(vec2(labBand(labS.x, -labOut, -LAB_HALF_GAP, labF.x), labBand(labS.y, -labOut, -LAB_HALF_GAP, labF.y)),
          LAB_BEVEL / labPitch, labFar);
        vec2 labHigh = mix(vec2(labBand(labS.x, LAB_HALF_GAP, labOut, labF.x), labBand(labS.y, LAB_HALF_GAP, labOut, labF.y)),
          LAB_BEVEL / labPitch, labFar);
        // Each plate's tone, blended with its neighbour's across a seam by their shares of the pixel, so no step shows.
        ivec2 labId = labPlateId(puv);
        ivec2 labNext = labPlateId(puv - 2.0 * labS);
        vec2 labShare = clamp(0.5 - abs(labS) / labF, 0.0, 0.5);
        vec2 labOwn = labPlateTone(labId);
        vec2 labTone = mix(mix(labOwn, labPlateTone(ivec2(labNext.x, labId.y)), labShare.x),
          mix(labPlateTone(ivec2(labId.x, labNext.y)), labPlateTone(labNext), labShare.x), labShare.y);
        labTone = mix(labTone, vec2(0.5), max(labFar.x, labFar.y)) * 2.0 - 1.0;${
          maps
            ? `
        // The grain starts somewhere else on each plate. Gradients of the continuous coordinate, or every plate border
        // would read the coarsest mip.
        vec2 labUv = puv / ${float(PLATE_TILE)};
        diffuseColor.rgb *= textureGrad(uAlbedo, labUv + labOwn, dFdx(labUv), dFdy(labUv)).rgb;`
            : ''
        }
        diffuseColor.rgb *= (1.0 + uPlateFinish.x * labTone.x) * (1.0 + 0.35 * uPlateFinish.x * labTone.y * vec3(1.0, 0.0, -1.0));
        // A plate's top edge catches the light and its bottom edge falls into shade; its sides take a little, and give
        // the corners to the other two.
        float labSide = (labLow.x + labHigh.x) * max(0.0, 1.0 - labLow.y - labHigh.y - labGap.y);
        float labSeam = max(labGap.x, labGap.y);
        diffuseColor.rgb *= (1.0 + uPlateEdge.x * labLow.y - uPlateEdge.y * labHigh.y + uPlateEdge.z * labSide) * (1.0 - uPlateEdge.w * labSeam);
        #ifndef LAB_LOW
        {
          // A recessed bolt in each corner of a plate, further in where steel covers the seam.
          vec2 labAt = puv - labS;
          vec2 labInset = vec2(${float(BOLT_INSET)});
          if (abs(fract(labAt.x / ${float(postPitch)} + 0.5) - 0.5) * ${float(postPitch)} < 0.1) labInset.x += ${float(postHalf)};
          if (abs(labAt.y - LAB_CELL) < 0.1) labInset.y += ${float(railHalf)};
          else if (abs(labAt.y) < 0.1) labInset.y += ${float(skirting)};
          else if (vLabTop > ${float(corniceAbove)} && abs(labAt.y - vLabTop) < 0.1) labInset.y += ${float(cornice)};
          vec2 labBolt = abs(labS) - labInset;
          float labR = length(labBolt);
          float labPx = max(labF.x, labF.y);
          // Gone before it is a pixel or two across, or it would sparkle.
          float labSeen = smoothstep(1.2, 2.8, ${float(2 * BOLT_RADIUS)} / labPx) * labUp * uPlateFinish.y;
          float labRim = clamp(0.5 + (${float(BOLT_RADIUS + 0.004)} - labR) / labPx, 0.0, 1.0);
          float labHead = clamp(0.5 + (${float(BOLT_RADIUS)} - labR) / labPx, 0.0, 1.0);
          float labSocket = clamp(0.5 + (${float(BOLT_RADIUS * 0.4)} - labR) / labPx, 0.0, 1.0);
          // Lit from above: the recess shades the upper half of the head.
          float labRise = clamp((labS.y - sign(labS.y) * labInset.y) / ${float(BOLT_RADIUS)}, -1.0, 1.0);
          vec3 labMetal = ${BOLT_GREY} * (1.0 - 0.2 * labRise) * (1.0 - 0.65 * labSocket / max(labHead, 1e-3));
          diffuseColor.rgb *= 1.0 - 0.3 * (labRim - labHead) * labSeen;
          diffuseColor.rgb = mix(diffuseColor.rgb, labMetal, labHead * labSeen);
        }
        #endif
        #if !defined( LAB_LOW ) && !defined( LAB_LOWER )
        // The normal leans into each gap across its bevel, until the bevel is too narrow on screen to carry it.
        labTilt = (labLow - labHigh) * smoothstep(2.0, 3.0, LAB_BEVEL / labFw) * uPlateFinish.z * labUp;
        #endif`;

/** The tilt, once three has its normal. */
export const PLATE_NORMAL = /* glsl */ `#include <normal_fragment_maps>
        #if !defined( LAB_LOW ) && !defined( LAB_LOWER )
        {
          vec3 labT = abs(vWNorm.x) > 0.5 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
          normal = normalize(normal + mat3(viewMatrix) * (labT * labTilt.x + vec3(0.0, 1.0, 0.0) * labTilt.y));
        }
        #endif`;
