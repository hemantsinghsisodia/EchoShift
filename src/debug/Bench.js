import * as THREE from 'three';
import { TIERS, TIER_ORDER } from '../render/Quality.js';
import { GpuProfiler, ROOT_SECTION, estimateFps } from './GpuProfiler.js';

/**
 * One-click performance bench behind `__echoDebug.bench()`. For each requested room it measures
 *   1. every quality tier (GPU ms per frame, draw calls, triangles, per-pass breakdown), and
 *   2. an "ablation" list on the current tier: each expensive feature switched off on its own, so the
 *      saving of each one is read straight from the table.
 * The user's tier, pixel ratio and room are restored afterwards.
 *
 * Features are switched off by handing the renderer a modified copy of the tier (see ABLATIONS), which
 * is exactly what the Graphics setting does, so what is measured is what the game would run.
 */

/**
 * Each ablation either patches the tier (`patch`, applicable when `when(tier)` is true) or runs
 * custom toggling (`custom(game)` returns an undo function, or null when it does not apply).
 */
export const ABLATIONS = [
  { id: 'msaa', label: 'MSAA off', when: (t) => t.msaaSamples > 0, patch: () => ({ msaaSamples: 0 }) },
  { id: 'smaa', label: 'SMAA off', when: (t) => t.smaa, patch: () => ({ smaa: false }) },
  { id: 'ssao', label: 'SSAO + normal/depth pre-pass off', when: (t) => t.ao !== 'off', patch: () => ({ ao: 'off' }) },
  { id: 'ssao-half', label: 'SSAO at half resolution', when: (t) => t.ao === 'full', patch: () => ({ ao: 'half' }) },
  { id: 'shadows', label: 'All shadows off', when: (t) => t.shadows.count > 0, patch: () => ({ shadows: { count: 0, mapSize: 0 } }) },
  { id: 'shadow2', label: 'Second shadow light off', when: (t) => t.shadows.count > 1, patch: (t) => ({ shadows: { ...t.shadows, count: 1 } }) },
  { id: 'reflection', label: 'Floor reflection off', when: (t) => t.planarFloor, patch: () => ({ planarFloor: false }) },
  { id: 'bloom', label: 'Bloom off', when: (t) => !!t.bloom, patch: () => ({ bloom: null }) },
  { id: 'godrays', label: 'God rays off', when: (t) => t.godRays, patch: () => ({ godRays: false }) },
  { id: 'atmosphere', label: 'Soft light cones, dust and height fog off', when: (t) => t.atmosphere, patch: () => ({ atmosphere: false }) },
  { id: 'filmfx', label: 'Film FX off (lens dirt, grain, aberration)', when: (t) => t.filmFx, patch: () => ({ filmFx: false }) },
  { id: 'dpr1', label: 'Pixel ratio capped to 1.0', when: (t, env) => Math.min(env.dpr, t.pixelRatioCap) > 1, patch: () => ({ pixelRatioCap: 1 }) },
  {
    id: 'decor',
    label: 'Lab decor props hidden',
    custom: (game) => {
      const group = game.view.decor?.group;
      if (!group) return null;
      const was = group.visible;
      group.visible = false;
      return () => {
        group.visible = was;
      };
    },
  },
];

/** Tier copy with `patch` applied (a plain object: the live renderer only reads fields, never identity-compares except `===` to skip a no-op rebuild). */
export function patchTier(tier, patch) {
  return { ...tier, ...patch, name: tier.name };
}

/** The ablations that make sense for `tier` (feature present), given `env = { dpr }`. */
export function applicableAblations(tier, env, list = ABLATIONS) {
  return list.filter((a) => (a.custom ? true : a.when(tier, env)));
}

/** Mean of two measured rows of the same configuration (numbers averaged, section tables merged). */
export function averageRows(a, b) {
  const mean = (x, y) => (typeof x === 'number' && typeof y === 'number' ? Math.round(((x + y) / 2) * 100) / 100 : (x ?? y));
  const sections = {};
  for (const key of new Set([...Object.keys(a.sections), ...Object.keys(b.sections)])) {
    const x = a.sections[key] ?? {};
    const y = b.sections[key] ?? {};
    sections[key] = { gpuMs: mean(x.gpuMs ?? 0, y.gpuMs ?? 0), cpuMs: mean(x.cpuMs ?? 0, y.cpuMs ?? 0), calls: Math.round(mean(x.calls ?? 0, y.calls ?? 0)), tris: Math.round(mean(x.tris ?? 0, y.tris ?? 0)) };
  }
  const gpuMs = mean(a.gpuMs, b.gpuMs);
  const jsMs = mean(a.jsMs, b.jsMs);
  return {
    ...a,
    gpuMs,
    cpuMs: mean(a.cpuMs, b.cpuMs),
    jsMs,
    estFps: Math.round(estimateFps(gpuMs, jsMs ?? 0) * 10) / 10,
    calls: Math.round(mean(a.calls, b.calls)),
    tris: Math.round(mean(a.tris, b.tris)),
    spreadMs: Math.round(Math.abs(a.gpuMs - b.gpuMs) * 100) / 100,
    reliable: a.reliable && b.reliable,
    sections,
  };
}

