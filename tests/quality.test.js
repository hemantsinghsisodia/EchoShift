import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { EffectComposer } from 'postprocessing';
import { PostFX, multisampleSceneOnly } from '../src/render/PostFX.js';
import { createGradeLut } from '../src/render/PostEffects.js';
import {
  TIERS,
  TIER_ORDER,
  GRAPHICS_OPTIONS,
  SHARPNESS_OPTIONS,
  resolveTier,
  renderScaleFor,
  pixelRatioFor,
  pixelRatioChange,
  AdaptiveQuality,
} from '../src/render/Quality.js';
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

/**
 * Drives the class as Game does: every suggested tier is applied straight back with setTier.
 * `fpsAt(tier)` is the frame rate the machine manages on that tier.
 */
function play(aq, fpsAt, seconds, start = 0) {
  let t = start;
  const steps = [];
  while (t < start + seconds) {
    const dt = 1 / fpsAt(aq.tier);
    t += dt;
    const step = aq.sample(dt, t);
    if (step) {
      aq.setTier(step);
      steps.push(step);
    }
  }
  return { steps, t };
}

/** A composer stand-in: as in `postprocessing`, setting `multisampling` writes the count to both buffers. */
function fakeComposer(samples = 0) {
  const buffer = () => ({
    samples,
    disposed: 0,
    dispose() {
      this.disposed++;
    },
  });
  return {
    inputBuffer: buffer(),
    outputBuffer: buffer(),
    set multisampling(value) {
      this.inputBuffer.samples = value;
      this.outputBuffer.samples = value;
    },
    passes: [],
    addPass(pass) {
      this.passes.push(pass);
    },
    removeAllPasses() {
      this.passes = [];
    },
    setSize() {},
  };
}

/** Runs PostFX.build() for `tier` without a WebGL context: it only asks the renderer for its size. */
function buildPostFx(tier) {
  const size = (v) => v.set(640, 360);
  const fx = Object.assign(Object.create(PostFX.prototype), {
    tier,
    renderer: { getSize: size, getDrawingBufferSize: size },
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    composer: fakeComposer(),
    lut: createGradeLut(2),
    dirt: new THREE.Texture(),
    accent: new THREE.Color(1, 1, 1),
    exposure: 1,
    corruptOn: false,
    godRayMesh: null,
    godRayPlaceholder: new THREE.Mesh(),
  });
  fx.build();
  return fx;
}

