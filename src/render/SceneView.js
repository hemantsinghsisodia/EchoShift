import * as THREE from 'three';
import { COLORS, PLAYER, TICK_RATE } from '../core/config.js';
import { createMaterials, useSurfaceMaps, setPanelDetail } from './Materials.js';
import { createGeometries } from './Geometries.js';
import { buildLabGeometry } from './RoomBuilder.js';
import { setCoolantDetail } from './Coolant.js';
import { LightRig } from './LightRig.js';
import { Particles } from './Particles.js';
import { CameraShake } from './CameraShake.js';
import { EndingFX } from './EndingFX.js';
import { createObjectView, createWireView, createNodeConeMaterials } from './ObjectViews.js';
import { createEnergyMaterials, energyShared } from './EnergyMaterials.js';
import { applyFloorReflection } from './FloorReflector.js';
import { setLabRooms } from './LabMap.js';
import { useLabLight } from './LabLight.js';
import { GlowMap, applyGlow } from './GlowMap.js';
import { EchoView } from '../echo/EchoView.js';
import { buildDecor } from './LabDecor.js';
import { buildTrim } from './RoomTrim.js';
import { createKitMaterial, createPropKit } from './PropKit.js';
import { createReactorMaterial } from './ReactorView.js';
import { CLOCK_PARTS, ClockView } from './ClockView.js';
import { ControlRoomView, WINDOW_PARTS } from './ControlRoomView.js';
import { HunterDockView, DOCK_PARTS } from './HunterDockView.js';
import { CraneView, CRANE_PARTS } from './CraneView.js';
import { VaultView, VAULT_PARTS } from './VaultView.js';
import { SkylightView, SKYLIGHT_PARTS } from './SkylightView.js';
import { TriadView, TRIAD_PARTS } from './TriadView.js';
import { WallFanView, FAN_PARTS } from './WallFanView.js';
import { HunterView } from './HunterView.js';
import { coneShared } from './LightCones.js';
import { createGodRayMesh, pickGodRaySource } from './GodRaySources.js';
import { FLAG_WALKING } from '../player/Player.js';

/** Sparks for what happens to an Echo: deeper than the light colours, so they show against a pale wall. */
const ECHO_BLUE = 0x1f8fff;
const ECHO_VIOLET = 0x8b4dff;

/** Exposure multiplier in the escape chamber, so the surface-light climax reads brighter than the lab. */
export const ESCAPE_EXPOSURE = 1.1;

/** What the warm Echo's view (see warmEcho) reads of an Echo. */
const WARM_ECHO = { serial: 1, yaw: 0, lastSwapTick: -Infinity, replayTick: 0, pos: { x: 0, y: 0, z: 0 } };

/**
 * Whether any glass can be seen from room `current`: its own, or a neighbour's through the door between the two while
 * that door is not fully closed. Each such door is the exit of the earlier room (later rooms have no entry door).
 */
export function glassInView(rooms, current) {
  const hasGlass = (i) => (rooms[i]?.geometry.glass.length ?? 0) > 0;
  const openFrom = (i) => (rooms[i]?.exitDoor?.openAmount ?? 0) > 0;
  return hasGlass(current) || (hasGlass(current - 1) && openFrom(current - 1)) || (hasGlass(current + 1) && openFrom(current));
}

/**
 * Binds the simulation to the Three.js scene: builds the lab, keeps object/echo views in sync,
 * drives the first-person camera (interpolated, head-bob, shake) and reacts to sim events with FX.
 */
