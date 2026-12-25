import * as THREE from 'three';
import { COLORS, TICK_RATE } from '../core/config.js';
import { createEnergyMaterial, energyShared } from './EnergyMaterials.js';
import { NodeView, nodeColour } from './EnergyViews.js';
import { createKitMaterial } from './PropKit.js';

/** Seconds the ending takes to fade the lab's power out (EndingFX), and so how long the reactor surges. */
export const FADE = 1.5;

const rad = THREE.MathUtils.degToRad;
const TAU = 2 * Math.PI;

/**
 * The machine over room 8's node (see tools/build_lab_kit.py): three rings turning like a gyroscope round a column of
 * light, which rises from the node's orb to a crown hung from the ceiling.
 */
export const REACTOR = {
  /** Height of the rings' common centre over the node's floor (m). */
  height: 4.45,
  /** How far the crown's nozzle hangs under the ceiling: the top of the column. */
  nozzle: 0.75,
  /**
   * From the outside in: the tilt off level (rad), and the speeds at idle (rad/s) at which a ring swings round the
   * upright and turns in its own plane. Neighbours go opposite ways.
   */
  rings: [
    { part: 'reactor_ring_outer', state: 'reactor_ring_outer_state', tilt: rad(12), precession: 0.1, spin: 0.22 },
    { part: 'reactor_ring_mid', state: null, tilt: rad(21), precession: -0.15, spin: -0.32 },
    { part: 'reactor_ring_inner', state: 'reactor_ring_inner_state', tilt: rad(33), precession: 0.22, spin: 0.45 },
  ],
  /** Where the column starts, a little inside the top of the orb so that no gap shows, and its radius (m). */
  column: { from: 1.66, radius: 0.14 },
};

export const REACTOR_PARTS = [...REACTOR.rings.flatMap((r) => [r.part, r.state].filter(Boolean)), 'reactor_crown'];

/**
 * What reactorDrive runs between: the column's light at idle and at its peak, the seconds it takes to get there and to
 * go out, the speed the rings reach (times idle) and the time constant they coast down with.
 */
const DRIVE = { idle: 0.55, peak: 1.6, rise: 1.3, collapse: 0.1, speed: 9, coast: 1.8 };

const smooth = (x) => THREE.MathUtils.smoothstep(x, 0, 1);

/**
 * How the reactor runs `t` seconds after it was started (null before): its `speed` (times idle), the `light` of its
 * column and the `surge` (0..1) of the glow it throws. It surges while the lab's power fades, goes out as the blackout
 * lands, and coasts down. Writes into `out`, so a frame need not allocate.
 */
export function reactorDrive(t, out = {}) {
  if (!(t > 0)) {
    out.speed = 1;
    out.light = DRIVE.idle;
    out.surge = 0;
    return out;
  }
  const rise = smooth(t / DRIVE.rise);
  const left = 1 - smooth((t - FADE) / DRIVE.collapse);
  out.speed = t < FADE ? 1 + (DRIVE.speed - 1) * (t / FADE) ** 2 : DRIVE.speed * Math.exp((FADE - t) / DRIVE.coast);
  out.light = (DRIVE.idle + (DRIVE.peak - DRIVE.idle) * rise) * left;
  out.surge = rise * left;
  return out;
}

/** Seconds since the node was started, or null. Its room's clock runs on through the ending while the player is there. */
export const reactorTime = (node) => (node.activated ? (node.room.clock - node.activatedTick) / TICK_RATE : null);

/** Whether `node` is the one the reactor is built on. */
export const isReactor = (node, room = node.room) => node.type === 'node' && node.objective && room.cfg.decor?.theme === 'reactor';

/** A level that follows the column's light: `out` with none, `idle` while it waits, `peak` at the top of the surge. */
const follow = (light, out, idle, peak) =>
  light < DRIVE.idle
    ? out + (idle - out) * (light / DRIVE.idle)
    : idle + (peak - idle) * ((light - DRIVE.idle) / (DRIVE.peak - DRIVE.idle));