const capped = (fps) => () => fps;
/** A GPU-bound machine: the frame rate depends on the tier. */
const gpu = (table) => (tier) => table[tier];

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
      expect(fxBudget(TIERS[name].fxBudget).particles).toBe(name === 'low' ? 12 : 24);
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

  it('uses SMAA on every tier (post-tone-map AA) and adds 4x MSAA on Ultra only', () => {
    for (const name of TIER_ORDER) {
      expect(TIERS[name].smaa).toBe(true);
      expect(TIERS[name].msaaSamples, name).toBe(name === 'ultra' ? 4 : 0);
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

  it('notices a change of render scale alone, in both directions', () => {
    expect(pixelRatioChange(1, TIERS.ultra, 1, false, 1.5)).toEqual({ ratio: 1.5, changed: true });
    expect(pixelRatioChange(1.5, TIERS.ultra, 1, false, 1)).toEqual({ ratio: 1, changed: true });
    expect(pixelRatioChange(2, TIERS.ultra, 2, false, 1.5)).toEqual({ ratio: 2, changed: false });
  });
});

describe('renderScaleFor', () => {
  it('offers normal and 1.5x', () => {
    expect(SHARPNESS_OPTIONS).toEqual(['1x', '1.5x']);
  });

  it('follows the choice on every fixed tier', () => {
    for (const name of TIER_ORDER) {
      expect(renderScaleFor('1.5x', name, false), name).toBe(1.5);
      expect(renderScaleFor('1x', name, false), name).toBe(1);
    }
  });

  it('ignores it on Auto, which would answer the slower frames by lowering quality', () => {
    expect(renderScaleFor('1.5x', 'auto', false)).toBe(1);
  });

  it('ignores it on touch devices', () => {
    for (const graphics of GRAPHICS_OPTIONS) expect(renderScaleFor('1.5x', graphics, true), graphics).toBe(1);
  });
});

describe('supersampled pixel ratio', () => {
  it.each([
    ['ultra', 1, 1.5],
    ['ultra', 1.25, 1.875],
    ['ultra', 1.5, 2],
    ['ultra', 2, 2],
    ['low', 2, 1.5],
    ['medium', 2, 1.875],
    ['high', 2, 2],
  ])('on %s at dpr %s is %s', (name, dpr, ratio) => {
    expect(pixelRatioFor(TIERS[name], dpr, false, 1.5)).toBe(ratio);
  });

  it('never drops below the unscaled ratio, even for a cap above 2', () => {
    expect(pixelRatioFor({ pixelRatioCap: 3 }, 2.5, false, 1.5)).toBe(2.5);
  });

  it('changes nothing at scale 1, on any tier', () => {
    for (const name of TIER_ORDER) {
      const tier = TIERS[name];
      for (const touch of [false, true]) {
        const cap = touch ? tier.touchPixelRatioCap : tier.pixelRatioCap;
        for (const dpr of [0, 0.8, 1, 1.25, 1.5, 2, 3]) {
          expect(pixelRatioFor(tier, dpr, touch, 1)).toBe(Math.min(dpr || 1, cap));
          expect(pixelRatioFor(tier, dpr, touch)).toBe(Math.min(dpr || 1, cap));
        }
      }
    }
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
    expect(play(aq, gpu({ ultra: 20, high: 25, medium: 30, low: 40 }), 90).steps).toEqual(['high', 'medium', 'low']);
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

  it('ignores isolated huge frame spikes', () => {
    const aq = new AdaptiveQuality('high');
    let t = 0;
    // Hidden-tab returns and short stalls (up to three long frames in a row) between healthy frames are not counted.
    for (let i = 0; i < 600; i++) {
      const dt = i % 30 < 3 ? (i % 60 < 30 ? 1.5 : 0.25) : 1 / 60;
      t += dt;
      expect(aq.sample(dt, t)).toBeNull();
    }
    expect(aq.frames.every((dt) => dt < 0.25)).toBe(true);
    expect(aq.tier).toBe('high');
  });

  it('counts long frames that keep coming, clamped, until a normal frame ends the run', () => {
    const aq = new AdaptiveQuality('high');
    const feed = (...dts) => dts.forEach((dt, i) => aq.sample(dt, i));
    feed(0.4, 0.4, 0.4);
    expect(aq.frames).toEqual([]);
    feed(0.4, 0.25);
    expect(aq.frames).toEqual([0.25, 0.25]);
    feed(0.1, 0.4, 0.4, 0.4);
    expect(aq.frames).toEqual([0.25, 0.25, 0.1]);
  });

  it('steps down a machine so slow that every frame arrives clamped, and never mistakes it for a frame cap', () => {
    const aq = new AdaptiveQuality('high');
    expect(play(aq, capped(4), 120).steps).toEqual(['medium', 'low']);
    expect(aq.tier).toBe('low');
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

  it('returns to the starting tier and stays there when a frame cap, not the GPU, sets the frame rate', () => {
    for (const fps of [30, 48]) {
      const aq = new AdaptiveQuality('high', { startupGrace: 5 });
      const first = play(aq, capped(fps), 45);
      expect(first.steps).toEqual(['medium', 'low', 'high']);
      expect(play(aq, capped(fps), 60, first.t).steps).toEqual([]);
      expect(aq.tier).toBe('high');
    }
  });

  it('waits out the cooldown before and after stepping back up', () => {
    const aq = new AdaptiveQuality('high');
    let t = 0;
    const at = [];
    while (t < 40) {
      t += 1 / 30;
      const step = aq.sample(1 / 30, t);
      if (step) {
        aq.setTier(step);
        at.push(t);
      }
    }
    expect(at).toHaveLength(3);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(8);
  });

  it('stays down when lowering quality made the GPU at least 10% faster', () => {
    for (const table of [{ high: 30, medium: 36, low: 45 }, { high: 30, medium: 30, low: 60 }]) {
      const aq = new AdaptiveQuality('high');
      expect(play(aq, gpu(table), 120).steps).toEqual(['medium', 'low']);
      expect(aq.tier).toBe('low');
    }
  });

  it('forgets the starting point once a step down reached a healthy rate, so a later cap never climbs past it', () => {
    const aq = new AdaptiveQuality('high');
    const first = play(aq, gpu({ high: 40, medium: 60 }), 40);
    expect(first.steps).toEqual(['medium']);
    expect(play(aq, capped(30), 120, first.t).steps).toEqual(['low', 'medium']);
  });

  it('takes the baseline from the slow frames, not from the window that is still half fast', () => {
    const aq = new AdaptiveQuality('high');
    const fast = play(aq, capped(60), 10);
    expect(play(aq, gpu({ high: 40, medium: 42, low: 45 }), 90, fast.t).steps).toEqual(['medium', 'low']);
    expect(aq.tier).toBe('low');
  });

  it('after settling, starts again only when the frame rate falls well below the capped one', () => {
    const aq = new AdaptiveQuality('high');
    let { t } = play(aq, capped(30), 40);
    expect(aq.tier).toBe('high');
    const dip = play(aq, capped(25), 30, t);
    expect(dip.steps).toEqual([]);
    const drop = play(aq, gpu({ high: 18, medium: 21, low: 28 }), 90, dip.t);
    expect(drop.steps).toEqual(['medium', 'low']);
    expect(aq.tier).toBe('low');
  });

  it('measures the re-armed drop against its own baseline', () => {
    const aq = new AdaptiveQuality('high');
    const { t } = play(aq, capped(48), 40);
    expect(play(aq, capped(30), 90, t).steps).toEqual(['medium', 'low', 'high']);
  });

  it('forgets the baseline and the settled rate when the user changes tier or toggles auto', () => {
    // A user choice mid-way: the climb back goes to the tier they picked, not the old starting one.
    const picked = new AdaptiveQuality('high');
    const step = run(picked, 30, 10);
    picked.setTier(step.step);
    picked.setTier('ultra');
    expect(play(picked, capped(30), 60, step.t).steps).toEqual(['high', 'medium', 'low', 'ultra']);

    const settled = new AdaptiveQuality('high');
    let t = play(settled, capped(30), 40).t;
    settled.setEnabled(false);
    settled.setEnabled(true);
    expect(play(settled, capped(30), 40, t).steps).toEqual(['medium', 'low', 'high']);

    const other = new AdaptiveQuality('high');
    t = play(other, capped(30), 40).t;
    other.setTier('medium');
    expect(play(other, capped(30), 40, t).steps).toEqual(['low', 'medium']);
  });

  it('never moves a session that started on low', () => {
    const aq = new AdaptiveQuality('low');
    expect(play(aq, capped(30), 60).steps).toEqual([]);
    expect(aq.tier).toBe('low');
  });

  it('holds off during the startup grace period', () => {
    const aq = new AdaptiveQuality('high', { startupGrace: 5 });
    const { step, t } = run(aq, 20, 20);
    expect(step).toBe('medium');
    expect(t).toBeGreaterThanOrEqual(8);
  });
});

describe('anti-aliasing in the post chain', () => {
  it('multisamples the scene buffer only, disposing the other one so it is reallocated', () => {
    const composer = fakeComposer();
    multisampleSceneOnly(composer, 4);
    expect(composer.inputBuffer.samples).toBe(4);
    expect(composer.outputBuffer.samples).toBe(0);
    expect(composer.outputBuffer.disposed).toBe(1);
  });

  it('leaves both buffers single-sampled, and allocated, without MSAA', () => {
    const composer = fakeComposer();
    multisampleSceneOnly(composer, 0);
    expect(composer.inputBuffer.samples).toBe(0);
    expect(composer.outputBuffer.samples).toBe(0);
    expect(composer.outputBuffer.disposed).toBe(0);
  });

  it('holds across tier switches on the library composer, from the way its constructor leaves the buffers', () => {
    // The constructor gives both buffers the samples, and its setter then returns early for the same count.
    const composer = new EffectComposer(null, { frameBufferType: THREE.HalfFloatType, multisampling: 4 });
    for (const samples of [4, 0, 4]) {
      multisampleSceneOnly(composer, samples);
      expect(composer.inputBuffer.samples).toBe(samples);
      expect(composer.outputBuffer.samples).toBe(0);
    }
  });

  it('is applied by PostFX when it builds a tier and when the tier changes', () => {
    const fx = buildPostFx(TIERS.ultra);
    expect(fx.composer.inputBuffer.samples).toBe(4);
    expect(fx.composer.outputBuffer.samples).toBe(0);
    fx.applyTier(TIERS.high);
    expect(fx.composer.inputBuffer.samples).toBe(0);
    expect(fx.composer.outputBuffer.samples).toBe(0);
  });

  it('adds no constant chromatic aberration, which splits edges into coloured steps SMAA cannot smooth', () => {
    for (const tier of [TIERS.medium, TIERS.high, TIERS.ultra]) {
      expect(buildPostFx(tier).lens.uniforms.get('uAberration').value, tier.name).toBe(0);
    }
  });
});
