import { describe, it, expect } from 'vitest';
import { TIERS, TIER_ORDER, GRAPHICS_OPTIONS, resolveTier, pixelRatioFor, pixelRatioChange, AdaptiveQuality } from '../src/render/Quality.js';
import { fxBudget } from '../src/echo/EchoFx.js';

/** Feeds `seconds` of frames at `fps`, returning the first tier suggestion (and when). */
function run(aq, fps, seconds, start = 0) {
  const dt = 1 / fps;
  let t = start;
  for (let i = 0; i < Math.round(seconds * fps); i++) {
    t += dt;
    const step = aq.sample(dt, t);
    if (step) return { step, t };
  }
  return { step: null, t };
}

describe('tier presets', () => {
  it('defines every tier in order with a matching name', () => {
    expect(TIER_ORDER).toEqual(['low', 'medium', 'high', 'ultra']);
    for (const name of TIER_ORDER) expect(TIERS[name].name).toBe(name);
    expect(GRAPHICS_OPTIONS).toEqual(['auto', 'low', 'medium', 'high', 'ultra']);
  });

  it('low matches the old touch build and high the old desktop build', () => {
    const low = TIERS.low;
    expect(low.legacy).toBe('low');
    expect(low.touchPixelRatioCap).toBe(1.75);
    expect(low.msaaSamples).toBe(0);
    expect(low.smaa).toBe(true);
    expect(low.bloom.resolutionScale).toBe(0.5);
    expect(low.textureSize).toBe('512');
    expect(low.decorDensity).toBe(0.6);
    expect(low.fxBudget).toBe('low');
    const high = TIERS.high;
    expect(high.legacy).toBe('high');
    expect(high.pixelRatioCap).toBe(1.5);
    expect(high.msaaSamples).toBe(0);
    expect(high.bloom.resolutionScale).toBe(1);
    expect(high.textureSize).toBe('1k');
    expect(high.decorDensity).toBe(1);
    expect(high.fxBudget).toBe('high');
  });

  it('keeps fxBudget compatible with EchoFx', () => {
    for (const name of TIER_ORDER) {
      expect(fxBudget(TIERS[name].fxBudget).trail).toBe(name === 'low' ? 8 : 16);
    }
  });

  it('only grows with the tier', () => {
    const rank = { off: 0, half: 1, full: 2 };
    for (let i = 1; i < TIER_ORDER.length; i++) {
      const a = TIERS[TIER_ORDER[i - 1]];
      const b = TIERS[TIER_ORDER[i]];
      expect(b.pixelRatioCap).toBeGreaterThanOrEqual(a.pixelRatioCap);
      expect(b.bloom.resolutionScale).toBeGreaterThanOrEqual(a.bloom.resolutionScale);
      expect(b.bloom.levels).toBeGreaterThanOrEqual(a.bloom.levels);
      expect(rank[b.ao]).toBeGreaterThanOrEqual(rank[a.ao]);
      expect(b.shadows.count).toBeGreaterThanOrEqual(a.shadows.count);
      expect(b.shadows.mapSize).toBeGreaterThanOrEqual(a.shadows.mapSize);
      expect(b.decorDensity).toBeGreaterThanOrEqual(a.decorDensity);
      expect(b.godRays >= a.godRays).toBe(true);
      expect(b.filmFx >= a.filmFx).toBe(true);
      expect(b.planarFloor >= a.planarFloor).toBe(true);
      expect(b.physicalMaterials >= a.physicalMaterials).toBe(true);
      expect(b.transmission >= a.transmission).toBe(true);
    }
    expect(TIERS.ultra.planarFloor).toBe(true);
    expect(TIERS.high.planarFloor).toBe(false);
  });

  it('runs SSAO at half resolution on every AO tier, with more taps on the higher tiers', () => {
    for (const name of ['medium', 'high', 'ultra']) expect(TIERS[name].ao).toBe('half');
    const taps = (t) => t.aoSamples ?? 9;
    expect(taps(TIERS.high)).toBeGreaterThanOrEqual(taps(TIERS.medium));
    expect(taps(TIERS.ultra)).toBeGreaterThanOrEqual(taps(TIERS.high));
  });

  it('keeps the cone-fade depth pre-pass at full resolution only where there is budget (Ultra)', () => {
    expect(TIERS.ultra.fullResDepth).toBe(true);
    expect(TIERS.high.fullResDepth).toBeFalsy();
  });

  it('keeps the god-ray march cheap and growing with the tier', () => {
    expect(TIERS.high.godRayScale).toBeLessThanOrEqual(0.5);
    expect(TIERS.high.godRaySamples).toBeLessThanOrEqual(48);
    expect(TIERS.low.godRays).toBe(false);
  });

  it('only gives the walls a clear coat on Ultra, and filters surface textures harder on higher tiers', () => {
    expect(TIERS.high.wallClearcoat).toBe(0);
    expect(TIERS.ultra.wallClearcoat).toBeGreaterThan(0);
    for (let i = 1; i < TIER_ORDER.length; i++) {
      const a = TIERS[TIER_ORDER[i - 1]];
      const b = TIERS[TIER_ORDER[i]];
      expect(b.anisotropy).toBeGreaterThanOrEqual(a.anisotropy);
      expect(b.wallClearcoat).toBeGreaterThanOrEqual(a.wallClearcoat);
    }
  });

  it('keeps Ultra shadows two lights at a map size that costs ~1 ms (not 2048)', () => {
    expect(TIERS.ultra.shadows.count).toBe(2);
    expect(TIERS.ultra.shadows.mapSize).toBeLessThanOrEqual(1024);
  });

  it('uses physical materials from High and refractive glass only on Ultra', () => {
    expect(TIERS.medium.physicalMaterials).toBe(false);
    expect(TIERS.high.physicalMaterials).toBe(true);
    expect(TIERS.high.transmission).toBe(false);
    expect(TIERS.ultra.transmission).toBe(true);
  });

  it('uses SMAA on every tier (post-tone-map AA) and no MSAA (too costly on the HDR buffer)', () => {
    for (const name of TIER_ORDER) {
      expect(TIERS[name].smaa).toBe(true);
      expect(TIERS[name].msaaSamples).toBe(0);
    }
  });

  it('scales the SMAA preset with the tier', () => {
    const rank = { medium: 0, high: 1, ultra: 2 };
    for (const name of TIER_ORDER) expect(Object.keys(rank)).toContain(TIERS[name].smaaPreset);
    expect(TIERS.low.smaaPreset).toBe('medium');
    expect(TIERS.medium.smaaPreset).toBe('medium');
    expect(TIERS.high.smaaPreset).toBe('high');
    expect(TIERS.ultra.smaaPreset).toBe('ultra');
    for (let i = 1; i < TIER_ORDER.length; i++) {
      expect(rank[TIERS[TIER_ORDER[i]].smaaPreset]).toBeGreaterThanOrEqual(rank[TIERS[TIER_ORDER[i - 1]].smaaPreset]);
    }
  });

  it('is immutable', () => {
    expect(Object.isFrozen(TIERS)).toBe(true);
    expect(Object.isFrozen(TIERS.high)).toBe(true);
    expect(Object.isFrozen(TIERS.high.bloom)).toBe(true);
  });
});

