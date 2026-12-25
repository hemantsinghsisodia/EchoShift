import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createPaneMaterial, float, insideVertex, labUniforms, vec } from './ControlRoomView.js';
import { energyShared } from './EnergyMaterials.js';
import { BAY, DOCK, dockPlace } from './HunterDock.js';
import { createHunterMaterial } from './HunterMaterial.js';
import { buildHunterRig, CORE_HEIGHT, hunterModelReady, poseRig, poseTail } from './HunterModel.js';
import { TAIL_CURL } from './HunterView.js';
import { KIT_KINDS, KIT_TABLES } from './PropKit.js';
import { kitMesh } from './ViewParts.js';
import './HeightFog.js';

/**
 * The Hunter dock (see HunterDock.js and tools/build_lab_kit.py): two bays behind glass, one where a second Hunter hangs
 * asleep in its clamps and one that stands empty, its clamps open, where the one on patrol came from. Drawing only: it
 * cannot wake, reach or be reached, and nothing in the game reads it. Like the control room behind the window, the bays
 * lie outside the lab's lamps, so their own material works out their few lights per pixel.
 */
export const DOCK_PARTS = ['dock_frame', 'dock_shell'];

/** The sleeper's rim, as HUNTER_RIM: broader and stronger, so that the bay's cool light catches its sides. */
export const SLEEPER_RIM = { strength: 1.2, power: 5, above: 0.4 };
/** How much of the lab it mirrors: less than the one on patrol, or the bright bay would leave it grey, not dark. */
export const SLEEPER_REFLECTION = 0.35;

/**
 * Its sleep. It breathes, a breath every `breath` s: the blades part by `open` and its lines swell from `dim` to
 * `bright` (the material's uAwake), with `heat` too low for the lens to go white. With the player at the glass it
 * stirs: fully within `stir.near` m, not at all beyond `stir.far`, easing over `stir.seconds`, up to `stir.bright` and
 * turned up to `turn` their way. Now and then it shivers. `most` is as far as it ever opens.
 */
export const SLEEP = {
  breath: 5,
  open: 0.018,
  dim: 0.14,
  bright: 0.34,
  heat: 0.1,
  turn: THREE.MathUtils.degToRad(12),
  stir: { near: 1.5, far: 4, bright: 0.6, seconds: 1 },
  /** The first comes `first` s in; each lasts `lasts` s, trembling at `hz`, and has the blades `open` further. */
  shiver: { first: 11, every: 29, lasts: 0.5, open: 0.026, hz: 9 },
  most: 0.06,
};

/** Where it is in its breath at `time` seconds: 0 breathed out to 1 breathed in. */
export function breathAt(time) {
  return 0.5 - 0.5 * Math.cos((2 * Math.PI * time) / SLEEP.breath);
}

/** How much further a shiver has the blades open at `time` seconds; 0 between shivers. */
export function shiverAt(time) {
  const { first, every, lasts, open, hz } = SLEEP.shiver;
  const t = THREE.MathUtils.euclideanModulo(time - first, every);
  if (t >= lasts) return 0;
  return open * Math.sin((Math.PI * t) / lasts) * (0.65 + 0.35 * Math.sin(2 * Math.PI * hz * t));
}

/** How far the blades are open at `time` seconds, as HunterPose's `open`. */
export function openAt(time) {
  return Math.min(SLEEP.most, SLEEP.open * breathAt(time) + shiverAt(time));
}

/** How awake its lines are at `time` seconds, `stir`red by 0 to 1. */
export function glowAt(time, stir) {
  const top = THREE.MathUtils.lerp(SLEEP.bright, SLEEP.stir.bright, stir);
  return THREE.MathUtils.lerp(SLEEP.dim, top, breathAt(time));
}

/** How much someone `distance` m from its glass stirs it, 0 to 1. */
export function stirAt(distance) {
  return 1 - THREE.MathUtils.smoothstep(distance, SLEEP.stir.near, SLEEP.stir.far);
}

/** The turn toward someone `dx` to the side of it and `dz` before it (rad, positive toward the dock's +x). */
export function turnAt(dx, dz) {
  return THREE.MathUtils.clamp(Math.atan2(dx, dz), -SLEEP.turn, SLEEP.turn);
}

