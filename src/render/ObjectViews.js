import * as THREE from 'three';
import { COLORS, TICK_RATE } from '../core/config.js';
import { PressurePlate } from '../objects/PressurePlate.js';
import { Switch } from '../objects/Switch.js';
import { TimedButton } from '../objects/TimedButton.js';
import { Door } from '../objects/Door.js';
import { MovingPlatform } from '../objects/MovingPlatform.js';
import { Laser } from '../objects/Laser.js';
import { EnergyNode } from '../objects/EnergyNode.js';
import { EchoFurnace } from '../objects/EchoFurnace.js';
import { createConeMaterial, createLightCone } from './LightCones.js';
import { createDoorSweepMaterial, doorSweepAmount } from './EnergyMaterials.js';
import { sparkBudget } from './LaserSparks.js';

const mesh = (geo, mat, sx = 1, sy = 1, sz = 1) => {
  const m = new THREE.Mesh(geo, mat);
  m.scale.set(sx, sy, sz);
  return m;
};

class PlateView {
  constructor(obj, { mats, geos }) {
    this.obj = obj;
    this.mats = mats;
    const s = obj.size;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    const base = mesh(geos.box, mats.metalDark, s + 0.2, 0.08, s + 0.2);
    base.position.y = 0.04;
    this.ring = mesh(geos.squareRing, mats.blue, s, 1, s);
    this.ring.position.y = 0.085;
    this.pad = mesh(geos.box, mats.metal, s - 0.35, 0.06, s - 0.35);
    this.pad.position.y = 0.11;
    this.glyph = mesh(geos.flatDisc, mats.blue, 0.35, 1, 0.35);
    this.glyph.position.y = 0.145;
    this.group.add(base, this.ring, this.pad, this.glyph);
    this.pressT = 0;
  }

  update(time, alpha, dt) {
    const on = this.obj.signal;
    this.pressT += ((on ? 1 : 0) - this.pressT) * Math.min(1, dt * 14);
    const mat = on ? this.mats.green : this.mats.blue;
    this.ring.material = mat;
    this.glyph.material = mat;
    this.pad.position.y = 0.11 - 0.035 * this.pressT;
    this.glyph.position.y = this.pad.position.y + 0.035;
    const pulse = on ? 1 : 1 + 0.03 * Math.sin(time * 3);
    this.ring.scale.set(this.obj.size * pulse, 1, this.obj.size * pulse);
  }
}

class ConsoleView {
  constructor(obj, { mats, geos }) {
    this.obj = obj;
    this.mats = mats;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    this.group.rotation.y = obj.facingYaw;
    const pedestal = mesh(geos.box, mats.metal, 0.5, 1.0, 0.5);
    pedestal.position.y = 0.5;
    const foot = mesh(geos.box, mats.metalDark, 0.7, 0.06, 0.7);
    foot.position.y = 0.03;
    this.strip = mesh(geos.box, mats.blue, 0.4, 0.05, 0.02);
    this.strip.position.set(0, 0.75, 0.26);
    this.panel = new THREE.Group();
    this.panel.position.y = 1.04;
    this.panel.rotation.x = 0.38;
    const top = mesh(geos.box, mats.metalDark, 0.62, 0.08, 0.62);
    this.button = mesh(geos.cylinder, mats.blue, 0.26, 0.08, 0.26);
    this.button.position.y = 0.06;
    this.panel.add(top, this.button);
    this.group.add(pedestal, foot, this.strip, this.panel);
    this.segments = [];
    if (obj instanceof TimedButton) {
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        const seg = mesh(geos.box, mats.blueDim, 0.05, 0.03, 0.09);
        seg.position.set(Math.sin(a) * 0.24, 0.05, Math.cos(a) * 0.24);
        seg.rotation.y = a;
        this.panel.add(seg);
        this.segments.push(seg);
      }
    }
    this.holo = mesh(geos.torus, mats.blue, 0.42, 0.42, 0.42);
    this.holo.position.y = 1.55;
    this.holo.rotation.x = Math.PI / 2;
    this.group.add(this.holo);
  }

  update(time) {
    const o = this.obj;
    const since = (o.room.clock - o.lastPressTick) / TICK_RATE;
    const flash = since >= 0 && since < 0.25;
    let on = o.signal;
    if (o instanceof Switch && o.mode === 'pulse') on = o.signal;
    const mat = on || flash ? this.mats.green : this.mats.blue;
    this.button.material = mat;
    this.strip.material = mat;
    this.holo.material = mat;
    this.button.position.y = flash ? 0.03 : 0.06;
    this.holo.rotation.z = time * (on ? 3 : 0.8);
    const bob = 1.55 + Math.sin(time * 2 + o.pos.x) * 0.04;
    this.holo.position.y = bob;
    const hs = 0.42 * (flash ? 1.3 : 1);
    this.holo.scale.set(hs, hs, hs);
    if (this.segments.length) {
      const r = o.remaining;
      this.segments.forEach((s, i) => {
        s.material = r > i / this.segments.length ? this.mats.green : this.mats.blueDim;
      });
    }
  }
}

