import * as THREE from 'three';
import {
  BlendFunction,
  BloomEffect,
  EffectComposer,
  EffectPass,
  GodRaysEffect,
  KernelSize,
  NoiseEffect,
  NormalPass,
  RenderPass,
  SMAAEffect,
  ShaderPass,
  SMAAPreset,
  SSAOEffect,
  VignetteEffect,
} from 'postprocessing';
import { AccentGradeEffect, LensDirtEffect, LensEffect, NeonToneMapEffect, createDirtTexture, createGradeEffect, createGradeLut } from './PostEffects.js';
import { setConeLook, setConeResolution } from './LightCones.js';

/**
 * Tone mapper and exposure. ACES Filmic won an A/B against AgX and Neutral: AgX lifts the blacks
 * and desaturates saturated colour (hazy, less contrast); ACES keeps deep blacks and punchy colour.
 * Its shoulder also keeps lit white walls below clipping. Exposure is tuned against the concept
 * image in docs/concepts/room-main.webp.
 */
export const TONE_EXPOSURE = 1.2;
/** How much of the hue-keeping tone curve is blended over plain ACES (see NeonToneMapEffect). */
export const TONE_KEEP = 0.8;

/**
 * Bloom picks its bright pixels by the *strongest colour channel* instead of Rec.709 luminance.
 * Saturated neon has a low luminance (a pure blue or red at HDR 2.0 is only ~0.4) and would never
 * clear the threshold, so lasers, plates and the trims did not glow at all; max-channel makes
 * every hue bloom evenly. The threshold sits above the brightest lit surface. The ceiling lamps' faces
 * are far above it but are skipped (zero alpha): they cover a large part of the screen, and if they
 * bloomed the whole frame would haze over and lose their slim frames.
 */
export const BLOOM_THRESHOLD = 1.7;
export function useValueThreshold(bloom) {
  const material = bloom.luminanceMaterial;
  // Zero alpha marks a surface that must not bloom (the ceiling lamps, see createMaterials).
  material.fragmentShader = material.fragmentShader.replace('float l=luminance(texel.rgb);', 'float l=max(texel.r,max(texel.g,texel.b))*step(0.5,texel.a);');
  material.needsUpdate = true;
}

/**
 * Run bloom's luminance pass at half resolution without losing thin neon lines: the full-resolution pass was
 * ~1.1 ms of pure bandwidth (half-float in and out) on an integrated GPU. The shader thresholds each of the four
 * full-resolution texels a half-resolution pixel covers and then averages them, so a 1-2 px bright line keeps
 * its energy exactly as it did when the threshold ran at full resolution and the mip chain averaged it down.
 */
export function useHalfResLuminance(bloom) {
  const pass = bloom.luminancePass;
  const material = pass.fullscreenMaterial;
  const start = material.fragmentShader.indexOf('varying vec2 vUv;void main()');
  if (start < 0) return false;
  material.fragmentShader =
    material.fragmentShader.slice(0, start) +
    `uniform vec2 uTexel;
varying vec2 vUv;
vec4 lumaTap(vec2 uv){vec4 t=texture2D(inputBuffer,uv);float l=max(t.r,max(t.g,t.b))*step(0.5,t.a);return t*smoothstep(threshold,threshold+smoothing,l);}
void main(){vec2 o=uTexel*0.5;gl_FragColor=(lumaTap(vUv+vec2(-o.x,-o.y))+lumaTap(vUv+vec2(o.x,-o.y))+lumaTap(vUv+vec2(-o.x,o.y))+lumaTap(vUv+vec2(o.x,o.y)))*0.25;}`;
  material.uniforms.uTexel = { value: new THREE.Vector2(1, 1) };
  material.needsUpdate = true;
  pass.resolution.scale = 0.5;
  pass.halfRes = true;
  return true;
}

/**
 * SMAA's edge detection compares neighbouring samples against 0.05-0.1, thresholds meant for display (sRGB) values, but
 * the buffer it reads here is linear, where dark edges differ by far less and were left jagged. Encode each sample
 * before the comparison. Only edge detection changes; the blending pass still works on the linear buffer.
 */