export class SceneView {
  constructor(sim, renderer, quality = 'high') {
    this.sim = sim;
    this.renderer = renderer;
    this.quality = quality;
    this.scene = renderer.scene;
    this.camera = renderer.camera;
    this.mats = createMaterials(renderer.tier);
    // Refracting glass is drawn before everything see-through, and an Echo behind a pane is see-through: had the pane
    // written depth, the Echo would be cut away and the player could not watch it through the glass.
    if (this.mats.glass.transmission > 0) this.mats.glass.depthWrite = false;
    // The groove fade costs one extra normal-map fetch per floor pixel; the lowest tier (mobile) skips it.
    applyFloorReflection(this.mats.floor, renderer.floorReflector, { softGrooves: renderer.tier.name !== 'low' });
    renderer.labEnv.bind(Object.values(this.mats).filter((m) => m.isMeshStandardMaterial));
    this.geos = createGeometries();

    this.lab = buildLabGeometry(sim, this.mats, this.geos);
    setCoolantDetail(this.lab.pitMat, renderer.tier);
    this.mats.lab.uLampMirror.value = renderer.tier.planarFloor ? 0 : 1;
    this.scene.add(this.lab.group);
    this.glowMap = new GlowMap(sim.rooms, this.mats.lab);
    this.lightRig = new LightRig(this.scene, renderer.tier);
    const nodeCones = createNodeConeMaterials();
    this.particles = new Particles(this.scene, renderer.pixelRatio);
    renderer.onPixelRatioChange((ratio) => this.particles.setPixelRatio(ratio));
    const ctx = { mats: this.mats, geos: this.geos, particles: this.particles, energy: createEnergyMaterials(COLORS), ...nodeCones };
    /** What an object view is built from; `setKit` builds them again with the models added. */
    this.viewCtx = ctx;
    this.kit = null;

    this.roomGroups = [];
    this.views = [];
    this.hunterViews = [];
    for (const room of sim.rooms) {
      const g = new THREE.Group();
      const roomViews = [];
      for (const obj of room.objects) {
        const v = createObjectView(obj, ctx);
        if (!v) continue;
        obj.view = v;
        g.add(v.group);
        roomViews.push(v);
      }
      const wires = createWireView(room, ctx);
      g.add(wires.group);
      roomViews.push(wires);
      let hunterView = null;
      if (room.hunter) {
        // The doors of its room and the one the room is entered by: its blades fold in beside a closed one.
        const before = sim.rooms[this.roomGroups.length - 1];
        hunterView = new HunterView(room.hunter, ctx, { doors: [...room.doors, ...(before?.doors ?? [])] });
        // Its reflections fail with the lab's power, like every other surface's.
        renderer.labEnv.bind([hunterView.material]);
        applyGlow(hunterView.material, this.mats.lab);
        hunterView.applyTier(renderer.tier);
        g.add(hunterView.group);
      }
      this.hunterViews.push(hunterView);
      this.scene.add(g);
      this.roomGroups.push(g);
      this.views.push(roomViews);
    }

    this.particles.setLit(renderer.tier.atmosphere);
    // Light-mask meshes for the god rays (never in the scene), and the current room's cones that light the dust.
    this.godRayMeshes = sim.rooms.map((room) => {
      const spec = pickGodRaySource(room);
      return spec ? createGodRayMesh(this.geos, spec) : null;
    });
    this.dustCones = [];
    this.shake = new CameraShake();
    this.endingFx = new EndingFX({
      lightRig: this.lightRig,
      mats: this.mats,
      scene: this.scene,
      shake: this.shake,
      coneMats: { ...this.lab.coneMats, ...nodeCones },
      labEnv: renderer.labEnv,
    });
    this.echoViews = new Map();
    this.decor = null;
    this.trim = null;
    this.bobPhase = 0;
    this.bobAmount = 0;
    this.landDip = 0;
    this.visibleRoom = -1;
    this.bindEvents();
    this.onRoomChange(sim.room.index);
  }

