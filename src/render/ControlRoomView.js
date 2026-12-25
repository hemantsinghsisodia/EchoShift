import * as THREE from 'three';
import { COLORS } from '../core/config.js';
import { energyShared } from './EnergyMaterials.js';
import { ceilingPanels } from './CeilingPanels.js';
import { WINDOW, windowPlace } from './ControlWindow.js';
import { KIT_KINDS, KIT_MOTION, KIT_TABLES, kitMotion } from './PropKit.js';
import { kitMesh } from './ViewParts.js';
import './HeightFog.js';

/**
 * The observation window and the control room behind it (see tools/build_lab_kit.py and ControlWindow.js): as if someone
 * had been watching the test and just left. Drawing only. The room lies outside the lab's lamps and its glow and contact
 * maps, so its own material works out its few lights per pixel: no lights, no shadows, no transmission. The big screen
 * shows room 1 from above with a dot for the player and each Echo, and nothing the player cannot see anyway.
 */
export const WINDOW_PARTS = ['window_frame', 'control_room', 'control_chair', 'control_plan_state'];

/** The pane hangs this far behind the wall's face, in the frame's beads. */
const PANE_Z = -0.12;

/**
 * The chair: turned about 35 degrees aside, and now and then swinging a few degrees more, as if just left. A swing comes
 * every `every` seconds, dies away with `decay` and is over after `lasts`.
 */
export const SWING = {
  turn: THREE.MathUtils.degToRad(-35),
  amplitude: THREE.MathUtils.degToRad(7),
  hz: 0.2,
  every: 37,
  lasts: 10,
  decay: 4,
};

/** The chair's turn (rad) at `time` seconds. It needs no state: the same moment always finds it the same. */
export function chairYaw(time) {
  // The first swing comes a few seconds in.
  const t = THREE.MathUtils.euclideanModulo(time - 4, SWING.every);
  if (t >= SWING.lasts) return SWING.turn;
  const fade = 1 - THREE.MathUtils.smoothstep(t, SWING.lasts * 0.6, SWING.lasts);
  const size = THREE.MathUtils.smoothstep(t, 0, 1.5) * Math.exp(-t / SWING.decay) * fade;
  return SWING.turn + SWING.amplitude * size * Math.sin(2 * Math.PI * SWING.hz * t);
}

/*
 * The control room's light, in the window's space (metres: x to the right seen from room 1, +z into it, 0 at the middle
 * of the opening) and linear colour. `reach` is how fast a light dies away with distance.
 */
const LIGHT = {
  ambient: [0.027, 0.036, 0.057],
  /** The screen wall: a rectangle of cool blue light facing the window. */
  screen: { at: [0, 0.2, -3.3], half: [1.75, 0.62], colour: [0.15, 0.36, 0.82], reach: 0.8 },
  /** The warm head of the desk lamp, which shines downward. */
  lamp: { at: [0.66, -0.74, -0.66], colour: [0.85, 0.48, 0.19], reach: 6 },
  /** The lab's own light, coming in through the window. */
  window: { colour: [0.16, 0.165, 0.175], reach: 0.8 },
  /** How bright the lit screens are against the kit's 1.8 (they bloom a little), and the lamp's bulb and lip. */
  glow: 2.4,
  bulb: [2.7, 1.5, 0.6],
};

export const float = (x) => x.toFixed(4);
export const vec = (v) => `vec${v.length}(${v.map(float).join(', ')})`;

/*
 * For a kit part that works out its own light: each vertex's place and normal in some space of its own, which the
 * uniform named `to` takes it to from the world. The Hunter dock's bays use it too.
 */
export const insideVertex = (to) => /* glsl */ `
attribute float aKind;
attribute float aShade;
attribute vec3 aMotion;
uniform float uTime;
uniform float uPower;
uniform mat4 ${to};
varying float vKind;
varying float vShade;
varying float vLevel;
varying vec3 vAt;
varying vec3 vNorm;
#include <fog_pars_vertex>
void main() {
  vKind = aKind;
  vShade = aShade;
  vec3 transformed = position;${kitMotion(KIT_MOTION)}
  mat4 place = ${to} * modelMatrix;
  vAt = (place * vec4(transformed, 1.0)).xyz;
  vNorm = mat3(place) * normal;
  vec4 mvPosition = modelViewMatrix * vec4(transformed, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const INTERIOR_FRAGMENT = /* glsl */ `
