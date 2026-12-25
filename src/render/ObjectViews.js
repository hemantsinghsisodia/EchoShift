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
import { createDoorSweepMaterial, doorSweepAmount, energyShared } from './EnergyMaterials.js';
import { createKitMaterial } from './PropKit.js';
import { kitFor, kitMesh, merge, mesh, placed } from './ViewParts.js';
import { LaserView } from './LaserViews.js';
import { FurnaceView, NodeView } from './EnergyViews.js';
import { createReactorMaterial, isReactor, REACTOR_PARTS, ReactorView } from './ReactorView.js';
import { conduitRoutes, CONDUIT_WIDTH } from './Conduits.js';

export { createNodeConeMaterials } from './EnergyViews.js';

class PlateView {
  constructor(obj, ctx) {
    const { mats, geos } = ctx;
    this.obj = obj;
    this.mats = mats;
    const s = obj.size;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    const kit = kitFor(ctx, 'plate_base', 'plate_disc_state', 'plate_line_state');
    if (kit) {
      // Modelled for a 1.6 m plate.
      const k = s / 1.6;
      const base = kitMesh(ctx, kit.geometry('plate_base'));
      this.disc = mesh(kit.geometry('plate_disc_state'), mats.blueDim);
      this.rim = mesh(kit.geometry('plate_line_state'), mats.blue);
      for (const m of [base, this.disc, this.rim]) m.scale.set(k, 1, k);
      this.rimScale = k;
      this.indicators = [this.rim];
      this.sink = (t) => {
        this.disc.position.y = this.rim.position.y = -0.03 * t;
      };
      this.group.add(base, this.disc, this.rim);
    } else {
      const base = mesh(geos.box, mats.metalDark, s + 0.2, 0.08, s + 0.2);
      base.position.y = 0.04;
      this.rim = mesh(geos.squareRing, mats.blue, s, 1, s);
      this.rim.position.y = 0.085;
      this.rimScale = s;
      const pad = mesh(geos.box, mats.metal, s - 0.35, 0.06, s - 0.35);
      const glyph = mesh(geos.flatDisc, mats.blue, 0.35, 1, 0.35);
      this.indicators = [this.rim, glyph];
      this.sink = (t) => {
        pad.position.y = 0.11 - 0.035 * t;
        glyph.position.y = pad.position.y + 0.035;
      };
      this.group.add(base, this.rim, pad, glyph);
    }
    this.pressT = obj.signal ? 1 : 0;
    this.sink(this.pressT);
  }

  update(time, alpha, dt) {
    const on = this.obj.signal;
    this.pressT += ((on ? 1 : 0) - this.pressT) * Math.min(1, dt * 14);
    const mat = on ? this.mats.green : this.mats.blue;
    for (const m of this.indicators) m.material = mat;
    // The kit's disc glows more softly than the line round it.
    if (this.disc) this.disc.material = on ? this.mats.wireOn : this.mats.blueDim;
    this.sink(this.pressT);
    const pulse = on ? 1 : 1 + 0.02 * Math.sin(time * 3);
    this.rim.scale.set(this.rimScale * pulse, 1, this.rimScale * pulse);
  }
}

/** How far a kit switch lever leans from upright on its console face: forward and down is on, back and up is off. */
const LEVER_THROW = 0.6;

class ConsoleView {
  constructor(obj, ctx) {
    const { mats, geos } = ctx;
    this.obj = obj;
    this.mats = mats;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    this.group.rotation.y = obj.facingYaw;
    this.segments = [];
    this.lever = null;
    const timed = obj instanceof TimedButton;
    const kit = kitFor(
      ctx,
      'console_body',
      'console_screen_state',
      'console_back_state',
      ...(timed ? ['console_button_state', 'console_segment'] : ['console_lever']),
    );
    if (kit) this.buildKit(ctx, kit, timed);
    else this.buildPrimitives(geos, timed);
  }

  /** A pedestal with a tilted head: a lever for a switch, a button in a ring of ten segments for a timed one. */
  buildKit(ctx, kit, timed) {
    const { mats } = this;
    const screens = kit.merged('console:screens', () => merge(['console_screen_state', 'console_back_state'].map((n) => kit.geometry(n))));
    const screen = mesh(screens, mats.blue);
    this.indicators = [screen];
    const seat = kit.anchor(timed ? 'console_button_state' : 'console_lever');
    const head = new THREE.Group();
    head.position.copy(seat.position);
    head.quaternion.copy(seat.quaternion);
    this.group.add(kitMesh(ctx, kit.geometry('console_body')), screen, head);
    if (!timed) {
      this.lever = kitMesh(ctx, kit.geometry('console_lever'));
      this.lever.rotation.x = this.obj.signal ? LEVER_THROW : -LEVER_THROW;
      head.add(this.lever);
      return;
    }
    this.button = mesh(kit.geometry('console_button_state'), mats.blue);
    this.buttonUp = 0;
    this.buttonDown = -0.014;
    this.indicators.push(this.button);
    head.add(this.button);
    for (let i = 0; i < 10; i++) {
      // Clockwise from twelve o'clock.
      const seg = mesh(kit.geometry('console_segment'), mats.blueDim);
      seg.rotation.y = -(i / 10) * Math.PI * 2;
      head.add(seg);
      this.segments.push(seg);
    }
  }

