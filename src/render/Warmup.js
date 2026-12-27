import * as THREE from 'three';
import { Pass } from 'postprocessing';
import { SceneNormalPass } from './PostFX.js';

/**
 * Builds the shader programs before the first frame, so that it does not build them one by one while the page is frozen.
 * `launch` hands them all to the driver, which with KHR_parallel_shader_compile builds them side by side off this
 * thread; `finish` waits for that.
 */

/** How long finish() waits for the driver before the game starts anyway (ms). */
export const COMPILE_TIMEOUT_MS = 30000;
/** finish() hands the thread back after this long (ms), so that the loading bar keeps moving. */
const SLICE_MS = 12;
/** Between looks while nothing more is ready (ms). */
const POLL_MS = 30;

/** Timers, not animation frames: those stop in a background tab. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Every pass the composer can run: its own, those its effects own (SSAO, bloom, god rays, SMAA) and any those hold (the
 * normal pass wraps a RenderPass). Found by looking, so that a pass a tier adds is covered without a list here.
 */
export function postPasses(composer) {
  const found = new Set();
  const visit = (pass) => {
    if (found.has(pass)) return;
    found.add(pass);
    for (const owner of [pass, ...(pass.effects ?? [])]) {
      for (const value of Object.values(owner)) if (value instanceof Pass) visit(value);
    }
  };
  for (const pass of composer.passes ?? []) visit(pass);
  return [...found];
}

/** A pass's fullscreen materials: the one on its triangle, and those it swaps onto it while drawing (the blurs do). */
function materialsOf(pass) {
  const found = new Set(Object.values(pass).filter((value) => value?.isMaterial));
  if (pass.fullscreenMaterial) found.add(pass.fullscreenMaterial);
  return found;
}

/**
 * The normal pass draws the solid meshes in a material of its own, one program for each kind of mesh. Stand-ins of each
 * kind are compiled with it: compile() knows nothing of a scene's override material.
 */
function normalStandIns(scene, material) {
  const kinds = new Map();
  scene.traverse((o) => {
    if (!o.isMesh || SceneNormalPass.skips(o) || o.material?.allowOverride === false) return;
    const kind = [!!o.isSkinnedMesh, !!o.isInstancedMesh, !!o.instanceColor, !!o.geometry.attributes.normal].join();
    if (!kinds.has(kind)) kinds.set(kind, o);
  });
  const group = new THREE.Group();
  for (const o of kinds.values()) {
    let mesh;
    if (o.isSkinnedMesh) {
      mesh = new THREE.SkinnedMesh(o.geometry, material);
      mesh.bind(o.skeleton, o.bindMatrix);
    } else if (o.isInstancedMesh) {
      mesh = new THREE.InstancedMesh(o.geometry, material, 1);
      if (o.instanceColor) mesh.setColorAt(0, new THREE.Color());
    } else {
      mesh = new THREE.Mesh(o.geometry, material);
    }
    group.add(mesh);
  }
  return group;
}

/**
 * Submits every program the game is known to need: the scene's, hidden rooms included; those of `extras` (groups that
 * are not in the scene, lit as if they were); the normal pass's; the god rays' light masks; and the post passes'. A
 * program depends on what it draws into: only the last pass draws to the screen, the rest into linear buffers.
 */
export function launch({ renderer, composer, scene, camera, extras = [], masks = [] }) {
  const previous = renderer.getRenderTarget();
  const buffer = composer.inputBuffer;
  // One step that fails leaves the rest to be compiled here, and itself to the first frame.
  const step = (run) => {
    try {
      run();
    } catch (error) {
      console.error(error);
    }
  };
  try {
    renderer.setRenderTarget(buffer);
    step(() => renderer.compile(scene, camera));
    for (const extra of extras) step(() => renderer.compile(extra, camera, scene));
    const passes = postPasses(composer);
    for (const pass of passes) {
      const override = pass.renderPass?.overrideMaterial;
      if (!override) continue;
      step(() => {
        // As the library draws it: without shadows.
        const shadows = renderer.shadowMap.enabled;
        renderer.shadowMap.enabled = false;
        try {
          renderer.compile(normalStandIns(scene, override), camera, scene);
        } finally {
          renderer.shadowMap.enabled = shadows;
        }
      });
    }
    for (const effect of passes.flatMap((pass) => pass.effects ?? [])) {
      if (!effect.lightScene) continue;
      // The god rays' own scene, without lights or fog. The effect makes its light source see-through, which is part
      // of the program.
      for (const mask of masks) {
        if (!mask) continue;
        step(() => {
          mask.material.transparent = true;
          renderer.compile(mask, effect.camera ?? camera, effect.lightScene);
        });
      }
    }
    for (const pass of passes) {
      for (const material of materialsOf(pass)) {
        step(() => {
          renderer.setRenderTarget(pass.renderToScreen ? null : buffer);
          renderer.compile(new THREE.Mesh(Pass.fullscreenGeometry, material), pass.camera, pass.scene ?? new THREE.Scene());
        });
      }
    }
  } finally {
    renderer.setRenderTarget(previous);
  }
}

/**
 * Waits for the driver to build what launch handed it, and has three check each program (getUniforms), which is quick
 * once it is built. Without the parallel extension every program counts as ready at once and that check is what compiles
 * it, so they are taken a slice at a time and the bar keeps moving. `onProgress(done, total)`. Never rejects: after
 * `timeout` the game starts anyway.
 */
export async function finish(renderer, { onProgress, timeout = COMPILE_TIMEOUT_MS, now = () => performance.now(), wait = sleep } = {}) {
  const started = now();
  const done = new Set();
  let slice = started;
  for (;;) {
    // The live list: programs added while this waits are seen too.
    const programs = renderer.info.programs ?? [];
    for (const program of programs) {
      if (done.has(program)) continue;
      if (now() - started >= timeout) break;
      try {
        if (!program.isReady()) continue;
        program.getUniforms();
      } catch (error) {
        console.error(error);
      }
      done.add(program);
      onProgress?.(done.size, programs.length);
      if (now() - slice >= SLICE_MS) {
        await wait(0);
        slice = now();
      }
    }
    const pending = programs.filter((program) => !done.has(program)).length;
    if (!pending) return { done: done.size, pending: 0 };
    if (now() - started >= timeout) {
      console.warn(`[load] ${pending} shader programs not ready after ${timeout / 1000} s`);
      return { done: done.size, pending };
    }
    await wait(POLL_MS);
    slice = now();
  }
}
