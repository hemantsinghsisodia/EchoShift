/**
 * Debug-only GPU profiler. Times named sections of a frame (every composer pass, the shadow-map
 * render, the floor reflection, individual post effects) and counts draw calls / triangles per
 * section.
 *
 * Timing method (`mode`):
 *   'timer-query'  EXT_disjoint_timer_query_webgl2: real GPU time per section, no pipeline stalls.
 *   'cpu-finish'   fallback when the extension is missing (Safari, some browsers/drivers): every section
 *                  is bracketed by gl.finish() + performance.now(), so the number is CPU+GPU wall time of
 *                  that section run in isolation. Slower (the pipeline is drained 2x per section) but the
 *                  relative costs are still meaningful.
 *
 * Sections cannot overlap (a GPU timer query cannot be nested), so a nested section suspends its
 * parent: the parent's time never includes the child's, and the sum of all sections is the whole frame.
 * Anything not inside a named section is attributed to 'other' (the root section).
 */
export const ROOT_SECTION = 'other';

const now = () => performance.now();

export class GpuProfiler {
  /** @param {import('three').WebGLRenderer} webgl */
  constructor(webgl) {
    this.webgl = webgl;
    this.gl = webgl.getContext();
    this.ext = this.gl.getExtension('EXT_disjoint_timer_query_webgl2');
    this.mode = this.ext ? 'timer-query' : 'cpu-finish';
    this.frames = [];
    this.cur = null;
    this.stack = [];
    this.undo = [];
    this.savedAutoReset = null;
    this.disjoint = false;
  }

  // ---------- section stack ----------

  openSeg(label) {
    const info = this.webgl.info.render;
    const seg = { label, calls0: info.calls, tris0: info.triangles, calls: 0, tris: 0, gpuMs: undefined, cpuMs: 0, q: null, t0: 0 };
    if (this.ext) {
      seg.q = this.gl.createQuery();
      this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, seg.q);
    } else {
      this.gl.finish();
    }
    seg.t0 = now();
    return seg;
  }

  closeSeg(seg) {
    const info = this.webgl.info.render;
    seg.cpuMs = now() - seg.t0;
    if (this.ext) {
      this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    } else {
      this.gl.finish();
      seg.gpuMs = now() - seg.t0;
    }
    seg.calls = info.calls - seg.calls0;
    seg.tris = info.triangles - seg.tris0;
    this.cur.segments.push(seg);
  }

  begin(label) {
    if (!this.cur) return;
    const top = this.stack[this.stack.length - 1];
    if (top) this.closeSeg(top.seg);
    this.stack.push({ label, seg: this.openSeg(label) });
  }

  end() {
    if (!this.cur) return;
    const entry = this.stack.pop();
    if (!entry) return;
    this.closeSeg(entry.seg);
    const top = this.stack[this.stack.length - 1];
    if (top) top.seg = this.openSeg(top.label);
  }

  beginFrame() {
    this.cur = { segments: [], cpuMs: 0, t0: now() };
    this.stack = [];
    this.webgl.info.reset();
    this.begin(ROOT_SECTION);
  }

  endFrame() {
    while (this.stack.length) this.end();
    this.cur.cpuMs = now() - this.cur.t0;
    this.frames.push(this.cur);
    this.cur = null;
  }

  // ---------- instrumentation ----------

  /** Replace obj[key] with a version that times its body as `label` (undone by uninstall()). */
  wrap(obj, key, label) {
    const orig = obj?.[key];
    if (typeof orig !== 'function' || orig.__gpuWrapped) return;
    const self = this;
    const wrapped = function (...args) {
      self.begin(label);
      try {
        return orig.apply(this, args);
      } finally {
        self.end();
      }
    };
    wrapped.__gpuWrapped = true;
    const own = Object.prototype.hasOwnProperty.call(obj, key);
    obj[key] = wrapped;
    this.undo.push(() => {
      if (own) obj[key] = orig;
      else delete obj[key];
    });
  }

  /**
   * Instrument a game renderer (src/render/Renderer.js): every composer pass, the post effects
   * that render their own buffers, the shadow-map render and the floor reflection.
   */
  install(renderer) {
    this.uninstall();
    const info = this.webgl.info;
    this.savedAutoReset = info.autoReset;
    info.autoReset = false;
    const composer = renderer.post.composer;
    composer.passes.forEach((pass, i) => {
      const effects = pass.effects;
      let label;
      if (effects) label = effects.length > 1 ? 'EffectPass(main)' : `EffectPass(${effects[0]?.name ?? '?'})`;
      else label = pass.name || pass.constructor.name;
      this.wrap(pass, 'render', label);
      for (const fx of effects ?? []) {
        this.wrap(fx, 'update', `fx:${fx.name}`);
        if (fx.depthDownsamplingPass) {
          this.wrap(fx.depthDownsamplingPass, 'render', 'fx:SSAO.downsample');
          this.wrap(fx.ssaoPass, 'render', 'fx:SSAO.occlusion');
        }
        if (fx.luminancePass && fx.mipmapBlurPass) {
          this.wrap(fx.luminancePass, 'render', 'fx:Bloom.luminance');
          this.wrap(fx.mipmapBlurPass, 'render', 'fx:Bloom.mipmaps');
        }
      }
    });
    this.wrap(composer, 'blitDepthBuffer', 'depthBlit');
    this.wrap(this.webgl.shadowMap, 'render', 'shadowMap');
    this.wrap(renderer.floorReflector, 'render', 'floorReflection');
    this.installed = true;
  }

  uninstall() {
    for (const fn of this.undo.splice(0).reverse()) fn();
    if (this.savedAutoReset !== null) {
      this.webgl.info.autoReset = this.savedAutoReset;
      this.savedAutoReset = null;
    }
    this.installed = false;
  }

  // ---------- results ----------

  /** Read back every pending timer query (polls until available or `timeoutMs`). Returns false when the results are unreliable (GPU_DISJOINT). */
  async settle(timeoutMs = 4000) {
    if (!this.ext) return true;
    const gl = this.gl;
    const start = now();
    for (;;) {
      let pending = 0;
      for (const f of this.frames) {
        for (const s of f.segments) {
          if (!s.q) continue;
          if (gl.getQueryParameter(s.q, gl.QUERY_RESULT_AVAILABLE)) {
            s.gpuMs = gl.getQueryParameter(s.q, gl.QUERY_RESULT) / 1e6;
            gl.deleteQuery(s.q);
            s.q = null;
          } else {
            pending++;
          }
        }
      }
      if (!pending || now() - start > timeoutMs) break;
      await new Promise((r) => setTimeout(r, 4));
    }
    this.disjoint = !!gl.getParameter(this.ext.GPU_DISJOINT_EXT);
    return !this.disjoint;
  }

  reset() {
    for (const f of this.frames) for (const s of f.segments) if (s.q) this.gl.deleteQuery(s.q);
    this.frames = [];
    this.cur = null;
    this.stack = [];
  }

  /** Mean per-frame numbers over the recorded frames (see summarizeFrames). */
  summary() {
    return summarizeFrames(this.frames, { trim: 0.1 });
  }
}