  bindEvents() {
    const bus = this.sim.bus;
    const p = this.particles;
    bus.on('room:enter', ({ index }) => this.onRoomChange(index));
    bus.on('hunter:strike', ({ hunter }) => this.hunterStrike(hunter));
    bus.on('player:death', ({ reason }) => {
      if (reason === 'hunter') this.hunterStrike(this.sim.room.hunter);
    });
    bus.on('echo:spawn', ({ echo }) => {
      p.burst({ x: echo.pos.x, y: echo.pos.y + 0.1, z: echo.pos.z }, { count: 60, color: ECHO_BLUE, speed: 2.2, up: 1.5, ring: true, height: 1.8, life: 1.1, gravity: -0.5, size: 0.42 });
      p.burst({ x: echo.pos.x, y: echo.pos.y + 1, z: echo.pos.z }, { count: 30, color: ECHO_VIOLET, speed: 1, up: 0.5, spread: 0.4, life: 0.9, gravity: 0, size: 0.5 });
      this.shake.add(0.18);
    });
    bus.on('echo:collapse', ({ echo, silent }) => {
      if (silent) return;
      p.burst({ x: echo.pos.x, y: echo.pos.y + 1, z: echo.pos.z }, { count: 70, color: ECHO_VIOLET, speed: 3, up: 0.3, spread: 0.5, life: 0.9, gravity: 1, size: 0.42 });
    });
    bus.on('node:activate', ({ node }) => {
      p.burst({ x: node.pos.x, y: node.pos.y + 1.5, z: node.pos.z }, { count: 120, color: COLORS.green, speed: 4, up: 1.5, spread: 0.3, life: 1.4, gravity: 2.5, size: 0.12 });
      this.shake.add(node.objective ? 0.35 : 0.2);
    });
    bus.on('room:complete', () => this.shake.add(0.2));
    bus.on('player:death', ({ pos }) => {
      p.burst({ x: pos.x, y: pos.y + 1, z: pos.z }, { count: 110, color: COLORS.red, speed: 5, up: 1, spread: 0.3, life: 1, gravity: 6, size: 0.1 });
      this.shake.add(0.8);
    });
    bus.on('player:land', ({ impact }) => {
      this.landDip = Math.min(0.22, this.landDip + impact * 0.018);
      if (impact > 9) this.shake.add(0.15);
    });
    bus.on('door:move', ({ door, opening }) => {
      const d = this.distToPlayer(door.pos);
      if (d < 14 && opening && door.role !== 'puzzle') this.shake.add(0.12);
    });
    const press = ({ pos }) => p.burst({ x: pos.x, y: pos.y + 1.2, z: pos.z }, { count: 16, color: COLORS.green, speed: 1.2, up: 0.8, spread: 0.1, life: 0.5, gravity: 2, size: 0.07 });
    bus.on('switch:press', press);
    bus.on('button:press', press);
    bus.on('plate:change', ({ plate, pressed }) => {
      if (pressed) p.burst({ x: plate.pos.x, y: plate.pos.y + 0.12, z: plate.pos.z }, { count: 24, color: COLORS.green, speed: 1.6, up: 0.4, ring: true, life: 0.6, gravity: 0, size: 0.07 });
    });
    bus.on('echo:swap', ({ from, to }) => {
      const steps = 14;
      for (let i = 0; i <= steps; i++) {
        const k = i / steps;
        const pt = { x: from.x + (to.x - from.x) * k, y: from.y + 1 + (to.y - from.y) * k, z: from.z + (to.z - from.z) * k };
        p.burst(pt, { count: 4, color: i % 2 ? ECHO_BLUE : ECHO_VIOLET, speed: 0.6, up: 0.2, spread: 0.15, life: 0.6, gravity: 0, size: 0.45 });
      }
      for (const pt of [from, to]) p.burst({ x: pt.x, y: pt.y + 0.1, z: pt.z }, { count: 40, color: ECHO_BLUE, speed: 2.5, up: 1, ring: true, height: 1.8, life: 0.7, gravity: -1, size: 0.36 });
      this.shake.add(0.2);
      this.swapFlash = 1;
    });
    bus.on('echo:freeze', ({ echo }) => {
      p.burst({ x: echo.pos.x, y: echo.pos.y + 0.2, z: echo.pos.z }, { count: 50, color: 0x2fa8ff, speed: 2.8, up: 0.1, ring: true, height: 0.3, life: 0.8, gravity: 0, size: 0.36 });
      p.burst({ x: echo.pos.x, y: echo.pos.y + 1.1, z: echo.pos.z }, { count: 30, color: 0x6fc4ff, speed: 1.2, up: 0, spread: 0.5, life: 1.2, gravity: -0.3, size: 0.26 });
    });
    bus.on('echo:unfreeze', ({ echo }) => {
      p.burst({ x: echo.pos.x, y: echo.pos.y + 1, z: echo.pos.z }, { count: 24, color: 0x2fa8ff, speed: 1.6, up: 0.4, spread: 0.4, life: 0.6, gravity: 4, size: 0.26 });
    });
    bus.on('echo:sacrifice', ({ pos }) => {
      p.burst({ x: pos.x, y: pos.y + 0.3, z: pos.z }, { count: 110, color: 0xff6a2a, speed: 1.5, up: 3.5, spread: 0.5, life: 1.6, gravity: -1, size: 0.1 });
      p.burst({ x: pos.x, y: pos.y + 1, z: pos.z }, { count: 50, color: COLORS.red, speed: 3, up: 1, spread: 0.3, life: 0.9, gravity: 2, size: 0.08 });
      this.shake.add(0.25);
    });
    bus.on('echo:blink', ({ pos }) => {
      p.burst({ x: pos.x, y: pos.y + 1, z: pos.z }, { count: 30, color: ECHO_BLUE, speed: 1.8, up: 0.3, spread: 0.3, life: 0.5, gravity: 0, size: 0.34 });
    });
    bus.on('ending:start', () => {
      this.shake.add(0.6);
      this.endingFx.start();
    });
    bus.on('game:new', () => {
      this.endingFx.reset();
      this.clearEchoViews();
    });
    bus.on('room:reset', ({ room }) => {
      this.clearEchoViews();
      this.hunterViews[room.index]?.reset();
    });
  }

