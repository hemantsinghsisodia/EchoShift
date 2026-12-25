import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { Simulation } from '../src/core/Simulation.js';
import { EndingFX } from '../src/render/EndingFX.js';
import { FOG_COLOR } from '../src/render/Renderer.js';
import { PostFX } from '../src/render/PostFX.js';
import { runRoomSolution } from '../src/debug/runSolution.js';

describe('ending sequence', () => {
  it('reactor starts the ending, the main exit opens after the delay, the escape chamber ends the game', () => {
    const sim = new Simulation();
    sim.roomManager.begin(7);
    const events = [];
    sim.bus.on('*', (e) => {
      if (e.type === 'ending:start' || e.type === 'ending:escaped') events.push({ type: e.type, tick: sim.tick });
      if (e.type === 'door:move' && e.door.role === 'exit' && e.opening) events.push({ type: 'exit-open', tick: sim.tick });
    });
    let summary = null;
    sim.bus.on('ending:escaped', (e) => (summary = e.stats));
    const res = runRoomSolution(sim, 7);
    expect(res.error?.message ?? null).toBeNull();
    expect(events.map((e) => e.type)).toEqual(['ending:start', 'exit-open', 'ending:escaped']);
    expect(events[1].tick - events[0].tick).toBe(Math.round(3.5 * 60));
    expect(sim.state).toBe('escaped');
    expect(summary.roomsCompleted).toBe(1);
    expect(summary.roomCount).toBe(8);

    const ticks = sim.tick;
    sim.step();
    expect(sim.tick).toBe(ticks);
  });

  it('restart is disabled during the ending and new game resets everything', () => {
    const sim = new Simulation();
    sim.roomManager.begin(7);
    runRoomSolution(sim, 7);
    expect(sim.restartRoom()).toBe(false);
    sim.newGame();
    expect(sim.state).toBe('playing');
    expect(sim.room.index).toBe(0);
    expect(sim.stats.ticks).toBe(0);
    expect(sim.stats.roomsCompleted).toBe(0);
    expect(sim.rooms[7].complete).toBe(false);
    expect(sim.rooms[0].exitDoor.locked).toBe(false);
  });
});

