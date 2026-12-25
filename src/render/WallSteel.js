import * as THREE from 'three';
import { RAIL, SKIRTING, CORNICE, CORNICE_ABOVE, POST_PITCH, POST_WIDTH } from './Materials.js';

/**
 * The walls' real steel: a rail at mid height, a skirting, a cornice and a post every 5 m, standing off the wall
 * shader's painted ones. `wallSteel` is pure layout; `buildWallSteel` draws the whole lab's as one mesh. It is drawing
 * only: nothing collides with it.
 */

/** How far each run stands off its wall (m). The post is deepest, so it passes in front of the rails. */
export const STEEL_DEPTH = { rail: 0.045, skirt: 0.03, cornice: 0.05, post: 0.065 };
/** The bevel on the long front edges (m). */
const CHAMFER = 0.012;
/** A shorter leftover is dropped (m). */
const MIN_RUN = 0.15;
/** A post keeps this far from the end of its wall face and from an inner corner (m). */
const POST_CLEAR = 0.5;
const EPS = 1e-4;

/** The four upright faces of a box: the way each looks, the plane it lies in and the stretch it covers. */
export function faces({ min: [x0, , z0], max: [x1, , z1] }) {
  return [
    { n: [1, 0], at: x1, from: z0, to: z1, rotY: Math.PI / 2 },
    { n: [-1, 0], at: x0, from: z0, to: z1, rotY: -Math.PI / 2 },
    { n: [0, 1], at: z1, from: x0, to: x1, rotY: 0 },
    { n: [0, -1], at: z0, from: x0, to: x1, rotY: Math.PI },
  ];
}

/** For a face: the box axis its normal lies on (0 x, 2 z), the one along it, and which way it looks. */
const axes = ([nx, nz]) => (nx ? { across: 0, along: 2, sign: nx } : { across: 2, along: 0, sign: nz });

/** The wall faces that lie in one plane and look the same way, each with its height. */
function planesOf(walls) {
  const planes = new Map();
  for (const wall of walls) {
    for (const { n, at, from, to } of faces(wall)) {
      const key = `${n}:${at.toFixed(4)}`;
      if (!planes.has(key)) planes.set(key, { n, at, list: [] });
      planes.get(key).list.push({ from, to, y0: wall.min[1], y1: wall.max[1] });
    }
  }
  return [...planes.values()];
}

/** Overlapping and touching stretches made one. */
function union(spans) {
  const out = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + EPS) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** The parts of the stretches that lie within any of `others`. */
const within = (spans, others) =>
  spans.flatMap(([a, b]) => others.map(([c, d]) => [Math.max(a, c), Math.min(b, d)]).filter(([s, e]) => e - s > EPS));

/** The stretches left after taking out every box that stands in the strip `depth` deep in front of the face, at y0..y1. */
function clearOf(spans, { n, at }, y0, y1, depth, boxes) {
  const { across, along, sign } = axes(n);
  const near = Math.min(at, at + sign * depth);
  const far = near + depth;
  for (const box of boxes) {
    if (box.min[across] >= far - EPS || box.max[across] <= near + EPS || box.min[1] >= y1 - EPS || box.max[1] <= y0 + EPS) continue;
    const a = box.min[along];
    const b = box.max[along];
    spans = spans.flatMap(([from, to]) =>
      b <= from || a >= to
        ? [[from, to]]
        : [[from, a], [b, to]].filter(([s, e]) => e - s > EPS),
    );
  }
  return spans;
}

/**
 * Where the steel of one space goes. `area` is `{ bounds, height, walls, solids, floors, keep, conduits }`: the inside
 * of a room or corridor, its ceiling height, the boxes that carry steel, every box that can bury a face or stand against
 * one, the floor slabs, the spaces to keep clear (`{ min, max }`, with `only` naming the one kind of run they cut), and
 * the floor conduits, which the skirting and a post's foot make way for.
 *
 * Returns runs `{ kind, n, at, from, to, y0, y1, depth }` in world metres: the wall face's normal and plane, the
 * stretch along it and the height. A horizontal run that reaches round a free corner has `miter[end]` set for that end,
 * and one that just stops, with nothing solid to butt against, has `taper[end]`: it slants back to the wall.
 */