/*
 * The bays' light and what shows on their panes, in the dock's space (metres) and linear colour. `reach` is how fast a
 * light dies away with distance. Each bay has two slim bars in its front corners, behind the frame, and a ring on its
 * back wall round the line of the sleeper's core. The sleeper's bay is cool and bright; the empty one dimmer, a shade
 * warmer, its ring all but off.
 */
export const LIGHT = {
  /** The pale panels and walls, and the light that is in them from all sides. */
  paint: [0.74, 0.77, 0.82],
  ambient: [0.34, 0.37, 0.42],
  /** The lab's own light, coming in through the opening. */
  opening: { colour: [0.2, 0.2, 0.21], reach: 0.9 },
  /** The bars: how far in from the side walls they stand, their z, and half their height. */
  bars: { inset: 0.05, z: -0.47, half: 0.82, reach: 2.2 },
  /** The ring: its radius and the z of its face. */
  ring: { radius: 0.43, z: -1.02, reach: 9 },
  asleep: { bar: [0.34, 0.39, 0.5], ring: [0.55, 0.72, 1.0] },
  empty: { bar: [0.2, 0.18, 0.15], ring: [0.025, 0.03, 0.04] },
  /** What the empty bay's ring shows of itself, all but off: a milky tube, not a dark hoop. */
  unlit: [0.46, 0.49, 0.54],
  /** How bright a lit bar or ring is against the light it casts. */
  face: 2.4,
  /** The header's lamp and number: the sleeper's steady, the empty bay's blinking at `hz` down to `low` of its light. */
  status: { calm: [0.45, 0.8, 1.5], amber: [1.5, 0.8, 0.12], hz: 0.5, low: 0.35 },
  /**
   * The frost on the sleeper's pane: `edge` of it along the edges and `corner` more in the corners, `top` of that toward
   * the head of the pane, and never thicker than `most`.
   */
  frost: { tint: [0.92, 0.98, 1.08], edge: 0.12, corner: 0.24, top: 0.12, most: 0.35 },
  /** The mist low behind it, at its thickest. */
  mist: 0.1,
  /** The scratches on the empty bay's pane. */
  scratch: { tint: [0.9, 0.96, 1.05], strength: 0.34 },
};

