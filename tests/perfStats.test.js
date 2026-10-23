import { describe, it, expect } from 'vitest';
import { FrameStats, isUpscaled, tierLabel, formatPerf } from '../src/ui/PerfStats.js';

function feed(stats, dt, seconds) {
  for (let t = 0; t < seconds; t += dt) stats.push(dt);
}

describe('FrameStats', () => {
  it('reports nothing before the first frame', () => {
    const s = new FrameStats();
    expect(s.fps()).toBe(0);
    expect(s.avgMs()).toBe(0);
    expect(s.maxMs()).toBe(0);
  });

  it('averages frame time over the short window', () => {
    const s = new FrameStats();
    feed(s, 1 / 60, 2);
    expect(s.fps()).toBeCloseTo(60, 0);
    expect(s.avgMs()).toBeCloseTo(16.67, 1);
  });

  it('forgets frames older than the average window', () => {
    const s = new FrameStats({ avgSeconds: 0.5 });
    feed(s, 1 / 30, 2);
    feed(s, 1 / 120, 1);
    expect(s.fps()).toBeCloseTo(120, 0);
  });

  it('keeps the worst frame for the long window, then drops it', () => {
    const s = new FrameStats({ maxSeconds: 2 });
    feed(s, 1 / 60, 1);
    s.push(0.1);
    feed(s, 1 / 60, 1.5);
    expect(s.maxMs()).toBeCloseTo(100, 5);
    feed(s, 1 / 60, 1);
    expect(s.maxMs()).toBeCloseTo(16.67, 1);
  });

  it('ignores invalid frame times', () => {
    const s = new FrameStats();
    for (const bad of [0, -1, NaN, Infinity, undefined]) s.push(bad);
    expect(s.fps()).toBe(0);
  });

  it('clears on reset', () => {
    const s = new FrameStats();
    feed(s, 1 / 60, 1);
    s.reset();
    expect(s.fps()).toBe(0);
    expect(s.maxMs()).toBe(0);
  });
});

describe('isUpscaled', () => {
  it('is false when the buffer matches the screen', () => {
    expect(isUpscaled({ w: 1920, h: 1080 }, { w: 1920, h: 1080 })).toBe(false);
  });

  it('tolerates differences up to 5 percent', () => {
    expect(isUpscaled({ w: 1830, h: 1030 }, { w: 1920, h: 1080 })).toBe(false);
  });

  it('flags a buffer more than 5 percent smaller in either axis', () => {
    expect(isUpscaled({ w: 1440, h: 810 }, { w: 1920, h: 1080 })).toBe(true);
    expect(isUpscaled({ w: 1920, h: 900 }, { w: 1920, h: 1080 })).toBe(true);
  });

  it('is false for a buffer larger than the screen (supersampling)', () => {
    expect(isUpscaled({ w: 3840, h: 2160 }, { w: 1920, h: 1080 })).toBe(false);
  });

  it('is false when sizes are unknown', () => {
    expect(isUpscaled({ w: 0, h: 0 }, { w: 0, h: 0 })).toBe(false);
  });
});

describe('tierLabel', () => {
  it('shows a fixed tier in capitals', () => {
    expect(tierLabel({ tier: 'ultra', setting: 'ultra', baseTier: 'ultra' })).toBe('ULTRA');
  });

  it('marks auto mode', () => {
    expect(tierLabel({ tier: 'high', setting: 'auto', baseTier: 'high' })).toBe('HIGH (auto)');
  });

  it('marks an adaptive step-down from the chosen tier', () => {
    expect(tierLabel({ tier: 'medium', setting: 'auto', baseTier: 'high' })).toBe('MEDIUM (auto ↓ from HIGH)');
  });
});

describe('formatPerf', () => {
  const base = {
    stats: (() => {
      const s = new FrameStats();
      feed(s, 1 / 60, 2);
      return s;
    })(),
    tier: 'ultra',
    setting: 'ultra',
    baseTier: 'ultra',
    buffer: { w: 1920, h: 1080 },
    screen: { w: 1920, h: 1080 },
    pixelRatio: 1,
    dpr: 1,
  };

  it('formats FPS, frame time and the worst frame', () => {
    expect(formatPerf(base).fps).toBe('FPS 60  16.7 ms  max 16.7 ms');
  });

  it('formats the tier line', () => {
    expect(formatPerf(base).tier).toBe('ULTRA');
  });

  it('formats the resolution line without a warning when native', () => {
    const out = formatPerf(base);
    expect(out.res).toBe('render 1920×1080 @1.00x · screen 1920×1080 · dpr 1.00');
    expect(out.upscaled).toBe(false);
  });

  it('flags an upscaled buffer', () => {
    const out = formatPerf({ ...base, buffer: { w: 1440, h: 810 }, pixelRatio: 0.75 });
    expect(out.res).toBe('render 1440×810 @0.75x · screen 1920×1080 · dpr 1.00 (upscaled)');
    expect(out.upscaled).toBe(true);
  });

  it('hints at browser zoom when dpr is below 1', () => {
    const out = formatPerf({ ...base, dpr: 0.5, pixelRatio: 0.5, buffer: { w: 960, h: 540 }, screen: { w: 960, h: 540 } });
    expect(out.res).toBe('render 960×540 @0.50x · screen 960×540 · dpr 0.50 (zoomed out)');
    expect(out.upscaled).toBe(false);
  });
});
