import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  LINE_MIN_PX,
  LINE_MAX_SCALE,
  focalPixels,
  axisScreenVector,
  lineThicknessPx,
  widenScale,
  lineWeight,
  widenLine,
  applyLineWiden,
  grooveSoftWeight,
  GROOVE_SOFT_PX,
  GROOVE_SHARP_PX,
} from '../src/render/LineWiden.js';

describe('focalPixels', () => {
  it('is half the viewport height times the vertical projection scale', () => {
    // 90 degree vertical fov -> projection[1][1] = 1 -> a 1000px viewport has 500px per unit at depth 1.
    expect(focalPixels(1, 1000)).toBe(500);
    expect(focalPixels(2, 600)).toBe(600);
  });
});

describe('axisScreenVector', () => {
  const F = 500;
  it('projects a sideways axis with the usual 1/depth falloff', () => {
    const v = axisScreenVector({ x: 0, y: 0, z: -10 }, { x: 1, y: 0, z: 0 }, F);
    expect(v.x).toBeCloseTo(50);
    expect(v.y).toBeCloseTo(0);
  });
  it('shows an axis pointing straight at the camera as zero length on the optical axis', () => {
    const v = axisScreenVector({ x: 0, y: 0, z: -10 }, { x: 0, y: 0, z: -3 }, F);
    expect(Math.hypot(v.x, v.y)).toBeCloseTo(0);
  });
  it('foreshortens a floor-plane axis seen at a grazing angle', () => {
    // Eye 1.7 m above the floor, looking along the floor: a point 20 m ahead and 1.7 m below the eye.
    // A 1 m axis running away from the camera shrinks to a few pixels vertically, a sideways one does not.
    const P = { x: 0, y: -1.7, z: -20 };
    const away = axisScreenVector(P, { x: 0, y: 0, z: -1 }, F);
    const across = axisScreenVector(P, { x: 1, y: 0, z: 0 }, F);
    expect(Math.abs(away.y)).toBeLessThan(3);
    expect(Math.abs(across.x)).toBeCloseTo(25);
  });
});

describe('lineThicknessPx', () => {
  it('is the extent of the thin axes perpendicular to the long axis', () => {
    // Long axis along screen x; thin axes 0.4 px and 0.3 px tall.
    const t = lineThicknessPx({ x: 80, y: 0 }, [{ x: 0, y: 0.4 }, { x: 0, y: 0.3 }]);
    expect(t).toBeCloseTo(0.7);
  });
  it('ignores the part of a thin axis that runs along the line', () => {
    const t = lineThicknessPx({ x: 0, y: 50 }, [{ x: 3, y: 9 }, { x: 0, y: 0 }]);
    expect(t).toBeCloseTo(3);
  });
  it('falls back to the thin axes lengths when the line is seen end-on', () => {
    const t = lineThicknessPx({ x: 0, y: 0 }, [{ x: 0.3, y: 0.4 }, { x: 0, y: 0 }]);
    expect(t).toBeCloseTo(0.5);
  });
});

describe('widenScale', () => {
  it('leaves a line that is already wide enough alone', () => {
    expect(widenScale(LINE_MIN_PX)).toBe(1);
    expect(widenScale(6)).toBe(1);
  });
  it('widens a thin line to the minimum screen width', () => {
    expect(widenScale(LINE_MIN_PX / 4)).toBeCloseTo(4);
    expect(widenScale(0.5) * 0.5).toBeCloseTo(LINE_MIN_PX);
  });
  it('is capped, and survives a zero-width line', () => {
    expect(widenScale(0)).toBe(LINE_MAX_SCALE);
    expect(widenScale(1e-6)).toBe(LINE_MAX_SCALE);
  });
  it('is continuous at the threshold (no pop when a line crosses it)', () => {
    expect(widenScale(LINE_MIN_PX * 0.999)).toBeCloseTo(1, 2);
  });
});

describe('lineWeight', () => {
  it('is 1 for long thin boxes and 0 for blobs and plates', () => {
    expect(lineWeight([23, 0.06, 0.05])).toBe(1);
    expect(lineWeight([3, 0.06, 0.06])).toBe(1);
    expect(lineWeight([0.3, 0.3, 0.3])).toBe(0);
    expect(lineWeight([0.8, 0.8, 0.02])).toBe(0);
    expect(lineWeight([1.5, 1, 1.5])).toBe(0);
  });
  it('ramps smoothly between the two (no pop)', () => {
    const w = lineWeight([3, 1, 1]);
    expect(w).toBeGreaterThan(0);
    expect(w).toBeLessThan(1);
    expect(lineWeight([3.2, 1, 1])).toBeGreaterThan(lineWeight([2.8, 1, 1]));
  });
  it('does not depend on the order of the axes', () => {
    expect(lineWeight([0.05, 2, 0.06])).toBe(lineWeight([2, 0.05, 0.06]));
  });
});

