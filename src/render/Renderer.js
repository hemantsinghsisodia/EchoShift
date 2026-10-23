import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { isTouchDevice } from '../core/device.js';
import { pixelRatioFor, resolveTier } from './Quality.js';
import { PostFX, TONE_EXPOSURE } from './PostFX.js';

export const FOG_COLOR = 0x05060d;

/** WebGL renderer, scene, first-person camera and the cinematic post-processing chain (PostFX). */
export class Renderer {
  constructor(container, tier = resolveTier('auto', { touch: isTouchDevice() })) {
    this.touch = isTouchDevice();
    this.tier = tier;
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', stencil: false });
    this.pixelRatio = pixelRatioFor(tier, window.devicePixelRatio, this.touch);
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    // Tone mapping runs inside PostFX (the renderer only supplies the exposure uniform).
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = TONE_EXPOSURE;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);
    this.canvas = this.renderer.domElement;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(FOG_COLOR);
    this.scene.fog = new THREE.FogExp2(FOG_COLOR, 0.03);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.3;
    pmrem.dispose();

    this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.05, 160);
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera);

    this.post = new PostFX(this.renderer, this.scene, this.camera, tier);

    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.post.setSize(w, h);
  }

  /** Live-apply a tier: pixel ratio and the post-processing chain (MSAA, SMAA, SSAO, bloom). Textures and decor are boot-only. */
  applyTier(tier) {
    this.tier = tier;
    const ratio = pixelRatioFor(tier, window.devicePixelRatio, this.touch);
    if (ratio !== this.pixelRatio) {
      this.pixelRatio = ratio;
      this.renderer.setPixelRatio(ratio);
    }
    this.post.applyTier(tier);
    this.post.setSize(window.innerWidth, window.innerHeight);
  }

  /** Ease the colour grade toward a room's accent colour. */
  setRoomAccent(color) {
    this.post.setRoomAccent(color);
  }

  /** Start/stop the GPU corruption glitch. Returns false on Low, where the CSS filter is used instead. */
  setCorrupt(on) {
    return this.post.setCorrupt(on);
  }

  render(dt = 1 / 60) {
    this.post.render(dt);
  }

  get info() {
    return this.renderer.info;
  }
}