class DoorView {
  constructor(obj, { mats, geos }) {
    this.obj = obj;
    this.mats = mats;
    const w = obj.width;
    const h = obj.doorHeight;
    const t = obj.thickness;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    if (obj.axis === 'z') this.group.rotation.y = Math.PI / 2;
    const postL = mesh(geos.box, mats.metalDark, 0.3, h + 0.3, t + 0.3);
    postL.position.set(-w / 2 - 0.15, (h + 0.3) / 2, 0);
    const postR = postL.clone();
    postR.position.x = w / 2 + 0.15;
    const header = mesh(geos.box, mats.metalDark, w + 0.6, 0.3, t + 0.3);
    header.position.y = h + 0.15;
    this.indicators = [];
    for (const side of [-1, 1]) {
      const bar = mesh(geos.box, mats.blue, w, 0.06, 0.02);
      bar.position.set(0, h + 0.05, side * (t / 2 + 0.16));
      const vl = mesh(geos.box, mats.blue, 0.05, h, 0.02);
      vl.position.set(-w / 2 - 0.15, h / 2, side * (t / 2 + 0.16));
      const vr = vl.clone();
      vr.position.x = w / 2 + 0.15;
      this.indicators.push(bar, vl, vr);
    }
    this.left = new THREE.Group();
    this.right = new THREE.Group();
    for (const [g, sgn] of [
      [this.left, -1],
      [this.right, 1],
    ]) {
      const panel = mesh(geos.box, mats.door, w / 2, h, t);
      panel.position.y = h / 2;
      const stripe = mesh(geos.box, mats.blue, w / 2 - 0.2, 0.06, t + 0.02);
      stripe.position.y = h * 0.55;
      const stripe2 = mesh(geos.box, mats.blue, 0.05, h * 0.6, t + 0.02);
      stripe2.position.set(-sgn * (w / 4 - 0.04), h / 2, 0);
      g.add(panel, stripe, stripe2);
      this.indicators.push(stripe, stripe2);
      g.userData.base = (sgn * w) / 4;
      g.position.x = g.userData.base;
    }
    this.group.add(postL, postR, header, this.left, this.right, ...this.indicators.filter((m) => !m.parent));
    // Emissive sweep that rides up each panel while the door moves (hidden at rest).
    this.sweepMat = createDoorSweepMaterial(COLORS.cyan);
    this.sweeps = [this.left, this.right].map((g) => {
      const sweep = mesh(geos.box, this.sweepMat, w / 2 + 0.03, h + 0.03, t + 0.07);
      sweep.position.y = h / 2;
      sweep.renderOrder = 7;
      sweep.visible = false;
      g.add(sweep);
      return sweep;
    });
  }

  state() {
    const o = this.obj;
    if (o.sealed || o.locked) return this.mats.red;
    if (!o.blocking) return this.mats.green;
    if (o.role === 'exit') return this.mats.amber;
    return o.wantOpen ? this.mats.green : this.mats.blue;
  }

