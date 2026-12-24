import * as THREE from 'three';
import { BlendFunction, Effect, EffectAttribute, LookupTexture, LUT3DEffect } from 'postprocessing';

/**
 * Custom screen effects and procedural textures for PostFX. Everything here is generated in
 * code (no asset files). Effects use BlendFunction.SRC: they replace the colour they receive.
 */

const LENS_FRAG = /* glsl */ `
uniform float uCorrupt;
uniform float uAberration;
uniform float uTime;
uniform vec2 uRes;

float hash11(float n) { return fract(sin(n * 91.3458) * 47453.5453); }

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  if (uCorrupt < 0.002 && uAberration < 0.0005) {
    outputColor = inputColor;
    return;
  }
  float frame = floor(uTime * 18.0);
  vec2 p = uv;
  // Horizontal slice jitter: a handful of bands tear sideways each (quantised) frame.
  float band = floor(uv.y * 26.0);
  float r = hash11(band * 3.17 + frame * 7.31);
  float torn = step(0.84, r) * (hash11(band + frame * 1.7) - 0.5);
  p.x += uCorrupt * torn * 0.16;
  // RGB split: a constant horizontal fringe while corrupt, a radial edge fringe always.
  vec2 d = p - 0.5;
  float edge = dot(d, d);
  vec2 off = d * (uAberration * edge * 2.0) + vec2(uCorrupt * (0.006 + 0.01 * r), 0.0);
  vec3 col;
  col.r = texture2D(inputBuffer, p + off).r;
  col.g = texture2D(inputBuffer, p).g;
  col.b = texture2D(inputBuffer, p - off).b;
  // Scanlines and a violet cast, matching the old CSS overlay.
  float scan = step(0.5, fract(uv.y * uRes.y * 0.25));
  col *= 1.0 - uCorrupt * 0.22 * scan;
  col += vec3(0.69, 0.42, 1.0) * uCorrupt * 0.035 * (1.0 - scan);
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(l), col, 1.0 + 0.5 * uCorrupt);
  outputColor = vec4(col, inputColor.a);
}`;

/**
 * Optional radial chromatic aberration (no tier uses it) and the corruption glitch: scanlines, RGB split and
 * horizontal slice jitter. `corrupt` eases toward `corruptTarget` so a trigger ramps in and out.
 * Convolution effect, so EffectPass sorts it first and it samples the raw scene buffer.
 */
export class LensEffect extends Effect {
  constructor({ aberration = 0 } = {}) {
    super('LensEffect', LENS_FRAG, {
      blendFunction: BlendFunction.SRC,
      attributes: EffectAttribute.CONVOLUTION,
      uniforms: new Map([
        ['uCorrupt', new THREE.Uniform(0)],
        ['uAberration', new THREE.Uniform(aberration)],
        ['uTime', new THREE.Uniform(0)],
        ['uRes', new THREE.Uniform(new THREE.Vector2(1, 1))],
      ]),
    });
    this.corruptTarget = 0;
    this.time = 0;
  }

  get corrupt() {
    return this.uniforms.get('uCorrupt').value;
  }

  setSize(width, height) {
    this.uniforms.get('uRes').value.set(width, height);
  }

  update(renderer, inputBuffer, deltaTime) {
    this.time += deltaTime;
    this.uniforms.get('uTime').value = this.time;
    const u = this.uniforms.get('uCorrupt');
    const rate = this.corruptTarget > u.value ? 24 : 8;
    u.value += (this.corruptTarget - u.value) * (1 - Math.exp(-rate * deltaTime));
    if (Math.abs(this.corruptTarget - u.value) < 0.002) u.value = this.corruptTarget;
  }
}

const DIRT_FRAG = /* glsl */ `
uniform sampler2D uBloom;
uniform sampler2D uDirt;
uniform float uStrength;

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 bloom = texture2D(uBloom, uv).rgb;
  vec3 dirt = texture2D(uDirt, uv).rgb;
  outputColor = vec4(inputColor.rgb + bloom * dirt * uStrength, inputColor.a);
}`;

/** Lens dirt: a procedural smudge texture lit up by the bloom buffer (so it only shows near glare). */
export class LensDirtEffect extends Effect {
  constructor(bloomTexture, dirtTexture, strength = 0.6) {
    super('LensDirtEffect', DIRT_FRAG, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map([
        ['uBloom', new THREE.Uniform(bloomTexture)],
        ['uDirt', new THREE.Uniform(dirtTexture)],
        ['uStrength', new THREE.Uniform(strength)],
      ]),
    });
  }
}

const TONEMAP_FRAG = /* glsl */ `
uniform float uExposure;
uniform float uKeep;

vec3 rrtAndOdtFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}

// Same ACES fit and viewing-environment scale as three's ACESFilmicToneMapping.
vec3 acesFilm(vec3 color) {
  const mat3 inputMat = mat3(
    vec3(0.59719, 0.07600, 0.02840),
    vec3(0.35458, 0.90834, 0.13383),
    vec3(0.04823, 0.01566, 0.83777)
  );
  const mat3 outputMat = mat3(
    vec3(1.60475, -0.10208, -0.00327),
    vec3(-0.53108, 1.10813, -0.07276),
    vec3(-0.07367, -0.00605, 1.07602)
  );
  color *= uExposure / 0.6;
  color = inputMat * color;
  color = rrtAndOdtFit(color);
  color = outputMat * color;
  return clamp(color, 0.0, 1.0);
}

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 c = max(inputColor.rgb, vec3(0.0));
  vec3 aces = acesFilm(c);
  // Hue-keeping variant: the same curve applied to the brightest channel only, with the colour ratios untouched.
  float m = max(c.r, max(c.g, c.b));
  vec3 keep = c * (acesFilm(vec3(m)).g / max(m, 1e-4));
  outputColor = vec4(mix(aces, keep, uKeep), inputColor.a);
}`;

