import { LIGHT_SETTINGS, LIGHT_STEP, WALL_HALF, lightKnots, sampleLight, uprightCurve } from './LightFile.js';

/**
 * Bakes the light of the lab (see LightFile for what is kept). For tools/bake_light.mjs and the tests: the game reads
 * the file and never imports this.
 *
 * The ceiling lamps are rectangles that shine down. What one gives a point is worked out exactly from its corners
 * (Lambert's formula for a flat source), times the share of it, sampled over its face, that no wall or bench hides. The
 * light then bounces off patches of floor, walls, ceiling and benches the same way, so that nothing is left to chance:
 * no noise, and the same bytes every time.
 */

/** How far a point stands off its surface (m), so that the surface does not hide things from itself. */
const LIFT = 0.02;
/** A texel this far inside a block's footprint holds the light on its top; nearer the edge, the floor beside it. */
const BLOCK_RIM = 0.2;
/** The most a dark stretch of floor is lifted by. */
const MOST_LIFT = 20;
/** The top knot is sampled this far under its height (m). */
const SILL_DIP = 0.05;
/** How far out an upright face is felt by a texel (m): wholly its own within FACE_NEAR, not at all beyond FACE_FAR. */
const FACE_NEAR = 0.6;
const FACE_FAR = 1;
/** A face says nothing further than this past its ends: nothing on it reads there, and a doorway is not its wall. */
const FACE_END = 0.2;
/** How quickly the share of the nearer of two faces takes over (m). */
const FACE_SOFT = 0.12;
/** A face also answers for a knot this far above or below it (m): the top of a ledge, the foot of a lintel. */
const FACE_REACH = 0.7;
/** Beyond this many times its size, a patch is taken as a small round source. */
const FAR_PATCH = 3;
const MARGIN = 1;
const GOLDEN = 0.6180339887498949;

const AXES = [
  [2, 1],
  [0, 2],
  [0, 1],
];
/** The ways an upright surface can look, as the air's light is kept: +x, -x, +z, -z. */
const AIR_NORMALS = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
];
const UP = [[0, 1, 0]];
const DOWN = [[0, -1, 0]];

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const inside = (b, x, y, z) => x > b.min[0] && x < b.max[0] && y > b.min[1] && y < b.max[1] && z > b.min[2] && z < b.max[2];
const insideAny = (boxes, x, y, z) => {
  for (let i = 0; i < boxes.length; i++) if (inside(boxes[i], x, y, z)) return true;
  return false;
};

/* ------------------------------------------------------------------ Hiding */

/** Boxes as one flat array, (x0, y0, z0, x1, y1, z1) each. */
const packBoxes = (boxes) => Float64Array.from(boxes.flatMap((b) => [...b.min, ...b.max]));

/** The boxes (indices into `d`) that reach into the space between `lo` and `hi`: only they can hide anything there. */
function within(d, from, count, lx, ly, lz, hx, hy, hz, out) {
  let n = 0;
  for (let k = 0; k < count; k++) {
    const i = from ? from[k] : k;
    const o = i * 6;
    if (d[o] < hx - 1e-6 && d[o + 3] > lx + 1e-6 && d[o + 1] < hy - 1e-6 && d[o + 4] > ly + 1e-6 && d[o + 2] < hz - 1e-6 && d[o + 5] > lz + 1e-6) out[n++] = i;
  }
  return n;
}

/** Whether the straight line from a to b passes into any of the `count` boxes listed. */
function blocked(d, list, count, ax, ay, az, bx, by, bz) {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  for (let k = 0; k < count; k++) {
    const o = list[k] * 6;
    let enter = 0;
    let exit = 1;
    if (dx !== 0) {
      const p = (d[o] - ax) / dx;
      const q = (d[o + 3] - ax) / dx;
      enter = Math.max(enter, Math.min(p, q));
      exit = Math.min(exit, Math.max(p, q));
    } else if (ax <= d[o] || ax >= d[o + 3]) continue;
    if (dy !== 0) {
      const p = (d[o + 1] - ay) / dy;
      const q = (d[o + 4] - ay) / dy;
      enter = Math.max(enter, Math.min(p, q));
      exit = Math.min(exit, Math.max(p, q));
    } else if (ay <= d[o + 1] || ay >= d[o + 4]) continue;
    if (dz !== 0) {
      const p = (d[o + 2] - az) / dz;
      const q = (d[o + 5] - az) / dz;
      enter = Math.max(enter, Math.min(p, q));
      exit = Math.min(exit, Math.max(p, q));
    } else if (az <= d[o + 2] || az >= d[o + 5]) continue;
    if (exit - enter > 1e-7) return true;
  }
  return false;
}

/* ------------------------------------------------------------- Flat sources */

const rect = new Float64Array(12);
const clipped = new Float64Array(24);

/**
 * The share of the light of a flat source with corners `c` (x, y, z each, in order round it) that reaches a small surface
 * at (px, py, pz) facing (nx, ny, nz): 1 for a source that fills everything it can see. The part behind the surface is
 * cut off.
 */