  /** The Hunter's blades snap shut on what it caught, with a few red sparks from in front of it. */
  hunterStrike(hunter) {
    const view = this.hunterViews.find((v) => v && v.hunter === hunter);
    if (!view) return;
    view.strike();
    const { x, z } = view.group.position;
    const yaw = view.group.rotation.y;
    const at = { x: x - Math.sin(yaw) * 0.35, y: 1.17, z: z - Math.cos(yaw) * 0.35 };
    this.particles.burst(at, { count: 36, color: COLORS.red, speed: 2.6, up: 0.6, spread: 0.12, life: 0.45, gravity: 3, size: 0.09 });
  }

  /** Live tier change: shadow-casting key lights on/off and shadow map size (the spot pool itself is boot-only), lit dust. */
  applyTier(tier) {
    setPanelDetail(this.mats, tier);
    setCoolantDetail(this.lab.pitMat, tier);
    this.mats.lab.uLampMirror.value = tier.planarFloor ? 0 : 1;
    this.renderer.setShadows(this.lightRig.applyTier(tier) > 0);
    this.particles.setLit(tier.atmosphere);
    for (const view of this.hunterViews) view?.applyTier(tier);
    for (const views of this.views) for (const view of views) view.applyTier?.(tier);
    // Shadows going on or off is part of every program: the warm Echo takes the new ones, or Echoes would again build
    // theirs each time.
    if (this.warm) this.renderer.compileAside(this.warm.group);
  }

  distToPlayer(p) {
    const pp = this.sim.player.pos;
    return Math.hypot(p.x - pp.x, p.z - pp.z);
  }

  onRoomChange(index) {
    // Only the entered room's Hunter goes back to its start: the one left behind stays as it was.
    this.hunterViews[index]?.reset();
    const info = this.lab.roomInfo;
    this.lightRig.assign(info[index], info[index + 1]);
    setLabRooms(this.mats.lab, [this.sim.rooms[index - 1], this.sim.rooms[index], this.sim.rooms[index + 1]]);
    this.particles.setRoom(this.sim.rooms[index]);
    this.renderer.setRoomAccent(COLORS[this.sim.rooms[index].cfg.accent] ?? COLORS.blue);
    this.renderer.post.setExposureBoost(this.sim.rooms[index].kind === 'escape' ? ESCAPE_EXPOSURE : 1);
    this.renderer.setGodRaySource(this.godRayMeshes[index]);
    this.dustCones = this.conesIn(index);
    this.visibleRoom = index;
    this.roomGroups.forEach((g, i) => (g.visible = Math.abs(i - index) <= 1));
    this.decor?.showRooms(index);
    info.forEach((ri, i) => {
      for (const c of ri.cones) c.visible = Math.abs(i - index) <= 1;
    });
  }

  /** Ceiling lights / escape beam plus each node and furnace shaft of a room: what lights its dust. */
  conesIn(index) {
    return [...this.lab.roomInfo[index].cones, ...this.views[index].flatMap((v) => [v.cone, v.coneLit, v.coneGreen].filter(Boolean))];
  }