export function wallSteel(area) {
  const { bounds: b, height, walls, solids, floors, keep, conduits = [] } = area;
  const kept = (kind) => keep.filter((k) => !k.only || k.only === kind);
  const solidAt = (x, y, z) => solids.some((s) => x > s.min[0] && x < s.max[0] && y > s.min[1] && y < s.max[1] && z > s.min[2] && z < s.max[2]);
  const inBounds = (x, z) => x > b.minX - EPS && x < b.maxX + EPS && z > b.minZ - EPS && z < b.maxZ + EPS;
  const out = [];

  for (const plane of planesOf(walls)) {
    const { n, at, list } = plane;
    const { across, along, sign } = axes(n);
    const [low, high] = across === 0 ? [b.minX, b.maxX] : [b.minZ, b.maxZ];
    // A face outside the space, or looking out of it.
    if (at + sign * 0.01 <= low || at + sign * 0.01 >= high) continue;
    const limits = [along === 0 ? [b.minX, b.maxX] : [b.minZ, b.maxZ]];

    /** A wall end you can walk round: open just past it, both behind the plane and in front. */
    const free = (end, dir, y) =>
      [-0.01, 0.01].every((off) => {
        const s = end + dir * 0.01;
        const p = at + sign * off;
        const [x, z] = across === 0 ? [p, s] : [s, p];
        return inBounds(x, z) && !solidAt(x, y, z);
      });

    const run = (kind, y0, y1, covering) => {
      const depth = STEEL_DEPTH[kind];
      for (const [start, end] of union(list.filter(covering).map((f) => [f.from, f.to]))) {
        const y = (y0 + y1) / 2;
        const corner = [free(start, -1, y), free(end, 1, y)];
        const reach = [corner[0] ? start - depth : start, corner[1] ? end + depth : end];
        let spans = within([reach], limits);
        if (kind === 'skirt') {
          // Only where there is floor under it, not out over a pit.
          const middle = at + (sign * depth) / 2;
          const under = union(floors.filter((f) => f.min[across] <= middle && f.max[across] >= middle).map((f) => [f.min[along], f.max[along]]));
          // The corner piece itself has no floor slab of its own to ask for.
          const widened = under.map(([s, e]) => [corner[0] && s <= start + EPS ? s - depth : s, corner[1] && e >= end - EPS ? e + depth : e]);
          spans = within(spans, widened);
        }
        spans = clearOf(spans, plane, y0, y1, depth, [...solids, ...kept(kind), ...(kind === 'skirt' ? conduits : [])]);
        for (const [from, to] of spans) {
          if (to - from < MIN_RUN) continue;
          const miter = [corner[0] && Math.abs(from - reach[0]) < EPS, corner[1] && Math.abs(to - reach[1]) < EPS];
          out.push({ kind, n, at, from, to, y0, y1, depth, miter });
        }
      }
    };

    run('rail', RAIL.lo, RAIL.hi, (f) => f.y0 <= RAIL.lo && f.y1 >= RAIL.hi);
    run('skirt', 0, SKIRTING, (f) => f.y0 <= EPS && f.y1 >= SKIRTING);
    const toCeiling = (f) => f.y1 >= height - 0.01 && f.y1 > CORNICE_ABOVE;
    run('cornice', height - CORNICE, height, (f) => toCeiling(f) && f.y0 <= height - CORNICE);

    // Posts stand on the face's full-height stretches, well clear of where the wall ends or another wall meets it.
    const full = union(list.filter((f) => toCeiling(f) && f.y0 <= SKIRTING).map((f) => [f.from, f.to]));
    const depth = STEEL_DEPTH.post;
    for (const [start, end] of clearOf(within(full, limits), plane, SKIRTING, height, depth, walls)) {
      for (let k = Math.ceil((start + POST_CLEAR) / POST_PITCH); k * POST_PITCH <= end - POST_CLEAR; k++) {
        const span = [k * POST_PITCH - POST_WIDTH / 2, k * POST_PITCH + POST_WIDTH / 2];
        const whole = (boxes, y0, y1) => clearOf([span], plane, y0, y1, depth, boxes).some(([s, e]) => e - s > POST_WIDTH - EPS);
        // A `snug` space takes its own height out of a post, as its object hides the cut ends; any other takes the post.
        const [snug, others] = [kept('post').filter((box) => box.snug), kept('post').filter((box) => !box.snug)];
        if (!whole([...solids, ...others], SKIRTING, height)) continue;
        // Down to the floor, unless something low is in the way of its foot.
        const y0 = whole([...others, ...conduits], 0, SKIRTING) ? 0 : SKIRTING;
        let pieces = [[y0, height]];
        for (const box of snug) {
          if (whole([box], box.min[1], box.max[1])) continue;
          pieces = pieces.flatMap(([a, b]) => [[a, Math.min(b, box.min[1])], [Math.max(a, box.max[1]), b]].filter(([s, e]) => e - s >= MIN_RUN));
        }
        for (const [bottom, top] of pieces) out.push({ kind: 'post', n, at, from: span[0], to: span[1], y0: bottom, y1: top, depth });
      }
    }
  }
  return mitred(out).map((r) => (r.kind === 'post' ? r : { ...r, taper: [r.from, r.to].map((w, end) => !r.miter[end] && !butts(r, w, end)) }));

  /** Whether an end of a run meets something: another wall, or a space marked `snug`, whose object hides the cut. */
  function butts({ n, at, y0, y1, depth }, w, end) {
    const { across, along, sign } = axes(n);
    const p = [0, (y0 + y1) / 2, 0];
    p[across] = at + (sign * depth) / 2;
    p[along] = w + (end ? 0.01 : -0.01);
    return [...solids, ...keep.filter((k) => k.snug)].some((s) => p.every((v, i) => v > s.min[i] && v < s.max[i]));
  }
}

