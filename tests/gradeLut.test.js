import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { EffectPass } from 'postprocessing';
import { AccentGradeEffect, NeonToneMapEffect, createGradeEffect, createGradeLut, gradeColor } from '../src/render/PostEffects.js';

const encode = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
const decode = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

/** What the GPU's trilinear filter returns for `c` (0..1 per channel) with LUT3DEffect's texel-centre scale and offset. */
function lookup(lut, c) {
  const size = lut.image.width;
  const p = c.map((v) => Math.min(1, Math.max(0, v)) * (size - 1));
  const i0 = p.map((v) => Math.min(size - 2, Math.floor(v)));
  const out = [0, 0, 0];
  for (let corner = 0; corner < 8; corner++) {
    const at = i0.map((v, k) => v + ((corner >> k) & 1));
    const weight = p.reduce((w, v, k) => w * ((corner >> k) & 1 ? v - i0[k] : 1 - (v - i0[k])), 1);
    const texel = (at[0] + at[1] * size + at[2] * size * size) * 4;
    for (let k = 0; k < 3; k++) out[k] += weight * THREE.DataUtils.fromHalfFloat(lut.image.data[texel + k]);
  }
  return out;
}

describe('colour grade LUT', () => {
  const lut = createGradeLut(32);
  const grade = createGradeEffect(lut);
  const pass = new EffectPass(new THREE.PerspectiveCamera(), new NeonToneMapEffect(), grade, new AccentGradeEffect());
  pass.recompile();
  const shader = pass.fullscreenMaterial.fragmentShader;

  it('is wired so the lookup sees the display value and the effects after it get linear colour back', () => {
    const main = shader.slice(shader.indexOf('void main()'));
    const order = ['e0MainImage(', 'color0 = sRGBTransferOETF(color0);', 'e1MainImage(', 'color0 = sRGBToLinear(color0);', 'e2MainImage('];
    const at = order.map((s) => main.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(main.match(/sRGBTransferOETF|sRGBToLinear/g)).toHaveLength(2);
    expect(grade.inputColorSpace).toBe(THREE.SRGBColorSpace);
  });

  it('matches gradeColor end to end, including dark greys and saturated darks', () => {
    // linear scene colour -> encode (inserted by the pass) -> lookup -> decode (inserted) -> encode for the screen.
    const onScreen = (display) => {
      const linear = display.map((v) => decode(v / 255));
      return lookup(lut, linear.map(encode)).map(decode).map((v) => encode(v) * 255);
    };
    const error = (display) => {
      const want = gradeColor(...display.map((v) => v / 255));
      return Math.max(...onScreen(display).map((v, k) => Math.abs(v - want[k] * 255)));
    };
    const darks = [0, 4, 8, 12, 16, 24, 32, 40, 50, 64].map((v) => [v, v, v]);
    darks.push([40, 0, 0], [0, 30, 0], [0, 0, 40], [30, 0, 60], [10, 40, 50], [60, 8, 8], [8, 16, 48], [3, 8, 24]);
    for (const d of darks) expect(error(d), `rgb ${d}`).toBeLessThan(2);
    let worst = 0;
    for (let r = 0; r <= 255; r += 15) {
      for (let g = 0; g <= 255; g += 15) {
        for (let b = 0; b <= 255; b += 15) worst = Math.max(worst, error([r, g, b]));
      }
    }
    expect(worst).toBeLessThan(2.2);
  });
});
