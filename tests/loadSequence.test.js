import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import { LoadProgress, downloadProgress } from '../src/core/LoadProgress.js';
import { FILE_JOBS, LOAD_WEIGHTS, STALL_MS, loadSequence, nextPaint, untilStalled } from '../src/core/loadSequence.js';
import { loadingScreen } from '../src/ui/LoadingScreen.js';
import { UI } from '../src/ui/UI.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const full = () => {
  const progress = new LoadProgress();
  for (const [name, weight] of Object.entries(LOAD_WEIGHTS)) progress.add(name, weight);
  return progress;
};

describe('load progress', () => {
  it('weighs each job by its share', () => {
    const seen = [];
    const progress = new LoadProgress((value) => seen.push(value));
    progress.add('a', 3);
    progress.add('b', 1);
    expect(progress.value).toBe(0);
    progress.set('a', 0.5);
    progress.done('b');
    expect(progress.value).toBeCloseTo(0.625, 10);
    progress.done('a');
    expect(progress.value).toBe(1);
    expect(seen).toEqual([0.375, 0.625, 1]);
  });

  it('never goes backwards, clamps, and takes nothing from a number it cannot read', () => {
    const onChange = vi.fn();
    const progress = new LoadProgress(onChange);
    progress.add('a', 1);
    progress.set('a', 0.6);
    for (const bad of [0.2, -3, NaN, Infinity, undefined]) progress.set('a', bad);
    progress.set('unknown', 1);
    expect(progress.value).toBeCloseTo(0.6, 10);
    expect(onChange).toHaveBeenCalledTimes(1);
    progress.set('a', 7);
    expect(progress.value).toBe(1);
  });

  it('counts every report on a known job as a sign of life, even one that moves nothing', () => {
    const progress = new LoadProgress();
    progress.add('a', 1);
    progress.set('a', NaN);
    progress.set('a', 0);
    progress.set('unknown', 1);
    expect(progress.beats).toBe(2);
    expect(progress.value).toBe(0);
  });

  it('gives the files about half the bar and the shaders most of the rest', () => {
    const total = Object.values(LOAD_WEIGHTS).reduce((a, b) => a + b, 0);
    const files = FILE_JOBS.reduce((a, name) => a + LOAD_WEIGHTS[name], 0);
    expect(files / total).toBeCloseTo(0.5, 1);
    expect(LOAD_WEIGHTS.shaders / total).toBeCloseTo(0.45, 1);
    expect(Object.keys(LOAD_WEIGHTS)).toEqual(expect.arrayContaining(FILE_JOBS));
  });

  it('turns a download event into a share, clamped, and NaN while the size is unknown', () => {
    expect(downloadProgress(undefined)).toBeUndefined();
    const seen = [];
    const report = downloadProgress((f) => seen.push(f));
    report({ loaded: 50, total: 200 });
    // A compressed answer: more bytes arrive than were announced.
    report({ loaded: 300, total: 200 });
    report({ loaded: 300, total: 0 });
    expect(seen).toEqual([0.25, 1, NaN]);
  });
});

/** A clock that only `wait` moves. */
const clock = () => {
  const c = { t: 0 };
  c.now = () => c.t;
  c.wait = async (ms) => {
    c.t += ms;
    await null;
  };
  return c;
};

describe('giving up on files that stopped arriving', () => {
  it('waits for as long as something is heard', async () => {
    const progress = full();
    const c = clock();
    let release;
    const all = new Promise((resolve) => (release = resolve));
    let polls = 0;
    const wait = async (ms) => {
      await c.wait(ms);
      // A slow file: far longer than the stall limit, but never quiet.
      if (++polls % 20 === 0) progress.set('kit', polls / 1000);
      if (polls === 200) release();
    };
    expect(await untilStalled(all, progress, { now: c.now, wait })).toBe(true);
    expect(c.t).toBeGreaterThan(STALL_MS * 3);
  });

  it('gives up after the limit of silence', async () => {
    const c = clock();
    expect(await untilStalled(new Promise(() => {}), full(), { now: c.now, wait: c.wait })).toBe(false);
    expect(c.t).toBeGreaterThanOrEqual(STALL_MS);
    expect(c.t).toBeLessThan(STALL_MS + 2000);
  });

  it('takes a failed load as settled', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = clock();
    expect(await untilStalled(Promise.reject(new Error('boom')), full(), { now: c.now, wait: c.wait })).toBe(true);
    expect(error).toHaveBeenCalled();
  });
});

describe('the order of the load', () => {
  const run = async (patch = {}) => {
    const order = [];
    const progress = full();
    const values = [];
    progress.onChange = (v) => values.push(v);
    let release;
    const files = new Promise((resolve) => (release = resolve));
    const done = loadSequence({
      files,
      progress,
      stage: (s) => order.push(`stage ${s}`),
      compile: async (report) => {
        order.push('compile');
        report(0.5);
        await null;
        order.push('compiled');
      },
      draw: () => order.push('draw'),
      start: () => order.push('start'),
      paint: async () => order.push('paint'),
      wait: async () => new Promise((r) => setTimeout(r, 0)),
      ...patch,
    });
    await new Promise((r) => setTimeout(r, 5));
    const early = [...order];
    order.push('files in');
    release();
    await done;
    return { order, early, progress, values };
  };

  it('compiles only once the files are in, draws once, and only then starts the game', async () => {
    const { order, early, progress, values } = await run();
    expect(early).toEqual([]);
    expect(order).toEqual(['files in', 'stage graphics', 'paint', 'compile', 'compiled', 'paint', 'draw', 'paint', 'start']);
    expect(progress.value).toBe(1);
    expect(values).toEqual([...values].sort((a, b) => a - b));
  });

  it('starts the game even when the compile and the first frame fail', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { order, progress } = await run({
      compile: async () => {
        throw new Error('compile');
      },
      draw: () => {
        throw new Error('draw');
      },
    });
    expect(order.at(-1)).toBe('start');
    expect(progress.value).toBe(1);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('starts without files that never come', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = clock();
    const progress = full();
    const order = [];
    await loadSequence({
      files: new Promise(() => {}),
      progress,
      compile: async () => order.push('compile'),
      draw: () => order.push('draw'),
      start: () => order.push('start'),
      paint: async () => {},
      now: c.now,
      wait: c.wait,
    });
    expect(order).toEqual(['compile', 'draw', 'start']);
    expect(warn).toHaveBeenCalled();
    expect(progress.value).toBe(1);
  });

  it('paints before going on, and does not hang where no animation frame comes', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 0);
    await nextPaint();
    vi.stubGlobal('requestAnimationFrame', (fn) => fn());
    await nextPaint();
  });
});