  update() {
    const o = this.obj;
    const w = o.width;
    const k = o.openAmount;
    const e = k * k * (3 - 2 * k);
    this.left.position.x = this.left.userData.base - e * (w / 2 - 0.05);
    this.right.position.x = this.right.userData.base + e * (w / 2 - 0.05);
    const mat = this.state();
    for (const m of this.indicators) m.material = mat;
    const sweep = doorSweepAmount(k);
    const moving = sweep > 0.01;
    for (const sw of this.sweeps) sw.visible = moving;
    if (moving) {
      this.sweepMat.uniforms.uProgress.value = k;
      this.sweepMat.uniforms.uAmount.value = sweep;
      this.sweepMat.uniforms.uColor.value.set(o.sealed || o.locked ? COLORS.red : mat === this.mats.amber ? COLORS.amber : COLORS.cyan);
    }
  }
}

class PlatformView {
  constructor(obj, { mats, geos }) {
    this.obj = obj;
    const [w, d] = obj.size;
    const t = obj.thickness;
    this.group = new THREE.Group();
    const body = mesh(geos.box, mats.block, w, t, d);
    body.position.y = -t / 2;
    const e = 0.06;
    const trims = [
      [w, e, e, 0, -e / 2, d / 2],
      [w, e, e, 0, -e / 2, -d / 2],
      [e, e, d, w / 2, -e / 2, 0],
      [e, e, d, -w / 2, -e / 2, 0],
    ].map(([sx, sy, sz, x, y, z]) => {
      const m = mesh(geos.box, mats.purple, sx, sy, sz);
      m.position.set(x, y, z);
      return m;
    });
    const under = mesh(geos.flatDisc, mats.cyan, Math.min(w, d) * 0.6, 1, Math.min(w, d) * 0.6);
    under.rotation.x = Math.PI;
    under.position.y = -t - 0.01;
    this.glyph = mesh(geos.squareRing, mats.purple, Math.min(w, d) * 0.5, 1, Math.min(w, d) * 0.5);
    this.glyph.position.y = 0.01;
    this.group.add(body, ...trims, under, this.glyph);
    this.tmp = new THREE.Vector3();
  }

  update(time, alpha) {
    const o = this.obj;
    this.group.position.set(
      o.prevPos.x + (o.pos.x - o.prevPos.x) * alpha,
      o.prevPos.y + (o.pos.y - o.prevPos.y) * alpha,
      o.prevPos.z + (o.pos.z - o.prevPos.z) * alpha,
    );
    this.glyph.rotation.y = time * (o.moving ? 1.5 : 0.3);
  }
}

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

const redUniforms = (extra = {}) => ({ uTime: { value: 0 }, uColor: { value: new THREE.Color(COLORS.red) }, ...extra });

const UV_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;

/** Wires about this far apart (m), in both directions. */
const GRID_PITCH = 0.3;