  /**
   * The puzzle objects' models have arrived: every object view is built again from them, in place. Each reads its
   * object, so doors, plates, levers and nodes come up in the state they are in. Without a kit nothing changes.
   */
  setKit(kit) {
    if (this.kit || !kit) return;
    this.kit = kit;
    const kitMaterial = createKitMaterial();
    this.kitMaterial = kitMaterial;
    const reactorMaterial = createReactorMaterial();
    // They arrive after boot: binding now still gives them the lab's reflections, which dim with the power.
    this.renderer.labEnv.bind([kitMaterial, reactorMaterial]);
    const ctx = { ...this.viewCtx, kit, kitMaterial, reactorMaterial };
    applyGlow(kitMaterial, ctx.mats.lab);
    applyGlow(reactorMaterial, ctx.mats.lab);
    this.sim.rooms.forEach((room, i) => {
      for (const obj of room.objects) {
        const old = obj.view;
        if (!old) continue;
        const view = createObjectView(obj, ctx);
        obj.view = view;
        this.roomGroups[i].remove(old.group);
        this.roomGroups[i].add(view.group);
        this.views[i][this.views[i].indexOf(old)] = view;
        old.dispose?.();
      }
      // A wall clock is no object's view: it joins its room's, to be updated and hidden with them.
      if (room.cfg.decor?.clock && CLOCK_PARTS.every((name) => kit.has(name))) {
        const clock = new ClockView(this.sim, room, ctx);
        this.roomGroups[i].add(clock.group);
        this.views[i].push(clock);
      }
      // Nor is a window: with it the control room behind takes the place of the plug in the wall.
      if (room.cfg.decor?.window && WINDOW_PARTS.every((name) => kit.has(name))) {
        const control = new ControlRoomView(this.sim, room, ctx, this.lab.plugs?.[i]);
        this.roomGroups[i].add(control.group);
        this.views[i].push(control);
      }
      // And a Hunter dock, the same way. The one asleep in it is bound and lit as the patrolling one is, so that the
      // two share one shader program.
      if (room.cfg.decor?.dock && DOCK_PARTS.every((name) => kit.has(name))) {
        const dock = new HunterDockView(this.sim, room, ctx, this.lab.plugs?.[i]);
        this.renderer.labEnv.bind([dock.material]);
        applyGlow(dock.material, ctx.mats.lab);
        this.roomGroups[i].add(dock.group);
        this.views[i].push(dock);
      }
      // And a ventilation fan in a wall, behind a plug like the window's.
      if (room.cfg.decor?.fan && FAN_PARTS.every((name) => kit.has(name))) {
        const fan = new WallFanView(this.sim, room, ctx, this.lab.plugs?.[i]);
        this.roomGroups[i].add(fan.group);
        this.views[i].push(fan);
      }
      // And a crane under the ceiling.
      if (room.cfg.decor?.crane && CRANE_PARTS.every((name) => kit.has(name))) {
        const crane = new CraneView(this.sim, room, ctx);
        this.roomGroups[i].add(crane.group);
        this.views[i].push(crane);
      }
      // And a vault's frame and jaws round a laser doorway.
      if (room.cfg.decor?.vault && VAULT_PARTS.every((name) => kit.has(name))) {
        const vault = new VaultView(this.sim, room, ctx);
        this.roomGroups[i].add(vault.group);
        this.views[i].push(vault);
      }
      // And a skylight: with it the shaft and the sky take the place of the lid in the ceiling.
      if (room.cfg.decor?.skylight && SKYLIGHT_PARTS.every((name) => kit.has(name))) {
        const skylight = new SkylightView(this.sim, room, ctx, this.lab.lids?.[i]);
        skylight.applyTier(this.renderer.tier);
        this.roomGroups[i].add(skylight.group);
        this.views[i].push(skylight);
      }
      // And an emblem of rings beside a door that wants three plates.
      if (room.cfg.decor?.triad && TRIAD_PARTS.every((name) => kit.has(name))) {
        const triad = new TriadView(this.sim, room, ctx);
        this.roomGroups[i].add(triad.group);
        this.views[i].push(triad);
      }
    });
    if (this.visibleRoom >= 0) this.dustCones = this.conesIn(this.visibleRoom);
  }

  /**
   * An Echo that is never shown, kept for the page's life, so that its programs are built while the game loads and stay
   * built: three frees a program with the last material that uses it, and each Echo that spawned after the last one had
   * gone would build its own again. Call it once echo.glb is in: the stand-in body is drawn with other programs.
   */
  warmEcho() {
    this.warm ??= new EchoView(WARM_ECHO, this.geos, { quality: this.quality });
    return this.warm.group;
  }

