import * as THREE from 'three';
import { COLORS, PLAYER } from '../core/config.js';
import { sparkBudget } from './LaserSparks.js';
import { kitFor, kitMesh, merge, mesh, placed } from './ViewParts.js';

/**
 * Lasers are drawn with normal blending and real alpha: additive light disappears against pale walls. The wires are
 * held just under the bloom threshold and carry their own tight glow: bloom spread red over the whole sheet and
 * turned it into a pink wash.
 */
const laserShader = ({ uniforms, vertexShader, fragmentShader, side = THREE.FrontSide }) =>
  // The polygon offset wins the tie where a sheet ends flush against a wall's end face.
  new THREE.ShaderMaterial({
    uniforms, vertexShader, fragmentShader, side, transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
  });

/**
 * The white-hot core down the middle of a live laser. Its colour is `tint` times the red's brightest channel, so it never
 * feeds the bloom more than the red did. A hot pink-white, not a pure one, which is the tone of the lab's walls and makes
 * the beam look hollow; and only on a beam wide enough on screen, as a thin pale line looks like a gap.
 */
export const LASER_CORE = {
  tint: [1, 0.77, 0.72],
  /**
   * Grid wires: how wide the level (`across`) and upright ones are (m), the least they are drawn at (px), the on-screen
   * width the core fades in over (px) and the share of the wire it takes, fading softly to its edge.
   */
  wire: { across: 0.028, up: 0.02, minPx: 2.4, fromPx: 3.5, fullPx: 11, share: 0.36 },
  /**
   * The thin beam: its diameter (m), the width, as a multiple of the least it is drawn at, over which the core fades in,
   * and the facing at which the white starts and is full.
   */
  beam: { width: 0.038, from: 2.5, full: 7, facing: [0.92, 1] },
};

const float = (x) => x.toFixed(4);

const redUniforms = (extra = {}) => ({ uTime: { value: 0 }, uColor: { value: new THREE.Color(COLORS.red) }, ...extra });

/** The red of a beam and the near-white of its core (see LASER_CORE). */
function coreUniforms(extra) {
  const uniforms = redUniforms(extra);
  const { r, g, b } = uniforms.uColor.value;
  uniforms.uCore = { value: new THREE.Color(...LASER_CORE.tint).multiplyScalar(Math.max(r, g, b)) };
  return uniforms;
}

const UV_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;

/** Wires about this far apart (m), in both directions. */
const GRID_PITCH = 0.3;

