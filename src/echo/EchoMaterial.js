import * as THREE from 'three';

/**
 * The hologram look. Three materials share one vertex shader and one set of uniforms:
 *  - depth: writes the figure's depth and no colour, so only its outer surface is ever shaded,
 *  - outline: the figure inflated and drawn back side first, a thin dark rim outside the silhouette,
 *  - body: the colour.
 * Nothing uses additive blending, which would disappear against a pale wall. Colours are linear scene values picked
 * to land on the concept's screen colours after tone mapping and grading.
 */

/** One look per Echo, then they repeat: blue, violet, azure, indigo. `base` is a lit armour plate. */
const LOOKS = [
  { hue: 0.62, base: [0.031, 0.072, 0.43], edge: [0.338, 1.143, 2.975], line: [0.022, 0.448, 1.023] },
  { hue: 0.715, base: [0.081, 0.0255, 0.3232], edge: [0.53, 0.43, 2.204], line: [0.073, 0.172, 0.994] },
  { hue: 0.575, base: [0.0205, 0.1257, 0.2938], edge: [0.246, 2.2, 3.99], line: [0.003, 0.647, 0.992] },
  { hue: 0.67, base: [0.0397, 0.0298, 0.34], edge: [0.464, 0.697, 2.526], line: [0.043, 0.267, 0.982] },
];

export function echoLook(serial) {
  const look = LOOKS[(serial - 1) % LOOKS.length];
  return {
    hue: look.hue,
    base: new THREE.Color(...look.base),
    edge: new THREE.Color(...look.edge),
    line: new THREE.Color(...look.line),
  };
}

/** Width of the outer rim as a share of the screen's height (about 1.6 px at 720p). */
const RIM_WIDTH = 0.0022;

const VERTEX = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>
invariant gl_Position;
attribute float aKind;
attribute float aShade;
attribute float aLine;
attribute float aRim;
attribute vec3 aSmooth;
uniform float uTime;
uniform float uSeed;
uniform float uGlitch;
uniform float uFrozen;
uniform float uCorrupt;
uniform vec3 uOrigin;
varying float vKind;
varying float vShade;
varying float vLine;
varying float vRim;
varying vec3 vBind;
varying vec3 vLocal;
varying vec3 vWorld;
varying vec3 vNormalW;
varying vec3 vSmoothW;

float slot(float n) { return fract(sin(n) * 43758.5453); }

