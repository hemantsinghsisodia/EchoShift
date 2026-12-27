import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Pass } from 'postprocessing';
import { COMPILE_TIMEOUT_MS, finish, launch, postPasses } from '../src/render/Warmup.js';
import { PostFX, SceneNormalPass } from '../src/render/PostFX.js';
import { createGradeLut } from '../src/render/PostEffects.js';
import { SceneView } from '../src/render/SceneView.js';
import { TIERS } from '../src/render/Quality.js';
import { EchoView } from '../src/echo/EchoView.js';
import { loadEchoModel } from '../src/render/EchoModel.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createMaterials } from '../src/render/Materials.js';
import { Renderer } from '../src/render/Renderer.js';

/** The post chain a tier builds, on a composer that only keeps the list. */
function postChain(tier) {
  const size = (v) => v.set(640, 360);
  const buffer = () => ({ samples: 0, dispose() {} });
  const composer = {
    inputBuffer: buffer(),
    outputBuffer: buffer(),
    passes: [],
    addPass(pass) {
      this.passes.push(pass);
    },
    removeAllPasses() {
      this.passes = [];
    },
    setSize() {},
  };
  const fx = Object.assign(Object.create(PostFX.prototype), {
    tier,
    renderer: { getSize: size, getDrawingBufferSize: size },
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    composer,
    lut: createGradeLut(2),
    dirt: new THREE.Texture(),
    accent: new THREE.Color(1, 1, 1),
    exposure: 1,
    corruptOn: false,
    godRayMesh: null,
    godRayPlaceholder: new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()),
  });
  fx.build();
  // EffectComposer draws its last pass to the screen.
  composer.passes.at(-1).renderToScreen = true;
  return fx;
}

/** A renderer that notes what it is asked to compile, and into what. */
function fakeRenderer({ fail } = {}) {
  let target = 'screen before';
  const calls = [];
  return {
    calls,
    shadowMap: { enabled: true },
    getRenderTarget: () => target,
    setRenderTarget: (t) => (target = t),
    compile(object, camera, targetScene = null) {
      calls.push({ object, camera, targetScene, target, shadows: this.shadowMap.enabled });
      if (fail) throw new Error('lost context');
    },
  };
}

describe('finding the post passes', () => {
  it('finds those the effects and passes own, on every tier', () => {
    for (const tier of Object.values(TIERS)) {
      const fx = postChain(tier);
      const passes = postPasses(fx.composer);
      const effects = passes.flatMap((p) => p.effects ?? []);
      const has = (pass) => expect(passes.includes(pass), `${tier.name} ${pass.name}`).toBe(true);
      for (const pass of fx.composer.passes) has(pass);
      if (tier.ao !== 'off') {
        const ssao = effects.find((e) => e.blurRows);
        for (const pass of [ssao.ssaoPass, ssao.depthDownsamplingPass, ssao.blurRows, ssao.blurColumns]) has(pass);
        has(fx.composer.passes[0].renderPass);
      }
      has(fx.bloom.luminancePass);
      has(fx.bloom.mipmapBlurPass);
      if (fx.godRays) for (const pass of [fx.godRays.blurPass, fx.godRays.copyPass, fx.godRays.godRaysPass]) has(pass);
      const smaa = effects.find((e) => e.weightsPass);
      if (smaa) for (const pass of [smaa.edgeDetectionPass, smaa.weightsPass]) has(pass);
    }
  });
});