describe('ending visuals', () => {
  const material = () => {
    const color = new THREE.Color(0x4080c0);
    return { color, userData: { baseColor: color.clone() } };
  };
  const build = () => {
    const keys = ['blue', 'blueDim', 'green', 'amber', 'purple', 'cyan', 'wireOn', 'wireOff', 'neon'];
    const stubs = {
      lightRig: { power: 1, emergency: 0 },
      mats: Object.fromEntries(keys.map((k) => [k, material()])),
      scene: { fog: { color: new THREE.Color(FOG_COLOR) }, background: new THREE.Color(FOG_COLOR) },
      shake: { sustained: 0 },
      coneMats: { lamp: { uniforms: { uIntensity: { value: 0.5 } } } },
      labEnv: { power: 1, setPower(k) { this.power = k; } },
    };
    return { ...stubs, cone: stubs.coneMats.lamp.uniforms.uIntensity, fx: new EndingFX(stubs) };
  };
  const frames = (fx, seconds, inChamber) => {
    for (let i = 0; i < Math.round(seconds * 60); i++) fx.update(1 / 60, i / 60, 4, inChamber);
  };
  const rays = (rig) => rig.power * (1 - rig.emergency);

  it('keeps the powerdown, dark and emergency phases as they are outside the chamber', () => {
    const { fx, lightRig, shake } = build();
    fx.start();
    fx.update(1 / 60, 0, 2, false);
    expect([lightRig.power, lightRig.emergency]).toEqual([0.02, 0]);
    frames(fx, 5, false);
    expect([lightRig.power, lightRig.emergency]).toEqual([0.25, 1]);
    expect(shake.sustained).toBeCloseTo(0.22);
    expect(fx.relief).toBe(0);
  });

  it('keeps the coloured glow up with the reactor’s surge as the power fails, and drops it in the dark', () => {
    const { fx, mats } = build();
    mats.lab = { uLampGain: { value: 1 }, uGlowLook: { value: new THREE.Vector3(0.9, 0.6, 1) }, uGlowRise: { value: 0 } };
    const level = mats.lab.uGlowLook.value;
    fx.apply(0.1, 0, 0, 0.8);
    expect(level.z).toBeCloseTo(0.8);
    fx.apply(0.1, 0, 0);
    expect(level.z).toBeCloseTo(0.3);
    fx.start();
    fx.update(1 / 60, 0, 1.45);
    expect(level.z).toBeGreaterThan(0.95);
    // It climbs the walls as well, for as long as it lasts.
    expect(mats.lab.uGlowRise.value).toBeGreaterThan(0.95);
    fx.update(1 / 60, 0, 1.7);
    expect(level.z).toBeCloseTo(0.3);
    expect(mats.lab.uGlowRise.value).toBe(0);
    fx.reset();
    expect(level.z).toBe(1);
  });

  it('takes the surge away again around a player in the chamber', () => {
    const { fx, mats } = build();
    mats.lab = { uLampGain: { value: 1 }, uGlowLook: { value: new THREE.Vector3(0.9, 0.6, 1) }, uGlowRise: { value: 0 } };
    fx.start();
    fx.relief = 0.5;
    fx.update(0, 0, 1.45, true);
    // Half way back: the returning power leads, and only half the surge is left under it.
    expect(mats.lab.uGlowLook.value.z).toBeLessThan(0.6);
  });

  it('leaves the amber door strips faintly lit in the blackout, to guide the player', () => {
    const { fx, mats } = build();
    fx.start();
    fx.update(1 / 60, 0, 2, false);
    const share = mats.amber.color.r / mats.amber.userData.baseColor.r;
    expect(share).toBeGreaterThan(0.05);
    expect(share).toBeLessThan(0.15);
    expect(mats.blue.color.r / mats.blue.userData.baseColor.r).toBeCloseTo(0.3);
  });

  it('blacks out fog and reflections when the power fails', () => {
    const { fx, scene, labEnv } = build();
    fx.start();
    fx.update(1 / 60, 0, 2, false);
    for (const color of [scene.fog.color, scene.background]) expect(Math.max(color.r, color.g, color.b)).toBeLessThan(0.03);
    expect(labEnv.power).toBeLessThan(0.05);
    frames(fx, 1, true);
    expect(scene.fog.color.getHex()).toBe(FOG_COLOR);
    expect(labEnv.power).toBe(1);
  });

  it('eases back to full power within about 0.6s once the player is in the escape chamber', () => {
    const { fx, lightRig, shake, cone, mats, scene } = build();
    fx.start();
    frames(fx, 0.5, false);
    let last = rays(lightRig);
    expect(last).toBe(0);
    for (let i = 0; i < 18; i++) {
      fx.update(1 / 60, 0, 4, true);
      expect(rays(lightRig)).toBeGreaterThanOrEqual(last);
      last = rays(lightRig);
    }
    expect(lightRig.power).toBeGreaterThan(0.25);
    expect(lightRig.power).toBeLessThan(1);
    expect(lightRig.emergency).toBeGreaterThan(0);
    expect(lightRig.emergency).toBeLessThan(1);
    frames(fx, 0.35, true);
    expect(fx.relief).toBe(1);
    expect(lightRig.power).toBe(1);
    expect(lightRig.emergency).toBe(0);
    expect(shake.sustained).toBe(0);
    expect(cone.value).toBeCloseTo(0.5);
    expect(mats.neon.color.getHex()).toBe(mats.neon.userData.baseColor.getHex());
    expect(scene.fog.color.getHex()).toBe(FOG_COLOR);
    expect(scene.background.getHex()).toBe(FOG_COLOR);
  });

  it('start() and reset() clear the relief, and nothing happens without an ending', () => {
    const { fx, lightRig } = build();
    fx.update(1, 0, null, true);
    expect(fx.relief).toBe(0);
    fx.start();
    frames(fx, 2, true);
    fx.reset();
    expect(fx.relief).toBe(0);
    expect([lightRig.power, lightRig.emergency]).toEqual([1, 0]);
    fx.start();
    frames(fx, 2, true);
    fx.start();
    expect(fx.relief).toBe(0);
  });
});

describe('god ray source swap', () => {
  const source = () => ({ userData: { strength: 1 } });
  /** Just the state PostFX.render touches: room 8's reactor rays are up and the next room wants another source. */
  const post = (godRayPower) => {
    const next = source();
    const state = {
      accent: new THREE.Color(), accentTarget: new THREE.Color(), exposure: 1, exposureTarget: 1,
      godRays: { active: true, lightSource: null, blendMode: { opacity: { value: 0 } } },
      godRayMesh: source(), godRayWant: next, godRayLevel: 1, godRayPower, composer: { render() {} },
    };
    return { state, next, frame: () => PostFX.prototype.render.call(state, 1 / 60) };
  };

  it('swaps at once while the power is off, so the chamber rays swell in with the relief', () => {
    const { state, next, frame } = post(0.0001);
    frame();
    expect(state.godRays.lightSource).toBe(next);
    expect(state.godRayLevel).toBeLessThan(0.05);
  });

  it('fades a visible source out before swapping', () => {
    const { state, next, frame } = post(1);
    let frames = 0;
    while (state.godRayMesh !== next && frames < 600) {
      frame();
      frames++;
    }
    expect(frames).toBeGreaterThan(60);
    expect(frames).toBeLessThan(600);
  });
});
