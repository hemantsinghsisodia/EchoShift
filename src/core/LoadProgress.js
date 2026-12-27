/**
 * A file loader's progress callback that reports the share downloaded to `onProgress`, or nothing if there is no one to
 * tell. NaN while the size is unknown; a compressed answer can bring more bytes than it announced, so the share stops at 1.
 */
export function downloadProgress(onProgress) {
  if (!onProgress) return undefined;
  return ({ loaded, total }) => onProgress(total > 0 ? Math.min(1, loaded / total) : NaN);
}

/**
 * How far the load is, as one number for the bar. Each job has a weight, its rough share of the wait, and `value` is the
 * weighted sum of how far each one has got. Nothing here touches the page, so it runs headless.
 */
export class LoadProgress {
  constructor(onChange) {
    this.onChange = onChange;
    this.jobs = new Map();
    this.total = 0;
    /** Counts every report, moving or not: a load that is still being heard from has not stalled. */
    this.beats = 0;
  }

  /** Add every job before the first report, or the bar would fall back. */
  add(name, weight) {
    if (this.jobs.has(name) || !(weight > 0 && weight < Infinity)) return;
    this.jobs.set(name, { weight, fraction: 0 });
    this.total += weight;
  }

  /** `fraction` of one job, 0..1. A bar never goes backwards; a fraction that is not a number (size unknown) moves nothing. */
  set(name, fraction) {
    const job = this.jobs.get(name);
    if (!job) return;
    this.beats++;
    if (!Number.isFinite(fraction)) return;
    const next = Math.min(1, Math.max(job.fraction, fraction));
    if (next === job.fraction) return;
    job.fraction = next;
    this.onChange?.(this.value);
  }

  done(name) {
    this.set(name, 1);
  }

  get value() {
    let sum = 0;
    for (const { weight, fraction } of this.jobs.values()) sum += weight * fraction;
    return this.total ? sum / this.total : 0;
  }
}