export function formFactor(px, py, pz, nx, ny, nz, c) {
  let count = 0;
  let ax = c[9] - px;
  let ay = c[10] - py;
  let az = c[11] - pz;
  let ah = ax * nx + ay * ny + az * nz;
  for (let i = 0; i < 12; i += 3) {
    const bx = c[i] - px;
    const by = c[i + 1] - py;
    const bz = c[i + 2] - pz;
    const bh = bx * nx + by * ny + bz * nz;
    if (ah > 0 !== bh > 0) {
      const t = ah / (ah - bh);
      clipped[count] = ax + (bx - ax) * t;
      clipped[count + 1] = ay + (by - ay) * t;
      clipped[count + 2] = az + (bz - az) * t;
      count += 3;
    }
    if (bh > 0) {
      clipped[count] = bx;
      clipped[count + 1] = by;
      clipped[count + 2] = bz;
      count += 3;
    }
    ax = bx;
    ay = by;
    az = bz;
    ah = bh;
  }
  if (count < 9) return 0;
  let sum = 0;
  let j = count - 3;
  for (let i = 0; i < count; i += 3) {
    const x0 = clipped[j];
    const y0 = clipped[j + 1];
    const z0 = clipped[j + 2];
    const x1 = clipped[i];
    const y1 = clipped[i + 1];
    const z1 = clipped[i + 2];
    const cx = y0 * z1 - z0 * y1;
    const cy = z0 * x1 - x0 * z1;
    const cz = x0 * y1 - y0 * x1;
    const len = Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (len > 1e-12) sum += (Math.atan2(len, x0 * x1 + y0 * y1 + z0 * z1) * (nx * cx + ny * cy + nz * cz)) / len;
    j = i;
  }
  return Math.abs(sum) / (2 * Math.PI);
}

/* -------------------------------------------------------------------- Lamps */

/** The points of each lamp that are checked for being hidden: a lattice with every row and column different. */
function lampPoints(lamp, n) {
  return Array.from({ length: n }, (_, i) => [lamp.x - lamp.w / 2 + ((i + 0.5) / n) * lamp.w, lamp.z - lamp.d / 2 + ((i * GOLDEN) % 1) * lamp.d]);
}

/** What the lamps of a space give surfaces at (px, py, pz) facing each of `normals`, added into `out`. */
function lampLight(ctx, px, py, pz, normals, out) {
  const { boxes, boxCount, lamps, near, weight } = ctx;
  for (let l = 0; l < lamps.length; l++) {
    const lamp = lamps[l];
    const { x, z, w, d, y } = lamp;
    if (py >= y || Math.abs(x - px) > 30 || Math.abs(z - pz) > 30) continue;
    rect[0] = rect[9] = x - w / 2;
    rect[3] = rect[6] = x + w / 2;
    rect[2] = rect[5] = z - d / 2;
    rect[8] = rect[11] = z + d / 2;
    rect[1] = rect[4] = rect[7] = rect[10] = y;
    const n = within(boxes, null, boxCount, Math.min(px, x - w / 2), py, Math.min(pz, z - d / 2), Math.max(px, x + w / 2), y, Math.max(pz, z + d / 2), near);
    let any = false;
    for (let m = 0; m < normals.length; m++) {
      const [nx, ny, nz] = normals[m];
      weight[m] = formFactor(px, py, pz, nx, ny, nz, rect);
      any ||= weight[m] > 0;
    }
    if (!any) continue;
    if (n === 0) {
      for (let m = 0; m < normals.length; m++) out[m] += weight[m];
      continue;
    }
    // Something may be in the way: the share of the lamp that shows, each point by what it would give.
    const seen = ctx.seen;
    const all = ctx.all;
    for (let m = 0; m < normals.length; m++) seen[m] = all[m] = 0;
    for (const [sx, sz] of lamp.points) {
      const dx = sx - px;
      const dy = y - py;
      const dz = sz - pz;
      const d2 = dx * dx + dy * dy + dz * dz;
      let hidden = -1;
      for (let m = 0; m < normals.length; m++) {
        const [nx, ny, nz] = normals[m];
        const facing = nx * dx + ny * dy + nz * dz;
        if (facing <= 0 || weight[m] === 0) continue;
        const share = (facing * dy) / (d2 * d2);
        all[m] += share;
        if (hidden < 0) hidden = blocked(boxes, near, n, px, py, pz, sx, y, sz) ? 1 : 0;
        if (!hidden) seen[m] += share;
      }
    }
    for (let m = 0; m < normals.length; m++) if (all[m] > 0) out[m] += weight[m] * (seen[m] / all[m]);
  }
}

/* ---------------------------------------------------------------- Surfaces */

const pointOn = (s, u, v, lift = 0) => {
  const p = [0, 0, 0];
  const [ua, va] = AXES[s.axis];
  p[s.axis] = s.at + s.sign * lift;
  p[ua] = u;
  p[va] = v;
  return p;
};

const normalOf = (axis, sign) => [0, 1, 2].map((a) => (a === axis ? sign : 0));

/** The part of each box face that looks into the space `{ lo, hi }`, as rectangles. */
function facesOf(box, lo, hi, albedo) {
  const out = [];
  for (const axis of [0, 2]) {
    for (const sign of [-1, 1]) {
      const at = sign > 0 ? box.max[axis] : box.min[axis];
      const front = at + sign * 0.05;
      if (front <= lo[axis] || front >= hi[axis]) continue;
      const [ua, va] = AXES[axis];
      const u0 = Math.max(box.min[ua], lo[ua]);
      const u1 = Math.min(box.max[ua], hi[ua]);
      const v0 = Math.max(box.min[va], lo[va]);
      const v1 = Math.min(box.max[va], hi[va]);
      if (u1 - u0 > 0.02 && v1 - v0 > 0.02) out.push({ axis, sign, at, u0, u1, v0, v1, albedo });
    }
  }
  return out;
}

const faceKey = (s) => [s.axis, s.sign, s.at, s.u0, s.u1, s.v0, s.v1].map((v) => v.toFixed(3)).join(' ');

