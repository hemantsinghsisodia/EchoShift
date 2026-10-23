import * as THREE from 'three';
import { COLORS } from '../core/config.js';

/** Image-based-lighting strength. Tuned so metals pick up neon without washing the lab out. */
export const ENV_INTENSITY = 0.75;

const SIZE_X = 24;
const SIZE_Y = 8;
const SIZE_Z = 24;

/** HDR emissive plane for the environment scene (values > 1 survive the half-float PMREM). */
function emitter(color, intensity, w, h) {
  const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(intensity), side: THREE.DoubleSide });
  return new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
}

/**
 * Builds a tiny procedural "lab interior" - a dark box with neon strips in the room's accent
 * colour, a second accent strip and cool white ceiling panels - used only to bake reflections.
 */
function buildEnvScene(accent, secondary) {
  const scene = new THREE.Scene();
  // Neutral cool-grey ambient that leans toward the accent, so a white room reads white and a blue one blue.
  const ambient = new THREE.Color(0x12141c).lerp(accent.clone().multiplyScalar(0.2), 0.4);
  const soft = new THREE.Color(0xc4cad8).lerp(accent, 0.3);
  const shell = new THREE.Mesh(
    new THREE.BoxGeometry(SIZE_X, SIZE_Y, SIZE_Z),
    new THREE.MeshBasicMaterial({ color: ambient, side: THREE.BackSide }),
  );
  scene.add(shell);

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(SIZE_X, SIZE_Z), new THREE.MeshBasicMaterial({ color: 0x05060c }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -SIZE_Y / 2 + 0.01;
  scene.add(floor);

  const hx = SIZE_X / 2 - 0.02;
  const hz = SIZE_Z / 2 - 0.02;
  const walls = [
    // [x, z, rotY, width]
    [0, -hz, 0, SIZE_X],
    [0, hz, Math.PI, SIZE_X],
    [-hx, 0, Math.PI / 2, SIZE_Z],
    [hx, 0, -Math.PI / 2, SIZE_Z],
  ];
  walls.forEach(([x, z, rot, width], i) => {
    // Broad soft wall panel: gives walls and doors a gentle sheen instead of a flat black reflection.
    const panelSoft = emitter(soft, 1.0, width * 0.7, 3.2);
    panelSoft.position.set(x, 0.4, z);
    panelSoft.rotation.y = rot;
    scene.add(panelSoft);
    // A bright accent band at eye level and a fainter secondary band lower down, per wall.
    const band = emitter(accent, i % 2 ? 2.6 : 3.4, width * 0.8, 0.28);
    band.position.set(x, -0.6, z);
    band.rotation.y = rot;
    scene.add(band);
    const low = emitter(secondary, 1.5, width * 0.55, 0.14);
    low.position.set(x, -2.6, z);
    low.rotation.y = rot;
    scene.add(low);
    const high = emitter(accent, 1.8, width * 0.5, 0.1);
    high.position.set(x, 2.4, z);
    high.rotation.y = rot;
    scene.add(high);
  });

  const sky = emitter(soft, 0.4, SIZE_X * 0.9, SIZE_Z * 0.9);
  sky.rotation.x = Math.PI / 2;
  sky.position.set(0, SIZE_Y / 2 - 0.05, 0);
  scene.add(sky);

  // Cool white ceiling panels in a loose grid, with an accent-tinted pair above the middle.
  const white = new THREE.Color(COLORS.white);
  for (const px of [-6, 0, 6]) {
    for (const pz of [-6, 0, 6]) {
      const panel = emitter(white, px === 0 && pz === 0 ? 6 : 7.5, 4, 1.1);
      panel.rotation.x = Math.PI / 2;
      panel.position.set(px, SIZE_Y / 2 - 0.02, pz);
      scene.add(panel);
    }
  }
  const spine = emitter(accent, 2.6, 0.5, SIZE_Z * 0.7);
  spine.rotation.x = Math.PI / 2;
  spine.position.set(0, SIZE_Y / 2 - 0.03, 0);
  scene.add(spine);
  return scene;
}

function disposeScene(scene) {
  scene.traverse((o) => {
    o.geometry?.dispose();
    o.material?.dispose();
  });
}

/**
 * Per-room reflection environment. `setAccent` bakes a fresh PMREM (a few hundred microseconds
 * of GPU work, once per room) and swaps it into `scene.environment`, disposing the previous one.
 */
export class LabEnvironment {
  constructor(renderer, scene, intensity = ENV_INTENSITY) {
    this.scene = scene;
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.target = null;
    this.key = null;
    this.bound = [];
    scene.environmentIntensity = intensity;
  }

  /**
   * Materials that carry their own `envMapIntensity` (three ignores that property for the scene
   * environment, which only has one global intensity). They get the baked environment assigned as
   * their own envMap on every re-bake, so each surface can reflect more or less strongly.
   */
  bind(materials) {
    for (const m of materials) {
      if (!this.bound.includes(m)) this.bound.push(m);
      if (this.target) m.envMap = this.target.texture;
    }
  }

  /** Re-bake for an accent colour (hex). A repeat of the current accent is a no-op. */
  setAccent(hex) {
    if (hex === this.key) return;
    this.key = hex;
    const accent = new THREE.Color(hex);
    const secondary = new THREE.Color(hex === COLORS.cyan ? COLORS.purple : COLORS.cyan);
    const envScene = buildEnvScene(accent, secondary);
    const next = this.pmrem.fromScene(envScene, 0.04);
    disposeScene(envScene);
    this.target?.dispose();
    this.target = next;
    this.scene.environment = next.texture;
    for (const m of this.bound) m.envMap = next.texture;
  }

  dispose() {
    this.target?.dispose();
    this.pmrem.dispose();
    this.target = null;
    this.scene.environment = null;
  }
}
