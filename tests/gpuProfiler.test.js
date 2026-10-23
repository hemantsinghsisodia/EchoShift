import { describe, it, expect } from 'vitest';
import { summarizeFrames, estimateFps } from '../src/debug/GpuProfiler.js';
import { ABLATIONS, patchTier, applicableAblations, deltaRow, averageRows } from '../src/debug/Bench.js';
import { TIERS } from '../src/render/Quality.js';

const seg = (label, gpuMs, calls = 0, tris = 0) => ({ label, gpuMs, cpuMs: 1, calls, tris });

describe('summarizeFrames', () => {
  it('sums segments of one label within a frame and averages across frames', () => {
    const frames = [
      { cpuMs: 10, segments: [seg('RenderPass', 4, 10, 100), seg('RenderPass', 2, 5, 50), seg('Bloom', 1)] },
      { cpuMs: 14, segments: [seg('RenderPass', 8, 20, 300), seg('Bloom', 3)] },
    ];
    const s = summarizeFrames(frames);
    expect(s.frames).toBe(2);
    expect(s.sections.RenderPass.gpuMs).toBeCloseTo((6 + 8) / 2);
    expect(s.sections.RenderPass.calls).toBeCloseTo((15 + 20) / 2);
    expect(s.sections.Bloom.gpuMs).toBeCloseTo(2);
    expect(s.gpuMs).toBeCloseTo((7 + 11) / 2);
    expect(s.cpuMs).toBeCloseTo(12);
    expect(s.unresolved).toBe(0);
  });

  it('counts unresolved timer queries instead of treating them as zero-cost sections', () => {
    const s = summarizeFrames([{ cpuMs: 5, segments: [{ label: 'a', gpuMs: undefined, cpuMs: 1, calls: 0, tris: 0 }, seg('b', 2)] }]);
    expect(s.unresolved).toBe(1);
    expect(s.sections.a).toBeUndefined();
    expect(s.gpuMs).toBe(2);
  });

  it('handles no frames', () => {
    expect(summarizeFrames([]).gpuMs).toBe(0);
  });
});

describe('estimateFps', () => {
  it('is limited by the slower of GPU and CPU', () => {
    expect(estimateFps(10, 5)).toBeCloseTo(100);
    expect(estimateFps(5, 20)).toBeCloseTo(50);
    expect(estimateFps(0, 0)).toBe(0);
  });
});

describe('bench ablations', () => {
  it('patchTier overrides fields but keeps the tier name', () => {
    const t = patchTier(TIERS.ultra, { ao: 'off' });
    expect(t.ao).toBe('off');
    expect(t.name).toBe('ultra');
    expect(t.msaaSamples).toBe(TIERS.ultra.msaaSamples);
    expect(TIERS.ultra.ao).toBe('half');
  });

  it('only offers features the tier actually has', () => {
    const ids = (tier, dpr = 2) => applicableAblations(tier, { dpr }).map((a) => a.id);
    expect(ids(TIERS.ultra)).toContain('reflection');
    expect(ids(TIERS.ultra)).toContain('shadow2');
    expect(ids(TIERS.high)).not.toContain('reflection');
    expect(ids(TIERS.high)).not.toContain('shadow2');
    expect(ids(TIERS.low)).not.toContain('ssao');
    expect(ids(TIERS.high, 1)).not.toContain('dpr1');
  });

  it('every patch produces a different tier', () => {
    for (const a of applicableAblations(TIERS.ultra, { dpr: 2 }).filter((x) => x.patch)) {
      const patched = patchTier(TIERS.ultra, a.patch(TIERS.ultra));
      expect(JSON.stringify(patched)).not.toBe(JSON.stringify(TIERS.ultra));
    }
  });

  it('deltaRow reports savings against the base', () => {
    const d = deltaRow({ gpuMs: 40, estFps: 25 }, { gpuMs: 30, estFps: 33 });
    expect(d.savedMs).toBe(10);
    expect(d.savedPct).toBe(25);
    expect(d.fpsGain).toBe(8);
  });
});

describe('summarizeFrames trim', () => {
  it('drops the slowest frames so a stall does not skew the mean', () => {
    const frames = [];
    for (let i = 0; i < 20; i++) frames.push({ cpuMs: 5, segments: [seg('a', i === 19 ? 100 : 10)] });
    expect(summarizeFrames(frames).gpuMs).toBeCloseTo(14.5);
    const trimmed = summarizeFrames(frames, { trim: 0.1 });
    expect(trimmed.frames).toBe(18);
    expect(trimmed.gpuMs).toBeCloseTo(10);
  });
});

describe('averageRows', () => {
  it('averages two passes of one configuration and merges the section tables', () => {
    const a = { gpuMs: 10, cpuMs: 4, jsMs: 2, calls: 100, tris: 1000, reliable: true, sections: { x: { gpuMs: 6, cpuMs: 1, calls: 10, tris: 100 } } };
    const b = { gpuMs: 14, cpuMs: 6, jsMs: 4, calls: 100, tris: 1000, reliable: true, sections: { x: { gpuMs: 8, cpuMs: 1, calls: 10, tris: 100 }, y: { gpuMs: 2, cpuMs: 0, calls: 1, tris: 1 } } };
    const m = averageRows(a, b);
    expect(m.gpuMs).toBe(12);
    expect(m.jsMs).toBe(3);
    expect(m.spreadMs).toBe(4);
    expect(m.sections.x.gpuMs).toBe(7);
    expect(m.sections.y.gpuMs).toBe(1);
    expect(m.estFps).toBeCloseTo(83.3, 1);
  });
});