/** Every surface of a space that light lands on and bounces off. `boxes`: its own walls and blocks and its neighbours'. */
function surfacesOf(space, walls, blocks, albedo) {
  const { bounds: b, height: h } = space;
  const lo = [b.minX, 0, b.minZ];
  const hi = [b.maxX, h, b.maxZ];
  const uprights = new Map();
  for (const [list, a] of [
    [walls, albedo.wall],
    [blocks, albedo.block],
  ]) {
    for (const box of list) for (const face of facesOf(box, lo, hi, a)) uprights.set(faceKey(face), face);
  }
  const level = (x0, x1, z0, z1, at, sign, a) => ({ axis: 1, sign, at, u0: x0, u1: x1, v0: z0, v1: z1, albedo: a });
  const clipped = (box, at, a) => level(Math.max(box.min[0], b.minX), Math.min(box.max[0], b.maxX), Math.max(box.min[2], b.minZ), Math.min(box.max[2], b.maxZ), at, 1, a);
  const real = (s) => s.u1 - s.u0 > 0.02 && s.v1 - s.v0 > 0.02;
  return {
    faces: [...uprights.values()],
    floors: space.floors.map((f) => clipped(f, 0, albedo.floor)).filter(real),
    tops: space.blocks.map((block) => clipped(block, block.max[1], albedo.block)).filter(real),
    ceiling: level(b.minX, b.maxX, b.minZ, b.maxZ, h, -1, albedo.ceiling),
  };
}

/** A surface cut into patches no larger than `size`: where each shows (not buried in a solid), its middle and its share. */
function patchesOf(surface, solids, size) {
  const { u0, u1, v0, v1 } = surface;
  const nu = Math.max(1, Math.ceil((u1 - u0) / size - 1e-6));
  const nv = Math.max(1, Math.ceil((v1 - v0) / size - 1e-6));
  const du = (u1 - u0) / nu;
  const dv = (v1 - v0) / nv;
  const out = [];
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const open = [];
      for (let b = 0; b < 4; b++) {
        for (let a = 0; a < 4; a++) {
          const p = pointOn(surface, u0 + (i + (a + 0.5) / 4) * du, v0 + (j + (b + 0.5) / 4) * dv, 0.01);
          if (!insideAny(solids, p[0], p[1], p[2])) open.push({ a, b, p });
        }
      }
      if (!open.length) continue;
      const middle = [0, 1, 2].map((k) => open.reduce((sum, o) => sum + o.p[k], 0) / open.length);
      middle[surface.axis] = surface.at + surface.sign * LIFT;
      const corners = Float64Array.from(
        [
          [u0 + i * du, v0 + j * dv],
          [u0 + (i + 1) * du, v0 + j * dv],
          [u0 + (i + 1) * du, v0 + (j + 1) * dv],
          [u0 + i * du, v0 + (j + 1) * dv],
        ].flatMap(([u, v]) => pointOn(surface, u, v)),
      );
      // A quarter of the way in from each corner, or the nearest open points: where its own light is worked out.
      const taken = open.filter((o) => (o.a === 1 || o.a === 2) && (o.b === 1 || o.b === 2));
      const probes = (taken.length ? taken : open).map((o) => {
        const p = [...o.p];
        p[surface.axis] = surface.at + surface.sign * LIFT;
        return p;
      });
      const fraction = open.length / 16;
      out.push({ surface, i, j, c: middle, corners, fraction, area: du * dv * fraction, size: Math.max(du, dv), probes });
    }
  }
  return out;
}

/* ------------------------------------------------------------- Bounced light */

/**
 * What the patches in `groups` (one per surface) give a surface at (px, py, pz), per unit of each patch's brightness:
 * calls `add(patch, normalIndex, factor)`.
 */
function gather(ctx, groups, px, py, pz, normals, add) {
  const { boxes, boxCount, near, hiders } = ctx;
  for (let g = 0; g < groups.length; g++) {
    const { surface, patches, lo, hi } = groups[g];
    const { axis, sign, at } = surface;
    const p = axis === 0 ? px : axis === 1 ? py : pz;
    // Only its lit side is seen.
    if ((p - at) * sign <= 0) continue;
    let any = false;
    for (let m = 0; m < normals.length; m++) {
      const [nx, ny, nz] = normals[m];
      const best = (nx > 0 ? hi[0] - px : lo[0] - px) * nx + (ny > 0 ? hi[1] - py : lo[1] - py) * ny + (nz > 0 ? hi[2] - pz : lo[2] - pz) * nz;
      any ||= best > 0;
    }
    if (!any) continue;
    const some = within(boxes, null, boxCount, Math.min(px, lo[0]), Math.min(py, lo[1]), Math.min(pz, lo[2]), Math.max(px, hi[0]), Math.max(py, hi[1]), Math.max(pz, hi[2]), near);
    for (let q = 0; q < patches.length; q++) {
      const patch = patches[q];
      const [cx, cy, cz] = patch.c;
      const dx = cx - px;
      const dy = cy - py;
      const dz = cz - pz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < 1e-4) continue;
      const far = d2 > (FAR_PATCH * patch.size) ** 2;
      let visibility = -1;
      for (let m = 0; m < normals.length; m++) {
        const [nx, ny, nz] = normals[m];
        let factor;
        if (far) {
          const facing = nx * dx + ny * dy + nz * dz;
          if (facing <= 0) continue;
          const toward = Math.abs(axis === 0 ? dx : axis === 1 ? dy : dz);
          factor = (patch.area * facing * toward) / (d2 * (Math.PI * d2 + patch.area));
        } else {
          factor = formFactor(px, py, pz, nx, ny, nz, patch.corners) * patch.fraction;
        }
        if (factor <= 1e-9) continue;
        if (visibility < 0) visibility = some ? patchVisibility(boxes, near, some, hiders, px, py, pz, patch) : 1;
        if (visibility > 0) add(patch, m, factor * visibility);
      }
    }
  }
}