/** A grid of thin wires across a `length` x `height` sheet, the cells between them almost clear. */
const laserSheetMaterial = (length, height) =>
  laserShader({
    uniforms: redUniforms({
      uOn: { value: 1 },
      uSize: { value: new THREE.Vector2(length, height) },
      uCells: { value: new THREE.Vector2(Math.max(4, Math.round(length / GRID_PITCH)), Math.max(4, Math.round(height / GRID_PITCH))) },
    }),
    vertexShader: UV_VERTEX,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uOn;
      uniform vec3 uColor;
      uniform vec2 uSize;
      uniform vec2 uCells;
      varying vec2 vUv;
      // Coverage of a wire \`w\` wide, \`d\` away, by a pixel \`f\` across. Never thinner than 2.4 px: unlike a panel seam a
      // laser must not fade with distance, and a thinner red line turns pink on a pale wall.
      float wire(float d, float w, float f) {
        return clamp((max(0.5 * w, 1.2 * f) - d) / max(f, 1e-5) + 0.5, 0.0, 1.0);
      }
      void main() {
        vec2 p = vUv * uSize;
        vec2 f = fwidth(p);
        vec2 pitch = uSize / uCells;
        vec2 d = abs(fract(p / pitch) - 0.5) * pitch;
        float line = max(wire(d.y, 0.018, f.y), 0.95 * wire(d.x, 0.012, f.x));
        float glow = max(exp(-pow(d.y / 0.022, 2.0)), 0.7 * exp(-pow(d.x / 0.016, 2.0))) * 0.26;
        float flick = 0.97 + 0.03 * sin(uTime * 41.0);
        float a = clamp(max(line, glow) + 0.04, 0.0, 1.0) * flick * uOn;
        // A pulse of charge runs along the wires.
        gl_FragColor = vec4(uColor * (1.18 + 0.1 * sin(p.x * 7.0 - uTime * 9.0)), a);
      }
    `,
    side: THREE.DoubleSide,
  });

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
 * large room.
 */
const BEAM_VERTEX = /* glsl */ `
  varying vec3 vN;
  varying vec3 vV;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vec4 axis = modelViewMatrix * vec4(0.0, position.y, 0.0, 1.0);
    vec3 radial = mv.xyz - axis.xyz;
    float radius = length(radial);
    float least = max(0.0, -axis.z) * 0.0012;
    if (radius > 1e-6 && radius < least) mv.xyz = axis.xyz + radial * (least / radius);
    vN = normalize(normalMatrix * normal);
    vV = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
  }
`;

/** A thin beam: a solid red core, or (halo) a tight soft sleeve around it. */
const laserBeamMaterial = (halo) =>
  laserShader({
    uniforms: redUniforms({ uGain: { value: 1 } }),
    vertexShader: BEAM_VERTEX,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uGain;
      varying vec3 vN;
      varying vec3 vV;
      void main() {
        float facing = abs(dot(normalize(vN), normalize(vV)));
        ${
          halo
            ? 'gl_FragColor = vec4(uColor * 1.3 * uGain, pow(facing, 2.5) * 0.3);'
            : 'gl_FragColor = vec4(uColor * (1.4 + 0.2 * pow(facing, 4.0)), 1.0);'
        }
      }
    `,
  });