/**
 * Average a list of recorded frames: per section (segments of the same label are summed within a
 * frame, then averaged across frames) plus the frame totals. Segments whose query never resolved
 * count as 0 and are reported in `unresolved`. `trim` drops that share of the slowest frames first. Pure, so it is unit-tested.
 */
export function summarizeFrames(allFrames, { trim = 0 } = {}) {
  let frames = allFrames;
  if (trim > 0 && allFrames.length >= 10) {
    // Drop the slowest `trim` share of frames (driver stalls, GPU clock ramps) so one hiccup cannot skew a row.
    const total = (f) => f.segments.reduce((t, s) => t + (s.gpuMs ?? 0), 0);
    const keep = allFrames.length - Math.floor(allFrames.length * trim);
    frames = allFrames.map((f) => [total(f), f]).sort((a, b) => a[0] - b[0]).slice(0, keep).map((x) => x[1]);
  }
  const n = frames.length;
  const sections = {};
  let gpu = 0;
  let cpu = 0;
  let calls = 0;
  let tris = 0;
  let unresolved = 0;
  for (const f of frames) {
    cpu += f.cpuMs;
    for (const s of f.segments) {
      if (s.gpuMs === undefined) {
        unresolved++;
        continue;
      }
      const sec = (sections[s.label] ??= { gpuMs: 0, cpuMs: 0, calls: 0, tris: 0 });
      sec.gpuMs += s.gpuMs;
      sec.cpuMs += s.cpuMs;
      sec.calls += s.calls;
      sec.tris += s.tris;
      gpu += s.gpuMs;
      calls += s.calls;
      tris += s.tris;
    }
  }
  const k = n || 1;
  for (const sec of Object.values(sections)) {
    sec.gpuMs /= k;
    sec.cpuMs /= k;
    sec.calls /= k;
    sec.tris /= k;
  }
  return { frames: n, gpuMs: gpu / k, cpuMs: cpu / k, calls: calls / k, tris: tris / k, sections, unresolved };
}

/** Frames per second a frame costing `gpuMs` of GPU and `cpuMs` of JS could sustain (whichever is the bottleneck). */
export function estimateFps(gpuMs, cpuMs) {
  const ms = Math.max(gpuMs, cpuMs);
  return ms > 0 ? 1000 / ms : 0;
}