/** The share of four points of a patch that show from (px, py, pz). */
function patchVisibility(boxes, near, some, hiders, px, py, pz, patch) {
  const { corners, c } = patch;
  const lx = Math.min(px, corners[0], corners[6]);
  const ly = Math.min(py, corners[1], corners[7]);
  const lz = Math.min(pz, corners[2], corners[8]);
  const hx = Math.max(px, corners[0], corners[6]);
  const hy = Math.max(py, corners[1], corners[7]);
  const hz = Math.max(pz, corners[2], corners[8]);
  const n = within(boxes, near, some, lx, ly, lz, hx, hy, hz, hiders);
  if (!n) return 1;
  let seen = 0;
  for (let i = 0; i < 12; i += 3) {
    const tx = c[0] + (corners[i] - c[0]) * 0.5;
    const ty = c[1] + (corners[i + 1] - c[1]) * 0.5;
    const tz = c[2] + (corners[i + 2] - c[2]) * 0.5;
    // Half way from the middle to each corner, held just off the surface.
    const off = patch.surface.sign * LIFT;
    const axis = patch.surface.axis;
    if (!blocked(boxes, hiders, n, px, py, pz, axis === 0 ? patch.surface.at + off : tx, axis === 1 ? patch.surface.at + off : ty, axis === 2 ? patch.surface.at + off : tz)) seen++;
  }
  return seen / 4;
}

/** The box round a group of patches. */
function group(surface, patches) {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const { corners } of patches) {
    for (let i = 0; i < 12; i++) {
      lo[i % 3] = Math.min(lo[i % 3], corners[i]);
      hi[i % 3] = Math.max(hi[i % 3], corners[i]);
    }
  }
  return { surface, patches, lo, hi };
}

/* -------------------------------------------------------------------- Grids */

/** Give every cell that has no value the average of its neighbours that do, `passes` rings deep, then `fill`. */
function dilate(values, valid, width, height, passes = 4, fill = 1) {
  const known = Uint8Array.from(valid);
  const out = Float32Array.from(values);
  for (let pass = 0; pass < passes; pass++) {
    const found = [];
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        const k = j * width + i;
        if (known[k]) continue;
        let sum = 0;
        let n = 0;
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            const a = i + di;
            const b = j + dj;
            if (a < 0 || b < 0 || a >= width || b >= height || !known[b * width + a]) continue;
            sum += out[b * width + a];
            n++;
          }
        }
        if (n) found.push(k, sum / n);
      }
    }
    if (!found.length) break;
    for (let f = 0; f < found.length; f += 2) {
      out[found[f]] = found[f + 1];
      known[found[f]] = 1;
    }
  }
  for (let k = 0; k < out.length; k++) if (!known[k]) out[k] = fill;
  return out;
}

/**
 * Values at the middles of cells about `step` apart over a rectangle, read between them. `at(u, v)` works one out, or
 * returns null where the point is buried; `channels` numbers per cell.
 */
function field(u0, u1, v0, v1, step, channels, at) {
  const nu = Math.max(1, Math.round((u1 - u0) / step));
  const nv = Math.max(1, Math.round((v1 - v0) / step));
  const du = (u1 - u0) / nu;
  const dv = (v1 - v0) / nv;
  const planes = Array.from({ length: channels }, () => new Float32Array(nu * nv));
  const valid = new Uint8Array(nu * nv);
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const value = at(u0 + (i + 0.5) * du, v0 + (j + 0.5) * dv);
      if (!value) continue;
      valid[j * nu + i] = 1;
      for (let c = 0; c < channels; c++) planes[c][j * nu + i] = value[c];
    }
  }
  const full = planes.map((p) => dilate(p, valid, nu, nv, Math.max(nu, nv), 0));
  return (u, v, c = 0) => {
    const x = clamp((u - u0) / du - 0.5, 0, nu - 1);
    const y = clamp((v - v0) / dv - 0.5, 0, nv - 1);
    const i = Math.min(Math.floor(x), Math.max(0, nu - 2));
    const j = Math.min(Math.floor(y), Math.max(0, nv - 2));
    const fu = x - i;
    const fv = y - j;
    const right = nu > 1 ? 1 : 0;
    const down = nv > 1 ? nu : 0;
    const p = full[c];
    const k = j * nu + i;
    return (p[k] * (1 - fu) + p[k + right] * fu) * (1 - fv) + (p[k + down] * (1 - fu) + p[k + down + right] * fu) * fv;
  };
}

/* ----------------------------------------------------------------- The bake */

/** The box a ceiling is, so that no light passes up through it into a taller room beyond. */
const ceilingBox = ({ bounds: b, height: h }) => ({ min: [b.minX - 0.2, h, b.minZ - 0.2], max: [b.maxX + 0.2, h + 0.3, b.maxZ + 0.2] });

/**
 * Bake the light of `scene` (see lightScene). Returns `{ originX, originZ, texel, width, height, data }`, four numbers per
 * texel.
 *
 * `targets`: the spaces to bake (indices), all of them by default; the rest of the map is left at 1. `normalise` false
 * keeps the light as it lands (a lamp that fills a surface's view gives 1), for the tests.
 */