/** The red glow a beam leaves on the polished floor under it. `alongX` picks which way across the strip is. */
const laserSheenMaterial = (alongX) =>
  laserShader({
    uniforms: redUniforms({ uAlongX: { value: alongX ? 1 : 0 } }),
    vertexShader: UV_VERTEX,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uAlongX;
      varying vec2 vUv;
      void main() {
        float across = (uAlongX > 0.5 ? vUv.y : vUv.x) - 0.5;
        float along = uAlongX > 0.5 ? vUv.x : vUv.y;
        float end = smoothstep(0.0, 0.05, along) * (1.0 - smoothstep(0.95, 1.0, along));
        gl_FragColor = vec4(uColor, 0.15 * exp(-pow(across / 0.24, 2.0)) * end);
      }
    `,
  });

/** Width of that sheen (m). */
const SHEEN_WIDTH = 1.1;
/** The thin beam's halo diameter (m). */
const HALO_WIDTH = 0.09;

class LaserView {
  constructor(obj, { mats, geos, particles = null, energy = null }) {
    this.obj = obj;
    this.mats = mats;
    this.particles = particles;
    this.sparkAccum = Math.random();
    /** Sparks thrown so far: a running count, so the ends take turns across frames that each spawn one. */
    this.sparkCount = 0;
    this.seed = Math.random() * 20;
    const b = obj.box;
    const sx = b.max[0] - b.min[0];
    const sy = b.max[1] - b.min[1];
    const sz = b.max[2] - b.min[2];
    const cx = (b.min[0] + b.max[0]) / 2;
    const cy = (b.min[1] + b.max[1]) / 2;
    const cz = (b.min[2] + b.max[2]) / 2;
    const alongX = sx >= sz;
    const len = alongX ? sx : sz;
    this.group = new THREE.Group();
    this.group.position.set(cx, cy, cz);
    this.beams = [];
    this.emitterStrips = [];
    this.emitters = [];
    this.lenses = [];
    if (sy > 0.6) {
      this.mat = laserSheetMaterial(len, sy);
      const sheet = mesh(geos.plane, this.mat, len, sy, 1);
      if (!alongX) sheet.rotation.y = Math.PI / 2;
      sheet.renderOrder = 6;
      this.group.add(sheet);
      this.beams.push(sheet);
      this.haloMat = laserHaloMaterial();
      const halo = mesh(geos.plane, this.haloMat, len, sy + 0.9, 1);
      if (!alongX) halo.rotation.y = Math.PI / 2;
      halo.renderOrder = 5;
      this.group.add(halo);
      this.beams.push(halo);
    } else {
      this.mat = laserBeamMaterial(false);
      this.haloMat = laserBeamMaterial(true);
      const core = mesh(geos.cylinderLow, this.mat, 0.03, len, 0.03);
      const halo = mesh(geos.cylinderLow, this.haloMat, HALO_WIDTH, len, HALO_WIDTH);
      this.halo = halo;
      this.haloLen = len;
      for (const m of [core, halo]) {
        if (alongX) m.rotation.z = Math.PI / 2;
        else m.rotation.x = Math.PI / 2;
        this.group.add(m);
        this.beams.push(m);
      }
    }
    if (b.min[1] < 0.5) {
      const sheen = mesh(geos.plane, laserSheenMaterial(alongX), alongX ? len : SHEEN_WIDTH, alongX ? SHEEN_WIDTH : len, 1);
      sheen.name = 'laserSheen';
      sheen.rotation.x = -Math.PI / 2;
      sheen.position.y = 0.006 - cy;
      sheen.renderOrder = 4;
      this.group.add(sheen);
      this.beams.push(sheen);
    }
    const postH = Math.max(0.5, sy + 0.2);
    for (const s of [-1, 1]) {
      const post = mesh(geos.box, mats.metalDark, 0.18, postH, 0.18);
      const off = (len / 2 + 0.05) * s;
      post.position.set(alongX ? off : 0, -sy / 2 + postH / 2 - 0.1, alongX ? 0 : off);
      const strip = mesh(geos.box, mats.red, 0.2, 0.05, 0.2);
      strip.position.set(post.position.x, post.position.y + postH / 2 + 0.02, post.position.z);
      this.group.add(post, strip);
      this.emitterStrips.push(strip);
      // A sheet seen edge-on has no width at all: a lit edge down the outside of each post still shows what it is.
      if (sy > 0.6) {
        const edge = mesh(geos.box, mats.red, alongX ? 0.02 : 0.07, sy, alongX ? 0.07 : 0.02);
        edge.name = 'laserEdge';
        edge.position.set(post.position.x + (alongX ? 0.1 * s : 0), 0, post.position.z + (alongX ? 0 : 0.1 * s));
        this.group.add(edge);
        this.emitterStrips.push(edge);
      }
      // Hot emitter lens: a small white-hot core that blooms.
      if (energy) {
        const lens = mesh(geos.icosa, energy.red.core, 0.16, 0.16, 0.16);
        lens.position.set(strip.position.x, strip.position.y + 0.1, strip.position.z);
        this.group.add(lens);
        this.lenses.push(lens);
      }
      this.emitters.push({ x: cx + strip.position.x, y: cy + strip.position.y + 0.12, z: cz + strip.position.z, dir: s });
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
    this.mat.uniforms.uTime.value = time;
    this.haloMat.uniforms.uTime.value = time;
    if (this.halo && on) {
      // Heat shimmer on the thin beam: the halo breathes in width and brightness.
      const w = HALO_WIDTH * (1 + 0.2 * Math.sin(time * 9 + this.seed) + 0.1 * Math.sin(time * 23));
      this.halo.scale.set(w, this.haloLen, w);
      this.haloMat.uniforms.uGain.value = 0.85 + 0.25 * Math.sin(time * 17 + 1.3);
    }
    if (on && dt) this.emitSparks(dt);
    const warning = o.pulse && !on && o.pulseRemaining() < 0.45 && Math.sin(time * 40) > 0;
    for (const s of this.emitterStrips) s.material = on || warning ? this.mats.red : this.mats.blueDim;
    for (const lens of this.lenses) lens.visible = on || warning;
  }
}

/** Echo Furnace: a hungry red vortex (danger to Echoes) that turns green once fed. */
class FurnaceView {
  constructor(obj, { mats, geos, coneRed, coneGreen, energy }) {
    this.obj = obj;
    this.mats = mats;
    this.energy = energy;
    const [w, d] = obj.size;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    const base = mesh(geos.box, mats.metalDark, w + 0.3, 0.06, d + 0.3);
    base.position.y = 0.03;
    this.ring = mesh(geos.squareRing, mats.red, w, 1, d);
    this.ring.position.y = 0.07;
    this.grate = mesh(geos.squareRing, mats.redDim, w * 0.6, 1, d * 0.6);
    this.grate.position.y = 0.075;
    this.core = mesh(geos.icosa, energy.red.core, 0.5, 0.5, 0.5);
    this.core.position.y = 1.1;
    this.flames = [];
    for (let i = 0; i < 4; i++) {
      const f = mesh(geos.cylinderLow, energy.red.flame, 0.22, 1.6, 0.22);
      this.flames.push(f);
      this.group.add(f);
    }
    this.cone = createLightCone(geos, coneRed, { x: 0, y: 3.2, z: 0 }, 3.1, Math.min(w, d) * 0.55);
    this.coneLit = createLightCone(geos, coneGreen, { x: 0, y: 3.2, z: 0 }, 3.1, Math.min(w, d) * 0.55);
    this.group.add(base, this.ring, this.grate, this.core, this.cone, this.coneLit);
  }

  update(time) {
    const lit = this.obj.lit;
    const mat = lit ? this.mats.green : this.mats.red;
    const fx = lit ? this.energy.green : this.energy.red;
    this.ring.material = mat;
    this.core.material = fx.core;
    this.grate.material = lit ? this.mats.wireOn : this.mats.redDim;
    const speed = lit ? 0.6 : 2.4;
    this.core.rotation.set(time * speed, time * speed * 1.3, 0);
    this.core.position.y = 1.1 + Math.sin(time * 3) * 0.08;
    const r = Math.min(this.obj.size[0], this.obj.size[1]) * 0.32;
    this.flames.forEach((f, i) => {
      const a = time * speed + (i / this.flames.length) * Math.PI * 2;
      const height = lit ? 0.7 : 1.7 + Math.sin(time * 7 + i * 2) * 0.3;
      f.scale.y = height;
      f.position.set(Math.cos(a) * r, 0.1 + height / 2, Math.sin(a) * r);
      f.material = fx.flame;
    });
    this.cone.visible = !lit;
    this.coneLit.visible = lit;
  }
}

class NodeView {
  constructor(obj, { mats, geos, coneAmber, coneGreen, energy }) {
    this.obj = obj;
    this.mats = mats;
    this.energy = energy;
    const k = obj.objective ? 1 : 0.8;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    const ped = mesh(geos.cylinder, mats.metal, 0.9 * k, 0.8, 0.9 * k);
    ped.position.y = 0.4;
    const cap = mesh(geos.cylinder, mats.metalDark, 1.0 * k, 0.08, 1.0 * k);
    cap.position.y = 0.84;
    this.ring = mesh(geos.torus, mats.amber, 0.95 * k, 0.95 * k, 0.95 * k);
    this.ring.rotation.x = Math.PI / 2;
    this.ring.position.y = 0.88;
    this.core = mesh(geos.octa, energy.amber.core, 0.6 * k, 0.88 * k, 0.6 * k);
    this.core.position.y = 1.5;
    this.cage = mesh(geos.torus, mats.amber, 0.9 * k, 0.9 * k, 0.9 * k);
    this.cage.position.y = 1.5;
    this.cage2 = mesh(geos.torus, mats.amber, 0.75 * k, 0.75 * k, 0.75 * k);
    this.cage2.position.y = 1.5;
    this.group.add(ped, cap, this.ring, this.core, this.cage, this.cage2);
    const top = obj.room.h;
    this.cone = createLightCone(geos, coneAmber, { x: 0, y: top - obj.pos.y, z: 0 }, top - obj.pos.y - 0.8, 0.9);
    this.coneGreen = createLightCone(geos, coneGreen, { x: 0, y: top - obj.pos.y, z: 0 }, top - obj.pos.y - 0.8, 0.9);
    this.group.add(this.cone, this.coneGreen);
  }

  update(time) {
    const o = this.obj;
    const mat = o.activated ? this.mats.green : o.enabled ? this.mats.amber : this.mats.blue;
    this.ring.material = mat;
    this.core.material = (o.activated ? this.energy.green : o.enabled ? this.energy.amber : this.energy.blue).core;
    this.cage.material = mat;
    this.cage2.material = mat;
    const speed = o.activated ? 2.5 : 0.8;
    this.core.rotation.y = time * speed;
    this.core.position.y = 1.5 + Math.sin(time * 1.6) * 0.08;
    this.cage.rotation.set(time * 0.7 * speed, time * 0.5, 0);
    this.cage2.rotation.set(0, time * 0.9 * speed, time * 0.6 * speed);
    this.cone.visible = o.enabled && !o.activated;
    this.coneGreen.visible = o.activated;
  }
}

/** Glowing floor conduits from each signal source to the objects it drives. */
class WireView {
  constructor(room, { mats, geos }) {
    this.mats = mats;
    this.group = new THREE.Group();
    this.links = [];
    for (const target of room.objects) {
      for (const ref of target.condRefs) {
        const sources = ref === 'room.complete' ? room.nodes.filter((n) => n.objective) : [room.byId[ref]];
        for (const src of sources) {
          if (!src || src === target) continue;
          this.links.push({ src, segs: this.build(src.pos, target.pos, geos) });
        }
      }
    }
  }

  build(a, b, geos) {
    const y = 0.012;
    const w = 0.07;
    const segs = [];
    const add = (x0, z0, x1, z1) => {
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.05) return;
      const m = mesh(geos.box, this.mats.wireOff, x1 !== x0 ? len + w : w, 0.01, z1 !== z0 ? len + w : w);
      m.position.set((x0 + x1) / 2, y, (z0 + z1) / 2);
      this.group.add(m);
      segs.push(m);
    };
    add(a.x, a.z, b.x, a.z);
    add(b.x, a.z, b.x, b.z);
    return segs;
  }

  update() {
    for (const l of this.links) {
      const mat = l.src.signal ? this.mats.wireOn : this.mats.wireOff;
      for (const s of l.segs) s.material = mat;
    }
  }
}

function buildView(obj, ctx) {
  if (obj instanceof PressurePlate) return new PlateView(obj, ctx);
  if (obj instanceof Switch || obj instanceof TimedButton) return new ConsoleView(obj, ctx);
  if (obj instanceof Door) return new DoorView(obj, ctx);
  if (obj instanceof MovingPlatform) return new PlatformView(obj, ctx);
  if (obj instanceof Laser) return new LaserView(obj, ctx);
  if (obj instanceof EnergyNode) return new NodeView(obj, ctx);
  if (obj instanceof EchoFurnace) return new FurnaceView(obj, ctx);
  return null;
}

/** Solid lit metal parts cast and receive shadows; unlit glow materials (MeshBasic/shader) never do. */
export function createObjectView(obj, ctx) {
  const view = buildView(obj, ctx);
  if (!view) return null;
  const { metal, metalDark, block, door } = ctx.mats;
  const solid = new Set([metal, metalDark, block, door]);
  view.group.traverse((o) => {
    if (o.isMesh && solid.has(o.material)) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
  return view;
}

export function createWireView(room, ctx) {
  return new WireView(room, ctx);
}

export function createNodeConeMaterials() {
  // Tinted shafts, not added light: they have to show against pale walls.
  const shaft = (color, intensity) => createConeMaterial(color, intensity, 2, { tint: true });
  return {
    coneAmber: shaft(COLORS.amber, 0.22),
    coneGreen: shaft(COLORS.green, 0.12),
    coneRed: shaft(COLORS.red, 0.18),
  };
}
