import * as THREE from 'three';

/** Image-based-lighting strength. Tuned so the bright environment fills the room without flattening it. */
export const ENV_INTENSITY = 0.75;

const SIZE_X = 24;
const SIZE_Y = 8;
const SIZE_Z = 24;

/** HDR emissive plane for the environment scene (values > 1 survive the half-float PMREM). */
function emitter(color, intensity, w, h) {
  const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(intensity), side: THREE.DoubleSide });
  return new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
}

/** How much of the room's accent colour the reflected walls and ceiling pick up: the lab itself is neutral. */
const ACCENT_SHARE = 0.1;

/**
 * Builds a tiny procedural bright "lab interior" - off-white walls with a charcoal skirting, a light grey floor and a
 * pale ceiling with white lamp panels - used only to bake reflections and the ambient light from all around.
 */
function buildEnvScene(accent) {
  const scene = new THREE.Scene();
  const tinted = (hex, intensity) => new THREE.Color(hex).lerp(accent, ACCENT_SHARE).multiplyScalar(intensity);
  const shell = new THREE.Mesh(
    new THREE.BoxGeometry(SIZE_X, SIZE_Y, SIZE_Z),
    new THREE.MeshBasicMaterial({ color: tinted(0xe6e0d4, 0.8), side: THREE.BackSide }),
  );
  scene.add(shell);

  const floor = emitter(0xb4b1ab, 0.7, SIZE_X, SIZE_Z);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -SIZE_Y / 2 + 0.01;
  scene.add(floor);

  const ceiling = emitter(tinted(0xeae7e0, 1), 0.75, SIZE_X, SIZE_Z);
  ceiling.rotation.x = Math.PI / 2;
  ceiling.position.y = SIZE_Y / 2 - 0.01;
  scene.add(ceiling);

  const hx = SIZE_X / 2 - 0.02;
  const hz = SIZE_Z / 2 - 0.02;
  const walls = [
    // [x, z, rotY, width]
    [0, -hz, 0, SIZE_X],
    [0, hz, Math.PI, SIZE_X],
    [-hx, 0, Math.PI / 2, SIZE_Z],
    [hx, 0, -Math.PI / 2, SIZE_Z],
  ];
  for (const [x, z, rot, width] of walls) {
    // The dark line where walls meet floor gives polished surfaces something to reflect besides white.
    const skirting = emitter(0x2b2f36, 1, width, 0.5);
    skirting.position.set(x, -SIZE_Y / 2 + 0.25, z);
    skirting.rotation.y = rot;
    scene.add(skirting);
  }

  const lamp = new THREE.Color(0xfffaf2);
  for (const px of [-6, 0, 6]) {
    for (const pz of [-6, 0, 6]) {
      const panel = emitter(lamp, 4, 3.2, 1.6);
      panel.rotation.x = Math.PI / 2;
      panel.position.set(px, SIZE_Y / 2 - 0.03, pz);
      scene.add(panel);
    }
  }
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
    this.boot ??= new Map();
    for (const m of materials) {
      if (!this.bound.includes(m)) this.bound.push(m);
      if (!this.boot.has(m)) this.boot.set(m, m.envMapIntensity);
      if (this.target) m.envMap = this.target.texture;
    }
  }

  /** Scale every reflection (and the light it gives) with the lab's power, 0..1 of the boot values. */
  setPower(k) {
    this.bootIntensity ??= this.scene.environmentIntensity;
    this.scene.environmentIntensity = this.bootIntensity * k;
    for (const m of this.bound) m.envMapIntensity = this.boot.get(m) * k;
  }

  /** Re-bake for an accent colour (hex). A repeat of the current accent is a no-op. */
  setAccent(hex) {
    if (hex === this.key) return;
    this.key = hex;
    const envScene = buildEnvScene(new THREE.Color(hex));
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