const SHELL_FRAGMENT = /* glsl */ `
uniform float uPower;
uniform float uTime;
uniform mat4 uToDock;
varying float vKind;
varying float vShade;
varying vec3 vAt;
varying vec3 vNorm;
${KIT_TABLES}
#include <fog_pars_fragment>
void main() {
  int kind = int(vKind + 0.5);
  float power = uPower * uPower;
  // The sleeper's bay is the one at +x. Places across a bay are taken from its own middle.
  bool asleep = vAt.x > 0.0;
  vec3 at = vec3(vAt.x - (asleep ? ${float(BAY.x)} : ${float(-BAY.x)}), vAt.yz);
  vec3 barColour = asleep ? ${vec(LIGHT.asleep.bar)} : ${vec(LIGHT.empty.bar)};
  vec3 ringColour = asleep ? ${vec(LIGHT.asleep.ring)} : ${vec(LIGHT.empty.ring)};
  vec3 color;
  if (kind == ${KIT_KINDS.Kit_Emissive}) {
    // The ring is on the back wall, the bars in the front corners.
    bool ringed = at.z < ${float((LIGHT.ring.z + LIGHT.bars.z) / 2)};
    color = (ringed ? ringColour : barColour) * (${float(LIGHT.face)} * power);
    if (ringed && !asleep) color += ${vec(LIGHT.unlit)} * mix(0.25, 1.0, uPower);
  } else if (kind == ${KIT_KINDS.Kit_State}) {
    // The header's lamp and number: steady over the sleeper, slowly and softly blinking over the empty bay.
    float beat = smoothstep(-0.7, 0.7, sin(${float(2 * Math.PI * LIGHT.status.hz)} * uTime));
    color = (asleep ? ${vec(LIGHT.status.calm)} : ${vec(LIGHT.status.amber)} * mix(${float(LIGHT.status.low)}, 1.0, beat)) * power;
  } else {
    vec3 n = normalize(vNorm);

    // The two bars: from the nearest point of each one's upright line.
    float bars = 0.0;
    for (int side = -1; side <= 1; side += 2) {
      vec3 to = vec3(float(side) * ${float(BAY.half - LIGHT.bars.inset)},
        clamp(at.y, ${float(-LIGHT.bars.half)}, ${float(LIGHT.bars.half)}), ${float(LIGHT.bars.z)}) - at;
      float far = length(to);
      bars += clamp(dot(n, to / max(far, 1e-4)) * 0.65 + 0.35, 0.0, 1.0) / (1.0 + ${float(LIGHT.bars.reach)} * far * far);
    }

    // The ring, level with the sleeper's core: from the nearest point of its circle. It is behind the sleeper and the
    // arms, and edges them.
    vec2 around = at.xy - vec2(0.0, ${float(BAY.core)});
    around *= ${float(LIGHT.ring.radius)} / max(length(around), 1e-4);
    vec3 to = vec3(around + vec2(0.0, ${float(BAY.core)}), ${float(LIGHT.ring.z)}) - at;
    float far = length(to);
    to /= max(far, 1e-4);
    float ring = clamp(dot(n, to) * 0.65 + 0.35, 0.0, 1.0) / (1.0 + ${float(LIGHT.ring.reach)} * far * far);

    // The lab, through the opening: from a little above what it falls on.
    vec3 gap = vec3(clamp(at.x, ${float(-BAY.half)}, ${float(BAY.half)}),
      clamp(at.y + 0.6, ${float(-DOCK.height / 2)}, ${float(DOCK.height / 2)}), 0.0) - at;
    float off = length(gap);
    gap /= max(off, 1e-4);
    float day = clamp(dot(n, gap), 0.0, 1.0) * clamp(gap.z * 2.0, 0.0, 1.0) / (1.0 + ${float(LIGHT.opening.reach)} * off * off);

    vec3 light = ${vec(LIGHT.ambient)} * (1.0 + 0.12 * n.y) * mix(0.25, 1.0, uPower)
      + (barColour * bars + ringColour * ring + ${vec(LIGHT.opening.colour)} * day) * power;
    vec3 base = kind == ${KIT_KINDS.Kit_Paint} ? ${vec(LIGHT.paint)} : KIT_COLOR[kind];

    // The metal keeps a glint where it turns away against the ring.
    float rim = 0.0;
    if (kind == ${KIT_KINDS.Kit_Metal} || kind == ${KIT_KINDS.Kit_Steel}) {
      vec3 view = normalize((uToDock * vec4(cameraPosition, 1.0)).xyz - vAt);
      rim = pow(max(1.0 - abs(dot(n, view)), 0.0), 3.0) * clamp(dot(-view, to), 0.0, 1.0);
    }
    color = (base * light + ringColour * (0.25 * rim * power)) * vShade;
  }
  gl_FragColor = vec4(color, 1.0);
  #include <fog_fragment>
}`;

function createShellMaterial(toDock) {
  return new THREE.ShaderMaterial({
    fog: true,
    uniforms: { ...labUniforms(), uTime: energyShared.uTime, uToDock: { value: toDock } },
    vertexShader: insideVertex('uToDock'),
    fragmentShader: SHELL_FRAGMENT,
  });
}

/** Half the height of the glass: the opening's less the lining. */
const GLASS_HALF = DOCK.height / 2 - DOCK.lining;

const PANE_PARS = /* glsl */ `
uniform float uTime;
uniform mat4 uToDock;

float grain(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
/** Soft still noise, a lump to the unit. */
float cloud(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(grain(i), grain(i + vec2(1.0, 0.0)), f.x), mix(grain(i + vec2(0.0, 1.0)), grain(i + vec2(1.0, 1.0)), f.x), f.y);
}
/** A claw's scratch: a fine line \`off\` beside the middle one, \`span\` half as long, thinning to its ends. */
float scratch(vec2 p, float off, float span, float px) {
  vec2 along = vec2(0.45, -0.893);
  float t = dot(p, along) / span;
  float across = dot(p, vec2(-along.y, along.x)) - off - 0.035 * t * t;
  float wide = 0.0024 * max(1.0 - t * t, 0.0);
  return (1.0 - smoothstep(wide, wide + px, abs(across))) * (1.0 - smoothstep(0.75, 1.0, abs(t)));
}`;

