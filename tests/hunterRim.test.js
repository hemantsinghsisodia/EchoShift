import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { HUNTER_RIM, createHunterMaterial, rimAt } from '../src/render/HunterMaterial.js';
import { HUNTER_PART } from '../src/render/HunterModel.js';
import { energyShared } from '../src/render/EnergyMaterials.js';
import { applyGlow } from '../src/render/GlowMap.js';
import { createLabUniforms } from '../src/render/LabMap.js';

const compile = (material) => {
  const shader = {
    uniforms: {},
    vertexShader: THREE.ShaderLib.physical.vertexShader,
    fragmentShader: THREE.ShaderLib.physical.fragmentShader,
  };
  material.onBeforeCompile(shader, null);
  return shader;
};

/** The first `{ ... }` at or after `from`, and where it ends. */
function braces(source, from) {
  const open = source.indexOf('{', from);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return { body: source.slice(open, i + 1), end: i + 1 };
  }
  throw new Error('unclosed block');
}

describe('the rim of the Hunter', () => {
  it('is nothing face on and grows toward the edge', () => {
    expect(rimAt(1, 1)).toBe(0);
    let last = 0;
    for (let i = 9; i >= 0; i--) {
      expect(rimAt(i / 10, 0)).toBeGreaterThan(last);
      last = rimAt(i / 10, 0);
    }
    // A facing a hair over 1 is a rounding error, not a negative base.
    expect(rimAt(1.0001, 1)).toBe(0);
  });

  it('is stronger from above, where the lamps are', () => {
    expect(HUNTER_RIM).toEqual({ strength: 1, power: 8, above: 0.65, cool: [0.8, 0.88, 1] });
    expect(rimAt(0, 1)).toBeCloseTo(HUNTER_RIM.strength, 9);
    expect(rimAt(0, -1)).toBeCloseTo(HUNTER_RIM.strength * 0.35, 9);
    expect(rimAt(0, 1, { strength: 2, power: 1, above: 0 })).toBe(rimAt(0, -1, { strength: 2, power: 1, above: 0 }));
  });
});

describe('the rim in the shader', () => {
  it('takes its look from the named constants, and its power from the lab', () => {
    const { material, uniforms } = createHunterMaterial();
    expect(uniforms.uRim.value.toArray()).toEqual([HUNTER_RIM.strength, HUNTER_RIM.power, HUNTER_RIM.above]);
    expect(uniforms.uPower).toBe(energyShared.uPower);
    const shader = compile(material);
    for (const name of ['uRim', 'uPower', 'uHeat']) expect(shader.uniforms[name], name).toBe(uniforms[name]);
  });

  it('is on the plates, edges and steel only, added to what they give off, and fails with the power', () => {
    const { fragmentShader } = compile(createHunterMaterial().material);
    expect(fragmentShader.split('uRim.x')).toHaveLength(2);
    const glow = fragmentShader.slice(fragmentShader.indexOf('#include <emissivemap_fragment>'), fragmentShader.indexOf('#include <lights_physical_fragment>'));
    const lens = braces(glow, glow.indexOf(`else if (hPart == ${HUNTER_PART.lens})`));
    // What follows the lens's branch is the branch of every other part.
    expect(glow.slice(lens.end).trimStart()).toMatch(/^else \{/);
    const rest = braces(glow, lens.end).body;
    expect(rest).toContain('uRim.x');
    expect(rest).toMatch(/totalEmissiveRadiance \+= [^;]*\* vPaint\.r \* uPower \* uPower;/);
    expect(rest).toContain('0.75 * uHeat');
  });

  it('stays whole when the glow patches the material after, with no uniform declared twice', () => {
    const { fragmentShader } = compile(applyGlow(createHunterMaterial().material, createLabUniforms()));
    expect(fragmentShader.split('uRim.x')).toHaveLength(2);
    const names = [...fragmentShader.matchAll(/^\s*uniform\s+\w+\s+(\w+)/gm)].map((m) => m[1]);
    expect(names).toContain('uPower');
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
  });

  it('has a program of its own, not the one from before the rim', () => {
    expect(createHunterMaterial().material.customProgramCacheKey()).not.toBe('hunter-v1');
  });
});