  buildPrimitives(geos, timed) {
    const { mats } = this;
    const pedestal = mesh(geos.box, mats.metal, 0.5, 1.0, 0.5);
    pedestal.position.y = 0.5;
    const foot = mesh(geos.box, mats.metalDark, 0.7, 0.06, 0.7);
    foot.position.y = 0.03;
    const strip = mesh(geos.box, mats.blue, 0.4, 0.05, 0.02);
    strip.position.set(0, 0.75, 0.26);
    const panel = new THREE.Group();
    panel.position.y = 1.04;
    panel.rotation.x = 0.38;
    const top = mesh(geos.box, mats.metalDark, 0.62, 0.08, 0.62);
    this.button = mesh(geos.cylinder, mats.blue, 0.26, 0.08, 0.26);
    this.button.position.y = 0.06;
    this.buttonUp = 0.06;
    this.buttonDown = 0.03;
    this.indicators = [strip, this.button];
    panel.add(top, this.button);
    this.group.add(pedestal, foot, strip, panel);
    if (!timed) return;
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      const seg = mesh(geos.box, mats.blueDim, 0.05, 0.03, 0.09);
      seg.position.set(Math.sin(a) * 0.24, 0.05, Math.cos(a) * 0.24);
      seg.rotation.y = a;
      panel.add(seg);
      this.segments.push(seg);
    }
  }

  update(time, alpha, dt) {
    const o = this.obj;
    // Colour, lever and countdown all read the simulation, so none of them can ever disagree with it. A press only
    // moves the control itself.
    const on = o.signal;
    const mat = on ? this.mats.green : this.mats.blue;
    for (const m of this.indicators) m.material = mat;
    const since = (o.room.clock - o.lastPressTick) / TICK_RATE;
    const pressed = since >= 0 && since < 0.25;
    if (this.button) this.button.position.y = pressed ? this.buttonDown : this.buttonUp;
    if (this.lever) {
      const target = on ? LEVER_THROW : -LEVER_THROW;
      this.lever.rotation.x += (target - this.lever.rotation.x) * Math.min(1, dt * 24);
    }
    if (this.segments.length) {
      const r = o.remaining;
      this.segments.forEach((s, i) => {
        s.material = r > i / this.segments.length ? this.mats.green : this.mats.blueDim;
      });
    }
  }
}

/**
 * How far a door frame stands into its opening. The wall's end faces and the lintel's underside lie on the opening, so
 * a frame flush with them shares those planes and flickers. Only the view moves: collision keeps the full opening.
 */
const DOOR_REVEAL = 0.012;

/** Both posts and the header of a door as one geometry. The header stretches to the door's width; the posts do not. */
function doorFrame(kit, width, height, post, header) {
  const x = width / 2 + 0.15 - DOOR_REVEAL;
  return merge([
    placed(kit.geometry(post), { x: -x, sy: height / 3.2 }),
    placed(kit.geometry(post), { x, ry: Math.PI, sy: height / 3.2 }),
    placed(kit.geometry(header), { y: height - 3.2 - DOOR_REVEAL, sx: width / 2.4 }),
  ]);
}

class DoorView {
  constructor(obj, ctx) {
    const { mats } = ctx;
    this.obj = obj;
    this.mats = mats;
    const w = obj.width;
    const h = obj.doorHeight;
    const t = obj.thickness;
    this.group = new THREE.Group();
    this.group.position.set(obj.pos.x, obj.pos.y, obj.pos.z);
    if (obj.axis === 'z') this.group.rotation.y = Math.PI / 2;
    this.left = new THREE.Group();
    this.right = new THREE.Group();
    this.left.userData.base = -w / 4;
    this.right.userData.base = w / 4;
    this.left.position.x = -w / 4;
    this.right.position.x = w / 4;
    const kit = kitFor(ctx, 'door_post', 'door_header', 'door_leaf', 'door_post_state', 'door_header_state');
    if (kit) this.buildKit(ctx, kit);
    else this.buildPrimitives(ctx);
    // Emissive sweep that rides up each panel while the door moves (hidden at rest).
    this.sweepMat = createDoorSweepMaterial(COLORS.cyan);
    this.sweeps = [this.left, this.right].map((g) => {
      const sweep = mesh(ctx.geos.box, this.sweepMat, w / 2 + 0.03, h + 0.03, t + 0.07);
      sweep.position.y = h / 2;
      sweep.renderOrder = 7;
      sweep.visible = false;
      g.add(sweep);
      return sweep;
    });
  }