describe('resolveTier', () => {
  it('auto is low on touch and high otherwise', () => {
    expect(resolveTier('auto', { touch: true })).toBe(TIERS.low);
    expect(resolveTier('auto', { touch: false })).toBe(TIERS.high);
    expect(resolveTier('auto')).toBe(TIERS.high);
  });

  it('honours an explicit tier regardless of device', () => {
    expect(resolveTier('ultra', { touch: true })).toBe(TIERS.ultra);
    expect(resolveTier('medium', { touch: false })).toBe(TIERS.medium);
  });

  it('falls back to auto for unknown values', () => {
    expect(resolveTier('potato', { touch: true })).toBe(TIERS.low);
    expect(resolveTier(undefined, { touch: false })).toBe(TIERS.high);
    expect(resolveTier('toString', { touch: false })).toBe(TIERS.high);
  });
});

describe('pixelRatioFor', () => {
  it('reproduces the old caps (1.75 touch, 1.5 desktop)', () => {
    expect(pixelRatioFor(TIERS.low, 3, true)).toBe(1.75);
    expect(pixelRatioFor(TIERS.high, 3, false)).toBe(1.5);
    expect(pixelRatioFor(TIERS.high, 1, false)).toBe(1);
    expect(pixelRatioFor(TIERS.high, 0, false)).toBe(1);
  });

  it('never raises the desktop ratio when stepping down', () => {
    for (let i = 1; i < TIER_ORDER.length; i++) {
      const lower = pixelRatioFor(TIERS[TIER_ORDER[i - 1]], 2, false);
      const higher = pixelRatioFor(TIERS[TIER_ORDER[i]], 2, false);
      expect(lower).toBeLessThanOrEqual(higher);
    }
  });
});

describe('pixelRatioChange', () => {
  it('picks up a devicePixelRatio change after load (zoom / monitor move)', () => {
    expect(pixelRatioChange(1, TIERS.ultra, 1.25, false)).toEqual({ ratio: 1.25, changed: true });
  });

  it('still caps at the tier cap', () => {
    expect(pixelRatioChange(1, TIERS.ultra, 2.5, false)).toEqual({ ratio: 2, changed: true });
    expect(pixelRatioChange(2, TIERS.ultra, 3, false)).toEqual({ ratio: 2, changed: false });
  });

  it('uses the touch cap on touch devices', () => {
    expect(pixelRatioChange(1, TIERS.low, 3, true)).toEqual({ ratio: TIERS.low.touchPixelRatioCap, changed: true });
  });

  it('reports no change when the ratio is unchanged', () => {
    expect(pixelRatioChange(1.25, TIERS.ultra, 1.25, false)).toEqual({ ratio: 1.25, changed: false });
  });

  it('notices a tier cap change at the same devicePixelRatio', () => {
    expect(pixelRatioChange(1.5, TIERS.ultra, 2, false)).toEqual({ ratio: 2, changed: true });
  });

  it('falls back to 1 for a missing devicePixelRatio', () => {
    expect(pixelRatioChange(1, TIERS.ultra, 0, false)).toEqual({ ratio: 1, changed: false });
  });
});