/** Saved-vs-base numbers for one ablation row. */
export function deltaRow(base, row) {
  const savedMs = base.gpuMs - row.gpuMs;
  return {
    savedMs,
    savedPct: base.gpuMs > 0 ? (savedMs / base.gpuMs) * 100 : 0,
    fpsGain: row.estFps - base.estFps,
  };
}

const yieldTask = () => new Promise((resolve) => setTimeout(resolve, 0));
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;

function gpuName(gl) {
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
}

/**
 * Run the bench. `hooks` = { game, ensurePlaying(), gotoRoom(n) }.
 * Options: frames (measured per config, 60), warmup (12), rooms (array of 1-based rooms; default the current one),
 * tiers (tier names to compare; default medium/high/ultra), ablations (true), ablationTier (default: current tier), log (true).
 */
export async function runBench(hooks, opts = {}) {
  const { game } = hooks;
  const o = { frames: 60, warmup: 12, rooms: null, tiers: ['medium', 'high', 'ultra'], ablations: true, ablationTier: null, log: true, ...opts };
  const say = (...a) => o.log && console.log(...a);
  const renderer = game.renderer;
  const webgl = renderer.renderer;
  const gl = webgl.getContext();
  const profiler = new GpuProfiler(webgl);
  const startTier = game.tier;
  const startRoom = game.sim.room.index + 1;
  const adaptiveWas = game.adaptive.enabled;
  const loopRender = game.loop.render;
  const dpr = window.devicePixelRatio || 1;
  const bootRank = TIER_ORDER.indexOf(game.bootTier.name);

  const setTier = (tier) => {
    game.tier = tier;
    renderer.applyTier(tier);
    game.view.applyTier(tier);
  };

  const meta = () => {
    const size = webgl.getDrawingBufferSize(new THREE.Vector2());
    return {
      gpu: gpuName(gl),
      timing: profiler.mode,
      timingNote:
        profiler.mode === 'timer-query'
          ? 'GPU time from EXT_disjoint_timer_query_webgl2 (per pass, no stalls)'
          : 'EXT_disjoint_timer_query_webgl2 unavailable: CPU performance.now() around gl.finish() per pass (CPU+GPU wall time, slower)',
      bootTier: game.bootTier.name,
      startTier: startTier.name,
      drawingBuffer: `${size.x}x${size.y}`,
      megapixels: r2((size.x * size.y) / 1e6),
      devicePixelRatio: dpr,
      pixelRatio: renderer.pixelRatio,
      frames: o.frames,
      userAgent: navigator.userAgent,
    };
  };

  const setRatio = (ratio) => {
    renderer.pixelRatio = ratio;
    webgl.setPixelRatio(ratio);
    for (const fn of renderer.pixelRatioListeners) fn(ratio);
    renderer.applySize();
  };

  /**
   * JS/driver cost of one frame with the GPU out of the picture: the drawing buffer is shrunk to ~1% of its
   * pixels so nothing waits on the GPU, and the frame is timed on the CPU only. (The per-pass `cpu` numbers of
   * a normal run include time blocked waiting for a busy GPU, so they overstate it.)
   */
  const measureJs = async (frames = 30) => {
    const keep = renderer.pixelRatio;
    setRatio(0.1);
    for (let i = 0; i < 8; i++) {
      game.render(1, 1 / 60);
      await yieldTask();
    }
    const times = [];
    for (let i = 0; i < frames; i++) {
      const t0 = performance.now();
      game.render(1, 1 / 60);
      times.push(performance.now() - t0);
      await yieldTask();
    }
    setRatio(keep);
    times.sort((a, b) => a - b);
    return r2(times[Math.floor(times.length / 2)]);
  };

  /** Measure the currently applied configuration. */
  const measure = async (label, extra = {}, frames = o.frames, withJs = false) => {
    // Warm up for at least o.warmup frames AND ~0.7 s: the first frames compile shaders and an integrated GPU needs
    // that long under load to reach its steady clock speed, which would otherwise make early rows look slower.
    const warmStart = performance.now();
    for (let i = 0; i < o.warmup || performance.now() - warmStart < 700; i++) {
      game.render(1, 1 / 60);
      await yieldTask();
    }
    gl.finish();
    let sum = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      profiler.install(renderer);
      profiler.reset();
      for (let i = 0; i < frames; i++) {
        profiler.beginFrame();
        game.render(1, 1 / 60);
        profiler.endFrame();
        await yieldTask();
      }
      const ok = await profiler.settle();
      profiler.uninstall();
      sum = profiler.summary();
      profiler.reset();
      if (ok) break;
    }
    const size = webgl.getDrawingBufferSize(new THREE.Vector2());
    const sections = {};
    for (const [k, v] of Object.entries(sum.sections)) {
      sections[k] = { gpuMs: r2(v.gpuMs), cpuMs: r2(v.cpuMs), calls: Math.round(v.calls), tris: Math.round(v.tris) };
    }
    const jsMs = withJs ? await measureJs() : null;
    const row = {
      label,
      gpuMs: r2(sum.gpuMs),
      cpuMs: r2(sum.cpuMs),
      jsMs,
      estFps: r1(estimateFps(sum.gpuMs, jsMs ?? 0)),
      calls: Math.round(sum.calls),
      tris: Math.round(sum.tris),
      buffer: `${size.x}x${size.y}`,
      sections,
      reliable: !profiler.disjoint && sum.unresolved === 0,
      ...extra,
    };
    say(`  ${label.padEnd(44)} gpu ${row.gpuMs.toFixed(2).padStart(7)} ms  js ${jsMs === null ? '   -  ' : jsMs.toFixed(2).padStart(6)} ms  ~${String(row.estFps).padStart(6)} fps  calls ${row.calls}`);
    return row;
  };

  const rooms = o.rooms ?? [startRoom];
  const result = { meta: meta(), rooms: {} };
  say(`%cECHO SHIFT bench`, 'font-weight:bold;font-size:14px');
  say(`GPU: ${result.meta.gpu}`);
  say(`Timing: ${result.meta.timingNote}`);
  say(`Buffer ${result.meta.drawingBuffer} (${result.meta.megapixels} MP), dpr ${dpr}, booted on "${result.meta.bootTier}". Measuring ${o.frames} frames per row after ${o.warmup} warm-up frames.`);

  game.adaptive.enabled = false;
  game.loop.render = () => {};
  try {
    // Burn-in: an integrated GPU idles at a low clock until it has been loaded for a moment.
    for (const t0 = performance.now(); performance.now() - t0 < 1500; ) {
      game.render(1, 1 / 60);
      await yieldTask();
    }
    for (const roomNo of rooms) {
      if (opts.rooms) hooks.gotoRoom(roomNo);
      else hooks.ensurePlaying();
      // Let eased state (god-ray fade, accent colour, exposure) finish before timing: a few long frames.
      for (let i = 0; i < 16; i++) game.render(1, 0.25);
      const key = `room${roomNo}`;
      say(`\n--- room ${roomNo} ---`);
      const entry = { tiers: {}, base: null, ablations: [] };
      result.rooms[key] = entry;

      // Tiers are measured forward then backward (A B C C B A) and averaged, which cancels a steady clock drift.
      const names = o.tiers.filter((n) => TIERS[n]);
      const passes = [];
      for (const order of [names, [...names].reverse()]) {
        const rows = {};
        for (const name of order) {
          setTier(TIERS[name]);
          const approx = TIER_ORDER.indexOf(name) > bootRank;
          rows[name] = await measure(`tier ${name}${approx ? ' (approx, see note)' : ''}`, { approx }, o.frames, true);
        }
        passes.push(rows);
        if (names.length < 2) break;
      }
      for (const name of names) {
        entry.tiers[name] = passes.length > 1 ? averageRows(passes[0][name], passes[1][name]) : passes[0][name];
      }

      const baseTier = o.ablationTier ? TIERS[o.ablationTier] : startTier;
      setTier(baseTier);
      entry.baseTier = baseTier.name;
      if (entry.tiers[baseTier.name] && TIERS[baseTier.name] === baseTier) {
        entry.base = entry.tiers[baseTier.name];
      } else {
        entry.base = await measure(`BASE ${baseTier.name}`, {}, o.frames, true);
      }

      if (o.ablations) {
        // GPU clocks wander by tens of percent within seconds (boost, power sharing), so each ablation is bracketed:
        // base, ablation, base, ablation, base ... and compared with the average of the two bases around it.
        let before = entry.base;
        setTier(baseTier);
        for (const a of applicableAblations(baseTier, { dpr })) {
          let undo = null;
          if (a.custom) {
            undo = a.custom(game);
            if (!undo) continue;
          } else {
            setTier(patchTier(baseTier, a.patch(baseTier)));
          }
          const row = await measure(a.label, { id: a.id });
          if (undo) undo();
          setTier(baseTier);
          const after = await measure('  (base again)');
          const ref = (before.gpuMs + after.gpuMs) / 2;
          row.baseGpuMs = r2(ref);
          Object.assign(row, deltaRow({ gpuMs: ref, estFps: estimateFps(ref, 0) }, row));
          entry.ablations.push(row);
          before = after;
        }
      }
    }
  } finally {
    game.loop.render = loopRender;
    game.adaptive.enabled = adaptiveWas;
    profiler.uninstall();
    setTier(startTier);
    if (opts.rooms && startRoom !== rooms[rooms.length - 1]) hooks.gotoRoom(startRoom);
  }

  result.meta.restored = { tier: startTier.name, room: startRoom };
  if (o.log) printReport(result);
  window.__echoBenchResult = result;
  return result;
}

