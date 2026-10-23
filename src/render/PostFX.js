import * as THREE from 'three';
import {
  BlendFunction,
  BloomEffect,
  EffectComposer,
  EffectPass,
  LUT3DEffect,
  NoiseEffect,
  NormalPass,
  RenderPass,
  SMAAEffect,
  SMAAPreset,
  SSAOEffect,
  ToneMappingEffect,
  ToneMappingMode,
  VignetteEffect,
} from 'postprocessing';
import { AccentGradeEffect, LensDirtEffect, LensEffect, createDirtTexture, createGradeLut } from './PostEffects.js';

/**
 * Tone mapper and exposure. ACES Filmic won an A/B against AgX and Neutral: AgX lifts the blacks
 * and desaturates the blue neon (hazy, less contrast); ACES keeps deep blacks and punchy colour,
 * like the pre-PostFX look. Exposure is tuned so mid-tones match the old frame brightness.
 */
export const TONE_MODE = ToneMappingMode.ACES_FILMIC;
export const TONE_EXPOSURE = 1.2;

/** Seconds-scale smoothing for the room accent tint: ~98% of the way after one second. */
const ACCENT_RATE = 4;

/**
 * Normal pass that skips anything that should not occlude: transparent meshes (glass, Echo
 * holograms, light cones), particles and lines. Hidden objects stay in the depth buffer only if
 * they wrote depth, so soft additive effects never darken their surroundings.
 */
class SceneNormalPass extends NormalPass {
  constructor(scene, camera, options) {
    super(scene, camera, options);
    this.scene = scene;
    this.hidden = [];
  }

  static skips(o) {
    if (o.isPoints || o.isSprite || o.isLine) return true;
    const m = o.material;
    if (!m) return false;
    return Array.isArray(m) ? m.some((x) => x.transparent) : m.transparent === true;
  }

  render(renderer, inputBuffer, outputBuffer, deltaTime, stencilTest) {
    const hidden = this.hidden;
    this.scene.traverseVisible((o) => {
      if (SceneNormalPass.skips(o)) {
        o.visible = false;
        hidden.push(o);
      }
    });
    // The main RenderPass already drew this frame's shadow maps; don't redraw them for the override-material pass.
    const shadowMap = renderer.shadowMap;
    const autoUpdate = shadowMap.autoUpdate;
    shadowMap.autoUpdate = false;
    super.render(renderer, inputBuffer, outputBuffer, deltaTime, stencilTest);
    shadowMap.autoUpdate = autoUpdate;
    for (const o of hidden) o.visible = true;
    hidden.length = 0;
  }
}

/**
 * Cinematic post-processing chain built on pmndrs `postprocessing`. Owned by Renderer.
 *
 *   RenderPass -> [NormalPass] -> EffectPass(lens/corruption, SSAO, bloom, lens dirt, tone map,
 *   LUT grade, accent tint, vignette, film grain) -> [SMAA]
 *
 * Which effects exist depends on the quality tier; `applyTier` rebuilds the passes live.
 * Emissives are unlit HDR colours (>1) so they clear the bloom luminance threshold.
 */