  /** Charcoal posts and header with light slots in both faces, and two off-white leaves. */
  buildKit(ctx, kit) {
    const { width: w, doorHeight: h, thickness: t } = this.obj;
    const key = `door:${w}:${h}`;
    const frame = kit.merged(`${key}:frame`, () => doorFrame(kit, w, h, 'door_post', 'door_header'));
    const lights = kit.merged(`${key}:lights`, () => doorFrame(kit, w, h, 'door_post_state', 'door_header_state'));
    const state = mesh(lights, this.mats.blue);
    this.indicators = [state];
    this.group.add(kitMesh(ctx, frame), state, this.left, this.right);
    // Modelled 1.2 m wide with its meeting edge toward +x: the right leaf is the same one turned round.
    for (const [g, turn] of [
      [this.left, 0],
      [this.right, Math.PI],
    ]) {
      const leaf = kitMesh(ctx, kit.geometry('door_leaf'));
      leaf.rotation.y = turn;
      leaf.scale.set(w / 2.4, h / 3.2, t / 0.35);
      g.add(leaf);
    }
  }

  buildPrimitives({ mats, geos }) {
    const { width: w, doorHeight: h, thickness: t } = this.obj;
    const postL = mesh(geos.box, mats.metalDark, 0.3, h + 0.3, t + 0.3);
    postL.position.set(-w / 2 - 0.15 + DOOR_REVEAL, (h + 0.3) / 2, 0);
    const postR = postL.clone();
    postR.position.x = w / 2 + 0.15 - DOOR_REVEAL;
    const header = mesh(geos.box, mats.metalDark, w + 0.6, 0.3, t + 0.3);
    header.position.y = h + 0.15 - DOOR_REVEAL;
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
    }
    this.group.add(postL, postR, header, this.left, this.right, ...this.indicators.filter((m) => !m.parent));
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
      // It gives its own light, so it has to fail with the lab's power. Squared, like the kit's screens: linear still
      // left tan bands across a door passed in the blackout.
      this.sweepMat.uniforms.uAmount.value = sweep * energyShared.uPower.value ** 2;
      this.sweepMat.uniforms.uColor.value.set(o.sealed || o.locked ? COLORS.red : mat === this.mats.amber ? COLORS.amber : COLORS.cyan);
    }
  }

  dispose() {
    this.sweepMat.dispose();
  }
}

class PlatformView {
  constructor(obj, ctx) {
    const { mats, geos } = ctx;
    this.obj = obj;
    const [w, d] = obj.size;
    const t = obj.thickness;
    this.group = new THREE.Group();
    const kit = kitFor(ctx, 'platform_deck');
    let body;
    if (kit) {
      // Modelled 3 x 0.4 x 3, with its origin at the middle of the walking surface.
      body = kitMesh(ctx, kit.geometry('platform_deck'));
      body.scale.set(w / 3, t / 0.4, d / 3);
    } else {
      body = mesh(geos.box, mats.block, w, t, d);
      body.position.y = -t / 2;
    }
    const e = 0.06;
    // The kit deck's corners are cut, so its edge lights stop short of them.
    const cut = kit ? 0.11 : 0;
    const [lx, lz] = [w - 2 * cut * (w / 3), d - 2 * cut * (d / 3)];
    const trims = [
      [lx, e, e, 0, -e / 2, d / 2],
      [lx, e, e, 0, -e / 2, -d / 2],
      [e, e, lz, w / 2, -e / 2, 0],
      [e, e, lz, -w / 2, -e / 2, 0],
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

/** Glowing floor conduits from each signal source to the objects it drives. */
class WireView {
  constructor(room, { mats, geos }) {
    this.mats = mats;
    this.group = new THREE.Group();
    this.links = conduitRoutes(room).map(({ src, legs }) => ({ src, segs: this.build(legs, geos) }));
  }

  build(legs, geos) {
    const y = 0.012;
    const w = CONDUIT_WIDTH;
    return legs.map(([x0, z0, x1, z1]) => {
      const len = Math.hypot(x1 - x0, z1 - z0);
      const m = mesh(geos.box, this.mats.wireOff, x1 !== x0 ? len + w : w, 0.01, z1 !== z0 ? len + w : w);
      m.position.set((x0 + x1) / 2, y, (z0 + z1) / 2);
      this.group.add(m);
      return m;
    });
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
  if (obj instanceof EnergyNode) {
    const machine = isReactor(obj) && kitFor(ctx, 'node_base', 'node_ring', 'node_orb', ...REACTOR_PARTS);
    return machine ? new ReactorView(obj, ctx) : new NodeView(obj, ctx);
  }
  if (obj instanceof EchoFurnace) return new FurnaceView(obj, ctx);
  return null;
}

/**
 * The view of a puzzle object. With `ctx.kit` it is built from the kit's models, wearing `ctx.kitMaterial` (the
 * reactor's solid parts `ctx.reactorMaterial`); without, or where the kit lacks a part, from primitives. Solid lit parts
 * cast and receive shadows; unlit glow materials (MeshBasic/shader) never do.
 */
export function createObjectView(obj, context) {
  let ctx = context.kit && !context.kitMaterial ? { ...context, kitMaterial: createKitMaterial() } : context;
  if (ctx.kit && !ctx.reactorMaterial && isReactor(obj)) ctx = { ...ctx, reactorMaterial: createReactorMaterial() };
  const view = buildView(obj, ctx);
  if (!view) return null;
  const { metal, metalDark, block, door } = ctx.mats;
  const solid = new Set([metal, metalDark, block, door, ctx.kitMaterial, ctx.reactorMaterial]);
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