/** console.table summary of a finished bench, with plain-language headers. */
export function printReport(result) {
  const { meta } = result;
  console.log(
    `%cBENCH RESULT%c  ${meta.gpu}  |  ${meta.timing}  |  ${meta.drawingBuffer} (${meta.megapixels} MP)`,
    'font-weight:bold;background:#124;color:#8cf;padding:2px 6px',
    '',
  );
  for (const [room, entry] of Object.entries(result.rooms)) {
    console.log(`\n=== ${room} ===   (60 fps needs <= 16.7 ms GPU, 45 fps <= 22 ms, 30 fps <= 33 ms)`);
    const tierRows = {};
    for (const [name, r] of Object.entries(entry.tiers)) {
      tierRows[name + (r.approx ? ' *' : '')] = {
        'GPU ms': r.gpuMs,
        'run-to-run spread ms': r.spreadMs ?? '',
        'JS ms (GPU-free)': r.jsMs,
        'FPS it can hold': r.estFps,
        'draw calls': r.calls,
        triangles: r.tris,
      };
    }
    console.log('Each quality tier, measured twice (forward, then backward) and averaged; a big spread means the GPU clock was wandering. (* = higher than the tier this page booted with: materials and shadow lights are fixed at boot, so treat as approximate; for exact numbers set Graphics in Settings and reload):');
    console.table(tierRows);

    const sec = entry.base.sections;
    const total = entry.base.gpuMs || 1;
    const secRows = {};
    Object.entries(sec)
      .sort((a, b) => b[1].gpuMs - a[1].gpuMs)
      .forEach(([k, v]) => {
        if (v.gpuMs < 0.02 && v.calls === 0) return;
        secRows[k] = { 'GPU ms': v.gpuMs, '% of frame': Math.round((v.gpuMs / total) * 100), 'draw calls': v.calls, triangles: v.tris };
      });
    console.log(`Where the time goes on "${entry.baseTier}" (sections never overlap; "other" = everything not listed, e.g. the final blits):`);
    console.table(secRows);

    if (entry.ablations.length) {
      const rows = {};
      [...entry.ablations]
        .sort((a, b) => b.savedMs - a.savedMs)
        .forEach((r) => {
          rows[r.label] = { 'GPU ms': r.gpuMs, 'saves ms': r1(r.savedMs), 'saves %': Math.round(r.savedPct), 'FPS it can hold': r.estFps, 'FPS gain': r1(r.fpsGain) };
        });
      console.log(`Switching ONE feature off on "${entry.baseTier}" (base ~${entry.base.gpuMs} ms GPU, ~${entry.base.estFps} fps; each saving is vs. the average of the two base runs on either side of it, because the GPU clock drifts). Biggest saving first:`);
      console.table(rows);
    }
  }
  console.log('Full data: window.__echoBenchResult  (in devtools run  copy(JSON.stringify(__echoBenchResult))  and paste it back).');
}

export { ROOT_SECTION };