  /** Gives every Hunter its model now, not when its room comes near, so that the load compiles its programs. */
  adoptModels() {
    for (const view of this.hunterViews) view?.adopt();
    for (const views of this.views) for (const view of views) view.adopt?.();
  }

  /**
   * Draws the whole lab once, behind the loading screen: every room, nothing culled. It sends the shapes and textures of
   * the rooms still to come to the GPU, and builds the shadow-map programs, which compile() does not reach.
   */
  drawEverything() {
    // The warm Echo's shadow casters, by stand-ins: it is never in the scene itself.
    const casters = (this.warm?.casters ?? []).map((part) => {
      const mesh = new (part.isSkinnedMesh ? THREE.SkinnedMesh : THREE.Mesh)(part.geometry, part.material);
      if (part.isSkinnedMesh) mesh.bind(part.skeleton, part.bindMatrix);
      mesh.castShadow = true;
      return mesh;
    });
    for (const mesh of casters) this.scene.add(mesh);
    const was = [];
    this.scene.traverse((o) => {
      // The lights stay as the tier set them: how many there are is part of every program.
      if (o.isLight) return;
      was.push([o, o.visible, o.frustumCulled]);
      o.visible = true;
      o.frustumCulled = false;
    });
    try {
      this.renderer.render(0);
    } finally {
      for (const [o, visible, culled] of was) {
        o.visible = visible;
        o.frustumCulled = culled;
      }
      for (const mesh of casters) this.scene.remove(mesh);
    }
  }

  clearEchoViews() {
    for (const [, v] of this.echoViews) {
      this.scene.remove(v.group);
      v.dispose();
    }
    this.echoViews.clear();
  }

  syncEchoes(time, alpha, dt) {
    const live = this.sim.echoes.echoes;
    for (const echo of live) {
      if (!this.echoViews.has(echo)) {
        const v = new EchoView(echo, this.geos, { quality: this.quality });
        this.echoViews.set(echo, v);
        this.scene.add(v.group);
      }
    }
    for (const [echo, v] of this.echoViews) {
      if (!live.includes(echo)) {
        this.scene.remove(v.group);
        v.dispose();
        this.echoViews.delete(echo);
        continue;
      }
      v.update(time, alpha, dt, this.camera);
    }
  }