uniform float uPower;
uniform vec3 uAccent;
uniform mat4 uToWindow;
varying float vKind;
varying float vShade;
varying float vLevel;
varying vec3 vAt;
varying vec3 vNorm;
${KIT_TABLES}
#include <fog_pars_fragment>
void main() {
  int kind = int(vKind + 0.5);
  float power = uPower * uPower;
  vec3 color;
  if (kind == ${KIT_KINDS.Kit_Emissive}) {
    color = uAccent * (${float(LIGHT.glow)} * vLevel * power);
  } else if (kind == ${KIT_KINDS.Kit_State}) {
    color = ${vec(LIGHT.bulb)} * power;
  } else {
    vec3 n = normalize(vNorm);
    vec3 eye = (uToWindow * vec4(cameraPosition, 1.0)).xyz;
    vec3 view = normalize(eye - vAt);

    // The screens: from the nearest point of their rectangle, strongest straight in front of it.
    vec3 to = vec3(clamp(vAt.x, ${float(LIGHT.screen.at[0] - LIGHT.screen.half[0])}, ${float(LIGHT.screen.at[0] + LIGHT.screen.half[0])}),
      clamp(vAt.y, ${float(LIGHT.screen.at[1] - LIGHT.screen.half[1])}, ${float(LIGHT.screen.at[1] + LIGHT.screen.half[1])}),
      ${float(LIGHT.screen.at[2])}) - vAt;
    float far = length(to);
    to /= max(far, 1e-4);
    float screen = clamp(dot(n, to) * 0.75 + 0.25, 0.0, 1.0) * mix(0.35, 1.0, clamp(-to.z, 0.0, 1.0))
      / (1.0 + ${float(LIGHT.screen.reach)} * far * far);
    // Their light catches the edges of the dark things that stand against them.
    float rim = 0.0;
    if (kind == ${KIT_KINDS.Kit_Metal}) rim = pow(max(1.0 - abs(dot(n, view)), 0.0), 3.0) * clamp(dot(-view, to), 0.0, 1.0);

    // The desk lamp: a warm pool under it.
    vec3 bulb = ${vec(LIGHT.lamp.at)} - vAt;
    float near = length(bulb);
    bulb /= max(near, 1e-4);
    float lamp = clamp(dot(n, bulb) * 0.8 + 0.2, 0.0, 1.0) * smoothstep(-0.05, 0.5, bulb.y)
      / (1.0 + ${float(LIGHT.lamp.reach)} * near * near);

    // The lab, through the window: from the opening, a little above what it falls on.
    vec3 gap = vec3(clamp(vAt.x, ${float(-WINDOW.width / 2)}, ${float(WINDOW.width / 2)}),
      clamp(vAt.y + 0.6, ${float(-WINDOW.height / 2)}, ${float(WINDOW.height / 2)}), 0.0) - vAt;
    float off = length(gap);
    gap /= max(off, 1e-4);
    float day = clamp(dot(n, gap), 0.0, 1.0) * clamp(gap.z * 2.0, 0.0, 1.0) / (1.0 + ${float(LIGHT.window.reach)} * off * off);

    vec3 light = ${vec(LIGHT.ambient)} * (1.0 + 0.2 * n.y) * mix(0.4, 1.0, uPower)
      + (${vec(LIGHT.screen.colour)} * screen + ${vec(LIGHT.lamp.colour)} * lamp + ${vec(LIGHT.window.colour)} * day) * power;
    color = (KIT_COLOR[kind] * light + ${vec(LIGHT.screen.colour)} * (0.3 * rim * power)) * vShade;
  }
  gl_FragColor = vec4(color, 1.0);
  #include <fog_fragment>
}`;

/** The uniforms every material here shares with the lab: its power, and the fog's. */
export const labUniforms = () => ({ ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), uPower: energyShared.uPower });

function createInteriorMaterial(toWindow, accent) {
  return new THREE.ShaderMaterial({
    fog: true,
    uniforms: { ...labUniforms(), uTime: energyShared.uTime, uAccent: { value: new THREE.Color(accent) }, uToWindow: { value: toWindow } },
    vertexShader: insideVertex('uToWindow'),
    fragmentShader: INTERIOR_FRAGMENT,
  });
}

/*
 * The plan. It is turned as someone watching through the window faces: up on the screen is the room's west, toward the
 * window, and right is its north, toward the exit. So a step the watcher takes to their right moves the dot right, and a
 * step toward the window moves it up. Screen metres from the screen's middle, which is the room's middle.
 */
const PLAN_VERTEX = /* glsl */ `
varying vec2 vScreen;
#include <fog_pars_vertex>
void main() {
  vScreen = position.xy;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const PLAN_FRAGMENT = /* glsl */ `
uniform float uPower;
uniform float uTime;
uniform float uScale;
uniform vec2 uOutline;
uniform vec4 uWalls[WALL_COUNT];
uniform vec3 uPlates[PLATE_COUNT];
uniform vec2 uNodes[NODE_COUNT];
uniform vec3 uPlayer;
uniform vec3 uEchoes[ECHO_COUNT];
varying vec2 vScreen;
#include <fog_pars_fragment>

/** One pixel, in screen metres. */
float px;
float fill(float d) { return 1.0 - smoothstep(-px, px, d); }
/** A line \`half\` wide each way, never thinner than a pixel and a half. */
float line(float d, float half_) { return fill(abs(d) - max(half_, 0.75 * px)); }
float boxAt(vec2 p, vec2 half_) {
  vec2 q = abs(p) - half_;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
}

void main() {
  px = max(0.7 * length(fwidth(vScreen)), 1e-5);
  float inside = boxAt(vScreen, uOutline);
  vec3 color = vec3(0.005, 0.018, 0.05);

  // A faint grid inside the room, a line every two metres.
  vec2 cell = abs(fract(vScreen / (2.0 * uScale) + 0.5) - 0.5) * (2.0 * uScale);
  color += vec3(0.008, 0.04, 0.11) * max(line(cell.x, 0.001), line(cell.y, 0.001)) * fill(inside);
  // Quiet rows of readings either side: still, and about nothing.
  float side = step(uOutline.x + 0.09, abs(vScreen.x)) * step(abs(vScreen.x), 0.86) * step(abs(vScreen.y), 0.42);
  float row = floor((vScreen.y + 0.42) / 0.07);
  float reach = 0.14 + 0.2 * fract(sin(row * 12.9898 + sign(vScreen.x) * 4.1414) * 43758.5453);
  side *= line(mod(vScreen.y + 0.42, 0.07) - 0.035, 0.006) * step(abs(vScreen.x) - uOutline.x - 0.09, reach);
  color += vec3(0.012, 0.07, 0.2) * side;

  // The room: its walls, the inner wall with the gate's gap, the plate as a ring and the node as a diamond.
  float walls = line(inside, 0.008);
  for (int i = 0; i < WALL_COUNT; i++) walls = max(walls, fill(boxAt(vScreen - uWalls[i].xy, max(uWalls[i].zw, vec2(px)))));
  color = mix(color, vec3(0.1, 0.45, 1.45), walls);
  for (int i = 0; i < PLATE_COUNT; i++) color = mix(color, vec3(0.12, 0.7, 1.5), line(length(vScreen - uPlates[i].xy) - uPlates[i].z, 0.007));
  for (int i = 0; i < NODE_COUNT; i++) {
    vec2 d = abs(vScreen - uNodes[i]);
    color = mix(color, vec3(0.55, 0.95, 1.6), line((d.x + d.y - 0.042) * 0.7071, 0.007));
  }

  // Who is in the room: each Echo a blue-violet dot, the player a white one that pings, slowly and softly.
  for (int i = 0; i < ECHO_COUNT; i++) {
    color = mix(color, vec3(0.75, 0.42, 2.4), uEchoes[i].z * fill(length(vScreen - uEchoes[i].xy) - 0.03));
  }
  float r = length(vScreen - uPlayer.xy);
  float beat = fract(uTime / 2.4);
  color += vec3(0.7) * uPlayer.z * (1.0 - beat) * (1.0 - beat) * line(r - 0.036 - 0.075 * beat, 0.004);
  color = mix(color, vec3(2.3), uPlayer.z * fill(r - 0.034));

  // A slow scan line down the screen.
  float sweep = (vScreen.y - 0.56 + 1.12 * fract(uTime / 7.0)) * 28.0;
  color += vec3(0.006, 0.03, 0.08) * exp(-sweep * sweep);

  gl_FragColor = vec4(color * (uPower * uPower), 1.0);
  #include <fog_fragment>
}`;

/** The plan of `room` on a screen of these half sizes (m): what stands still on it, and places for those who move. */
function createPlanMaterial(room, screen) {
  const { cfg, w, d } = room;
  // Room-local metres to screen metres: the room's width runs up the screen, and its depth across it.
  const scale = 0.9 * Math.min(screen.x / (d / 2), screen.y / (w / 2));
  const onScreen = (x, z) => new THREE.Vector2(-z * scale, -x * scale);
  const walls = (cfg.walls ?? [])
    .filter((b) => b[6] !== 'lintel')
    .map(([x0, , z0, x1, , z1]) => {
      const at = onScreen((x0 + x1) / 2, (z0 + z1) / 2);
      return new THREE.Vector4(at.x, at.y, ((z1 - z0) / 2) * scale, ((x1 - x0) / 2) * scale);
    });
  const of = (type) => (cfg.objects ?? []).filter((o) => o.type === type);
  const plates = of('plate').map((o) => {
    const at = onScreen(o.pos[0], o.pos[2]);
    const size = Array.isArray(o.size) ? o.size[0] : o.size ?? 1.6;
    return new THREE.Vector3(at.x, at.y, (size / 2) * scale);
  });
  const nodes = of('node').map((o) => onScreen(o.pos[0], o.pos[2]));
  const echoes = Array.from({ length: Math.max(1, cfg.maxEchoes) }, () => new THREE.Vector3());
  // A shader's arrays cannot be empty: one of nothing stands far off the screen.
  const some = (list, none) => (list.length ? list : [none]);
  const uniforms = {
    ...labUniforms(),
    uTime: energyShared.uTime,
    uScale: { value: scale },
    uOutline: { value: new THREE.Vector2((d / 2) * scale, (w / 2) * scale) },
    uWalls: { value: some(walls, new THREE.Vector4(9, 9, 0, 0)) },
    uPlates: { value: some(plates, new THREE.Vector3(9, 9, 0)) },
    uNodes: { value: some(nodes, new THREE.Vector2(9, 9)) },
    uPlayer: { value: new THREE.Vector3() },
    uEchoes: { value: echoes },
  };
  return new THREE.ShaderMaterial({
    fog: true,
    defines: {
      WALL_COUNT: uniforms.uWalls.value.length,
      PLATE_COUNT: uniforms.uPlates.value.length,
      NODE_COUNT: uniforms.uNodes.value.length,
      ECHO_COUNT: echoes.length,
    },
    uniforms,
    vertexShader: PLAN_VERTEX,
    fragmentShader: PLAN_FRAGMENT,
  });
}

const PANE_VERTEX = /* glsl */ `
varying vec3 vWorld;
#include <fog_pars_vertex>
void main() {
  vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

/*
 * Glass that hides nothing: a faint cool tint, the bright lab reflected more the more it is seen aslant, and the
 * ceiling's lamps, found by following the reflected ray up to them. The colour goes out already multiplied by alpha, so
 * that what is reflected is added to what is behind. `pars` and `paint` put more on the glass: `paint` may change
 * `added`, the colour, and `alpha`, how much of what is behind it hides.
 */
const paneFragment = (pars, paint) => /* glsl */ `
uniform float uPower;
uniform float uCeiling;
uniform vec3 uNormal;
uniform vec4 uLamps[LAMP_COUNT];
varying vec3 vWorld;
#include <fog_pars_fragment>${pars}
void main() {
  vec3 view = normalize(vWorld - cameraPosition);
  float fresnel = 0.04 + 0.96 * pow(max(1.0 - abs(dot(view, uNormal)), 0.0), 5.0);
  vec3 back = reflect(view, uNormal);
  float lamps = 0.0;
  if (back.y > 0.02) {
    float way = (uCeiling - vWorld.y) / back.y;
    vec2 hit = vWorld.xz + back.xz * way;
    for (int i = 0; i < LAMP_COUNT; i++) {
      vec2 d = abs(hit - uLamps[i].xy) - uLamps[i].zw;
      lamps += 1.0 - smoothstep(-0.22, 0.28 + 0.02 * way, max(d.x, d.y));
    }
  }
  float power = uPower * uPower;
  float alpha = 0.035 + 0.4 * fresnel;
  vec3 added = vec3(0.002, 0.006, 0.012)
    + (vec3(0.3, 0.33, 0.37) * fresnel + vec3(1.0, 0.97, 0.92) * min(lamps, 1.0) * (0.018 + 0.2 * fresnel)) * power;${paint}
  gl_FragColor = vec4(added / alpha, alpha);
  #include <fog_fragment>
  gl_FragColor.rgb *= alpha;
}`;

/** A pane in `room` facing `normal` (world). `pars`, `paint` and `uniforms` add to its glass (see paneFragment). */
export function createPaneMaterial(room, normal, { pars = '', paint = '', uniforms = {} } = {}) {
  const lamps = ceilingPanels(room.bounds).map((l) => new THREE.Vector4(l.x, l.z, l.w / 2, l.d / 2));
  return new THREE.ShaderMaterial({
    fog: true,
    transparent: true,
    depthWrite: false,
    premultipliedAlpha: true,
    defines: { LAMP_COUNT: lamps.length },
    uniforms: { ...labUniforms(), uCeiling: { value: room.h }, uNormal: { value: normal }, uLamps: { value: lamps }, ...uniforms },
    vertexShader: PANE_VERTEX,
    fragmentShader: paneFragment(pars, paint),
  });
}

/**
 * A room's window: the frame in the kit material (`ctx.kitMaterial`), the control room and its chair in their own, the
 * plan on the big screen and the pane. `plug` is what has filled the hole in the wall till now (see RoomBuilder).
 */
export class ControlRoomView {
  constructor(sim, room, ctx, plug = null) {
    this.sim = sim;
    this.room = room;
    this.plug = plug;

    const { x, y, z, rotY } = windowPlace(room);
    this.group = new THREE.Group();
    this.group.position.set(room.origin.x + x, y, room.origin.z + z);
    this.group.rotation.y = rotY;
    this.group.updateMatrix();
    const toWindow = this.group.matrix.clone().invert();
    const { kit } = ctx;

    this.frame = kitMesh(ctx, kit.geometry('window_frame'));
    this.frame.castShadow = this.frame.receiveShadow = true;

    const interior = createInteriorMaterial(toWindow, COLORS[room.cfg.accent] ?? COLORS.blue);
    this.shell = new THREE.Mesh(kit.geometry('control_room'), interior);
    this.chair = new THREE.Mesh(kit.geometry('control_chair'), interior);
    this.chair.position.copy(kit.anchor('control_chair').position);

    const screen = kit.geometry('control_plan_state');
    if (!screen.boundingBox) screen.computeBoundingBox();
    this.plan = new THREE.Mesh(screen, createPlanMaterial(room, screen.boundingBox.max));
    this.plan.position.copy(kit.anchor('control_plan_state').position);

    const inner = [WINDOW.width - 0.06, WINDOW.height - 0.06];
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(this.group.quaternion);
    this.pane = new THREE.Mesh(new THREE.PlaneGeometry(...inner), createPaneMaterial(room, normal));
    this.pane.position.z = PANE_Z;
    // Behind everything in room 1, so before the Echoes (from -2) and the dust: they blend over it.
    this.pane.renderOrder = -3;

    this.group.add(this.frame, this.shell, this.chair, this.plan, this.pane);
    if (plug) plug.visible = false;
    this.update(0, 1, 0);
  }

  update(time, alpha) {
    this.chair.rotation.y = chairYaw(time);
    const { sim } = this;
    const { uPlayer, uEchoes } = this.plan.material.uniforms;
    const here = sim.room === this.room;

    if (here) this.mark(uPlayer.value, sim.player, alpha);
    else uPlayer.value.z = 0;

    let shown = 0;
    if (here) {
      const { echoes } = sim.echoes;
      // Those still standing first: one on its way out only takes a dot that is free.
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < echoes.length && shown < uEchoes.value.length; i++) {
          if (!echoes[i].dead && echoes[i].isActivator === (pass === 0)) this.mark(uEchoes.value[shown++], echoes[i], alpha);
        }
      }
    }
    for (let i = shown; i < uEchoes.value.length; i++) uEchoes.value[i].z = 0;
  }

  /** Puts someone's dot where they are, between the last step and this one, as their own view is drawn. */
  mark(dot, { pos, prevPos }, alpha) {
    const { origin } = this.room;
    const scale = this.plan.material.uniforms.uScale.value;
    const x = prevPos.x + (pos.x - prevPos.x) * alpha - origin.x;
    const z = prevPos.z + (pos.z - prevPos.z) * alpha - origin.z;
    dot.set(-z * scale, -x * scale, 1);
  }

  dispose() {
    this.shell.material.dispose();
    this.plan.material.dispose();
    this.pane.material.dispose();
    this.pane.geometry.dispose();
    if (this.plug) this.plug.visible = true;
  }
}