void main() {
  vec3 objectNormal = normal;
  vec3 smoothNormal = aSmooth;
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #ifdef USE_SKINNING
    smoothNormal = (skinMatrix * vec4(aSmooth, 0.0)).xyz;
  #endif
  vec3 transformed = position;
  #include <skinning_vertex>
  vec4 w = modelMatrix * vec4(transformed, 1.0);
  vNormalW = normalize(mat3(modelMatrix) * objectNormal);
  vSmoothW = normalize(mat3(modelMatrix) * smoothNormal);

  #ifdef ECHO_OUTLINE
    // Wider with distance, so the rim holds its width on screen from 2 m to 12 m.
    float reach = clamp(-(viewMatrix * w).z, 2.0, 12.0);
    w.xyz += vSmoothW * (${RIM_WIDTH.toFixed(5)} * 2.0 * reach / projectionMatrix[1][1]);
  #endif

  // Slices that slide sideways while the Echo is unstable.
  float unstable = max(uGlitch, uCorrupt) * (1.0 - uFrozen);
  if (unstable > 0.001) {
    float slice = floor((w.y + uTime * 0.5) * 9.0);
    float hit = step(1.0 - unstable * 0.35, slot(slice + floor(uTime * 12.0) + uSeed));
    w.x += (slot(slice * 1.7 + floor(uTime * 20.0)) - 0.5) * 0.14 * hit * (1.0 + uCorrupt * 2.0);
  }

  vKind = aKind;
  vShade = aShade;
  vLine = aLine;
  vRim = aRim;
  vBind = position;
  vWorld = w.xyz;
  vLocal = w.xyz - uOrigin;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

/** The noise the figure dissolves through, the same in every pass. */
const DISSOLVE = /* glsl */ `
uniform float uSeed;
uniform float uDissolve;
varying vec3 vLocal;

float cell(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(cell(i), cell(i + vec3(1, 0, 0)), f.x), mix(cell(i + vec3(0, 1, 0)), cell(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(cell(i + vec3(0, 0, 1)), cell(i + vec3(1, 0, 1)), f.x), mix(cell(i + vec3(0, 1, 1)), cell(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}

/** Cuts away what has not formed yet and returns how close this point is to the cut, 0 to 1. */
float dissolveEdge() {
  if (uDissolve >= 1.0) return 0.0;
  float n = noise3(vLocal * 9.0 + uSeed) * 0.999;
  if (n >= uDissolve) discard;
  return smoothstep(uDissolve - 0.14, uDissolve, n);
}
`;

const DEPTH_FRAGMENT = /* glsl */ `
${DISSOLVE}
void main() {
  dissolveEdge();
  gl_FragColor = vec4(0.0);
}
`;

/** Screen colours in the comments are what these linear values show as. */
const SHARED_COLOURS = /* glsl */ `
const vec3 CYAN_EDGE = vec3(0.04, 4.09, 5.61);    // #6fe8ff
const vec3 ICE = vec3(0.544, 1.062, 1.653);       // #a6d3f5
const vec3 ICE_DARK = vec3(0.014, 0.035, 0.159);  // #1c3a8c
const vec3 MAGENTA = vec3(0.427, 0.029, 0.226);   // #d32f9e
const vec3 CRIMSON = vec3(0.321, 0.018, 0.038);   // #c0243f
`;

const BODY_FRAGMENT = /* glsl */ `
#include <common>
${DISSOLVE}
${SHARED_COLOURS}
uniform float uTime;
uniform float uFrozen;
uniform float uFlash;
uniform float uCorrupt;
uniform float uStrength;
uniform vec3 uBase;
uniform vec3 uEdge;
uniform vec3 uLine;
uniform vec4 uLens;
varying float vKind;
varying float vShade;
varying float vLine;
varying float vRim;
varying vec3 vBind;
varying vec3 vWorld;
varying vec3 vNormalW;
varying vec3 vSmoothW;

void main() {
  float forming = dissolveEdge();
  int kind = int(vKind + 0.5);
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 N = normalize(vNormalW);
  vec3 S = normalize(vSmoothW);
  float grazing = 1.0 - clamp(abs(dot(S, V)), 0.0, 1.0);
  float live = 1.0 - uFrozen;

  // A soft light from above and a little behind the viewer, so the figure looks modelled from any side.
  vec3 L = normalize(vec3(0.0, 1.0, 0.0) + V * 0.55);
  float wrap = dot(N, L) * 0.5 + 0.5;
  float light = 0.55 + 0.78 * wrap * wrap;
  float ao = mix(0.35, 1.0, vShade);
  float gloss = pow(max(dot(reflect(-L, N), V), 0.0), 18.0);

  vec3 col;
  float alpha = mix(0.975, 1.0, smoothstep(0.2, 0.7, grazing));
  if (kind == 0) {
    col = uBase * vec3(0.6, 0.58, 0.68) * light * ao * ao;
  } else if (kind == 1) {
    col = uBase * light * ao * 1.12 + uEdge * gloss * 0.04;
  } else if (kind == 2) {
    // Hottest where the line leaves the chest device, with a slow pulse running out along it.
    float hot = 1.0 - smoothstep(0.0, 0.45, vLine);
    float pulse = smoothstep(0.11, 0.0, abs(fract(vLine * 1.3 - uTime * 0.33) - 0.5)) * live;
    col = uLine * (0.95 + 1.3 * hot + 1.4 * pulse) + uEdge * pulse * 0.2;
    alpha = 1.0;
  } else if (kind == 3) {
    // Dark glass with a pale reflection of the ceiling near the top.
    vec3 R = reflect(-V, N);
    col = uBase * vec3(0.07, 0.09, 0.19);
    col += mix(uBase, uEdge, 0.35) * smoothstep(0.3, 0.95, R.y) * 0.45;
    col += uEdge * smoothstep(0.93, 0.985, dot(R, normalize(vec3(V.x + 0.35, 1.1, V.z)))) * 0.25;
    alpha = 1.0;
  } else if (kind == 4) {
    vec2 d = (vBind.xy - uLens.xy) / max(uLens.w, 1e-4);
    float r = length(d);
    float swirl = 0.5 + 0.5 * sin(atan(d.y, d.x) * 3.0 + r * 7.0 - uTime * 2.6);
    col = mix(uLine * 1.5, vec3(0.12, 3.1, 3.7), smoothstep(0.95, 0.0, r)) * (0.72 + 0.45 * swirl);
    alpha = 1.0;
  } else {
    col = uBase * 1.7 * light * ao + uEdge * gloss * 0.12;
  }

  // Fine scan lines, faded out before they are thin enough on screen to shimmer.
  float rows = vWorld.y * 42.0 - uTime * 1.3;
  float fine = 1.0 - smoothstep(0.2, 0.45, fwidth(vWorld.y * 42.0));
  float scan = sin(rows * PI2) * fine * live;
  col *= 1.0 + 0.085 * scan;

  // The plates' edges catch the light: thin crisp lines that draw the armour.
  if (kind == 1 || kind == 5) col = mix(col, uEdge * 0.55 + uBase * 0.45, smoothstep(0.35, 0.95, vRim) * 0.9);

  // A thin bright line just inside the silhouette.
  float inner = smoothstep(0.55, 0.86, grazing);
  if (kind != 4) col = mix(col, uEdge * 0.85, inner * 0.8);

  if (uFrozen > 0.001) {
    vec3 ice = ICE * (0.45 + 0.55 * light) * ao;
    if (kind == 3) ice = mix(ICE_DARK, ICE, 0.12);
    if (kind == 2 || kind == 4) ice = mix(ice, ICE_DARK, 0.35);
    float crack = 1.0 - smoothstep(0.012, 0.035, abs(noise3(vLocal * 11.0 + 4.7) - 0.5));
    ice = mix(ice, ICE_DARK, max(crack * 0.75, smoothstep(0.45, 0.8, grazing)));
    col = mix(col, ice, uFrozen);
    alpha = mix(alpha, 1.0, uFrozen);
  }

  if (uCorrupt > 0.001) {
    float band = step(0.5, fract(vWorld.y * 4.0 + uTime * 2.0));
    vec3 wrong = mix(MAGENTA, CRIMSON, band) * (0.35 + 0.75 * light) * ao;
    float slices = 0.55 + 0.4 * step(0.35, fract(vWorld.y * 13.0 - uTime * 7.0));
    col = mix(col, wrong, uCorrupt * slices);
    col *= 1.0 + uCorrupt * 0.25 * sin(uTime * 60.0 + vWorld.y * 20.0);
  }

  col = mix(col, CYAN_EDGE, max(forming, uFlash * 0.85));
  gl_FragColor = vec4(col, alpha * uStrength);
}
`;

const OUTLINE_FRAGMENT = /* glsl */ `
${DISSOLVE}
${SHARED_COLOURS}
uniform float uFrozen;
uniform float uFlash;
uniform float uCorrupt;
uniform float uStrength;
uniform vec3 uBase;

void main() {
  float forming = dissolveEdge();
  vec3 col = uBase * vec3(0.33, 0.42, 0.74);
  col = mix(col, ICE_DARK, uFrozen);
  col = mix(col, MAGENTA * 0.6, uCorrupt);
  col = mix(col, CYAN_EDGE, max(forming, uFlash));
  gl_FragColor = vec4(col, 0.92 * uStrength);
}
`;

/** `{ body, depth, outline }` for one Echo. `uniforms` is one object, so writing through any of them sets all three. */
export function createEchoMaterials(look) {
  const uniforms = {
    uTime: { value: 0 },
    uSeed: { value: Math.random() * 40 },
    uDissolve: { value: 1.02 },
    uGlitch: { value: 0 },
    uFrozen: { value: 0 },
    uFlash: { value: 0 },
    uCorrupt: { value: 0 },
    uStrength: { value: 1 },
    uOrigin: { value: new THREE.Vector3() },
    uBase: { value: look.base },
    uEdge: { value: look.edge },
    uLine: { value: look.line },
    uLens: { value: new THREE.Vector4(0, 0, 0, 1) },
  };
  const make = (fragmentShader, extra) => {
    const material = new THREE.ShaderMaterial({ vertexShader: VERTEX, fragmentShader, transparent: true, ...extra });
    material.uniforms = uniforms;
    return material;
  };
  return {
    body: make(BODY_FRAGMENT, { depthWrite: false }),
    depth: make(DEPTH_FRAGMENT, { colorWrite: false }),
    outline: make(OUTLINE_FRAGMENT, { side: THREE.BackSide, defines: { ECHO_OUTLINE: '' } }),
  };
}
