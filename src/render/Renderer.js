import * as THREE from 'three';
import { isTouchDevice } from '../core/device.js';
import { pixelRatioFor, pixelRatioChange, resolveTier } from './Quality.js';
import { PostFX, TONE_EXPOSURE } from './PostFX.js';
import { LabEnvironment } from './LabEnvironment.js';
import { HeightFog } from './HeightFog.js';
import { FloorReflector, NO_REFLECTION_LAYER } from './FloorReflector.js';
import { setLineViewHeight } from './LineWiden.js';

/** Pale warm haze: distance softens toward the walls' own colour. */
export const FOG_COLOR = 0xd9dad8;
const FOG_DENSITY = 0.008;

/** WebGL renderer, scene, first-person camera and the cinematic post-processing chain (PostFX). */
export class Renderer {
  constructor(container, tier = resolveTier('auto', { touch: isTouchDevice() }), { renderScale = 1 } = {}) {
    this.touch = isTouchDevice();
    this.tier = tier;
    /** Supersampling factor on top of the tier's pixel ratio (the Sharpness setting, see renderScaleFor). */
    this.renderScale = renderScale;
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', stencil: false });
    this.pixelRatio = pixelRatioFor(tier, window.devicePixelRatio, this.touch, this.renderScale);
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    // Tone mapping runs inside PostFX (the renderer only supplies the exposure uniform).
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = TONE_EXPOSURE;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // The refraction buffer behind transmissive glass (Ultra) only needs to be soft.
    this.renderer.transmissionResolutionScale = 0.5;
    container.appendChild(this.renderer.domElement);
    this.canvas = this.renderer.domElement;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(FOG_COLOR);
    // Denser near the floor on atmosphere tiers (Medium+); strength 0 is the plain exponential fog.
    this.scene.fog = new HeightFog(FOG_COLOR, FOG_DENSITY, tier.atmosphere ? 1 : 0);

    // Shadow maps exist only on tiers that ask for them. PCFSoftShadowMap was removed in three r184+;
    // PCFShadowMap is the soft (Vogel-disk filtered) variant, softened further by light.shadow.radius.
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.enabled = tier.shadows.count > 0;

    // Reflection environment: baked per room from the room's accent colour (see setRoomAccent).
    this.labEnv = new LabEnvironment(this.renderer, this.scene);

    this.drawSize = new THREE.Vector2();
    this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.05, 160);
    this.camera.rotation.order = 'YXZ';
    // Objects on this layer (floors, light cones, particles) are skipped by the floor reflection's mirrored camera.
    this.camera.layers.enable(NO_REFLECTION_LAYER);
    this.scene.add(this.camera);

    this.post = new PostFX(this.renderer, this.scene, this.camera, tier);

    // Ultra: mirrored half-res floor reflection, sampled by the floor material (see SceneView).
    this.floorReflector = new FloorReflector();
    this.floorReflector.setEnabled(tier.planarFloor);
    this.syncReflectionSize();

    this.pixelRatioListeners = [];
    window.addEventListener('resize', () => this.resize());
    this.watchDevicePixelRatio();
  }

  /** Subscribe to pixel-ratio changes (anything sized in device pixels, e.g. point sprites, must follow). */
  onPixelRatioChange(fn) {
    this.pixelRatioListeners.push(fn);
  }

  /**
   * devicePixelRatio can change without a resize event (dragging the window to a monitor with a
   * different scale keeps the CSS size). A `resolution` media query only matches one value, so it
   * re-arms itself for the new ratio each time it fires. No-op where matchMedia is missing.
   */
  watchDevicePixelRatio() {
    if (typeof window.matchMedia !== 'function') return;
    const arm = () => {
      const mql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      if (!mql || typeof mql.addEventListener !== 'function') return;
      mql.addEventListener('change', () => {
        arm();
        this.resize();
      }, { once: true });
    };
    arm();
  }

  /**
   * Re-derive the canvas pixel ratio from the current devicePixelRatio, tier cap and render scale. When it moved,
   * resizes the renderer, the post chain and the reflection (the drawing buffer follows the ratio).
   * Returns whether it changed.
   */
  syncPixelRatio() {
    const { ratio, changed } = pixelRatioChange(this.pixelRatio, this.tier, window.devicePixelRatio, this.touch, this.renderScale);
    if (!changed) return false;
    this.pixelRatio = ratio;
    this.renderer.setPixelRatio(ratio);
    for (const fn of this.pixelRatioListeners) fn(ratio);
    this.applySize();
    return true;
  }

  /** Live-apply the supersampling factor; everything sized in device pixels follows through syncPixelRatio. */
  setRenderScale(scale) {
    this.renderScale = scale;
    this.syncPixelRatio();
  }

  resize() {
    if (!this.syncPixelRatio()) this.applySize();
  }

  /** Push the window size to the camera, renderer, post chain and floor reflection (all in CSS px). */
  applySize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.post.setSize(w, h);
    this.syncReflectionSize();
  }

  syncReflectionSize() {
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    this.floorReflector.setSize(size.x, size.y);
  }

  /** Live-apply a tier: pixel ratio and the post-processing chain (MSAA, SMAA, SSAO, bloom). Textures and decor are boot-only. */
  applyTier(tier) {
    this.tier = tier;
    this.syncPixelRatio();
    this.post.applyTier(tier);
    this.post.setSize(window.innerWidth, window.innerHeight);
    this.floorReflector.setEnabled(tier.planarFloor);
    this.syncReflectionSize();
    this.scene.fog.strength = tier.atmosphere ? 1 : 0;
  }

  /** Ease the colour grade toward a room's accent colour and re-bake the reflection environment for it. */
  setRoomAccent(color) {
    this.post.setRoomAccent(color);
    this.labEnv.setAccent(color);
  }

  /**
   * Turn shadow rendering on/off (a live tier change). The shadowMap flag is baked into every
   * shader, so materials are flagged for a lazy recompile when it flips.
   */
  setShadows(enabled) {
    if (this.renderer.shadowMap.enabled === enabled) return;
    this.renderer.shadowMap.enabled = enabled;
    this.scene.traverse((o) => {
      if (!o.material) return;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) m.needsUpdate = true;
    });
  }

  /** Shine god rays from a mask mesh (or null); only drawn on tiers with god rays. */
  setGodRaySource(mesh) {
    this.post.setGodRaySource(mesh);
  }

  /** Start/stop the GPU corruption glitch. Returns false on Low, where the CSS filter is used instead. */
  setCorrupt(on) {
    return this.post.setCorrupt(on);
  }

  render(dt = 1 / 60) {
    this.floorReflector.render(this.renderer, this.scene, this.camera);
    // Thin neon/conduit lines widen to ~1 px of the buffer they are drawn into: the (full-size) main scene pass from here on.
    setLineViewHeight(this.renderer.getDrawingBufferSize(this.drawSize).y);
    this.post.render(dt);
  }

  /** Builds the programs of an object that is not in the scene, as if it were, for the buffer the scene is drawn into. */
  compileAside(object) {
    const previous = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(this.post.composer.inputBuffer);
    try {
      this.renderer.compile(object, this.camera, this.scene);
    } finally {
      this.renderer.setRenderTarget(previous);
    }
  }

  get info() {
    return this.renderer.info;
  }
}