/**
 * ACES filmic tone mapping that keeps neon saturated. Plain ACES slides every bright saturated
 * colour toward pastel (a pure red at HDR 3 comes out salmon, a blue at 2 baby blue); `keep` blends
 * in the same curve applied to the brightest channel alone, which holds the hue and saturation of
 * emissives while neutral colours (and dim lit surfaces) map exactly as before. Whites burn out
 * naturally because a white-hot emissive has all three channels high.
 */
export class NeonToneMapEffect extends Effect {
  constructor({ exposure = 1, keep = 0.6 } = {}) {
    super('NeonToneMapEffect', TONEMAP_FRAG, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map([
        ['uExposure', new THREE.Uniform(exposure)],
        ['uKeep', new THREE.Uniform(keep)],
      ]),
    });
  }
}

const ACCENT_FRAG = /* glsl */ `
uniform vec3 uTint;
uniform float uAmount;

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 c = inputColor.rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  // Weighted to shadows and mid-tones so highlights and emissives keep their own colour.
  float w = uAmount * (1.0 - smoothstep(0.35, 0.95, l));
  outputColor = vec4(c * mix(vec3(1.0), uTint, w), inputColor.a);
}`;

/** Per-room accent tint, applied after the LUT. `tint` is normalised so its brightest channel is 1. */
export class AccentGradeEffect extends Effect {
  constructor(amount = 0.04) {
    super('AccentGradeEffect', ACCENT_FRAG, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map([
        ['uTint', new THREE.Uniform(new THREE.Color(1, 1, 1))],
        ['uAmount', new THREE.Uniform(amount)],
      ]),
    });
  }

  get tint() {
    return this.uniforms.get('uTint').value;
  }
}

/** Dirt mask on a canvas: soft smudges, fine specks and a few streaks. Seeded so it never changes. */
export function createDirtTexture(width = 1024, height = 512) {
  let seed = 0x9e3779b1;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  const blob = (x, y, r, a, tint) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(${tint},${a})`);
    g.addColorStop(0.55, `rgba(${tint},${a * 0.35})`);
    g.addColorStop(1, `rgba(${tint},0)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  };
  for (let i = 0; i < 16; i++) blob(rand() * width, rand() * height, 60 + rand() * 150, 0.1 + rand() * 0.22, '200,225,255');
  for (let i = 0; i < 150; i++) blob(rand() * width, rand() * height, 2 + rand() * 9, 0.25 + rand() * 0.6, '255,255,255');
  ctx.lineCap = 'round';
  for (let i = 0; i < 6; i++) {
    ctx.strokeStyle = `rgba(210,230,255,${0.05 + rand() * 0.08})`;
    ctx.lineWidth = 3 + rand() * 9;
    const x = rand() * width;
    const y = rand() * height;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + (rand() - 0.5) * 300, y + (rand() - 0.5) * 200, x + (rand() - 0.5) * 400, y + (rand() - 0.5) * 260);
    ctx.stroke();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.NoColorSpace;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.name = 'LensDirt';
  return texture;
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const smoothstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/**
 * Cinematic grade in perceptual (sRGB) space: gentle S-curve contrast, teal-cool shadows, a hint
 * of warmth in the highlights and a touch more saturation. [r, g, b] in, [r, g, b] out, 0..1.
 */
export function gradeColor(r, g, b) {
  let l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const shadow = 1 - smoothstep(0, 0.5, l);
  const high = smoothstep(0.55, 1, l);
  const out = [r, g, b].map((v) => {
    const s = v + 0.12 * (smoothstep(0, 1, v) - v); // contrast
    return s;
  });
  out[0] += -0.014 * shadow + 0.012 * high;
  out[1] += 0.004 * shadow + 0.006 * high;
  out[2] += 0.022 * shadow - 0.012 * high;
  l = 0.2126 * out[0] + 0.7152 * out[1] + 0.0722 * out[2];
  return out.map((v) => clamp01(l + (v - l) * 1.08));
}

/**
 * Procedural 3D LUT for `createGradeEffect`. Nodes are display (sRGB) values both in and out, so they are spread evenly
 * over what the eye sees. A linear-input LUT of this size has its second node at sRGB 50/255 and washes out the shadows.
 */
export function createGradeLut(size = 32) {
  const lut = LookupTexture.createNeutral(size);
  const data = lut.image.data;
  const sizeSq = size * size;
  const s = 1 / (size - 1);
  for (let r = 0; r < size; r++) {
    for (let g = 0; g < size; g++) {
      for (let b = 0; b < size; b++) {
        const i = (r + g * size + b * sizeSq) * 4;
        const graded = gradeColor(r * s, g * s, b * s);
        data[i] = graded[0];
        data[i + 1] = graded[1];
        data[i + 2] = graded[2];
      }
    }
  }
  // Half float: linearly filterable everywhere WebGL2 runs (32-bit float needs an optional extension).
  const half = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i++) half[i] = THREE.DataUtils.toHalfFloat(data[i]);
  const out = new LookupTexture(half, size);
  out.type = THREE.HalfFloatType;
  out.needsUpdate = true;
  out.name = 'GradeLUT';
  return out;
}

/**
 * The grade pass for `createGradeLut`. The sRGB input space is the library default, spelled out because the LUT depends
 * on it: the EffectPass encodes the linear colour before the lookup and decodes the result for the effects after it.
 */
export function createGradeEffect(lut) {
  return new LUT3DEffect(lut, { inputColorSpace: THREE.SRGBColorSpace });
}
