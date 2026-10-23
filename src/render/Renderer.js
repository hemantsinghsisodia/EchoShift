import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { isTouchDevice } from '../core/device.js';
import { pixelRatioFor, resolveTier } from './Quality.js';

export const FOG_COLOR = 0x05060d;

/** WebGL renderer, scene, first-person camera and the HDR bloom post-processing chain. */
export class Renderer {
  constructor(container, tier = resolveTier('auto', { touch: isTouchDevice() })) {
    this.touch = isTouchDevice();
    this.tier = tier;
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', stencil: false });
    this.pixelRatio = pixelRatioFor(tier, window.devicePixelRatio, this.touch);
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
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

    const target = new THREE.WebGLRenderTarget(window.innerWidth, window.innerHeight, { type: THREE.HalfFloatType, samples: tier.msaaSamples });
    this.composer = new EffectComposer(this.renderer, target);
    this.composer.setPixelRatio(this.pixelRatio);
    this.composer.setSize(window.innerWidth, window.innerHeight);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.7, 0.35, 0.9);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.sizeBloom();

    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.sizeBloom();
  }

  /** Bloom runs at a fraction of the drawing buffer (the composer sizes every pass at full res). */
  sizeBloom() {
    const scale = this.tier.bloom.resolutionScale * this.pixelRatio;
    this.bloom.setSize(Math.max(1, window.innerWidth * scale), Math.max(1, window.innerHeight * scale));
  }

  /** Live-apply a tier: pixel ratio and bloom resolution. MSAA, textures and decor are boot-only. */
  applyTier(tier) {
    this.tier = tier;
    const ratio = pixelRatioFor(tier, window.devicePixelRatio, this.touch);
    if (ratio !== this.pixelRatio) {
      this.pixelRatio = ratio;
      this.renderer.setPixelRatio(ratio);
      this.composer.setPixelRatio(ratio);
    }
    this.sizeBloom();
  }

  render() {
    this.composer.render();
  }

  get info() {
    return this.renderer.info;
  }
}
