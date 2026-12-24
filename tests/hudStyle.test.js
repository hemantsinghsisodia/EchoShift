import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Style rules that keep the HUD readable. There is no layout engine here, so these pin the mechanism; the
 * layout itself was checked in the browser by comparing bounding boxes.
 */

const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Every `selector { declarations }` pair, in file order, media queries flattened. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) => {
  const decls = Object.fromEntries(
    body.split(';').map((d) => d.split(/:(.*)/s)).filter((d) => d.length > 1).map(([k, v]) => [k.trim(), v.trim()]),
  );
  return selectors.split(',').map((s) => ({ selector: s.trim(), decls }));
});

/** The rules whose subject is `id` itself (any prefix, no descendant or state suffix). */
const rulesFor = (id) => rules.filter((r) => new RegExp(`(^|\\s)${id}$`).test(r.selector));
const values = (list, prop) => list.filter((r) => prop in r.decls).map((r) => r.decls[prop]);

describe('title card and hint panel', () => {
  it('hang from one line, the panel below it and the card above it, so they cannot overlap', () => {
    expect(values(rulesFor('#guide'), 'top')).toEqual(['var(--card-line)']);
    expect(values(rulesFor('#toast'), 'top')).toEqual([]);
    const bottoms = values(rulesFor('#toast'), 'bottom');
    expect(bottoms).toHaveLength(1);
    expect(bottoms[0]).toMatch(/^calc\(100% - var\(--card-line\) \+ [1-9]\d*px\)$/);
  });

  it('get that line on desktop and on touch screens', () => {
    const owners = rules.filter((r) => '--card-line' in r.decls).map((r) => r.selector);
    expect(owners).toContain('#hud');
    expect(owners).toContain('body.touch #hud');
  });

  it('keep the card between the two corner panels', () => {
    const base = rulesFor('#toast').find((r) => r.selector === '#toast').decls;
    expect(base.left).toContain('var(--clear-left)');
    expect(base.right).toContain('var(--clear-right)');
  });
});

/** `a, b(c, d), e` split at its top-level commas. */
function layers(value) {
  const out = [''];
  let depth = 0;
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) out.push('');
    else out[out.length - 1] += ch;
  }
  return out;
}

const variables = Object.fromEntries([...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]));
const resolve = (value) => value.replace(/var\((--[\w-]+)\)/g, (_, name) => variables[name]);

/** `#rgb`, `#rrggbb`, `rgb()` or `rgba()` as [r, g, b, alpha]. */
function colour(text) {
  const hex = text.match(/#([0-9a-f]{6}|[0-9a-f]{3})\b/i)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)).concat(1);
  }
  const [r, g, b, a = 1] = text.match(/rgba?\(([^)]*)\)/)[1].split(',').map(Number);
  return [r, g, b, a];
}

const luminance = ([r, g, b]) =>
  [r, g, b]
    .map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);

const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** Every colour a CSS background can show over a white scene: each gradient stop of each layer, composited. */
function overWhite(background) {
  return layers(resolve(background))
    .reverse()
    .reduce(
      (below, layer) => {
        const stops = [...layer.matchAll(/rgba?\([^)]*\)|#[0-9a-f]{3,6}\b/gi)].map(([c]) => colour(c));
        return below.flatMap((under) => stops.map(([r, g, b, a]) => [r, g, b].map((c, i) => c * a + under[i] * (1 - a))));
      },
      [[255, 255, 255]],
    );
}

describe('title screen buttons', () => {
  const last = (selector, prop) => values(rules.filter((r) => r.selector === selector), prop).at(-1);
  const states = [
    ['at rest', (prop) => last('#menu .btn', prop) ?? last('.btn', prop)],
    ['under the pointer', (prop) => last('#menu .btn:hover', prop) ?? last('.btn:hover', prop) ?? last('.btn', prop)],
    ['with keyboard focus', (prop) => last('#menu .btn:focus-visible', prop) ?? last('.btn:focus-visible', prop) ?? last('.btn', prop)],
  ];

  it.each(states)('keep their labels readable over a white scene %s', (_, style) => {
    const label = colour(resolve(style('color')));
    for (const backing of overWhite(style('background'))) expect(contrast(label, backing)).toBeGreaterThanOrEqual(4.5);
  });
});