/** An element that keeps what is written to it. */
const element = () => {
  const attributes = {};
  const classes = new Set();
  return {
    attributes,
    classes,
    style: {},
    textContent: '',
    setAttribute: (name, value) => (attributes[name] = value),
    classList: {
      add: (c) => classes.add(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
  };
};

describe('the loading screen', () => {
  const screen = () => {
    const parts = new Map();
    const root = element();
    root.querySelector = (selector) => {
      if (!parts.has(selector)) parts.set(selector, element());
      return parts.get(selector);
    };
    return { root, parts, ui: loadingScreen(root) };
  };

  it('shows the share, rounded down, and which stage it is in', () => {
    const { parts, ui } = screen();
    ui.update(0.4999, 'files');
    expect(parts.get('.loading-fill').style.transform).toBe('scaleX(0.4999)');
    expect(parts.get('.loading-percent').textContent).toBe('49%');
    expect(parts.get('[role="progressbar"]').attributes['aria-valuenow']).toBe('49');
    expect(parts.get('.loading-status').textContent).toBe('DOWNLOADING THE LAB');
    ui.update(0.999999999999, 'graphics');
    expect(parts.get('.loading-status').textContent).toBe('PREPARING GRAPHICS');
    expect(parts.get('.loading-percent').textContent).toBe('100%');
  });

  it('takes the bar away when the game cannot start, and itself when it has', () => {
    const { root, parts, ui } = screen();
    ui.fail('WEBGL UNAVAILABLE // no');
    expect(parts.get('.loading-text').textContent).toBe('WEBGL UNAVAILABLE // no');
    for (const s of ['.loading-progress', '.loading-status', '.loading-note']) expect(parts.get(s).classes.has('hidden')).toBe(true);
    ui.hide();
    expect(root.classes.has('hidden')).toBe(true);
  });

  const html = fs.readFileSync('index.html', 'utf8').replace(/\r\n/g, '\n');
  const block = (id) => html.slice(html.indexOf(`id="${id}"`));

  it('is in the page before any script, at zero, over a menu that is not yet there', () => {
    const loading = block('loading');
    expect(loading).toMatch(/role="progressbar"[^>]*aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"/);
    for (const part of ['loading-fill', 'loading-percent">0%', 'loading-status', 'The first visit takes the longest.']) expect(loading).toContain(part);
    expect(html).toContain('<div id="menu" class="screen hidden">');
    expect(html).not.toMatch(/<div id="loading" class="screen[^"]*hidden/);
  });

  it('moves its bar by transform alone, which keeps going while the thread is held', () => {
    const css = fs.readFileSync('src/styles/main.css', 'utf8');
    expect(css).toMatch(/\.loading-fill \{[^}]*transform: scaleX\(0\);[^}]*transition: transform/);
    expect(css).toMatch(/@keyframes loadingSweep \{ to \{ transform: translateX\([^)]+\); \} \}/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{ \.loading-sweep \{ display: none; \} \}/);
  });

  it('has the tip about the graphics card in the menu, between the buttons and the foot line, hidden until asked for', () => {
    const menu = html.slice(html.indexOf('id="menu"'), html.indexOf('class="menu-foot"'));
    expect(menu.indexOf('id="gpu-tip"')).toBeGreaterThan(menu.indexOf('</nav>'));
    expect(menu).toContain('<aside id="gpu-tip" class="gpu-tip hidden">');
    expect(menu).toContain('MORE FRAMES PER SECOND');
    expect(menu).toContain('Settings › System › Display › Graphics');
    expect(menu).toContain('High performance');
    expect(menu).toContain('id="gpu-now" class="gpu-tip-now hidden">NOW RUNNING ON: <b id="gpu-name"></b>');
  });

  it('shows the tip where asked, and the card only when it is known', () => {
    const parts = { 'gpu-tip': element(), 'gpu-now': element(), 'gpu-name': element() };
    for (const part of Object.values(parts)) part.classes.add('hidden');
    vi.stubGlobal('document', { getElementById: (id) => parts[id] });
    UI.prototype.gpuTip(true, 'NVIDIA <b>');
    expect(parts['gpu-tip'].classes.has('hidden')).toBe(false);
    expect(parts['gpu-now'].classes.has('hidden')).toBe(false);
    expect(parts['gpu-name'].textContent).toBe('NVIDIA <b>');
    UI.prototype.gpuTip(true, '');
    expect(parts['gpu-now'].classes.has('hidden')).toBe(true);
    UI.prototype.gpuTip(false, '');
    expect(parts['gpu-tip'].classes.has('hidden')).toBe(true);
  });
});
