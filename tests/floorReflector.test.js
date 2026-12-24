import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { FloorReflector, REFLECTION_SCALE, REFLECTION_LOOK, applyFloorReflection, reflectionSize } from '../src/render/FloorReflector.js';
import { createMaterials } from '../src/render/Materials.js';
import { TIERS } from '../src/render/Quality.js';
import { GROOVE_SOFT_PX, GROOVE_SHARP_PX } from '../src/render/LineWiden.js';

const mainCamera = () => {
  const cam = new THREE.PerspectiveCamera(75, 4 / 3, 0.05, 160);
  cam.position.set(1, 1.7, 3);
  cam.lookAt(0, 0.4, -6);
  cam.updateMatrixWorld();
  return cam;
};

describe('reflection buffer size', () => {
  it('is half the drawing buffer by default and never below one pixel', () => {
    expect(REFLECTION_SCALE).toBe(0.5);
    expect(reflectionSize(1920, 1080)).toEqual({ width: 960, height: 540 });
    expect(reflectionSize(1, 1)).toEqual({ width: 1, height: 1 });
    expect(reflectionSize(1000, 600, 0.25)).toEqual({ width: 250, height: 150 });
  });
});

describe('FloorReflector camera', () => {
  it('mirrors the camera through the floor plane', () => {
    const fr = new FloorReflector();
    const cam = mainCamera();
    fr.updateCamera(cam);
    expect(fr.camera.position.x).toBeCloseTo(1);
    expect(fr.camera.position.y).toBeCloseTo(-1.7);
    expect(fr.camera.position.z).toBeCloseTo(3);
    // It looks up where the real camera looks down.
    const real = new THREE.Vector3();
    const mirrored = new THREE.Vector3();
    cam.getWorldDirection(real);
    fr.camera.getWorldDirection(mirrored);
    expect(mirrored.y).toBeCloseTo(-real.y);
    expect(mirrored.x).toBeCloseTo(real.x);
    expect(mirrored.z).toBeCloseTo(real.z);
  });

  it('honours a plane that is not at y = 0', () => {
    const fr = new FloorReflector({ planeY: 1 });
    fr.updateCamera(mainCamera());
    expect(fr.camera.position.y).toBeCloseTo(2 * 1 - 1.7);
  });

  it('clips everything below the floor with an oblique near plane', () => {
    const fr = new FloorReflector();
    fr.updateCamera(mainCamera());
    const m = new THREE.Matrix4().multiplyMatrices(fr.camera.projectionMatrix, fr.camera.matrixWorldInverse);
    const depth = (p) => {
      const v = new THREE.Vector4(p[0], p[1], p[2], 1).applyMatrix4(m);
      return v.z / v.w;
    };
    // Above the floor the point is inside the clip volume; below it is in front of the near plane.
    expect(depth([0, 1.2, -3])).toBeGreaterThan(-1);
    expect(depth([0, -1.2, -3])).toBeLessThan(-1);
  });

  it('projects a floor point into the reflection image', () => {
    const fr = new FloorReflector();
    fr.updateCamera(mainCamera());
    const p = new THREE.Vector4(0.5, 0, -4, 1).applyMatrix4(fr.uniforms.uReflMat.value);
    const uv = [p.x / p.w, p.y / p.w];
    expect(p.w).toBeGreaterThan(0);
    expect(uv[0]).toBeGreaterThan(0);
    expect(uv[0]).toBeLessThan(1);
    expect(uv[1]).toBeGreaterThan(0);
    expect(uv[1]).toBeLessThan(1);
  });

  it('starts disabled with the shader switch off and the dummy texture bound', () => {
    const fr = new FloorReflector();
    expect(fr.enabled).toBe(false);
    expect(fr.uniforms.uReflOn.value).toBe(0);
    fr.setEnabled(true);
    expect(fr.uniforms.uReflOn.value).toBe(1);
    fr.setEnabled(false);
    expect(fr.uniforms.uReflTex.value).toBe(fr.off);
    expect(fr.target).toBeNull();
  });

  it('only renders when enabled and the camera is above the floor', () => {
    const fr = new FloorReflector();
    let rendered = 0;
    const renderer = {
      render: () => rendered++,
      getRenderTarget: () => null,
      setRenderTarget() {},
      clear() {},
      state: { buffers: { depth: { setMask() {} } } },
      shadowMap: { autoUpdate: true },
    };
    fr.render(renderer, new THREE.Scene(), mainCamera());
    expect(rendered).toBe(0);
    fr.enabled = true;
    fr.setSize(800, 600);
    const below = mainCamera();
    below.position.y = -1;
    below.updateMatrixWorld();
    fr.render(renderer, new THREE.Scene(), below);
    expect(rendered).toBe(0);
  });
});