  updateCamera(alpha, dt, look) {
    const pl = this.sim.player;
    // Once out, the player stands where the last step left them: nothing moves the camera behind the results.
    const escaped = this.sim.state === 'escaped';
    if (escaped) alpha = 1;
    const x = pl.prevPos.x + (pl.pos.x - pl.prevPos.x) * alpha;
    const y = pl.prevPos.y + (pl.pos.y - pl.prevPos.y) * alpha;
    const z = pl.prevPos.z + (pl.pos.z - pl.prevPos.z) * alpha;
    const walking = pl.grounded && (pl.flags & FLAG_WALKING) !== 0 && this.sim.state !== 'dying' && !escaped;
    const speed = Math.hypot(pl.vel.x, pl.vel.z);
    this.bobAmount += ((walking ? 1 : 0) - this.bobAmount) * Math.min(1, dt * 8);
    this.bobPhase += dt * speed * 2.1;
    this.landDip = Math.max(0, this.landDip - dt * 0.9);
    const bobY = Math.sin(this.bobPhase * 2) * 0.035 * this.bobAmount;
    const bobX = Math.cos(this.bobPhase) * 0.025 * this.bobAmount;
    const s = this.shake.update(dt);
    const cam = this.camera;
    const yaw = look.yaw;
    // `look.eye`: where the view is once it leaves the player (see EscapeLook).
    const eye = look.eye ?? { x, y: y + PLAYER.eye, z };
    cam.position.set(eye.x + Math.cos(yaw) * bobX + s.x, eye.y + bobY - this.landDip + s.y, eye.z - Math.sin(yaw) * bobX + s.z);
    cam.rotation.set(look.pitch + s.pitch, yaw + s.yaw, s.roll + bobX * 0.3);
    this.swapFlash = Math.max(0, (this.swapFlash ?? 0) - dt * 3);
    const fov = 75 + this.swapFlash * 12;
    if (Math.abs(cam.fov - fov) > 0.01) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }
    if (this.sim.state === 'dying') cam.rotation.z += 0.2;
  }

  render(alpha, dt, time, look) {
    this.updateCamera(alpha, dt, look);
    const cur = this.visibleRoom;
    // Seconds of simulated time since the last frame: none while the game is paused.
    const simTime = (this.sim.tick + alpha) / TICK_RATE;
    const simDt = Math.min(0.25, Math.max(0, simTime - (this.simTime ?? simTime)));
    this.simTime = simTime;
    for (let i = Math.max(0, cur - 1); i <= Math.min(this.views.length - 1, cur + 1); i++) {
      // A `simTimed` view lives by the simulation's clock, so that a paused game leaves it still.
      for (const v of this.views[i]) v.update(time, alpha, v.simTimed ? simDt : dt);
      // A Hunter the simulation is not stepping (another room's, or while the player dies) has no step to be part way through.
      const stepped = i === this.sim.room.index && this.sim.state !== 'dying';
      this.hunterViews[i]?.update(time, stepped ? alpha : 1, simDt);
    }
    this.syncEchoes(time, alpha, dt);
    this.timelineGhost?.syncPreview();
    this.lightRig.update(time);
    // Refractive glass makes three re-render the opaque scene for every frame it is in the frustum (even behind
    // walls), so it is only drawn while glass can be seen. Per frame, because the doors move.
    const glass = this.lab.meshes.glass;
    if (glass && this.mats.glass.transmission > 0) glass.visible = glassInView(this.sim.rooms, cur);
    coneShared.uTime.value = time;
    energyShared.uTime.value = time;
    this.particles.setCones(this.dustCones);
    this.particles.update(dt, time);
    this.glowMap.update(cur, dt);
    const ending = this.sim.state === 'ending' || this.sim.state === 'escaped';
    this.endingFx.update(dt, time, ending ? this.sim.endingTick / TICK_RATE : null, this.sim.room.kind === 'escape');
    // God rays die with the lab's power (the reactor's rays go out as the lights fail).
    this.renderer.post.godRayPower = Math.max(0, this.lightRig.power) * (1 - this.lightRig.emergency);
    this.decor?.update(time);
    this.renderer.render(dt);
  }

  applySurfaces(pack) {
    if (!pack) return;
    const bind = [
      [this.mats.floor, pack.floor],
      [this.mats.wall, pack.plate],
      [this.mats.ceiling, pack.ceiling],
      [this.mats.block, pack.wall],
    ];
    for (const [mat, set] of bind) useSurfaceMaps(mat, set);
  }

  /** The baked light has loaded (see LabLight): only uniforms and a texture change. */
  applyLight(map) {
    useLabLight(this.mats.lab, map);
  }

  /** The kit file has loaded: the puzzle objects take their models from it, and the rooms get their dressing and trim. */
  setDecor(gltf, quality) {
    if (!gltf) return;
    this.setKit(createPropKit(gltf));
    if (this.kit && !this.trim) {
      // The lowest tier keeps the roundels and brackets, which read across a room, and drops the small studs.
      this.trim = buildTrim(this.kit, this.kitMaterial, this.sim.rooms, { studs: quality !== 'low', corridors: this.sim.corridors });
      if (this.trim) this.scene.add(this.trim);
    }
    if (this.decor) return;
    const decor = buildDecor(gltf, this.sim.rooms, quality);
    if (!decor) return;
    this.decor = decor;
    this.scene.add(decor.group);
    if (this.visibleRoom >= 0) decor.showRooms(this.visibleRoom);
    // Arrives after boot: binding now still gives it the lab's reflections, which dim with the power.
    this.renderer.labEnv.bind([decor.material]);
    applyGlow(decor.material, this.mats.lab);
  }

  setTimelinePreview(echo, trackTick) {
    if (!this.timelineGhost) {
      this.timelineGhost = new EchoView(echo, this.geos, { quality: this.quality, preview: true });
      this.scene.add(this.timelineGhost.group);
    }
    const sample = echo.track.sample(trackTick, { i: 0 }, this.sim.room.platforms, {});
    this.timelineGhost.group.position.set(
      sample.x + echo.offset.x,
      sample.y + echo.offset.y,
      sample.z + echo.offset.z,
    );
    this.timelineGhost.posePreview(sample);
  }

  clearTimelinePreview() {
    if (!this.timelineGhost) return;
    this.scene.remove(this.timelineGhost.group);
    this.timelineGhost.dispose();
    this.timelineGhost = null;
  }
}