/*
 * On the sleeper's pane, frost creeping in from the edges, thickest in the bottom corners and clear where it hangs, and
 * a faint mist drifting low behind. On the empty one, three scratches side by side, as raked from inside.
 */
const PANE_PAINT = /* glsl */ `
  {
    vec3 p = (uToDock * vec4(vWorld, 1.0)).xyz;
    // A pixel's size on the glass, taken outside the branch: derivatives must be.
    float px = max(length(fwidth(p.xy)), 1e-4);
    bool asleep = p.x > 0.0;
    vec2 q = vec2(p.x - (asleep ? ${float(BAY.x)} : ${float(-BAY.x)}), p.y);
    vec3 tint = vec3(0.0);
    float cover = 0.0;
    if (asleep) {
      vec2 edge = vec2(${float(BAY.half)}, ${float(GLASS_HALF)}) - abs(q);
      // A fine grain, its two sizes turned against each other so that neither's grid shows, and a slow wobble that makes
      // the frost's front uneven.
      float rough = 0.55 * cloud(q * 29.0) + 0.45 * cloud(mat2(0.8, -0.6, 0.6, 0.8) * q * 73.0);
      float wobble = cloud(q * 8.0) - 0.5;
      float rim = 1.0 - smoothstep(0.0, 0.15, min(edge.x, edge.y) + 0.1 * wobble);
      float corner = 1.0 - smoothstep(0.08, 0.55, length(max(edge, 0.0)) + 0.14 * wobble);
      // Cold air lies low: the top has less than half as much.
      float frost = (${float(LIGHT.frost.edge)} * rim + ${float(LIGHT.frost.corner)} * corner) * (0.7 + 0.6 * rough);
      frost = min(frost * mix(1.0, ${float(LIGHT.frost.top)}, smoothstep(-0.5, 0.6, q.y)), ${float(LIGHT.frost.most)});
      float low = 1.0 - smoothstep(-0.85, -0.3, q.y);
      float drift = cloud(vec2(q.x * 3.0 - uTime * 0.09, q.y * 7.0 + 0.5 * sin(uTime * 0.13 + q.x * 2.0)));
      float mist = ${float(LIGHT.mist)} * low * smoothstep(0.3, 0.85, drift);
      cover = frost + mist * (1.0 - frost);
      tint = ${vec(LIGHT.frost.tint)};
    } else {
      vec2 from = q - vec2(0.04, 0.06);
      float claws = max(scratch(from, -0.095, 0.46, px), max(scratch(from - vec2(0.0, 0.03), 0.0, 0.56, px), scratch(from, 0.092, 0.42, px)));
      cover = ${float(LIGHT.scratch.strength)} * claws;
      tint = ${vec(LIGHT.scratch.tint)};
    }
    added = mix(added, tint * mix(0.2, 1.0, power), cover);
    alpha += cover * (1.0 - alpha);
  }`;

/** One pane to each bay, in one mesh. */
function paneGeometry() {
  const quads = [-BAY.x, BAY.x].map((x) => new THREE.PlaneGeometry(BAY.half * 2, GLASS_HALF * 2).translate(x, 0, 0));
  const out = mergeGeometries(quads, false);
  quads.forEach((q) => q.dispose());
  return out;
}

/**
 * A room's dock: the frame in the kit material (`ctx.kitMaterial`), the two bays in their own, the panes, and the sleeper
 * once the Hunter's model has loaded. `plug` is what has filled the hole in the wall till now (see RoomBuilder). Its
 * `material` is the sleeper's, for the scene to bind and light as it does the patrolling Hunter's.
 */