export function bakeLight(scene, { targets = null, normalise = true, settings = LIGHT_SETTINGS, log = () => {} } = {}) {
  const { spaces } = scene;
  const { texel, albedo, bounces } = settings;
  const wanted = new Set(targets ?? spaces.keys());
  // Light comes from the space itself and the ones either side of it: two doorways along, there is none to speak of.
  const beside = (i) => spaces.map((_, j) => j).filter((j) => Math.abs(j - i) <= 1);
  const needed = new Set([...wanted].flatMap(beside));

  const grid = gridOf(spaces, texel);
  const contexts = new Map();
  for (const i of needed) {
    const close = beside(i).map((j) => spaces[j]);
    const solids = close.flatMap((s) => [...s.walls, ...s.blocks]);
    const hiders = [...solids, ...close.map(ceilingBox)];
    const boxes = packBoxes(hiders);
    const count = hiders.length;
    contexts.set(i, {
      space: spaces[i],
      index: i,
      boxes,
      boxCount: count,
      near: new Int32Array(count),
      hiders: new Int32Array(count),
      solids,
      lamps: close.flatMap((s) => s.lamps).map((lamp) => ({ ...lamp, points: lampPoints(lamp, settings.lampSamples) })),
      weight: new Float64Array(4),
      seen: new Float64Array(4),
      all: new Float64Array(4),
      surfaces: surfacesOf(spaces[i], close.flatMap((s) => s.walls), close.flatMap((s) => s.blocks), albedo),
    });
  }

  emitters(contexts, settings);
  bounce(contexts, bounces, log);

  const light = [...wanted].sort((a, b) => a - b).map((i) => {
    log(`space ${i}: receiving`);
    return receive(contexts, contexts.get(i), grid, settings);
  });
  return compose(spaces, grid, light, normalise, settings);
}

/** The map's frame: every space with a margin, its edges on whole texels, so that walls 0.4 m thick hold two columns. */
function gridOf(spaces, texel) {
  const edge = (pick, key) => pick(...spaces.map((s) => s.bounds[key]));
  const originX = Math.floor((edge(Math.min, 'minX') - MARGIN) / texel) * texel;
  const originZ = Math.floor((edge(Math.min, 'minZ') - MARGIN) / texel) * texel;
  return {
    originX,
    originZ,
    texel,
    width: Math.ceil((edge(Math.max, 'maxX') + MARGIN - originX) / texel),
    height: Math.ceil((edge(Math.max, 'maxZ') + MARGIN - originZ) / texel),
  };
}

/** Cut every space's surfaces into patches and work out what the lamps give each. */
function emitters(contexts, { patch }) {
  const out = [0];
  for (const ctx of contexts.values()) {
    const { floors, tops, faces, ceiling } = ctx.surfaces;
    ctx.groups = [];
    ctx.patches = [];
    for (const surface of [...floors, ...tops, ...faces, ceiling]) {
      const patches = patchesOf(surface, ctx.solids, patch);
      if (!patches.length) continue;
      const normal = [normalOf(surface.axis, surface.sign)];
      for (const p of patches) {
        let sum = 0;
        for (const [x, y, z] of p.probes) {
          out[0] = 0;
          lampLight(ctx, x, y, z, normal, out);
          sum += out[0];
        }
        p.direct = sum / p.probes.length;
        ctx.patches.push(p);
      }
      ctx.groups.push(group(surface, patches));
    }
  }
}

/** The patches a space sees: its own and its neighbours'. */
const seenBy = (contexts, ctx) => [...contexts.values()].filter((o) => Math.abs(o.index - ctx.index) <= 1).flatMap((o) => o.groups);

/** Hand brightness round the patches: what each throws back after the lamps, and then `bounces - 1` more goes. */
function bounce(contexts, bounces, log) {
  const all = [...contexts.values()];
  // Every patch has a number; what each throws is kept by that number.
  const patches = all.flatMap((ctx) => ctx.patches);
  patches.forEach((p, id) => (p.id = id));
  const thrown = new Float64Array(patches.length);
  for (const p of patches) thrown[p.id] = p.total = p.surface.albedo * p.direct;

  // Who sees whom, and how much, is worked out once and used for every bounce.
  const rows = [];
  const ids = new Int32Array(patches.length);
  const shares = new Float32Array(patches.length);
  for (const ctx of all) {
    log(`space ${ctx.index}: ${ctx.patches.length} patches`);
    const groups = seenBy(contexts, ctx);
    for (const p of ctx.patches) {
      let n = 0;
      gather(ctx, groups, p.c[0], p.c[1], p.c[2], [normalOf(p.surface.axis, p.surface.sign)], (patch, _, factor) => {
        ids[n] = patch.id;
        shares[n++] = factor;
      });
      rows.push({ p, from: ids.slice(0, n), share: shares.slice(0, n) });
    }
  }

  const next = new Float64Array(rows.length);
  for (let b = 1; b < bounces; b++) {
    rows.forEach(({ p, from, share }, r) => {
      let sum = 0;
      for (let k = 0; k < share.length; k++) sum += share[k] * thrown[from[k]];
      next[r] = p.surface.albedo * sum;
    });
    rows.forEach(({ p }, r) => {
      thrown[p.id] = next[r];
      p.total += next[r];
    });
  }
}