export function useSrgbEdgeDetection(smaa) {
  const material = smaa.edgeDetectionMaterial;
  const sample = /texture2D\(inputBuffer,(vUv\d?)\)\.rgb/g;
  const main = material.fragmentShader.indexOf('void main()');
  if (main < 0 || !material.fragmentShader.match(sample)) return false;
  material.fragmentShader = (
    material.fragmentShader.slice(0, main) +
    `#if EDGE_DETECTION_MODE != 0
vec3 edgeSample(vec2 uv){vec3 c=max(texture2D(inputBuffer,uv).rgb,0.0);return mix(1.055*pow(c,vec3(1.0/2.4))-0.055,c*12.92,vec3(lessThanEqual(c,vec3(0.0031308))));}
#endif
` +
    material.fragmentShader.slice(main).replace(sample, 'edgeSample($1)')
  );
  material.needsUpdate = true;
  return true;
}

/** Seconds-scale smoothing for the room accent tint: ~98% of the way after one second. */
const ACCENT_RATE = 4;
/** God ray fade rate (1/s): a room's rays swell in over about a second and fade out when you leave. */
const GOD_RAY_RATE = 2.2;

/**
 * God rays whose light source can be swapped per room and that skip all their work (the mask
 * render, blur and radial march) while no source is active.
 */
class SwitchableGodRays extends GodRaysEffect {
  update(renderer, inputBuffer, deltaTime) {
    if (this.active) super.update(renderer, inputBuffer, deltaTime);
  }
}

/**
 * Normal + depth pre-pass that skips anything that should not occlude: transparent meshes (glass,
 * Echo holograms, light cones), particles and lines. Hidden objects stay in the depth buffer only
 * if they wrote depth, so soft additive effects never darken their surroundings. It runs before
 * the main RenderPass, so its depth texture is what the light cones read for their soft fade
 * (the main pass's own depth cannot be sampled while it is being drawn into).
 */
export class SceneNormalPass extends NormalPass {
  constructor(scene, camera, options) {
    const renderTarget = new THREE.WebGLRenderTarget(1, 1, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthTexture: new THREE.DepthTexture(1, 1),
    });
    renderTarget.texture.name = 'NormalPass.Target';
    super(scene, camera, { ...options, renderTarget });
    this.scene = scene;
    this.hidden = [];
  }

  get depthTexture() {
    return this.renderTarget.depthTexture;
  }

  static skips(o) {
    if (o.isPoints || o.isSprite || o.isLine || o.userData.noAO) return true;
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
    // (NormalPass skips the shadow-map update; the main RenderPass draws the shadows with every caster visible.)
    super.render(renderer, inputBuffer, outputBuffer, deltaTime, stencilTest);
    for (const o of hidden) o.visible = true;
    hidden.length = 0;
  }
}

/**
 * A 4x4 box blur in one pass. Each of its four taps lands on the corner between four texels, so the linear filter
 * averages those for free: a third of the fetches of a two-pass blur, and one pass fewer.
 */