describe('floor reflection shader patch', () => {
  it('chains after the panel patch and adds the planar reflection before the output', () => {
    const mats = createMaterials(TIERS.ultra);
    const fr = new FloorReflector();
    applyFloorReflection(mats.floor, fr);
    const shader = {
      uniforms: {},
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    mats.floor.onBeforeCompile(shader, null);
    // The panel patch still ran...
    expect(shader.uniforms.uPanel).toBeDefined();
    expect(shader.fragmentShader).toContain('vWPos');
    // ...and the reflection hook sits before the opaque output, using the shared uniforms.
    expect(shader.uniforms.uReflTex).toBe(fr.uniforms.uReflTex);
    const hook = shader.fragmentShader.indexOf('textureLod(uReflTex');
    expect(hook).toBeGreaterThan(0);
    expect(hook).toBeLessThan(shader.fragmentShader.indexOf('#include <opaque_fragment>'));
    expect(mats.floor.customProgramCacheKey()).toContain('floorRefl');
  });

  it('streaks the mirror image up and down, soft where it is pale and strong where it is coloured', () => {
    const mats = createMaterials(TIERS.ultra);
    const fr = new FloorReflector();
    applyFloorReflection(mats.floor, fr);
    const shader = {
      uniforms: {},
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    mats.floor.onBeforeCompile(shader, null);
    const src = shader.fragmentShader;

    // One vector to tune the look by, live.
    expect(shader.uniforms.uReflLook).toBe(fr.uniforms.uReflLook);
    const { neutral, colour, stretch, mip } = REFLECTION_LOOK;
    expect(fr.uniforms.uReflLook.value.toArray()).toEqual([neutral, colour, stretch, mip]);
    expect([neutral, colour]).toEqual([0.4, 1.6]);
    expect(src).toContain('uniform vec4 uReflLook;');

    // Glow on the floor, then the lamps' reflection, then the mirror, then the output and its roll-off.
    const order = ['labGlow(vWPos', 'labLamp +=', 'textureLod(uReflTex', '#include <opaque_fragment>', 'labPeak'].map((s) => src.indexOf(s));
    expect(order[0]).toBeGreaterThan(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));

    const patch = src.slice(src.indexOf('if (uReflOn > 0.5)'), order[3]);
    // Five taps in a column, the neutral and the coloured part of each capped on their own.
    expect(patch).toContain('float[5](');
    expect(patch).toContain('vec2(0.0, float(i - 2) * ');
    expect(patch).toContain('min(w, 0.9)');
    expect(patch).toContain('vec3(2.5)');
    expect(patch).toContain('* uReflLook.x + ');
    expect(patch).toContain('* uReflLook.y');
    expect(patch).not.toContain('0.22');
    for (const kept of ['fres * gloss * edge', 'labReflTilt', 'step(0.0, rp.w)']) expect(patch).toContain(kept);
  });

  it('fades panel grooves toward flat as they narrow, for lighting and for the mirror distortion', () => {
    // A groove a pixel or two wide glints on some pixels and not others, and bent into the mirror lookup by a sharp
    // 0.11 * normal.xy it makes the reflection sample jump between unrelated parts of the mirror image: dashes that crawl.
    // Both therefore read a normal blended toward a footprint-blurred one by the groove's width on screen.
    const mats = createMaterials(TIERS.ultra);
    mats.floor.userData.surfaceMaps = { albedo: null, normal: null, orm: null, emissive: null };
    applyFloorReflection(mats.floor, new FloorReflector());
    const shader = {
      uniforms: {},
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    mats.floor.onBeforeCompile(shader, null);
    const src = shader.fragmentShader;
    expect(mats.floor.defines.LAB_REFL_TILT).toBeDefined();
    expect(src).toContain('labReflTilt');
    expect(src).not.toContain('(normal - nonPerturbedNormal).xy * 0.11');
    expect(src).toMatch(/ruv \+= labReflTilt/);
    // The soft normal feeds `normal` itself (lighting), only on materials that opted in, and the groove thresholds are
    // the same numbers the unit-tested helper uses.
    const block = src.slice(src.indexOf('#ifdef LAB_REFL_TILT'), src.indexOf('#endif', src.indexOf('#ifdef LAB_REFL_TILT')));
    expect(block).toContain('textureGrad(uSurfNormal, tuvN, nGx * LAB_TILT_BLUR');
    expect(block).toMatch(/normal = normalize\(mat3\(viewMatrix\)/);
    // The mirror distortion comes from the coarse normal scaled to zero where the groove fades, and is capped, so the
    // blend weight changing across a groove can never tear a reflected strip into zig-zags.
    expect(block).toContain('tS.xy * (1.0 - soft)');
    expect(block).toMatch(/labReflTilt = rt \* min\(1\.0, LAB_TILT_MAX/);
    expect(src).toMatch(/#define LAB_TILT_MAX 0\.\d+/);
    expect(src).toContain(`#define LAB_GROOVE_SOFT_PX ${GROOVE_SOFT_PX.toFixed(2)}`);
    expect(src).toContain(`#define LAB_GROOVE_SHARP_PX ${GROOVE_SHARP_PX.toFixed(2)}`);
  });

  it('lets the lowest tier skip the groove fade (and keys its program differently)', () => {
    const on = createMaterials(TIERS.ultra);
    const off = createMaterials(TIERS.low);
    applyFloorReflection(on.floor, new FloorReflector());
    applyFloorReflection(off.floor, new FloorReflector(), { softGrooves: false });
    expect(on.floor.defines.LAB_REFL_TILT).toBeDefined();
    expect(off.floor.defines?.LAB_REFL_TILT).toBeUndefined();
    expect(on.floor.customProgramCacheKey()).not.toBe(off.floor.customProgramCacheKey());
  });

  it('does not sample the soft normal on materials that did not opt in (walls, ceilings, blocks)', () => {
    const mats = createMaterials(TIERS.ultra);
    const fragmentOf = (mat) => {
      mat.userData.surfaceMaps = { albedo: null, normal: null, orm: null, emissive: null };
      const shader = {
        uniforms: {},
        vertexShader: THREE.ShaderLib.physical.vertexShader,
        fragmentShader: THREE.ShaderLib.physical.fragmentShader,
      };
      mat.onBeforeCompile(shader, null);
      return shader.fragmentShader;
    };
    for (const key of ['wall', 'ceiling', 'block']) expect(mats[key].defines?.LAB_REFL_TILT, key).toBeUndefined();
    for (const key of ['ceiling', 'block']) expect(fragmentOf(mats[key]), key).toContain('#ifdef LAB_REFL_TILT');
    // The walls' plates have no normal map at all, so there is nothing for them to soften.
    const wall = fragmentOf(mats.wall);
    for (const gone of ['uSurfNormal', 'LAB_TILT_BLUR', 'labReflTilt']) expect(wall).not.toContain(gone);
  });

  it('still compiles the reflection on a flat (no surface maps) floor, with no tilt', () => {
    const mats = createMaterials(TIERS.ultra);
    applyFloorReflection(mats.floor, new FloorReflector());
    const shader = {
      uniforms: {},
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };
    mats.floor.onBeforeCompile(shader, null);
    expect(shader.fragmentShader).toMatch(/vec2 labReflTilt = vec2\(0\.0\)/);
  });
});
