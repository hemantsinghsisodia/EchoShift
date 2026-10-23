/** Graphics quality tiers, lowest to highest. */
export const TIER_ORDER = ['low', 'medium', 'high', 'ultra'];

/** Values accepted by the `graphics` setting: 'auto' plus every tier name. */
export const GRAPHICS_OPTIONS = ['auto', ...TIER_ORDER];

/**
 * Tier presets. Low matches the pre-tier touch build and high matches the pre-tier desktop
 * build. Post-processing (PostFX) consumes msaaSamples, smaa, smaaPreset, ao, filmFx, godRays and bloom; LightRig
 * consumes shadows (the spot pool is sized once at boot); `atmosphere` switches on the soft animated
 * light shafts, lit dust and height fog (Medium+); `physicalMaterials` (High+, boot-only) builds the
 * metals and blocks as MeshPhysicalMaterial with a clearcoat, `transmission` (Ultra, boot-only) makes the glass refractive, and
 * `planarFloor` (Ultra, live) adds the mirrored half-res floor reflection (see FloorReflector).
 * Every tier ends the chain with SMAA after tone mapping (`smaaPreset` picks its quality): MSAA resolves the HDR
 * buffer before tone mapping, so bright neon edges (>1) clip back to hard stairs and only a post-tonemap pass
 * smooths them. No tier uses MSAA any more (`msaaSamples` stays a knob): on an integrated GPU 4x MSAA on the
 * half-float HDR buffer cost 9-13 ms/frame at 1920x912 for almost no visible gain over SMAA.
 * `aoSamples` (optional) sets the SSAO tap count, `godRayScale` / `godRaySamples` (optional) the god-ray buffer scale and march length,
 * `fullResDepth` (Ultra) keeps the normal/depth pre-pass at full resolution under half-res AO (the cones' soft fade reads it),
 * `wallClearcoat` the wall clear coat (boot-only; 0 makes walls plain standard material, which is a good chunk cheaper per pixel),
 * `anisotropy` the surface-texture filtering (boot-only).
 * `legacy` maps to the old 'low'|'high' strings; textureSize and decorDensity are boot-only.
 */
export const TIERS = Object.freeze({
  low: Object.freeze({
    name: 'low',
    legacy: 'low',
    pixelRatioCap: 1,
    touchPixelRatioCap: 1.75,
    msaaSamples: 0,
    smaa: true,
    smaaPreset: 'medium',
    bloom: Object.freeze({ resolutionScale: 0.5, levels: 4, lumaHalf: true }),
    ao: 'off',
    shadows: Object.freeze({ count: 0, mapSize: 0 }),
    godRays: false,
    atmosphere: false,
    filmFx: false,
    textureSize: '512',
    decorDensity: 0.6,
    fxBudget: 'low',
    wallClearcoat: 0,
    anisotropy: 2,
    planarFloor: false,
    physicalMaterials: false,
    transmission: false,
  }),
  medium: Object.freeze({
    name: 'medium',
    legacy: 'high',
    pixelRatioCap: 1.25,
    touchPixelRatioCap: 1.75,
    msaaSamples: 0,
    smaa: true,
    smaaPreset: 'medium',
    bloom: Object.freeze({ resolutionScale: 0.75, levels: 5, lumaHalf: true }),
    ao: 'half',
    shadows: Object.freeze({ count: 0, mapSize: 0 }),
    godRays: false,
    atmosphere: true,
    filmFx: false,
    textureSize: '1k',
    decorDensity: 1,
    fxBudget: 'high',
    wallClearcoat: 0,
    anisotropy: 4,
    planarFloor: false,
    physicalMaterials: false,
    transmission: false,
  }),
  high: Object.freeze({
    name: 'high',
    legacy: 'high',
    pixelRatioCap: 1.5,
    touchPixelRatioCap: 1.75,
    msaaSamples: 0,
    smaa: true,
    smaaPreset: 'high',
    bloom: Object.freeze({ resolutionScale: 1, levels: 5, lumaHalf: true }),
    ao: 'half',
    aoSamples: 13,
    shadows: Object.freeze({ count: 1, mapSize: 1024 }),
    godRays: true,
    godRayScale: 0.35,
    godRaySamples: 32,
    atmosphere: true,
    filmFx: true,
    textureSize: '1k',
    decorDensity: 1,
    fxBudget: 'high',
    wallClearcoat: 0,
    anisotropy: 4,
    planarFloor: false,
    physicalMaterials: true,
    transmission: false,
  }),
  ultra: Object.freeze({
    name: 'ultra',
    legacy: 'high',
    pixelRatioCap: 2,
    touchPixelRatioCap: 1.75,
    msaaSamples: 0,
    smaa: true,
    smaaPreset: 'ultra',
    bloom: Object.freeze({ resolutionScale: 1, levels: 6, lumaHalf: true }),
    ao: 'half',
    aoSamples: 16,
    fullResDepth: true,
    // 2x1024 is visually identical to 2x2048 behind the PCF blur (radius 3) and costs 1.3 ms instead of 5.7 ms on an integrated GPU.
    shadows: Object.freeze({ count: 2, mapSize: 1024 }),
    godRays: true,
    atmosphere: true,
    filmFx: true,
    textureSize: '1k',
    decorDensity: 1,
    fxBudget: 'high',
    wallClearcoat: 0.25,
    anisotropy: 8,
    planarFloor: true,
    physicalMaterials: true,
    transmission: true,
  }),
});