describe('widenLine', () => {
  const F = 500;
  const lines = {
    // a 7 cm wide, 1 cm tall conduit running across the view, 20 m ahead on the floor
    across: { p: { x: 0, y: -1.65, z: -20 }, axes: [{ x: 10, y: 0, z: 0 }, { x: 0, y: 0.01, z: 0 }, { x: 0, y: 0, z: 0.07 }] },
    // the same conduit running away from the camera
    along: { p: { x: 0, y: -1.65, z: -20 }, axes: [{ x: 0.07, y: 0, z: 0 }, { x: 0, y: 0.01, z: 0 }, { x: 0, y: 0, z: 10 }] },
  };
  it('widens a conduit running across a grazing view far more than one running along it', () => {
    const across = widenLine(lines.across.p, lines.across.axes, F);
    const along = widenLine(lines.along.p, lines.along.axes, F);
    expect(across.scale).toBeGreaterThan(along.scale);
    expect(across.scale).toBeGreaterThan(2);
  });
  it('preserves energy: gain is exactly the inverse of the widening', () => {
    const r = widenLine(lines.across.p, lines.across.axes, F);
    expect(r.gain * r.scale).toBeCloseTo(1);
  });
  it('picks the longest axis as the line and widens only the others', () => {
    const r = widenLine(lines.across.p, lines.across.axes, F);
    expect(r.long).toBe(0);
    expect(widenLine(lines.along.p, lines.along.axes, F).long).toBe(2);
  });
  it('does nothing to a wide slab', () => {
    const r = widenLine({ x: 0, y: -1, z: -5 }, [{ x: 4, y: 0, z: 0 }, { x: 0, y: 0.1, z: 0 }, { x: 0, y: 0, z: 4 }], F);
    expect(r.scale).toBe(1);
    expect(r.gain).toBe(1);
  });
  it('does nothing to a blob or a plate, however far away', () => {
    const far = { x: 0, y: -1.65, z: -60 };
    expect(widenLine(far, [{ x: 0.2, y: 0, z: 0 }, { x: 0, y: 0.2, z: 0 }, { x: 0, y: 0, z: 0.2 }], F).scale).toBe(1);
    expect(widenLine(far, [{ x: 0.8, y: 0, z: 0 }, { x: 0, y: 0.02, z: 0 }, { x: 0, y: 0, z: 0.8 }], F).scale).toBe(1);
  });
  it('does nothing to a line close to the camera', () => {
    const r = widenLine({ x: 0, y: -1, z: -1.5 }, [{ x: 6, y: 0, z: 0 }, { x: 0, y: 0.05, z: 0 }, { x: 0, y: 0, z: 0.05 }], F);
    expect(r.scale).toBe(1);
  });
});

describe('applyLineWiden', () => {
  it('patches the vertex and fragment shaders and keys the program cache', () => {
    const mat = new THREE.MeshBasicMaterial();
    applyLineWiden(mat);
    const shader = {
      uniforms: {},
      vertexShader: '#include <common>\n#include <begin_vertex>\n#include <color_vertex>',
      fragmentShader: '#include <common>\n#include <color_fragment>',
    };
    mat.onBeforeCompile(shader);
    expect(shader.vertexShader).toContain('vLineGain');
    expect(shader.vertexShader).toContain('uLineViewH');
    expect(shader.fragmentShader).toContain('vLineGain');
    expect(shader.uniforms.uLineViewH).toBeDefined();
    expect(mat.customProgramCacheKey()).toContain('linewiden');
  });
  it('keeps an existing onBeforeCompile and cache key', () => {
    const mat = new THREE.MeshBasicMaterial();
    let called = false;
    mat.onBeforeCompile = () => {
      called = true;
    };
    mat.customProgramCacheKey = () => 'orig';
    applyLineWiden(mat);
    mat.onBeforeCompile({ uniforms: {}, vertexShader: '#include <begin_vertex>', fragmentShader: '#include <color_fragment>' });
    expect(called).toBe(true);
    expect(mat.customProgramCacheKey()).toContain('orig');
  });
});

describe('grooveSoftWeight', () => {
  it('keeps wide grooves sharp (close-up look unchanged) and softens sub-pixel-ish ones', () => {
    expect(grooveSoftWeight(GROOVE_SHARP_PX)).toBe(0);
    expect(grooveSoftWeight(40)).toBe(0);
    expect(grooveSoftWeight(GROOVE_SOFT_PX)).toBe(1);
    expect(grooveSoftWeight(0.3)).toBe(1);
    expect(grooveSoftWeight(0)).toBe(1);
  });
  it('ramps monotonically and smoothly in between', () => {
    let prev = 1;
    for (let w = GROOVE_SOFT_PX; w <= GROOVE_SHARP_PX; w += 0.25) {
      const v = grooveSoftWeight(w);
      expect(v).toBeLessThanOrEqual(prev);
      prev = v;
    }
    const mid = grooveSoftWeight((GROOVE_SOFT_PX + GROOVE_SHARP_PX) / 2);
    expect(mid).toBeGreaterThan(0.3);
    expect(mid).toBeLessThan(0.7);
  });
});