const aoBlurMaterial = () =>
  new THREE.ShaderMaterial({
    name: 'AOBlurMaterial',
    uniforms: { inputBuffer: new THREE.Uniform(null), texel: new THREE.Uniform(new THREE.Vector2()) },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = position.xy * 0.5 + 0.5;
        gl_Position = vec4(position.xy, 1.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D inputBuffer;
      uniform vec2 texel;
      varying vec2 vUv;
      void main() {
        gl_FragColor = 0.25 * (
          texture2D(inputBuffer, vUv + texel * vec2(-1.5, -1.5)) + texture2D(inputBuffer, vUv + texel * vec2(0.5, -1.5)) +
          texture2D(inputBuffer, vUv + texel * vec2(-1.5, 0.5)) + texture2D(inputBuffer, vUv + texel * vec2(0.5, 0.5)));
      }
    `,
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });

/**
 * SSAO with a small box blur on its buffer. The samples are randomly rotated per pixel and the library does not
 * smooth them; the speckle was invisible on dark surfaces and reads as dirt on white ones.
 */
export class SmoothSSAOEffect extends SSAOEffect {
  constructor(camera, normalBuffer, options) {
    super(camera, normalBuffer, options);
    this.blur = new ShaderPass(aoBlurMaterial());
    this.blurred = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
    this.blurred.texture.name = 'AO.Smoothed';
    this.uniforms.get('aoBuffer').value = this.blurred.texture;
  }

  update(renderer, inputBuffer, deltaTime) {
    super.update(renderer, inputBuffer, deltaTime);
    this.blur.render(renderer, this.renderTarget, this.blurred);
  }

  setSize(width, height) {
    super.setSize(width, height);
    const { width: w, height: h } = this.renderTarget;
    this.blur.fullscreenMaterial.uniforms.texel.value.set(1 / w, 1 / h);
    this.blurred.setSize(w, h);
  }

  initialize(renderer, alpha, frameBufferType) {
    super.initialize(renderer, alpha, frameBufferType);
    this.blur.initialize(renderer, alpha, THREE.UnsignedByteType);
  }
}

/** Tier `smaaPreset` name -> SMAA quality preset. */
const SMAA_PRESETS = {
  medium: SMAAPreset.MEDIUM,
  high: SMAAPreset.HIGH,
  ultra: SMAAPreset.ULTRA,
};

/**
 * Cinematic post-processing chain built on pmndrs `postprocessing`. Owned by Renderer.
 *
 *   [NormalPass] -> RenderPass -> EffectPass(lens/corruption, SSAO, bloom, god rays, lens dirt,
 *   tone map, LUT grade, accent tint, vignette, film grain) -> SMAA (last, after tone mapping)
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
    this.toneFx = null;
    this.exposure = 1;
    this.exposureTarget = 1;
    this.lens = null;
    this.accentFx = null;
    this.corruptOn = false;
    this.godRays = null;
    this.godRayMesh = null;
    this.godRayWant = null;
    this.godRayLevel = 0;
    this.godRayPower = 1;
    this.godRayPlaceholder = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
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

    // The depth pre-pass comes first so light cones drawn by the RenderPass can sample it.
    let normalPass = null;
    if (tier.ao !== 'off') {
      // The pre-pass depth is also what the light cones fade against: half resolution makes their soft edge slightly grainy
      // where they meet geometry, so Ultra keeps it at full resolution (+0.5 ms) while the AO itself stays at half.
      normalPass = new SceneNormalPass(scene, camera, { resolutionScale: tier.ao === 'half' && !tier.fullResDepth ? 0.5 : 1 });
      composer.addPass(normalPass);
    }
    composer.addPass(new RenderPass(scene, camera));

    const effects = [];

    this.lens = null;
    if (tier.name !== 'low') {
      // Small: against white walls a wider split draws red and blue fringes along every panel seam.
      this.lens = new LensEffect({ aberration: tier.filmFx ? 0.0015 : 0 });
      this.lens.corruptTarget = this.corruptOn ? 1 : 0;
      effects.push(this.lens);
    }

    if (tier.ao !== 'off') {
      const half = tier.ao === 'half';
      effects.push(
        new SmoothSSAOEffect(camera, normalPass.texture, {
          blendFunction: BlendFunction.MULTIPLY,
          samples: tier.aoSamples ?? (half ? 9 : 13),
          rings: 7,
          radius: 0.08,
          intensity: 3,
          bias: 0.02,
          fade: 0.05,
          minRadiusScale: 0.3,
          // Low on purpose: at 0.75 the occlusion switches itself off on bright surfaces, which here is everything.
          luminanceInfluence: 0.2,
          worldDistanceThreshold: 22,
          worldDistanceFalloff: 10,
          worldProximityThreshold: 0.35,
          worldProximityFalloff: 1.1,
          resolutionScale: half ? 0.5 : 1,
          // At full resolution the AO buffer matches the depth buffer, so the depth-aware upsample is pure overhead.
          depthAwareUpsampling: half,
        }),
      );
    }

    // `tier.bloom` null drops bloom (and the lens dirt that rides on it); only the debug bench ablates it.
    let bloom = null;
    if (tier.bloom) {
      bloom = new BloomEffect({
        mipmapBlur: true,
        luminanceThreshold: BLOOM_THRESHOLD,
        luminanceSmoothing: 0.35,
        intensity: 0.6,
        radius: 0.85,
        levels: tier.bloom.levels,
        resolutionScale: tier.bloom.resolutionScale,
      });
      useValueThreshold(bloom);
      if (tier.bloom.lumaHalf) useHalfResLuminance(bloom);
      effects.push(bloom);
    }
    this.bloom = bloom;

    this.godRays = null;
    if (tier.godRays) {
      this.godRays = new SwitchableGodRays(camera, this.godRayMesh ?? this.godRayPlaceholder, {
        blendFunction: BlendFunction.SCREEN,
        samples: tier.godRaySamples ?? 48,
        density: 0.95,
        decay: 0.94,
        weight: 0.22,
        exposure: 0.3,
        clampMax: 0.5,
        resolutionScale: tier.godRayScale ?? 0.5,
        kernelSize: KernelSize.SMALL,
      });
      this.godRays.active = false;
      this.godRays.blendMode.opacity.value = 0;
      effects.push(this.godRays);
    }

    if (tier.filmFx && bloom) {
      this.dirt ??= createDirtTexture();
      effects.push(new LensDirtEffect(bloom.texture, this.dirt));
    }

    this.toneFx = new NeonToneMapEffect({ exposure: TONE_EXPOSURE * this.exposure, keep: TONE_KEEP });
    effects.push(this.toneFx);
    effects.push(createGradeEffect(this.lut));
    this.accentFx = new AccentGradeEffect();
    this.accentFx.tint.copy(this.accent);
    effects.push(this.accentFx);
    effects.push(new VignetteEffect({ offset: 0.32, darkness: 0.3 }));

    if (tier.filmFx) {
      const noise = new NoiseEffect({ blendFunction: BlendFunction.SCREEN, premultiply: true });
      noise.blendMode.opacity.value = 0.04;
      effects.push(noise);
    }

    const main = new EffectPass(camera, ...effects);
    main.dithering = true;
    composer.addPass(main);

    if (tier.smaa) {
      const preset = SMAA_PRESETS[tier.smaaPreset] ?? SMAAPreset.MEDIUM;
      const edges = new SMAAEffect({ preset });
      useSrgbEdgeDetection(edges);
      const smaa = new EffectPass(camera, edges);
      smaa.dithering = true;
      composer.addPass(smaa);
    }

    const size = this.renderer.getSize(new THREE.Vector2());
    composer.setSize(size.x, size.y);
    this.syncBloomTexel();

    // Soft, animated light shafts (Medium+); the depth fade needs the pre-pass depth, so it is off without one.
    setConeLook({ soft: tier.atmosphere, depth: normalPass?.depthTexture ?? null, camera });
    this.syncConeResolution();
  }

  /** The cones' soft fade turns gl_FragCoord into a depth-texture UV with the drawing buffer size. */
  syncConeResolution() {
    const buffer = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    setConeResolution(buffer.x, buffer.y);
  }

  /** Live-apply a tier: rebuild the passes (cheap relative to a frame) and re-size them. */
  applyTier(tier) {
    if (tier === this.tier) return;
    this.tier = tier;
    this.build();
  }

  setSize(width, height) {
    this.composer.setSize(width, height);
    this.syncConeResolution();
    this.syncBloomTexel();
  }

  /** The half-resolution luminance shader reads four full-resolution texels: tell it the texel size of the input. */
  syncBloomTexel() {
    const uniform = this.bloom?.luminancePass?.halfRes ? this.bloom.luminancePass.fullscreenMaterial.uniforms.uTexel : null;
    if (!uniform) return;
    const buffer = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    uniform.value.set(1 / buffer.x, 1 / buffer.y);
  }

  /**
   * Shine god rays from `mesh` (a mask mesh from GodRaySources, or null for none). The old source
   * fades out before the new one swells in. Visually a no-op on tiers without god rays; the source
   * is remembered across tier switches.
   */
  setGodRaySource(mesh) {
    this.godRayWant = mesh;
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

  /** Ease the exposure to `multiplier` x the base exposure (the bright escape chamber runs hotter than a puzzle room). */
  setExposureBoost(multiplier) {
    this.exposureTarget = multiplier;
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
    this.exposure += (this.exposureTarget - this.exposure) * (1 - Math.exp(-ACCENT_RATE * dt));
    if (this.toneFx) this.toneFx.uniforms.get('uExposure').value = TONE_EXPOSURE * this.exposure;
    const rays = this.godRays;
    if (rays) {
      // Swap once the old source no longer shows: faded out, or unpowered (the ending's blackout), so that the escape
      // chamber's rays swell in as its power returns instead of after a long fade of rays nobody can see.
      if (this.godRayWant !== this.godRayMesh && this.godRayLevel * this.godRayPower < 0.01) {
        this.godRayMesh = this.godRayWant;
        this.godRayLevel = 0;
        if (this.godRayMesh) rays.lightSource = this.godRayMesh;
      }
      const want = this.godRayMesh && this.godRayMesh === this.godRayWant ? 1 : 0;
      this.godRayLevel += (want - this.godRayLevel) * (1 - Math.exp(-GOD_RAY_RATE * dt));
      rays.active = this.godRayMesh !== null && this.godRayLevel > 0.005;
      rays.blendMode.opacity.value = rays.active ? this.godRayLevel * this.godRayPower * (this.godRayMesh.userData.strength ?? 1) : 0;
    }
    this.composer.render(dt);
  }
}