/** A grid of thin wires across a `length` x `height` sheet, the cells between them almost clear. */
const laserSheetMaterial = (length, height) => {
  const { across, up, minPx, fromPx, fullPx, share } = LASER_CORE.wire;
  return laserShader({
    uniforms: coreUniforms({
      uOn: { value: 1 },
      uSize: { value: new THREE.Vector2(length, height) },
      uCells: { value: new THREE.Vector2(Math.max(4, Math.round(length / GRID_PITCH)), Math.max(4, Math.round(height / GRID_PITCH))) },
    }),
    vertexShader: UV_VERTEX,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uOn;
      uniform vec3 uColor;
      uniform vec3 uCore;
      uniform vec2 uSize;
      uniform vec2 uCells;
      varying vec2 vUv;
      // Coverage of a wire \`w\` wide, \`d\` away, by a pixel \`f\` across. Never thinner than ${minPx} px: unlike a panel seam a
      // laser must not fade with distance, and a thinner red line turns pink on a pale wall.
      float wire(float d, float w, float f) {
        return clamp((max(0.5 * w, ${float(minPx / 2)} * f) - d) / max(f, 1e-5) + 0.5, 0.0, 1.0);
      }
      // The same for its white-hot middle, which fades in only as the wire grows wide on screen.
      float hot(float d, float w, float f) {
        f = max(f, 1e-5);
        return exp(-pow(d / (${float(share / 3)} * w), 2.0)) * smoothstep(${float(fromPx)}, ${float(fullPx)}, w / f);
      }
      void main() {
        vec2 p = vUv * uSize;
        vec2 f = fwidth(p);
        vec2 pitch = uSize / uCells;
        vec2 d = abs(fract(p / pitch) - 0.5) * pitch;
        float line = max(wire(d.y, ${float(across)}, f.y), 0.95 * wire(d.x, ${float(up)}, f.x));
        float core = max(hot(d.y, ${float(across)}, f.y), hot(d.x, ${float(up)}, f.x));
        float glow = max(exp(-pow(d.y / 0.022, 2.0)), 0.7 * exp(-pow(d.x / 0.016, 2.0))) * 0.26;
        float flick = 0.97 + 0.03 * sin(uTime * 41.0);
        float a = clamp(max(line, glow) + 0.04, 0.0, 1.0) * flick * uOn;
        // A pulse of charge runs along the wires.
        gl_FragColor = vec4(mix(uColor, uCore, core) * (1.18 + 0.1 * sin(p.x * 7.0 - uTime * 9.0)), a);
      }
    `,
    side: THREE.DoubleSide,
  });
};

/** The faintest haze around a sheet laser, like air heated by the wires. */
const laserHaloMaterial = () =>
  laserShader({
    uniforms: redUniforms(),
    vertexShader: UV_VERTEX,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColor;
      varying vec2 vUv;
      void main() {
        float v = vUv.y - 0.5;
        float edge = 1.0 - smoothstep(0.3, 0.5, abs(v));
        float end = smoothstep(0.0, 0.04, vUv.x) * (1.0 - smoothstep(0.96, 1.0, vUv.x));
        float haze = 0.5 + 0.5 * sin(vUv.x * 47.0 + sin(vUv.y * 9.0 - uTime * 2.2) * 2.5 - uTime * 1.4);
        haze *= 0.5 + 0.5 * sin(vUv.y * 21.0 - uTime * 3.1 + vUv.x * 6.0);
        gl_FragColor = vec4(uColor * 1.2, edge * end * (0.008 + 0.02 * haze));
      }
    `,
    side: THREE.DoubleSide,
  });

/**
 * The cylinder is kept about 1.3 px thick however far away it is, so a thin beam never breaks into dashes across a
 * large room. For the core: \`vWidth\` is the real radius and the least one drawn (both run straight along the beam, so any
 * fragment can compare them), and \`vAcross\` the direction to the eye with its part along the beam taken out.
 */
const BEAM_VERTEX = /* glsl */ `
  varying vec3 vN;
  varying vec3 vV;
  varying vec3 vAcross;
  varying vec2 vWidth;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vec4 axis = modelViewMatrix * vec4(0.0, position.y, 0.0, 1.0);
    vec3 radial = mv.xyz - axis.xyz;
    float radius = length(radial);
    float least = -axis.z * 0.0012;
    vWidth = vec2(radius, least);
    if (radius > 1e-6 && radius < least) mv.xyz = axis.xyz + radial * (least / radius);
    vN = normalize(normalMatrix * normal);
    vV = normalize(-mv.xyz);
    vec3 along = normalize(modelViewMatrix[1].xyz);
    vAcross = along * dot(mv.xyz, along) - mv.xyz;
    gl_Position = projectionMatrix * mv;
  }
`;

/** A thin beam: a solid red cylinder with a white-hot centre, or (halo) a tight soft sleeve around it. */
const laserBeamMaterial = (halo) => {
  const { from, full, facing } = LASER_CORE.beam;
  // \`across\` is 1 down the middle of what is seen of the cylinder and 0 at its two edges, from any angle.
  const solid = /* glsl */ `
        float across = abs(dot(normalize(vN), normalize(vAcross)));
        float wide = vWidth.x / max(vWidth.y, 1e-6);
        float core = smoothstep(${float(facing[0])}, ${float(facing[1])}, across) * smoothstep(${float(from)}, ${float(full)}, wide);
        gl_FragColor = vec4(mix(uColor, uCore, core) * (1.4 + 0.2 * pow(facing, 4.0)), 1.0);`;
  return laserShader({
    uniforms: (halo ? redUniforms : coreUniforms)({ uGain: { value: 1 } }),
    vertexShader: BEAM_VERTEX,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform vec3 uCore;
      uniform float uGain;
      varying vec3 vN;
      varying vec3 vV;
      varying vec3 vAcross;
      varying vec2 vWidth;
      void main() {
        float facing = abs(dot(normalize(vN), normalize(vV)));
        ${halo ? 'gl_FragColor = vec4(uColor * 1.3 * uGain, pow(facing, 2.5) * 0.4);' : solid}
      }
    `,
  });
};

/**
 * The floor under a laser that fills a volume: a hatched, outlined rectangle over every spot where a player is hit,
 * which is the box widened by their radius, corners rounded to match. It stays, dimmer, while the laser is off.
 */
const laserAreaMaterial = (width, depth) =>
  laserShader({
    uniforms: redUniforms({
      uOn: { value: 1 },
      uSize: { value: new THREE.Vector2(width, depth) },
      uRadius: { value: PLAYER.radius },
    }),
    vertexShader: UV_VERTEX,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOn;
      uniform vec2 uSize;
      uniform float uRadius;
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * uSize;
        // Signed distance to the rounded rectangle, negative inside it.
        vec2 q = abs(p) - (0.5 * uSize - uRadius);
        float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uRadius;
        float px = max(fwidth(sd), 1e-5);
        float inside = clamp(0.5 - sd / px, 0.0, 1.0);
        float outline = inside * clamp(0.5 + (sd + 0.09) / px, 0.0, 1.0);
        float s = (p.x + p.y) / 0.36;
        float fs = max(fwidth(s), 1e-5);
        float hatch = 1.0 - smoothstep(0.17 - fs, 0.17 + fs, abs(fract(s) - 0.5));
        float a = max(outline * mix(0.75, 1.0, uOn), inside * (mix(0.04, 0.1, uOn) + hatch * mix(0.2, 0.42, uOn)));
        gl_FragColor = vec4(uColor * mix(0.55, 1.2, uOn), a);
      }
    `,
  });

/** The thin beam's halo diameter (m). */
const HALO_WIDTH = 0.11;
/** Half the depth along the sheet of the kit's two posts: the frame post, and the foot of the low one. */
const FRAME_HALF = 0.1;
const FOOT_HALF = 0.16;
/** How far the low post's lens sits from the post's middle (m). */
const LENS_REACH = 0.096;

/**
 * Where a post at the end of a laser must stand back to, along `axis` (0 is x, 2 is z): the end of the box, or the face
 * of a wall that would swallow a post of half-width `half` there. A wall that ends at the laser leaves the post half
 * out, which is enough to see it. `s` says which end: -1 the low one, +1 the high one.
 */
function visibleEnd(room, box, axis, s, half) {
  const end = s > 0 ? box.max[axis] : box.min[axis];
  const across = 2 - axis;
  const probes = [-1, 1].map((side) => {
    const probe = [0, 1, 2].map((i) => (box.min[i] + box.max[i]) / 2);
    probe[axis] = end - s * 0.01;
    probe[across] += side * (half - 0.01);
    return probe;
  });
  let face = end;
  for (const w of room.geometry.walls) {
    if (!probes.every((p) => p.every((v, i) => v >= w.min[i] - 1e-6 && v <= w.max[i] + 1e-6))) continue;
    face = s > 0 ? Math.min(face, w.min[axis]) : Math.max(face, w.max[axis]);
  }
  return face;
}

/** The kit's tall post cut to `height`: its top is slid down, so the cap and the bolts keep their shape. */
function postToHeight(kit, height) {
  const drop = 3.2 - height;
  if (Math.abs(drop) < 1e-3) return kit.geometry('laser_post_tall');
  return kit.merged(`post:${height.toFixed(3)}`, () => {
    const geo = kit.geometry('laser_post_tall').clone();
    const position = geo.getAttribute('position');
    for (let i = 0; i < position.count; i++) if (position.getY(i) > 1.5) position.setY(i, position.getY(i) - drop);
    return geo;
  });
}

/** Position and normal only, so parts from different sources can be merged under a glow material. */
function bare(geometry) {
  const out = new THREE.BufferGeometry();
  out.setIndex(geometry.index);
  out.setAttribute('position', geometry.getAttribute('position'));
  out.setAttribute('normal', geometry.getAttribute('normal'));
  return out;
}

/**
 * What glows on one frame post, in the post's own space: a lens every 0.8 m in the recess that faces the sheet, and a
 * slim strip down the front, the back and the outer side, so the frame shows its state from any way round.
 */
function postLights(kit, height) {
  const parts = [];
  for (let y = 0.5; y < height - 0.3; y += 0.8) parts.push(placed(bare(kit.geometry('laser_lens_state')), { x: 0.035, y }));
  const length = height - 0.55;
  const strip = (w, d, x, z) => {
    const box = new THREE.BoxGeometry(w, length, d);
    box.translate(x, 0.3 + length / 2, z);
    parts.push(bare(box));
  };
  strip(0.04, 0.006, 0, 0.079);
  strip(0.04, 0.006, 0, -0.079);
  strip(0.006, 0.04, -0.083, 0);
  return merge(parts);
}

export class LaserView {
  constructor(obj, ctx) {
    const { mats, geos, particles = null } = ctx;
    this.obj = obj;
    this.mats = mats;
    this.particles = particles;
    this.sparkAccum = Math.random();
    /** Sparks thrown so far: a running count, so the ends take turns across frames that each spawn one. */
    this.sparkCount = 0;
    this.seed = Math.random() * 20;
    const b = obj.box;
    const size = [0, 1, 2].map((i) => b.max[i] - b.min[i]);
    this.size = size;
    this.centre = [0, 1, 2].map((i) => (b.min[i] + b.max[i]) / 2);
    const [sx, sy, sz] = size;
    this.alongX = sx >= sz;
    this.sheet = sy > 0.6;
    /** A box that is thick both ways is deadly all through, not just along one sheet. */
    this.volume = this.sheet && sx > 0.5 && sz > 0.5;
    this.group = new THREE.Group();
    this.group.position.set(...this.centre);
    this.beams = [];
    /** Parts that glow red while the laser is live and blue while it is off. */
    this.emitterStrips = [];
    this.indicators = this.emitterStrips;
    this.emitters = [];
    this.lenses = [];
    /** Shader materials that need the clock; all are this view's own. */
    this.timed = [];
    this.area = null;
    this.halo = null;

    const kit = this.sheet
      ? kitFor(ctx, 'laser_post_tall', 'laser_header', 'laser_lens_state')
      : kitFor(ctx, 'laser_post_low', 'laser_lens_state');

    if (this.volume) this.buildVolume(geos);
    else if (this.sheet) this.buildSheet(geos);
    else this.buildBeam(ctx, kit);

    if (this.sheet) {
      if (kit) this.buildKitFrame(ctx, kit);
      else this.buildPrimitivePosts(ctx);
    } else if (!kit) {
      this.buildPrimitivePosts(ctx);
    }
  }

  own(material) {
    this.timed.push(material);
    return material;
  }

  add(object, { beam = false, order } = {}) {
    if (order !== undefined) object.renderOrder = order;
    this.group.add(object);
    if (beam) this.beams.push(object);
    return object;
  }

  buildSheet(geos) {
    const [sx, sy, sz] = this.size;
    const len = this.alongX ? sx : sz;
    const sheet = mesh(geos.plane, this.own(laserSheetMaterial(len, sy)), len, sy, 1);
    sheet.name = 'laserSheet';
    const halo = mesh(geos.plane, this.own(laserHaloMaterial()), len, sy + 0.9, 1);
    if (!this.alongX) sheet.rotation.y = halo.rotation.y = Math.PI / 2;
    this.add(sheet, { beam: true, order: 6 });
    this.add(halo, { beam: true, order: 5 });
  }

  /** The grid on all four sides of the box, and the deadly area marked on the floor under it. */
  buildVolume(geos) {
    const [sx, sy, sz] = this.size;
    const across = this.own(laserSheetMaterial(sx, sy));
    const along = sz === sx ? across : this.own(laserSheetMaterial(sz, sy));
    const faces = [
      [0, -sz / 2, false],
      [0, sz / 2, false],
      [-sx / 2, 0, true],
      [sx / 2, 0, true],
    ];
    for (const [x, z, turned] of faces) {
      const sheet = mesh(geos.plane, turned ? along : across, turned ? sz : sx, sy, 1);
      sheet.name = 'laserSheet';
      sheet.position.set(x, 0, z);
      if (turned) sheet.rotation.y = Math.PI / 2;
      this.add(sheet, { beam: true, order: 6 });
    }
    const width = sx + 2 * PLAYER.radius;
    const depth = sz + 2 * PLAYER.radius;
    this.area = mesh(geos.plane, this.own(laserAreaMaterial(width, depth)), width, depth, 1);
    this.area.name = 'laserArea';
    this.area.rotation.x = -Math.PI / 2;
    this.area.position.y = 0.008 - this.centre[1];
    this.add(this.area, { order: 4 });
  }

  /** A thin beam between its two posts. With the kit the posts stand clear of the walls and the beam leaves their lenses. */
  buildBeam(ctx, kit) {
    const { geos } = ctx;
    const [sx, , sz] = this.size;
    const axis = this.alongX ? 0 : 2;
    let from = -(this.alongX ? sx : sz) / 2;
    let to = -from;
    if (kit) {
      const posts = [-1, 1].map((s) => visibleEnd(this.obj.room, this.obj.box, axis, s, FOOT_HALF) - this.centre[axis] - s * FOOT_HALF);
      const lights = [];
      posts.forEach((at, i) => {
        const s = i ? 1 : -1;
        const turn = (this.alongX ? 0 : -Math.PI / 2) + (s > 0 ? Math.PI : 0);
        const spot = { x: this.alongX ? at : 0, y: -this.centre[1], z: this.alongX ? 0 : at, ry: turn };
        const post = kitMesh(ctx, kit.geometry('laser_post_low'));
        post.position.set(spot.x, spot.y, spot.z);
        post.rotation.y = turn;
        this.add(post);
        const lens = kit.anchor('laser_lens_state').position;
        lights.push(
          placed(bare(kit.geometry('laser_lens_state')), { x: lens.x, y: lens.y, z: lens.z }).applyMatrix4(
            new THREE.Matrix4().makeRotationY(turn).setPosition(spot.x, spot.y, spot.z),
          ),
        );
        this.emitters.push({
          x: this.centre[0] + spot.x + (this.alongX ? -s * (LENS_REACH + 0.03) : 0),
          y: lens.y,
          z: this.centre[2] + spot.z + (this.alongX ? 0 : -s * (LENS_REACH + 0.03)),
          dir: s,
        });
      });
      this.emitterStrips.push(this.add(new THREE.Mesh(merge(lights), this.mats.red)));
      from = posts[0] + LENS_REACH;
      to = posts[1] - LENS_REACH;
    }
    const length = to - from;
    const middle = (from + to) / 2;
    // The halo is made first: the two sort alike, so it is drawn under the solid beam and cannot wash its white red.
    const halo = mesh(geos.cylinderLow, this.own(laserBeamMaterial(true)), HALO_WIDTH, length, HALO_WIDTH);
    const solid = mesh(geos.cylinderLow, this.own(laserBeamMaterial(false)), LASER_CORE.beam.width, length, LASER_CORE.beam.width);
    this.halo = halo;
    this.haloLen = length;
    for (const m of [halo, solid]) {
      if (this.alongX) m.rotation.z = Math.PI / 2;
      else m.rotation.x = Math.PI / 2;
      m.position.set(this.alongX ? middle : 0, 0, this.alongX ? 0 : middle);
      this.add(m, { beam: true });
    }
  }

  /** Posts and headers from the kit, as one solid mesh, and everything that glows on them as one more. */
  buildKitFrame(ctx, kit) {
    const [sx, sy, sz] = this.size;
    const floor = -this.centre[1];
    const height = this.obj.box.max[1];
    const posts = [];
    const headers = [];
    if (this.volume) {
      for (const x of [-1, 1]) for (const z of [-1, 1]) posts.push({ x: (x * sx) / 2, z: (z * sz) / 2, turn: x > 0 ? Math.PI : 0 });
      for (const s of [-1, 1]) {
        headers.push({ x: 0, z: (s * sz) / 2, turn: 0, length: sx });
        headers.push({ x: (s * sx) / 2, z: 0, turn: Math.PI / 2, length: sz });
      }
    } else {
      const axis = this.alongX ? 0 : 2;
      const ends = [-1, 1].map((s) => visibleEnd(this.obj.room, this.obj.box, axis, s, FRAME_HALF) - this.centre[axis] - s * FRAME_HALF);
      ends.forEach((at, i) => {
        const turn = (this.alongX ? 0 : -Math.PI / 2) + (i ? Math.PI : 0);
        posts.push({ x: this.alongX ? at : 0, z: this.alongX ? 0 : at, turn });
      });
      headers.push({ x: 0, z: 0, turn: this.alongX ? 0 : Math.PI / 2, length: this.alongX ? sx : sz });
    }

    const key = `laser:${this.obj.room.index}:${this.obj.id}`;
    const solid = kit.merged(`${key}:frame`, () =>
      merge([
        ...posts.map((p) => placed(postToHeight(kit, height), { x: p.x, y: floor, z: p.z, ry: p.turn })),
        ...headers.map((h) => placed(kit.geometry('laser_header'), { x: h.x, y: floor + height - 3.2, z: h.z, ry: h.turn, sx: h.length })),
      ]),
    );
    const glow = kit.merged(`${key}:lights`, () => {
      const lights = postLights(kit, height);
      return merge(posts.map((p) => placed(lights, { x: p.x, y: floor, z: p.z, ry: p.turn })));
    });
    this.add(kitMesh(ctx, solid));
    this.emitterStrips.push(this.add(new THREE.Mesh(glow, this.mats.red)));
    posts.forEach((p, i) => {
      this.emitters.push({ x: this.centre[0] + p.x, y: height - 0.3, z: this.centre[2] + p.z, dir: i % 2 ? 1 : -1 });
    });
  }

  /** The plain posts: at both ends, or at the four corners of a volume. */
  buildPrimitivePosts(ctx) {
    const { geos, energy = null } = ctx;
    const [sx, sy, sz] = this.size;
    const { alongX, mats } = this;
    const len = alongX ? sx : sz;
    const postH = Math.max(0.5, sy + 0.2);
    const spots = [];
    if (this.volume) {
      for (const x of [-1, 1]) for (const z of [-1, 1]) spots.push({ x: (x * sx) / 2, z: (z * sz) / 2, s: x });
    } else {
      for (const s of [-1, 1]) {
        const off = (len / 2 + 0.05) * s;
        spots.push({ x: alongX ? off : 0, z: alongX ? 0 : off, s });
      }
    }
    for (const { x, z, s } of spots) {
      const post = mesh(geos.box, mats.metalDark, 0.18, postH, 0.18);
      post.position.set(x, -sy / 2 + postH / 2 - 0.1, z);
      const strip = mesh(geos.box, mats.red, 0.2, 0.05, 0.2);
      strip.position.set(x, post.position.y + postH / 2 + 0.02, z);
      this.group.add(post, strip);
      this.emitterStrips.push(strip);
      // A sheet seen edge-on has no width at all: a lit edge down the outside of each post still shows what it is.
      if (this.sheet && !this.volume) {
        const edge = mesh(geos.box, mats.red, alongX ? 0.02 : 0.07, sy, alongX ? 0.07 : 0.02);
        edge.name = 'laserEdge';
        edge.position.set(x + (alongX ? 0.1 * s : 0), 0, z + (alongX ? 0 : 0.1 * s));
        this.group.add(edge);
        this.emitterStrips.push(edge);
      }
      // Hot emitter lens: a small white-hot core that blooms.
      if (energy) {
        const lens = mesh(geos.icosa, energy.red.core, 0.16, 0.16, 0.16);
        lens.position.set(x, strip.position.y + 0.1, z);
        this.group.add(lens);
        this.lenses.push(lens);
      }
      this.emitters.push({ x: this.centre[0] + x, y: this.centre[1] + strip.position.y + 0.12, z: this.centre[2] + z, dir: s });
    }
  }

  /** Sparks spat from each emitter while the beam is live. */
  emitSparks(dt) {
    if (!this.particles) return;
    const { count, accum } = sparkBudget(this.sparkAccum, dt);
    this.sparkAccum = accum;
    for (let n = 0; n < count; n++) {
      const e = this.emitters[this.sparkCount++ % this.emitters.length];
      this.particles.burst(e, { count: 2, color: 0xff7a55, speed: 0.9, up: 0.5, spread: 0.04, life: 0.45, gravity: 4, size: 0.06 });
    }
  }

  update(time, alpha, dt) {
    const o = this.obj;
    const on = o.active;
    for (const b of this.beams) b.visible = on;
    for (const m of this.timed) m.uniforms.uTime.value = time;
    if (this.halo && on) {
      // Heat shimmer on the thin beam: the halo breathes in width and brightness.
      const w = HALO_WIDTH * (1 + 0.2 * Math.sin(time * 9 + this.seed) + 0.1 * Math.sin(time * 23));
      this.halo.scale.set(w, this.haloLen, w);
      this.halo.material.uniforms.uGain.value = 0.85 + 0.25 * Math.sin(time * 17 + 1.3);
    }
    if (on && dt) this.emitSparks(dt);
    const warning = o.pulse && !on && o.pulseRemaining() < 0.45 && Math.sin(time * 40) > 0;
    const live = on || warning;
    for (const s of this.emitterStrips) s.material = live ? this.mats.red : this.mats.blueDim;
    for (const lens of this.lenses) lens.visible = live;
    if (this.area) this.area.material.uniforms.uOn.value = live ? 1 : 0;
  }

  dispose() {
    for (const m of this.timed) m.dispose();
  }
}
