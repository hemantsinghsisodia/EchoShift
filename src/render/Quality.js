/** Graphics quality tiers, lowest to highest. */
export const TIER_ORDER = ['low', 'medium', 'high', 'ultra'];

/** Values accepted by the `graphics` setting: 'auto' plus every tier name. */
export const GRAPHICS_OPTIONS = ['auto', ...TIER_ORDER];

/** Values accepted by the `sharpness` setting: the normal resolution, or 1.5 times it, scaled down by the browser. */
export const SHARPNESS_OPTIONS = ['1x', '1.5x'];

/** Supersampling stops here: it costs GPU time fast, and at 2x the stair steps are already too small to see. */
const MAX_SCALED_PIXEL_RATIO = 2;

/**
 * Tier presets. Low matches the pre-tier touch build and high matches the pre-tier desktop
 * build. Post-processing (PostFX) consumes msaaSamples, smaa, smaaPreset, ao, filmFx, godRays and bloom; LightRig
 * consumes shadows (the spot pool is sized once at boot); `atmosphere` switches on the soft animated
 * light shafts, lit dust and height fog (Medium+); `physicalMaterials` (High+, boot-only) builds the
 * metals and blocks as MeshPhysicalMaterial with a clearcoat, `transmission` (Ultra, boot-only) makes the glass refractive, and
 * `planarFloor` (Ultra, live) adds the mirrored half-res floor reflection (see FloorReflector).
 * Every tier ends the chain with SMAA after tone mapping (`smaaPreset` picks its quality): MSAA resolves the HDR
 * buffer before tone mapping, so bright neon edges (>1) clip back to hard stairs and only a post-tonemap pass
 * smooths them. Ultra adds 4x MSAA (`msaaSamples`) for the thin geometry that one sample per pixel loses (vent
 * slats, slim lamp frames), on the scene buffer only (see multisampleSceneOnly): that costs ~3 ms at 1920x1080 on
 * an integrated GPU, against 9-11 ms with both composer buffers multisampled.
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
    msaaSamples: 4,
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

/**
 * Supersampling factor for the settings in use, 1 or 1.5. Only a fixed tier honours it: Auto would answer the lower
 * frame rate by lowering quality. Touch GPUs cannot spare more than twice the frame time.
 */
export function renderScaleFor(sharpness, graphics, touch) {
  return sharpness === '1.5x' && !touch && Object.hasOwn(TIERS, graphics) ? 1.5 : 1;
}

/**
 * Canvas pixel ratio for a tier: the device ratio clamped to the tier's cap (touch has its own cap), then multiplied by
 * the render scale up to the supersampling limit. The scale never takes it below the unscaled ratio.
 */
export function pixelRatioFor(tier, devicePixelRatio, touch, scale = 1) {
  const cap = touch ? tier.touchPixelRatioCap : tier.pixelRatioCap;
  const base = Math.min(devicePixelRatio || 1, cap);
  return Math.max(base, Math.min(base * scale, MAX_SCALED_PIXEL_RATIO));
}

/** The pixel ratio to use now and whether it differs from `prev` (devicePixelRatio, the tier cap or the scale moved). */
export function pixelRatioChange(prev, tier, devicePixelRatio, touch, scale = 1) {
  const ratio = pixelRatioFor(tier, devicePixelRatio, touch, scale);
  return { ratio, changed: ratio !== prev };
}

/** Frames at or above `maxDt` it takes in a row before they count: fewer are a stall, not the frame rate. */
const LONG_RUN = 4;
/** 'low' must be at least this much faster than the starting tier for the steps down to have been worth it. */
const MIN_GAIN = 1.1;
/** After settling on a capped frame rate, only falling under this share of it starts a new step down. */
const REARM_BELOW = 0.8;