describe('launching the compiles', () => {
  const stage = () => {
    const scene = new THREE.Scene();
    const box = new THREE.BoxGeometry();
    const solid = () => new THREE.Mesh(box, new THREE.MeshStandardMaterial());
    const hidden = new THREE.Group();
    hidden.visible = false;
    const instanced = new THREE.InstancedMesh(box, new THREE.MeshStandardMaterial(), 3);
    const glass = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ transparent: true }));
    hidden.add(solid(), instanced);
    scene.add(solid(), glass, hidden);
    return { scene, camera: new THREE.PerspectiveCamera(), extra: new THREE.Group(), mask: solid() };
  };

  it('compiles the scene, the extras, the normal pass, the light masks and every post material, each into its own target', () => {
    const fx = postChain(TIERS.ultra);
    const { scene, camera, extra, mask } = stage();
    const before = scene.children.map((o) => o.material);
    const renderer = fakeRenderer();
    launch({ renderer, composer: fx.composer, scene, camera, extras: [extra], masks: [mask, null] });
    const buffer = fx.composer.inputBuffer;
    const [main, warm] = renderer.calls;
    expect(main).toMatchObject({ object: scene, target: buffer });
    expect(warm).toMatchObject({ object: extra, targetScene: scene, target: buffer });

    // The normal pass: a stand-in for each kind of solid mesh, hidden ones included, without shadows.
    const override = fx.composer.passes.find((p) => p instanceof SceneNormalPass).renderPass.overrideMaterial;
    const normal = renderer.calls.find((c) => c.object.children?.[0]?.material === override);
    expect(normal.object.children.map((m) => !!m.isInstancedMesh).sort()).toEqual([false, true]);
    expect(normal).toMatchObject({ targetScene: scene, target: buffer, shadows: false });
    expect(renderer.shadowMap.enabled).toBe(true);
    expect(scene.children.map((o) => o.material)).toEqual(before);

    const masked = renderer.calls.find((c) => c.object === mask);
    expect(masked.targetScene).toBe(fx.godRays.lightScene);
    expect(mask.material.transparent).toBe(true);

    const triangles = renderer.calls.filter((c) => c.object.geometry === Pass.fullscreenGeometry);
    const compiled = (material) => triangles.filter((c) => c.object.material === material);
    for (const pass of postPasses(fx.composer)) {
      if (pass.fullscreenMaterial) expect(compiled(pass.fullscreenMaterial), pass.name).not.toHaveLength(0);
    }
    for (const material of [fx.bloom.mipmapBlurPass.downsamplingMaterial, fx.bloom.mipmapBlurPass.upsamplingMaterial, fx.godRays.blurPass.blurMaterial, fx.godRays.blurPass.copyMaterial]) {
      expect(compiled(material), material.name).not.toHaveLength(0);
    }
    const last = fx.composer.passes.at(-1).fullscreenMaterial;
    for (const call of triangles) expect(call.target, call.object.material.name).toBe(call.object.material === last ? null : buffer);
    expect(renderer.getRenderTarget()).toBe('screen before');
  });

  it('puts the render target back, and tries every step, when compiles fail', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fx = postChain(TIERS.high);
    const { scene, camera, extra, mask } = stage();
    const renderer = fakeRenderer({ fail: true });
    expect(() => launch({ renderer, composer: fx.composer, scene, camera, extras: [extra], masks: [mask] })).not.toThrow();
    expect(renderer.calls.length).toBeGreaterThan(10);
    expect(renderer.getRenderTarget()).toBe('screen before');
    expect(renderer.shadowMap.enabled).toBe(true);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('waiting for the programs', () => {
  /** Ready once the clock reaches `at`; getUniforms takes `cost`. */
  const program = (c, at = 0, cost = 0) => {
    const p = {
      checked: 0,
      isReady: () => c.t >= at,
      getUniforms: () => {
        p.checked++;
        c.t += cost;
      },
    };
    return p;
  };
  const clock = () => {
    const c = { t: 0, waits: [] };
    c.now = () => c.t;
    c.wait = async (ms) => {
      c.waits.push(ms);
      c.t += ms;
    };
    return c;
  };
  const renderer = (programs) => ({ info: { programs } });

  it('checks each program once the driver has it, and reports how many are done', async () => {
    const c = clock();
    const programs = [program(c, 0), program(c, 200), program(c, 100)];
    const seen = [];
    const result = await finish(renderer(programs), { ...c, onProgress: (done, total) => seen.push(`${done}/${total}`) });
    expect(result).toEqual({ done: 3, pending: 0 });
    expect(seen).toEqual(['1/3', '2/3', '3/3']);
    expect(programs.map((p) => p.checked)).toEqual([1, 1, 1]);
    expect(c.t).toBeGreaterThanOrEqual(200);
    expect(c.t).toBeLessThan(300);
  });

  it('hands the thread back between slow checks, as without the parallel extension, where all are ready at once', async () => {
    const c = clock();
    const programs = Array.from({ length: 5 }, () => program(c, 0, 40));
    await finish(renderer(programs), c);
    expect(c.waits).toEqual([0, 0, 0, 0, 0]);
  });

  it('gives up on a program that is never ready, without rejecting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = clock();
    const stuck = program(c, Infinity);
    expect(await finish(renderer([program(c), stuck]), c)).toEqual({ done: 1, pending: 1 });
    expect(c.t).toBeGreaterThanOrEqual(COMPILE_TIMEOUT_MS);
    expect(c.t).toBeLessThan(COMPILE_TIMEOUT_MS + 1000);
    expect(stuck.checked).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('sees programs that are added while it waits', async () => {
    const c = clock();
    const programs = [program(c, 100)];
    const late = program(c, 150);
    const wait = async (ms) => {
      await c.wait(ms);
      if (c.t >= 60 && !programs.includes(late)) programs.push(late);
    };
    expect(await finish(renderer(programs), { now: c.now, wait })).toEqual({ done: 2, pending: 0 });
    expect(late.checked).toBe(1);
  });

  it('counts a program whose check throws as done', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = {
      isReady: () => true,
      getUniforms: () => {
        throw new Error('link');
      },
    };
    expect(await finish(renderer([bad]), clock())).toEqual({ done: 1, pending: 0 });
    error.mockRestore();
  });
});

describe('the warm Echo', () => {
  const geos = createGeometries();
  const context = () => ({ fillRect() {}, fillText() {}, strokeRect() {} });
  const echo = {
    serial: 2,
    pos: { x: 1, y: 0, z: 1 },
    prevPos: { x: 1, y: 0, z: 1 },
    yaw: 0,
    pitch: 0,
    flags: 0,
    state: 'replaying',
    spawnProgress: 1,
    lastSwapTick: -Infinity,
    replayTick: 0,
  };

  beforeAll(async () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: context }) });
    const load = vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation(function parse(url, onLoad, progress, onError) {
      const file = fs.readFileSync('public/models/echo.glb');
      this.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), '', onLoad, onError);
    });
    await loadEchoModel();
    load.mockRestore();
  });
  afterAll(() => vi.unstubAllGlobals());

  const stage = (renderer = {}) => Object.assign(Object.create(SceneView.prototype), { geos, quality: 'high', scene: new THREE.Scene(), renderer });

  /** What of a drawable decides its shader program. */
  const signature = (o) => {
    const m = o.material;
    return JSON.stringify({
      object: [!!o.isSkinnedMesh, !!o.isPoints, !!o.isMesh],
      attributes: Object.keys(o.geometry.attributes).sort(),
      material: [m.type, m.transparent, m.side, m.blending, m.fog, m.defines ?? null, m.vertexColors, m.alphaTest, !!m.map, m.depthWrite],
      shaders: [m.vertexShader ?? '', m.fragmentShader ?? ''],
    });
  };
  const drawables = (group) => {
    const out = [];
    group.traverse((o) => o.material && out.push(o));
    return out;
  };

  it('is built once, kept, and never put in the scene', () => {
    const view = stage();
    const group = view.warmEcho();
    expect(view.warmEcho()).toBe(group);
    expect(group.parent).toBeNull();
    expect(view.scene.children).toHaveLength(0);
    expect(view.warm.rig).not.toBeNull();
  });

  it('draws with the same programs as a live Echo, before and after the live one has turned solid', () => {
    const view = stage();
    const warm = drawables(view.warmEcho()).map(signature);
    const live = new EchoView(echo, geos, { quality: 'high' });
    expect(drawables(live.group).map(signature)).toEqual(warm);
    for (let i = 0; i < 10; i++) live.update(i / 60, 1, 1 / 60, null);
    expect(drawables(live.group).map(signature)).toEqual(warm);
    live.dispose();
  });

  it('lends stand-ins of its shadow casters to the one draw of the whole lab, which is then put back', () => {
    const seen = {};
    const view = stage({
      render: () => {
        seen.stand = view.scene.children.filter((o) => o.isSkinnedMesh);
        seen.shown = [room.visible, part.visible, part.frustumCulled, light.visible];
      },
    });
    const room = new THREE.Group();
    const part = new THREE.Mesh();
    const light = new THREE.SpotLight();
    room.visible = false;
    part.visible = false;
    light.visible = false;
    room.add(part);
    view.scene.add(room, light);
    view.warmEcho();
    view.drawEverything();
    expect(seen.shown).toEqual([true, true, false, false]);
    expect(seen.stand).toHaveLength(view.warm.casters.length);
    expect(seen.stand[0].material).toBe(view.warm.casters[0].material);
    expect(seen.stand[0].castShadow).toBe(true);
    expect(seen.stand[0].skeleton).toBe(view.warm.casters[0].skeleton);
    expect(view.scene.children).toEqual([room, light]);
    expect([room.visible, part.visible, part.frustumCulled]).toEqual([false, false, true]);
    expect(view.warm.group.parent).toBeNull();
  });

  it('puts the lab back when that draw fails', () => {
    const view = stage({
      render: () => {
        throw new Error('lost');
      },
    });
    const part = new THREE.Mesh();
    part.visible = false;
    view.scene.add(part);
    expect(() => view.drawEverything()).toThrow('lost');
    expect([part.visible, part.frustumCulled]).toEqual([false, true]);
  });

  it('takes the new programs when the tier changes, so that they stay built for the next Echo', () => {
    const compiled = [];
    const view = stage({ setShadows() {}, compileAside: (object) => compiled.push(object) });
    Object.assign(view, {
      mats: createMaterials(TIERS.high),
      lab: { pitMat: { defines: {} } },
      lightRig: { applyTier: () => 0 },
      particles: { setLit() {} },
      hunterViews: [],
      views: [],
    });
    view.applyTier(TIERS.medium);
    expect(compiled).toEqual([]);
    const group = view.warmEcho();
    view.applyTier(TIERS.medium);
    expect(compiled).toEqual([group]);
  });

  it('is compiled aside into the buffer the scene is drawn into, with its lights, and the target is put back', () => {
    const renderer = fakeRenderer({ fail: true });
    const wrapper = Object.assign(Object.create(Renderer.prototype), {
      renderer,
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(),
      post: { composer: { inputBuffer: 'linear' } },
    });
    const group = new THREE.Group();
    expect(() => wrapper.compileAside(group)).toThrow('lost context');
    expect(renderer.calls).toMatchObject([{ object: group, camera: wrapper.camera, targetScene: wrapper.scene, target: 'linear' }]);
    expect(renderer.getRenderTarget()).toBe('screen before');
  });

  it('gives every Hunter its model before the compile', () => {
    const adopted = [];
    const adopt = (name) => () => adopted.push(name);
    const view = Object.assign(Object.create(SceneView.prototype), {
      hunterViews: [null, { adopt: adopt('hunter') }],
      views: [[{}], [{ adopt: adopt('dock') }]],
    });
    view.adoptModels();
    expect(adopted).toEqual(['hunter', 'dock']);
  });
});