/** The light of one space: a lookup for every kind of surface, the lamps' exact and the bounced light read off grids. */
function receive(contexts, ctx, grid, { receiver }) {
  const { space, surfaces, solids } = ctx;
  const { bounds: b, height: h } = space;
  // The top of the curve is sampled a little low: a corridor's top knot is level with the underside of its lintels,
  // and a point in that very plane sees no lamp at all.
  const knots = lightKnots(h).map((y, c) => (c === 2 ? y - SILL_DIP : y));
  const groups = seenBy(contexts, ctx);
  const sum = [0, 0, 0, 0];
  /** Bounced light on surfaces at (x, y, z) facing each of `normals`. */
  const bounced = (x, y, z, normals) => {
    sum.fill(0);
    gather(ctx, groups, x, y, z, normals, (patch, m, factor) => {
      sum[m] += factor * patch.total;
    });
    return sum.slice(0, normals.length);
  };
  const direct = (x, y, z, normals) => {
    const out = new Array(normals.length).fill(0);
    lampLight(ctx, x, y, z, normals, out);
    return out;
  };
  const open = (x, y, z) => !insideAny(solids, x, y, z);

  const level = (y, x0, x1, z0, z1) => field(x0, x1, z0, z1, receiver, 1, (x, z) => (open(x, y, z) ? bounced(x, y, z, UP) : null));
  const floor = level(LIFT, b.minX, b.maxX, b.minZ, b.maxZ);
  const tops = surfaces.tops.map((t) => ({ ...t, read: level(t.at + LIFT, t.u0, t.u1, t.v0, t.v1) }));

  // Upright faces: the bounced light along each, at each knot it answers for; the lamps' is worked out where asked.
  const faces = surfaces.faces.map((s) => {
    const normal = [normalOf(s.axis, s.sign)];
    const along = Math.max(1, Math.round((s.u1 - s.u0) / receiver));
    const du = (s.u1 - s.u0) / along;
    const rows = knots.map((y) => {
      if (y < s.v0 - FACE_REACH || y > s.v1 + FACE_REACH) return null;
      return field(s.u0, s.u1, 0, 1, du, 1, (u) => {
        const [x, , z] = pointOn(s, u, y, LIFT);
        return open(x, y, z) ? bounced(x, y, z, normal) : null;
      });
    });
    const cache = new Map();
    return {
      ...s,
      light(k, u) {
        const at = clamp(u, s.u0 + 0.01, s.u1 - 0.01);
        const key = Math.round(at * 1000) * 4 + k;
        let value = cache.get(key);
        if (value === undefined) {
          const [x, , z] = pointOn(s, at, knots[k], LIFT);
          value = open(x, knots[k], z) ? direct(x, knots[k], z, normal)[0] + rows[k](at, 0.5) : rows[k](at, 0.5);
          cache.set(key, value);
        }
        return value;
      },
      has: (k) => rows[k] !== null,
    };
  });

  // Out in the open: what a surface looking each way would get, and the light on the ceiling.
  const air = knots.map((y) => {
    const near = field(b.minX, b.maxX, b.minZ, b.maxZ, receiver, 4, (x, z) => (open(x, y, z) ? direct(x, y, z, AIR_NORMALS) : null));
    const far = field(b.minX, b.maxX, b.minZ, b.maxZ, 2 * receiver, 4, (x, z) => (open(x, y, z) ? bounced(x, y, z, AIR_NORMALS) : null));
    return (x, z) => {
      let total = 0;
      for (let m = 0; m < 4; m++) total += near(x, z, m) + far(x, z, m);
      return total / 4;
    };
  });
  const ceiling = field(b.minX, b.maxX, b.minZ, b.maxZ, 2 * receiver, 1, (x, z) => (open(x, h - LIFT, z) ? bounced(x, h - LIFT, z, DOWN) : null));

  return { space, index: ctx.index, knots, floor, tops, faces, air, ceiling, direct, solids };
}

/** How far (x, z) is in front of a face, and how far from it: null behind it. */
function fromFace(s, x, z) {
  const out = ((s.axis === 0 ? x : z) - s.at) * s.sign;
  if (out < 0) return null;
  const u = s.axis === 0 ? z : x;
  const beyond = u < s.u0 ? s.u0 - u : u > s.u1 ? u - s.u1 : 0;
  return { u, beyond, distance: Math.hypot(out, beyond) };
}

/**
 * What the upright faces about (x, z) say for knot k at height `y`, and how far that speaks for the texel (0 open,
 * 1 all). Only faces the texel can see: the far side of a wall says nothing.
 */
function faceLight(faces, k, x, y, z, hides) {
  const near = [];
  let closest = Infinity;
  for (const face of faces) {
    if (!face.has(k)) continue;
    const found = fromFace(face, x, z);
    if (!found || found.distance >= FACE_FAR || found.beyond > FACE_END) continue;
    const u = clamp(found.u, face.u0, face.u1);
    const [px, pz] = face.axis === 0 ? [face.at + face.sign * LIFT, u] : [u, face.at + face.sign * LIFT];
    if (blocked(hides.boxes, hides.list, hides.count, x, y, z, px, y, pz)) continue;
    near.push([face, found]);
    closest = Math.min(closest, found.distance);
  }
  if (!near.length) return null;
  let sum = 0;
  let weights = 0;
  for (const [face, { u, distance }] of near) {
    const w = Math.exp((closest - distance) / FACE_SOFT);
    sum += w * face.light(k, u);
    weights += w;
  }
  return { value: sum / weights, share: 1 - smooth(FACE_NEAR, FACE_FAR, closest) };
}

/** Which of a box's footprint (x, z) is in, `margin` in from its edges. */
const over = (box, x, z, margin = 0) => x > box.min[0] + margin && x < box.max[0] - margin && z > box.min[2] + margin && z < box.max[2] - margin;

/**
 * Sample every space onto the map's texels, fill the ones inside walls from their open neighbours, and scale each room so
 * that its floor and its walls average 1.
 */
