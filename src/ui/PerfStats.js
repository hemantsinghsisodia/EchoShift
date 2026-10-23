/** Pure helpers for the on-screen performance overlay (F3 / Settings > Show FPS). */

/** A buffer more than this fraction smaller than the screen's physical pixels counts as upscaled. */
const UPSCALE_TOLERANCE = 0.05;

/**
 * Rolling frame-time stats from the render dt: the average over a short window (FPS) and the
 * worst frame over a longer one (stutter). Frames are stored in order and trimmed by total time.
 */
export class FrameStats {
  constructor({ avgSeconds = 0.5, maxSeconds = 2 } = {}) {
    this.avgSeconds = avgSeconds;
    this.maxSeconds = maxSeconds;
    this.frames = [];
    this.sum = 0;
  }

  push(dt) {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    this.frames.push(dt);
    this.sum += dt;
    while (this.frames.length > 1 && this.sum - this.frames[0] >= this.maxSeconds) {
      this.sum -= this.frames.shift();
    }
  }

  reset() {
    this.frames.length = 0;
    this.sum = 0;
  }

  /** Mean frame time (seconds) over the newest `avgSeconds` of frames. */
  meanDt() {
    let t = 0;
    let n = 0;
    for (let i = this.frames.length - 1; i >= 0 && t < this.avgSeconds; i--, n++) t += this.frames[i];
    return n ? t / n : 0;
  }

  avgMs() {
    return this.meanDt() * 1000;
  }

  fps() {
    const d = this.meanDt();
    return d ? 1 / d : 0;
  }

  /** Worst frame time in milliseconds over the long window. */
  maxMs() {
    let m = 0;
    for (const f of this.frames) if (f > m) m = f;
    return m * 1000;
  }
}

/** True when the drawing buffer is more than 5% smaller than the screen's physical pixels in either axis. */
export function isUpscaled(buffer, screen) {
  if (!(screen.w > 0) || !(screen.h > 0)) return false;
  return Math.min(buffer.w / screen.w, buffer.h / screen.h) < 1 - UPSCALE_TOLERANCE;
}

/** `ULTRA`, `HIGH (auto)`, or `MEDIUM (auto ↓ from HIGH)` once adaptive quality has stepped down. */
export function tierLabel({ tier, setting, baseTier }) {
  const name = tier.toUpperCase();
  if (setting !== 'auto') return name;
  if (tier === baseTier) return `${name} (auto)`;
  return `${name} (auto ↓ from ${baseTier.toUpperCase()})`;
}

/** Text for the three overlay lines plus whether the resolution line should warn. */
export function formatPerf({ stats, tier, setting, baseTier, buffer, screen, pixelRatio, dpr }) {
  const upscaled = isUpscaled(buffer, screen);
  let res = `render ${buffer.w}×${buffer.h} @${pixelRatio.toFixed(2)}x · screen ${screen.w}×${screen.h} · dpr ${dpr.toFixed(2)}`;
  if (upscaled) res += ' (upscaled)';
  else if (dpr < 1) res += ' (zoomed out)';
  return {
    fps: `FPS ${stats.fps().toFixed(0)}  ${stats.avgMs().toFixed(1)} ms  max ${stats.maxMs().toFixed(1)} ms`,
    tier: tierLabel({ tier, setting, baseTier }),
    res,
    upscaled,
  };
}