/** Tier object for a `graphics` setting. 'auto' (or anything unknown) is low on touch, else high. */
export function resolveTier(setting, { touch = false } = {}) {
  if (Object.hasOwn(TIERS, setting)) return TIERS[setting];
  return touch ? TIERS.low : TIERS.high;
}

/** Canvas pixel ratio for a tier: the device ratio clamped to the tier's cap (touch has its own cap). */
export function pixelRatioFor(tier, devicePixelRatio, touch) {
  const cap = touch ? tier.touchPixelRatioCap : tier.pixelRatioCap;
  return Math.min(devicePixelRatio || 1, cap);
}

/** The pixel ratio to use now and whether it differs from `prev` (devicePixelRatio or the tier cap moved). */
export function pixelRatioChange(prev, tier, devicePixelRatio, touch) {
  const ratio = pixelRatioFor(tier, devicePixelRatio, touch);
  return { ratio, changed: ratio !== prev };
}

/**
 * Watches frame times and suggests a lower tier after sustained low FPS. It only ever steps
 * down, one tier at a time, never below 'low', and waits out a cooldown after any change.
 * Frames at or above `maxDt` (tab hidden, long stalls; FixedLoop clamps dt to 0.25) are ignored.
 */
export class AdaptiveQuality {
  constructor(tierName = 'high', {
    enabled = true,
    fpsThreshold = 50,
    windowSeconds = 3,
    cooldownSeconds = 8,
    startupGrace = 0,
    maxDt = 0.25,
  } = {}) {
    this.tier = tierName;
    this.enabled = enabled;
    this.fpsThreshold = fpsThreshold;
    this.windowSeconds = windowSeconds;
    this.cooldownSeconds = cooldownSeconds;
    this.startupGrace = startupGrace;
    this.maxDt = maxDt;
    this.frames = [];
    this.sum = 0;
    this.holdUntil = null;
  }

  /** Switch the tracked tier (user choice or applied step) and restart the measuring window. */
  setTier(tierName) {
    this.tier = tierName;
    this.reset();
  }

  /** Auto mode on/off; toggling restarts the measuring window. */
  setEnabled(enabled) {
    this.enabled = enabled;
    this.reset();
  }

  reset() {
    this.frames.length = 0;
    this.sum = 0;
  }

  /** Feed one frame. Returns the tier name to step down to, or null. */
  sample(dtSeconds, nowSeconds) {
    if (!this.enabled) return null;
    if (this.holdUntil === null) this.holdUntil = nowSeconds + this.startupGrace;
    if (nowSeconds < this.holdUntil) return null;
    if (!(dtSeconds > 0) || dtSeconds >= this.maxDt) return null;

    this.frames.push(dtSeconds);
    this.sum += dtSeconds;
    while (this.frames.length > 1 && this.sum - this.frames[0] >= this.windowSeconds) {
      this.sum -= this.frames.shift();
    }
    if (this.sum < this.windowSeconds) return null;

    const fps = this.frames.length / this.sum;
    if (fps >= this.fpsThreshold) return null;
    const index = TIER_ORDER.indexOf(this.tier);
    if (index <= 0) return null;

    this.tier = TIER_ORDER[index - 1];
    this.reset();
    this.holdUntil = nowSeconds + this.cooldownSeconds;
    return this.tier;
  }
}