function compose(spaces, grid, light, normalise, settings) {
  const { width, height, originX, originZ, texel } = grid;
  const size = width * height;
  const blank = () => new Float32Array(size);
  const none = () => new Uint8Array(size);
  const floor = { value: blank(), valid: none() };
  const top = { value: blank(), valid: none() };
  const faceRaw = [blank(), blank(), blank()];
  const openRaw = [blank(), blank(), blank()];
  const share = [blank(), blank(), blank()];
  const upright = [none(), none(), none()];
  const ceilingValid = none();
  const owner = new Int16Array(size).fill(-1);
  const solids = [...new Set(spaces.flatMap((s) => [...s.walls, ...s.blocks]))];
  const walls = [...new Set(spaces.flatMap((s) => s.walls))];
  const blocks = [...new Set(spaces.flatMap((s) => s.blocks))];

  for (const l of light) {
    const { space } = l;
    const b = space.bounds;
    const i0 = Math.max(0, Math.floor((b.minX - originX) / texel));
    const i1 = Math.min(width - 1, Math.floor((b.maxX - originX) / texel));
    const j0 = Math.max(0, Math.floor((b.minZ - originZ) / texel));
    const j1 = Math.min(height - 1, Math.floor((b.maxZ - originZ) / texel));
    const near = (list) => list.filter((q) => q.max[0] > b.minX - 1 && q.min[0] < b.maxX + 1 && q.max[2] > b.minZ - 1 && q.min[2] < b.maxZ + 1);
    const [boxes, standing, resting] = [near(solids), near(walls), near(blocks)];
    const hides = { boxes: packBoxes(boxes), list: Int32Array.from(boxes.keys()), count: boxes.length };
    for (let j = j0; j <= j1; j++) {
      const z = originZ + (j + 0.5) * texel;
      for (let i = i0; i <= i1; i++) {
        const x = originX + (i + 0.5) * texel;
        if (x <= b.minX || x >= b.maxX || z <= b.minZ || z >= b.maxZ) continue;
        const k = j * width + i;
        owner[k] = l.index;
        // A doorway is read at the corridor's knot heights right through the wall it is cut in (see ceilingAt), so
        // the room's half of it takes its upright light from the corridor.
        const sill = space.kind === 'room' && (z < b.minZ + WALL_HALF || z > b.maxZ - WALL_HALF);
        const source = (sill && light.find((o) => o.space.kind === 'corridor' && (z < b.minZ + WALL_HALF ? o.space.bounds.maxZ === b.minZ : o.space.bounds.minZ === b.maxZ))) || l;

        // R: the top of the highest block well over the texel, else the floor, unless a wall or an edge is there.
        let block = null;
        for (const q of resting) if (over(q, x, z, BLOCK_RIM) && (!block || q.max[1] > block.max[1])) block = q;
        if (block) {
          const y = block.max[1] + LIFT;
          const t = l.tops.find((s) => x > s.u0 && x < s.u1 && z > s.v0 && z < s.v1 && s.at === block.max[1]);
          if (t && !insideAny(boxes, x, y, z)) {
            top.value[k] = l.direct(x, y, z, UP)[0] + t.read(x, z);
            top.valid[k] = 1;
          }
        } else if (!insideAny(boxes, x, LIFT, z)) {
          floor.value[k] = l.direct(x, LIFT, z, UP)[0] + l.floor(x, z);
          floor.valid[k] = 1;
        }

        for (let c = 0; c < 3; c++) {
          const y = source.knots[c];
          if (insideAny(boxes, x, y, z) || standing.some((w) => over(w, x, z) && y > w.min[1] + 1e-6 && y < w.max[1])) continue;
          const face = faceLight(source.faces, c, x, y, z, hides);
          const alpha = face ? face.share : 0;
          upright[c][k] = 1;
          share[c][k] = alpha;
          faceRaw[c][k] = face ? face.value : 0;
          // The third number is the ceiling's out in the open: nothing upright stands up there.
          if (c === 2) {
            openRaw[c][k] = source.ceiling(x, z);
            ceilingValid[k] = 1;
          } else if (alpha < 1) openRaw[c][k] = source.air[c](x, z);
        }
      }
    }
  }

  /** Put the maps together: each texel's light divided by its room's `scale` and then passed through `ease`. */
  const assemble = (scale, ease) => {
    const data = new Float32Array(size * 4);
    const put = (c, values) => {
      for (let k = 0; k < size; k++) data[k * 4 + c] = values[k];
    };
    const r = blank();
    for (let k = 0; k < size; k++) if (floor.valid[k]) r[k] = ease(floor.value[k] / scale[0][k], k);
    const spread = dilate(r, floor.valid, width, height);
    for (let k = 0; k < size; k++) if (top.valid[k]) spread[k] = ease(top.value[k] / scale[0][k], k);
    put(0, spread);
    for (let c = 0; c < 3; c++) {
      const values = blank();
      for (let k = 0; k < size; k++) {
        if (!upright[c][k]) continue;
        const a = share[c][k];
        values[k] = ease((a * faceRaw[c][k]) / scale[1][k] + ((1 - a) * openRaw[c][k]) / scale[c === 2 ? 2 : 1][k], k);
      }
      put(c + 1, dilate(values, upright[c], width, height));
    }
    return { originX, originZ, texel, width, height, data };
  };

  let scale = [0, 1, 2].map(() => blank().fill(1));
  let ease = (v) => v;
  if (!normalise) return assemble(scale, ease);

  // Each room's averages are taken off the map as it will be read. Easing the glare takes a little away and lifting the
  // dark stretches adds a little, so go round until the floor and the walls average 1.
  const hold = shoulder(settings.glare);
  for (let pass = 0; pass < 7; pass++) {
    const ceiling = (k) => ease(openRaw[2][k] / scale[2][k], k);
    const factor = roomScales(spaces, grid, assemble(scale, ease), { floor, owner, ceiling, ceilingValid });
    scale = scale.map((s, n) => s.map((v, k) => v * factor[n][k]));
    const lift = liftOf(floor, scale[0], grid, settings.lift);
    ease = (v, k) => hold(v * lift[k]);
  }
  return assemble(scale, ease);
}