describe('AdaptiveQuality', () => {
  it('steps down one tier after ~3s below 50 fps', () => {
    const aq = new AdaptiveQuality('ultra');
    const { step, t } = run(aq, 30, 10);
    expect(step).toBe('high');
    expect(t).toBeGreaterThan(2.9);
    expect(t).toBeLessThan(3.5);
    expect(aq.tier).toBe('high');
  });

  it('does not step down at a healthy frame rate or before the window fills', () => {
    expect(run(new AdaptiveQuality('high'), 60, 30).step).toBeNull();
    expect(run(new AdaptiveQuality('high'), 30, 2.5).step).toBeNull();
  });

  it('waits out the cooldown after a change, then steps again', () => {
    const aq = new AdaptiveQuality('ultra');
    const first = run(aq, 30, 10);
    expect(first.step).toBe('high');
    // Still slow, but inside the 8s cooldown: no further step.
    const during = run(aq, 30, 7.5, first.t);
    expect(during.step).toBeNull();
    const second = run(aq, 30, 10, during.t);
    expect(second.step).toBe('medium');
    expect(second.t - first.t).toBeGreaterThanOrEqual(8);
  });

  it('steps down in sequence and stops at low', () => {
    const aq = new AdaptiveQuality('ultra');
    let t = 0;
    const steps = [];
    for (let i = 0; i < 6; i++) {
      const r = run(aq, 20, 15, t);
      t = r.t;
      if (r.step) steps.push(r.step);
    }
    expect(steps).toEqual(['high', 'medium', 'low']);
    expect(aq.tier).toBe('low');
  });

  it('never steps below low', () => {
    expect(run(new AdaptiveQuality('low'), 10, 20).step).toBeNull();
  });

  it('never steps up, even after performance recovers', () => {
    const aq = new AdaptiveQuality('ultra');
    const slow = run(aq, 30, 10);
    expect(slow.step).toBe('high');
    expect(run(aq, 144, 60, slow.t).step).toBeNull();
    expect(aq.tier).toBe('high');
  });

  it('ignores huge frame spikes', () => {
    const aq = new AdaptiveQuality('high');
    let t = 0;
    for (let i = 0; i < 20; i++) {
      t += 0.5;
      expect(aq.sample(0.5, t)).toBeNull();
    }
    expect(aq.sample(0.25, t + 1)).toBeNull();
    expect(aq.frames).toHaveLength(0);
    // Healthy frames mixed with hidden-tab spikes stay healthy.
    for (let i = 0; i < 600; i++) {
      t += 1 / 60;
      expect(aq.sample(i % 30 === 0 ? 1.5 : 1 / 60, t)).toBeNull();
    }
    expect(aq.tier).toBe('high');
  });

  it('ignores zero and invalid frame times', () => {
    const aq = new AdaptiveQuality('high');
    expect(aq.sample(0, 1)).toBeNull();
    expect(aq.sample(NaN, 2)).toBeNull();
    expect(aq.sample(-1, 3)).toBeNull();
    expect(aq.frames).toHaveLength(0);
  });

  it('does nothing when disabled', () => {
    const aq = new AdaptiveQuality('ultra', { enabled: false });
    expect(run(aq, 10, 30).step).toBeNull();
    expect(aq.tier).toBe('ultra');
  });

  it('can be enabled later and measures from a fresh window', () => {
    const aq = new AdaptiveQuality('high', { enabled: false });
    run(aq, 10, 30);
    aq.setEnabled(true);
    expect(aq.sample(0.1, 31)).toBeNull();
    expect(run(aq, 10, 10, 31).step).toBe('medium');
  });

  it('setTier retargets the tracked tier and restarts measuring', () => {
    const aq = new AdaptiveQuality('high');
    run(aq, 30, 2);
    aq.setTier('ultra');
    expect(aq.frames).toHaveLength(0);
    expect(run(aq, 30, 10).step).toBe('high');
  });

  it('holds off during the startup grace period', () => {
    const aq = new AdaptiveQuality('high', { startupGrace: 5 });
    const { step, t } = run(aq, 20, 20);
    expect(step).toBe('medium');
    expect(t).toBeGreaterThanOrEqual(8);
  });
});