export class HunterDockView {
  constructor(sim, room, ctx, plug = null) {
    this.sim = sim;
    this.room = room;
    this.plug = plug;
    /** It is given simulated time, not the frame's: a paused game leaves it still. */
    this.simTimed = true;

    const { x, y, z, rotY } = dockPlace(room);
    this.group = new THREE.Group();
    this.group.position.set(room.origin.x + x, y, room.origin.z + z);
    this.group.rotation.y = rotY;
    this.group.updateMatrix();
    this.toDock = this.group.matrix.clone().invert();
    const { kit } = ctx;

    this.frame = kitMesh(ctx, kit.geometry('dock_frame'));
    this.frame.castShadow = this.frame.receiveShadow = true;
    this.shell = new THREE.Mesh(kit.geometry('dock_shell'), createShellMaterial(this.toDock));

    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(this.group.quaternion);
    const glass = createPaneMaterial(room, normal, {
      pars: PANE_PARS,
      paint: PANE_PAINT,
      uniforms: { uTime: energyShared.uTime, uToDock: { value: this.toDock } },
    });
    this.pane = new THREE.Mesh(paneGeometry(), glass);
    this.pane.position.z = BAY.glass;
    // As the window's: before whatever else is see-through, which blends over it.
    this.pane.renderOrder = -3;

    // The sleeper: the Hunter's model in a material of its own, facing the room.
    this.figure = new THREE.Group();
    this.figure.position.set(BAY.x, BAY.core - CORE_HEIGHT, BAY.axis);
    const { material, uniforms } = createHunterMaterial();
    uniforms.uRim.value.set(SLEEPER_RIM.strength, SLEEPER_RIM.power, SLEEPER_RIM.above);
    uniforms.uHeat.value = SLEEP.heat;
    material.envMapIntensity = SLEEPER_REFLECTION;
    this.material = material;
    this.uniforms = uniforms;
    this.rig = null;
    /** Seconds it has slept, how far it is stirred (0 to 1) and how far it has turned (rad). */
    this.time = 0;
    this.stir = 0;
    this.turn = 0;
    this.at = new THREE.Vector3();

    this.group.add(this.frame, this.shell, this.pane, this.figure);
    if (plug) plug.visible = false;
    this.pose(openAt(0), glowAt(0, 0), 0);
    this.adopt();
  }

  /** Hangs the model in the bay once it has loaded; until then, and for good if it never does, the bay is without it. */
  adopt() {
    if (this.rig || !hunterModelReady()) return;
    this.rig = buildHunterRig(this.material);
    if (!this.rig) return;
    // The bay's own material takes no shadow, so it has nothing to cast one on.
    this.rig.mesh.castShadow = false;
    this.rig.mesh.receiveShadow = true;
    this.figure.add(this.rig.mesh);
    this.pose(this.uniforms.uOpen.value, this.uniforms.uAwake.value, this.turn);
  }

  /** Puts it `open`, its lines at `awake`, turned `turn` rad from straight at the room. */
  pose(open, awake, turn) {
    this.uniforms.uOpen.value = open;
    this.uniforms.uAwake.value = awake;
    this.figure.rotation.y = Math.PI + turn;
    if (!this.rig) return;
    poseRig(this.rig, open);
    poseTail(this.rig, open * TAIL_CURL);
  }

  /** `dt`: seconds of simulated time since the last frame; 0 while the game is paused, and nothing moves. */
  update(time, alpha, dt = 0) {
    this.adopt();
    if (!(dt > 0)) return;
    this.time += dt;
    let near = 0;
    let toward = 0;
    // Only the player, and only while this is the room being played: it does not hear an Echo.
    if (this.sim.room === this.room) {
      const { pos, prevPos } = this.sim.player;
      const at = this.at.set(prevPos.x + (pos.x - prevPos.x) * alpha, 0, prevPos.z + (pos.z - prevPos.z) * alpha).applyMatrix4(this.toDock);
      near = stirAt(Math.hypot(Math.max(Math.abs(at.x - BAY.x) - BAY.half, 0), at.z - BAY.glass));
      toward = near * turnAt(at.x - BAY.x, at.z - BAY.axis);
    }
    const ease = 1 - Math.exp(-dt / SLEEP.stir.seconds);
    this.stir += (near - this.stir) * ease;
    this.turn += (toward - this.turn) * ease;
    this.uniforms.uTime.value = this.time;
    this.pose(openAt(this.time), glowAt(this.time, this.stir), this.turn);
  }

  dispose() {
    this.shell.material.dispose();
    this.pane.material.dispose();
    this.pane.geometry.dispose();
    this.material.dispose();
    this.rig?.mesh.skeleton.dispose();
    if (this.plug) this.plug.visible = true;
  }
}