export class PostFX {
  constructor(renderer, scene, camera, tier) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.tier = tier;
    this.composer = new EffectComposer(renderer, {
      frameBufferType: THREE.HalfFloatType,
      multisampling: tier.msaaSamples,
    });
    this.lut = createGradeLut(32);
    this.dirt = null;
    this.accent = new THREE.Color(1, 1, 1);
    this.accentTarget = new THREE.Color(1, 1, 1);
    this.accentSet = false;
    this.lens = null;
    this.accentFx = null;
    this.corruptOn = false;
    this.build();
  }

  /** True when corruption is drawn by the GPU effect (Medium+); Low falls back to the CSS filter. */
  get gpuCorruption() {
    return this.lens !== null;
  }

  disposePasses() {
    const passes = this.composer.passes.slice();
    this.composer.removeAllPasses();
    for (const pass of passes) pass.dispose();
  }

  /** (Re)create the pass list for the current tier. */
  build() {
    const tier = this.tier;
    const { composer, scene, camera } = this;
    this.disposePasses();
    composer.multisampling = tier.msaaSamples;

    composer.addPass(new RenderPass(scene, camera));

    const effects = [];

    this.lens = null;
    if (tier.name !== 'low') {
      this.lens = new LensEffect({ aberration: tier.filmFx ? 0.005 : 0 });
      this.lens.corruptTarget = this.corruptOn ? 1 : 0;
      effects.push(this.lens);
    }

    if (tier.ao !== 'off') {
      const half = tier.ao === 'half';
      const normalPass = new SceneNormalPass(scene, camera, { resolutionScale: half ? 0.5 : 1 });
      composer.addPass(normalPass);
      effects.push(
        new SSAOEffect(camera, normalPass.texture, {
          blendFunction: BlendFunction.MULTIPLY,
          samples: half ? 9 : 13,
          rings: 7,
          radius: 0.07,
          intensity: 3,
          bias: 0.02,
          fade: 0.05,
          minRadiusScale: 0.3,
          luminanceInfluence: 0.75,
          worldDistanceThreshold: 22,
          worldDistanceFalloff: 10,
          worldProximityThreshold: 0.35,
          worldProximityFalloff: 1.1,
          resolutionScale: half ? 0.5 : 1,
        }),
      );
    }

    const bloom = new BloomEffect({
      mipmapBlur: true,
      luminanceThreshold: 0.85,
      luminanceSmoothing: 0.1,
      intensity: 1.3,
      radius: 0.85,
      levels: tier.bloom.levels,
      resolutionScale: tier.bloom.resolutionScale,
    });
    effects.push(bloom);

    if (tier.filmFx) {
      this.dirt ??= createDirtTexture();
      effects.push(new LensDirtEffect(bloom.texture, this.dirt));
    }

    effects.push(new ToneMappingEffect({ mode: TONE_MODE }));
    effects.push(new LUT3DEffect(this.lut));
    this.accentFx = new AccentGradeEffect();
    this.accentFx.tint.copy(this.accent);
    effects.push(this.accentFx);
    effects.push(new VignetteEffect({ offset: 0.32, darkness: 0.62 }));

    if (tier.filmFx) {
      const noise = new NoiseEffect({ blendFunction: BlendFunction.SCREEN, premultiply: true });
      noise.blendMode.opacity.value = 0.1;
      effects.push(noise);
    }

    const main = new EffectPass(camera, ...effects);
    main.dithering = true;
    composer.addPass(main);

    if (tier.smaa) {
      const smaa = new EffectPass(camera, new SMAAEffect({ preset: SMAAPreset.MEDIUM }));
      smaa.dithering = true;
      composer.addPass(smaa);
    }

    const size = this.renderer.getSize(new THREE.Vector2());
    composer.setSize(size.x, size.y);
  }

  /** Live-apply a tier: rebuild the passes (cheap relative to a frame) and re-size them. */
  applyTier(tier) {
    if (tier === this.tier) return;
    this.tier = tier;
    this.build();
  }

  setSize(width, height) {
    this.composer.setSize(width, height);
  }

  /** Ease the colour grade toward a room's accent colour (hex or THREE.Color); the first call snaps. */
  setRoomAccent(color) {
    const c = new THREE.Color(color);
    const peak = Math.max(c.r, c.g, c.b, 1e-4);
    this.accentTarget.setRGB(c.r / peak, c.g / peak, c.b / peak);
    if (!this.accentSet) {
      this.accent.copy(this.accentTarget);
      this.accentSet = true;
    }
  }

  /** Start or stop the corruption glitch. Returns false when the GPU effect is unavailable (Low). */
  setCorrupt(on) {
    this.corruptOn = on;
    if (!this.lens) return false;
    this.lens.corruptTarget = on ? 1 : 0;
    return true;
  }

  render(dt) {
    this.accent.lerp(this.accentTarget, 1 - Math.exp(-ACCENT_RATE * dt));
    if (this.accentFx) this.accentFx.tint.copy(this.accent);
    this.composer.render(dt);
  }
}