/** The strips' brightness against the lab's glow strips of the same colour: out, waiting, surging. */
const STRIP = [0.03, 1, 1.6];
/** The brightest channel of the column: kept moderate, so the bloom does not wash the room out. */
const COLUMN_GAIN = [0, 1.7, 3.6];
/** How much wider the column gets in the surge. */
const SWELL = 0.5;
/** The orb's power at the top of the surge, and the most it shows once the reactor is out (the blackout's level). */
const ORB_SURGE = 1.3;
const ORB_OUT = 0.3;
/** The column's light on the machine, per unit of `light`, and the share a metal catches whatever its colour. */
const CORE_LIGHT = 4;
const CORE_SHEEN = 0.08;
/** Radians per metre of the column's bands, and their climb (m/s): a base and a share of the rings' speed. */
const BAND_K = TAU / 0.9;
const BAND_CLIMB = [0.2, 0.15];

const CORE_VARYINGS = /* glsl */ `
varying vec3 vCorePos;
varying vec3 vCoreNorm;`;

/** The light of the column on a fragment, from the nearest point of its upright axis. */
const CORE_APPLY = /* glsl */ `
  {
    vec3 toCore = vec3(uCoreAt.x, clamp(vCorePos.y, uCoreSpan.x, uCoreSpan.y), uCoreAt.y) - vCorePos;
    float coreFar = dot(toCore, toCore);
    float facingCore = max(dot(normalize(vCoreNorm), toCore * inversesqrt(max(coreFar, 1e-4))), 0.0);
    float coreLit = uCore * facingCore / (1.0 + 1.5 * coreFar);
    totalEmissiveRadiance += (diffuseColor.rgb + ${CORE_SHEEN} * metalnessFactor * vShade) * uCoreColor * coreLit;
  }`;

/**
 * The kit material with the column's light added, which the baked light knows nothing of. Its uniforms are in
 * `userData.core`: the level, colour, the axis (world x, z) and the heights the column runs between.
 */