/** The average of each open texel's open neighbourhood, run along rows and columns so that nothing crosses a wall. */
function blur(values, valid, width, height, radius, passes = 3) {
  let out = Float32Array.from(values);
  const sums = new Float64Array(Math.max(width, height) + 1);
  for (let pass = 0; pass < 2 * passes; pass++) {
    const rows = pass % 2 === 0;
    const next = Float32Array.from(out);
    const [lines, length, step, stride] = rows ? [height, width, 1, width] : [width, height, width, 1];
    for (let line = 0; line < lines; line++) {
      const start = line * stride;
      for (let from = 0; from < length; from++) {
        if (!valid[start + from * step]) continue;
        let to = from;
        for (; to < length && valid[start + to * step]; to++) sums[to - from + 1] = sums[to - from] + out[start + to * step];
        for (let i = 0; i < to - from; i++) {
          const a = Math.max(0, i - radius);
          const b = Math.min(to - from, i + radius + 1);
          next[start + (from + i) * step] = (sums[b] - sums[a]) / (b - a);
        }
        from = to;
      }
    }
    out = next;
  }
  return out;
}

/** What to multiply each texel by so that no stretch of floor is left murky: 1 wherever it is bright enough around. */
function liftOf(floor, scale, { width, height, texel }, { under, keep, reach }) {
  const around = blur(floor.value.map((v, k) => (floor.valid[k] ? v / scale[k] : 0)), floor.valid, width, height, Math.round(reach / texel));
  const gain = around.map((v, k) => (floor.valid[k] && v < under && v > 0 ? Math.min(MOST_LIFT, (under - (under - v) * keep) / v) : 1));
  return dilate(gain, floor.valid, width, height);
}

/** Leave values up to `knee` alone and ease the ones above it, so that none passes `limit`. */
const shoulder = ({ knee, limit }) => (v) => (v <= knee ? v : knee + (limit - knee) * (1 - Math.exp(-(v - knee) / (limit - knee))));

/**
 * For every texel, what is still to be divided out of `map`: its room's average over the floor, over the walls (read as
 * the shader reads them) and over the ceiling (`ceiling(k)`: the map does not keep it by the walls). A corridor slides
 * from one room's to the next's.
 */
function roomScales(spaces, grid, map, { floor, owner, ceiling, ceilingValid }) {
  const { width, height, originZ, texel } = grid;
  const averages = spaces.map((space, index) => {
    if (space.kind !== 'room') return null;
    let floorSum = 0;
    let floorCount = 0;
    let ceilingSum = 0;
    let ceilingCount = 0;
    for (let k = 0; k < owner.length; k++) {
      if (owner[k] !== index) continue;
      if (floor.valid[k]) {
        const x = grid.originX + ((k % width) + 0.5) * texel;
        const z = originZ + (Math.floor(k / width) + 0.5) * texel;
        if (space.floors.some((f) => over(f, x, z))) {
          floorSum += map.data[k * 4];
          floorCount++;
        }
      }
      if (ceilingValid[k]) {
        ceilingSum += ceiling(k);
        ceilingCount++;
      }
    }
    if (!floorCount) return null;
    const { bounds: b, height: h } = space;
    let wallSum = 0;
    let wallCount = 0;
    for (const s of wallFaces(space)) {
      for (let u = s.u0 + texel / 2; u < s.u1; u += texel) {
        for (let y = 0.1; y < h; y += 0.2) {
          const p = pointOn(s, u, y, 0);
          if (insideAny(space.blocks, p[0] + s.sign * (s.axis === 0 ? LIFT : 0), y, p[2] + s.sign * (s.axis === 2 ? LIFT : 0)) || y < s.v0 || y > s.v1) continue;
          const x = p[0] + (s.axis === 0 ? s.sign * LIGHT_STEP : 0);
          const z = p[2] + (s.axis === 2 ? s.sign * LIGHT_STEP : 0);
          if (x <= b.minX || x >= b.maxX || z <= b.minZ + WALL_HALF || z >= b.maxZ - WALL_HALF) continue;
          const [, low, mid, high] = sampleLight(map, x, z);
          wallSum += uprightCurve(y, h, low, mid, high);
          wallCount++;
        }
      }
    }
    const mean = (sum, count) => (count && sum / count > 1e-6 ? sum / count : 1);
    return [mean(floorSum, floorCount), mean(wallSum, wallCount), mean(ceilingSum, ceilingCount)];
  });

  const scale = [0, 1, 2].map(() => new Float32Array(width * height).fill(1));
  const nearest = (index, step) => {
    for (let i = index + step; i >= 0 && i < spaces.length; i += step) if (spaces[i].kind === 'room') return i;
    return -1;
  };
  spaces.forEach((space, index) => {
    let pick;
    if (space.kind === 'room') {
      pick = () => averages[index];
    } else {
      const south = averages[nearest(index, -1)] ?? null;
      const north = averages[nearest(index, 1)] ?? null;
      const { minZ, maxZ } = space.bounds;
      pick = (z) => {
        const a = south ?? north;
        const c = north ?? south;
        if (!a) return null;
        const t = smooth(0, 1, (maxZ - z) / (maxZ - minZ));
        return a.map((v, n) => v + (c[n] - v) * t);
      };
    }
    for (let j = 0; j < height; j++) {
      const factors = pick(originZ + (j + 0.5) * texel);
      if (!factors) continue;
      for (let i = 0; i < width; i++) {
        const k = j * width + i;
        if (owner[k] === index) for (let n = 0; n < 3; n++) scale[n][k] = factors[n];
      }
    }
  });
  return scale;
}

/** The inner faces of a room's own walls. */
function wallFaces({ bounds: b, height: h, walls }) {
  return walls.flatMap((box) => facesOf(box, [b.minX, 0, b.minZ], [b.maxX, h, b.maxZ], 1));
}