/**
 * Watches frame times and suggests a lower tier after sustained low FPS. It steps down one tier
 * at a time, never below 'low', and waits out a cooldown after any change.
 *
 * A low frame rate is not always the GPU: a browser's energy saver (30 fps) or a 48 Hz display caps it whatever the
 * quality. So the tier and fps before the first step are remembered (the baseline), and if even 'low' is not about 10%
 * faster, it goes back to that tier (the only time it steps up) and settles there until the fps falls clearly below the
 * capped rate. It decides only at 'low' because vsync quantisation can hide a real gain between two tiers.
 *
 * A few frames at or above `maxDt` (tab hidden, a long stall) are ignored. More in a row are the real frame rate of a
 * very slow machine (FixedLoop clamps dt to 0.25) and count as `maxDt` each.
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
    this.longRun = 0;
    this.holdUntil = null;
    /** `{ tier, fps }` from before the first step down, until it is known whether stepping down helped. */
    this.baseline = null;
    /** The capped frame rate it gave up against, or null. */
    this.settledFps = null;
  }

  /**
   * Switch the tracked tier and restart the measuring window. A different tier is the user's choice and forgets what was
   * learned; the tier sample() just returned (the game applying it) keeps it.
   */
  setTier(tierName) {
    if (tierName !== this.tier) this.forget();
    this.tier = tierName;
    this.reset();
  }

  /** Auto mode on/off; toggling restarts measuring from scratch. */
  setEnabled(enabled) {
    this.enabled = enabled;
    this.forget();
    this.reset();
  }

  forget() {
    this.baseline = null;
    this.settledFps = null;
  }

  reset() {
    this.frames.length = 0;
    this.sum = 0;
    this.longRun = 0;
  }

  /** Feed one frame. Returns the tier name to change to, or null. */
  sample(dtSeconds, nowSeconds) {
    if (!this.enabled) return null;
    if (this.holdUntil === null) this.holdUntil = nowSeconds + this.startupGrace;
    if (nowSeconds < this.holdUntil) return null;
    if (!(dtSeconds > 0)) return null;
    let dt = dtSeconds;
    if (dt >= this.maxDt) {
      if (++this.longRun < LONG_RUN) return null;
      dt = this.maxDt;
    } else {
      this.longRun = 0;
    }

    this.frames.push(dt);
    this.sum += dt;
    while (this.frames.length > 1 && this.sum - this.frames[0] >= this.windowSeconds) {
      this.sum -= this.frames.shift();
    }
    if (this.sum < this.windowSeconds) return null;

    const fps = this.frames.length / this.sum;
    if (this.settledFps !== null) {
      if (fps >= this.settledFps * REARM_BELOW) return null;
      this.settledFps = null;
    }
    if (fps >= this.fpsThreshold) {
      this.baseline = null; // the last step was enough: nothing to undo later
      return null;
    }
    const index = TIER_ORDER.indexOf(this.tier);
    if (index > 0) {
      // A window that has only just crossed the threshold is still part fast frames: take its newest third if slower.
      this.baseline ??= { tier: this.tier, fps: Math.min(fps, this.recentFps(this.windowSeconds / 3)) };
      return this.change(TIER_ORDER[index - 1], nowSeconds);
    }

    const base = this.baseline;
    this.baseline = null;
    // Clamped frames hide how slow a machine under 8 fps really is (and no browser caps a visible page that low).
    if (!base || base.fps < 2 / this.maxDt || fps >= base.fps * MIN_GAIN) return null;
    this.settledFps = base.fps;
    return this.change(base.tier, nowSeconds);
  }

  /** Frame rate over the newest `seconds` of the window. */
  recentFps(seconds) {
    let sum = 0;
    let count = 0;
    while (count < this.frames.length && sum < seconds) sum += this.frames[this.frames.length - 1 - count++];
    return count / sum;
  }

  change(tierName, nowSeconds) {
    this.tier = tierName;
    this.reset();
    this.holdUntil = nowSeconds + this.cooldownSeconds;
    return tierName;
  }
}