export function createReactorMaterial() {
  const material = createKitMaterial();
  const core = {
    uCore: { value: 0 },
    uCoreColor: { value: new THREE.Color() },
    uCoreAt: { value: new THREE.Vector2() },
    uCoreSpan: { value: new THREE.Vector2() },
  };
  material.userData.core = core;
  const kitCompile = material.onBeforeCompile;
  const kitKey = material.customProgramCacheKey.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    kitCompile.call(material, shader, renderer);
    Object.assign(shader.uniforms, core);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>${CORE_VARYINGS}`)
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vCorePos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vCoreNorm = mat3(modelMatrix) * objectNormal;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>${CORE_VARYINGS}\nuniform float uCore;\nuniform vec3 uCoreColor;\nuniform vec2 uCoreAt;\nuniform vec2 uCoreSpan;`,
      )
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>${CORE_APPLY}`);
  };
  material.customProgramCacheKey = () => `${kitKey()}-reactor`;
  return material;
}

/**
 * The column: saturated at its edges, with a hotter heart that is a pale tint of the colour and never white, which
 * against these walls looks like a gap (see LASER_CORE). Blended over them, as added light vanishes there.
 */
const createColumnMaterial = () =>
  new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color() }, uGain: { value: 0 }, uAlpha: { value: 0 }, uPhase: { value: 0 } },
    vertexShader: /* glsl */ `
      varying vec3 vN;
      varying vec3 vV;
      varying float vY;
      void main() {
        vY = position.y;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalMatrix * normal;
        vV = -mv.xyz;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uGain;
      uniform float uAlpha;
      uniform float uPhase;
      varying vec3 vN;
      varying vec3 vV;
      varying float vY;
      void main() {
        float facing = abs(dot(normalize(vN), normalize(vV)));
        float band = 0.5 + 0.5 * sin(vY * ${BAND_K.toFixed(4)} - uPhase);
        vec3 heart = mix(uColor, vec3(1.0), 0.07);
        vec3 col = mix(uColor, heart, smoothstep(0.7, 1.0, facing)) * uGain * (0.84 + 0.16 * band);
        float a = uAlpha * smoothstep(0.0, 0.7, facing) * smoothstep(0.0, 0.03, vY);
        gl_FragColor = vec4(col, a);
      }
    `,
    transparent: true,
    depthWrite: false,
  });

/**
 * Room 8's reactor: the node with its machine over it. The strips and the orb have their own brightness, not the lab's,
 * whose power fails as the reactor surges. `ctx.reactorMaterial` is for the solid parts (see createReactorMaterial).
 */
export class ReactorView extends NodeView {
  constructor(obj, ctx) {
    super(obj, ctx);
    const { kit } = ctx;
    this.material = ctx.reactorMaterial;
    this.strip = new THREE.MeshBasicMaterial();
    this.orb = createEnergyMaterial(COLORS.amber, { kind: 'orb' });
    this.orb.uniforms.uPower = { value: 1 };
    this.drive = {};
    this.bands = 0;

    this.rings = REACTOR.rings.map((spec, i) => {
      const pivot = new THREE.Group();
      pivot.position.y = REACTOR.height;
      // Modelled upright in XY: stood flat, then tilted.
      const flat = new THREE.Group();
      flat.rotation.x = spec.tilt - Math.PI / 2;
      const ring = new THREE.Mesh(kit.geometry(spec.part), this.material);
      if (spec.state) ring.add(new THREE.Mesh(kit.geometry(spec.state), this.strip));
      flat.add(ring);
      pivot.add(flat);
      this.group.add(pivot);
      // Started apart, so they do not line up as one.
      return { spec, pivot, ring, precession: i * 2.2, spin: i * 1.3 };
    });

    const ceiling = obj.room.h - obj.pos.y;
    this.crown = new THREE.Mesh(kit.geometry('reactor_crown'), this.material);
    this.crown.position.y = ceiling;
    const { from, radius } = REACTOR.column;
    const height = ceiling - REACTOR.nozzle - from;
    const tube = new THREE.CylinderGeometry(radius, radius, height, 24, 1, true).translate(0, height / 2, 0);
    this.column = new THREE.Mesh(tube, createColumnMaterial());
    this.column.position.y = from;
    // After the node's own light shaft, which stands round it.
    this.column.renderOrder = 6;
    this.group.add(this.crown, this.column);

    const { uCoreAt, uCoreSpan } = this.material.userData.core;
    uCoreAt.value.set(obj.pos.x, obj.pos.z);
    uCoreSpan.value.set(obj.pos.y + from, obj.pos.y + from + height);
  }

  update(time, alpha, dt = 0) {
    super.update(time, alpha, dt);
    const { speed, light, surge } = reactorDrive(reactorTime(this.obj), this.drive);
    const colour = nodeColour(this.obj);
    const state = this.energy[colour].orb.uniforms;
    const tint = state.uColor.value;
    const lab = energyShared.uPower.value;

    for (const r of this.rings) {
      r.precession = (r.precession + dt * speed * r.spec.precession) % TAU;
      r.spin = (r.spin + dt * speed * r.spec.spin) % TAU;
      r.pivot.rotation.y = r.precession;
      r.ring.rotation.z = r.spin;
    }

    // The strips follow the column, and the lab's power too while it is not surging.
    const trace = STRIP[0];
    const level = trace + (follow(light, ...STRIP) - trace) * (surge > 0 ? 1 : lab);
    this.strip.color.copy(this.mats[colour].userData.baseColor).multiplyScalar(level);

    this.core.material = this.orb;
    this.orb.uniforms.uColor.value.copy(tint);
    this.orb.uniforms.uHot.value = state.uHot.value;
    this.orb.uniforms.uPower.value = light > 0 ? Math.max(lab, surge * ORB_SURGE) : Math.min(lab, ORB_OUT);

    this.column.visible = light > 0;
    this.column.scale.x = this.column.scale.z = 1 + SWELL * surge;
    this.bands = (this.bands + dt * (BAND_CLIMB[0] + BAND_CLIMB[1] * speed) * BAND_K) % TAU;
    const beam = this.column.material.uniforms;
    beam.uColor.value.copy(tint);
    beam.uGain.value = follow(light, ...COLUMN_GAIN);
    beam.uAlpha.value = Math.min(1, light / DRIVE.idle) * (0.94 + 0.06 * surge);
    beam.uPhase.value = this.bands;

    const core = this.material.userData.core;
    core.uCore.value = CORE_LIGHT * light;
    core.uCoreColor.value.copy(tint);
  }

  dispose() {
    this.strip.dispose();
    this.orb.dispose();
    this.column.geometry.dispose();
    this.column.material.dispose();
  }
}