/** Whether another run turns the corner at one end of `run`: in the end face there, mitred back to `run`'s plane. */
function turnsAt(runs, run, end) {
  const axis = run.n[0] ? 0 : 1;
  const corner = end ? run.to - run.depth : run.from + run.depth;
  return runs.some(
    (o) =>
      o.kind === run.kind &&
      o.n[axis] === 0 &&
      o.n[1 - axis] === (end ? 1 : -1) &&
      Math.abs(o.at - corner) < EPS &&
      [o.from + o.depth, o.to - o.depth].some((c, e) => o.miter?.[e] && Math.abs(c - run.at) < EPS),
  );
}

/** A corner is mitred only where both its runs are there: alone, a run stops flush with the wall's edge. */
function mitred(runs) {
  for (const run of runs) {
    run.miter?.forEach((on, end) => {
      if (!on || turnsAt(runs, run, end)) return;
      run.miter[end] = false;
      if (end) run.to -= run.depth;
      else run.from += run.depth;
    });
  }
  return runs.filter((r) => r.kind === 'post' || r.to - r.from >= MIN_RUN);
}

/** Vertex shades: the ambient light is so even that the chamfers need their own light and shade. */
const SHADE = { up: 1.25, down: 0.75, side: 1.1, flat: 1 };

/**
 * One run's triangles: its box profile without the back, the long front edges chamfered. The section is taken in
 * `(t, v)`, `t` out from the wall and `v` across the bar (height for a horizontal run, along the wall for a post), and
 * drawn out along the bar; a mitred end slants out at 45 degrees, to meet the other run of a corner, a tapered one back.
 */
function addRun(data, run) {
  const { kind, n, at, from, to, y0, y1, depth, miter = [false, false], taper = [false, false] } = run;
  const { sign, across } = axes(n);
  const post = kind === 'post';
  const [v0, v1] = post ? [from, to] : [y0, y1];
  const [w0, w1] = post ? [y0, y1] : [from, to];
  /** How far in from its end the bar starts, `t` out from the wall. */
  const slant = (end, t) => (miter[end] ? depth - t : taper[end] ? t : 0);
  const ends = [(t) => w0 + slant(0, t), (t) => w1 - slant(1, t)];
  /** World position of section point (t, v) at station w. */
  const world = (t, v, w) => {
    const p = [0, post ? w : v, 0];
    p[across] = at + sign * t;
    p[2 - across] = post ? v : w;
    return p;
  };
  /** The same for a direction given as its parts out of the wall, across the bar and along it. */
  const turn = (dt, dv, dw) => {
    const d = [0, post ? dw : dv, 0];
    d[across] = sign * dt;
    d[2 - across] = post ? dv : dw;
    return d;
  };

  const section = [
    [0, v0],
    [depth - CHAMFER, v0],
    [depth, v0 + CHAMFER],
    [depth, v1 - CHAMFER],
    [depth - CHAMFER, v1],
    [0, v1],
  ];
  const sides = [
    { out: [0, -1], shade: SHADE.flat, skip: kind === 'skirt' }, // on the floor
    { out: [1, -1], shade: post ? SHADE.side : SHADE.down },
    { out: [1, 0], shade: SHADE.flat },
    { out: [1, 1], shade: post ? SHADE.side : SHADE.up },
    { out: [0, 1], shade: SHADE.flat, skip: kind === 'cornice' }, // against the ceiling
  ];
  sides.forEach(({ out, shade, skip }, i) => {
    if (skip) return;
    const [a, c] = [section[i], section[i + 1]];
    const quad = [world(...a, ends[0](a[0])), world(...c, ends[0](c[0])), world(...c, ends[1](c[0])), world(...a, ends[1](a[0]))];
    addFace(data, quad, turn(out[0], out[1], 0), shade);
  });
  // A post's ends are in the floor and the ceiling.
  if (post) return;
  ends.forEach((end, i) => {
    addFace(data, section.map(([t, v]) => world(t, v, end(t))), turn(0, 0, i ? 1 : -1), taper[i] ? SHADE.side : SHADE.flat);
  });
}

/** A flat convex face as a fan of triangles, wound to look the way `towards` points. */
function addFace({ position, normal, color }, corners, towards, shade) {
  const [a, b, c] = corners.map((p) => new THREE.Vector3(...p));
  const face = b.sub(a).cross(c.sub(a)).normalize();
  if (face.x * towards[0] + face.y * towards[1] + face.z * towards[2] < 0) {
    face.negate();
    corners = [...corners].reverse();
  }
  for (let i = 1; i + 1 < corners.length; i++) {
    for (const p of [corners[0], corners[i], corners[i + 1]]) {
      position.push(...p);
      normal.push(face.x, face.y, face.z);
      color.push(shade, shade, shade);
    }
  }
}

/** The steel of every area as one mesh, and so one draw call. */
export function buildWallSteel(areas, material) {
  const data = { position: [], normal: [], color: [] };
  for (const area of areas) for (const run of wallSteel(area)) addRun(data, run);
  const geometry = new THREE.BufferGeometry();
  for (const [name, values] of Object.entries(data)) geometry.setAttribute(name, new THREE.Float32BufferAttribute(values, 3));
  geometry.computeBoundingSphere();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'wall-steel';
  // It only receives: too shallow to cast a shadow worth a pass of its own.
  mesh.receiveShadow = true;
  return mesh;
}
