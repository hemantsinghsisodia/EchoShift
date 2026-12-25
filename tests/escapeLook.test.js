import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { ESCAPE_LOOK, EscapeLookUp, escapeLook } from '../src/render/EscapeLook.js';
import { SKYLIGHT, skylightPlace } from '../src/render/Skylight.js';
import { PATCH } from '../src/render/SkylightView.js';
import { SceneView } from '../src/render/SceneView.js';
import { Game } from '../src/core/Game.js';
import { Simulation } from '../src/core/Simulation.js';
import { FLAG_WALKING } from '../src/player/Player.js';
import { PLAYER, TICK_RATE } from '../src/core/config.js';

const DEG = Math.PI / 180;
/** Room 9, the escape chamber. */
const NINE = 8;
/** A skylight's place, as `skylightPlace` gives it, at the origin. */
const PLACE = { x: 0, z: 0, y: 6, top: 8.4, radius: 1.35 };
const DONE = ESCAPE_LOOK.delay + ESCAPE_LOOK.time;
const RISEN = ESCAPE_LOOK.rise.delay + ESCAPE_LOOK.rise.time;

const eyeAt = (x, z) => ({ x, y: 1.6, z });

/** Where the camera looks with these angles (yaw about y, then pitch: see Renderer). */
function facing({ yaw, pitch }) {
  const camera = new THREE.PerspectiveCamera();
  camera.rotation.order = 'YXZ';
  camera.rotation.set(pitch, yaw, 0);
  return camera.getWorldDirection(new THREE.Vector3());
}


describe('the look up at the skylight', () => {
  const look = { yaw: 0.4, pitch: -0.15 };
  const eye = eyeAt(1.2, 1.8);

  it('takes a second and a half, from a tenth of a second after the escape', () => {
    expect(ESCAPE_LOOK.delay).toBeCloseTo(0.1);
    expect(ESCAPE_LOOK.time).toBeCloseTo(1.5);
    expect(ESCAPE_LOOK.maxPitch).toBeCloseTo(84 * DEG);
    expect(ESCAPE_LOOK.axis).toBeCloseTo(0.25);
  });

  it('starts from the player\'s own look', () => {
    for (const seconds of [0, 0.05, ESCAPE_LOOK.delay]) expect(escapeLook(seconds, look, eye, PLACE)).toEqual(look);
  });

  it('rises through the opening and between the bars to just past them, and stays there', () => {
    const end = escapeLook(RISEN, look, eye, PLACE);
    expect(end.eye.x).toBeCloseTo(PLACE.x, 9);
    expect(end.eye.z).toBeCloseTo(PLACE.z, 9);
    expect(end.eye.y).toBeCloseTo(PLACE.top + ESCAPE_LOOK.past, 9);
    expect(end.pitch).toBeCloseTo(ESCAPE_LOOK.maxPitch, 9);
    expect(escapeLook(RISEN + 30, look, eye, PLACE)).toEqual(end);
    // From the furthest corner of the trigger it still passes well inside the opening.
    const far = eyeAt(2, -2.5);
    for (let s = 0; s <= RISEN; s += 0.01) {
      const at = escapeLook(s, look, far, PLACE).eye ?? far;
      if (at.y > PLACE.y - 0.2) expect(Math.hypot(at.x, at.z)).toBeLessThan(PLACE.radius - 0.25);
      // The ring in the middle of the bars, which it goes through.
      if (at.y > PLACE.top - 0.15) expect(Math.hypot(at.x, at.z)).toBeLessThan(PATCH.hub - 0.15);
    }
  });

  it('is there before the results open, 1.9 s after the escape', () => {
    expect(RISEN).toBeLessThan(1.9);
    // The sky fills even a very wide picture at the game's angle of view, from a little way off.
    const corner = Math.atan(Math.hypot(1, 32 / 9) * Math.tan((75 / 2) * DEG));
    const off = SKYLIGHT.sky.over - ESCAPE_LOOK.past;
    expect(off).toBeGreaterThan(0.3);
    expect(off * Math.tan(corner + Math.PI / 2 - ESCAPE_LOOK.maxPitch)).toBeLessThan(SKYLIGHT.sky.radius);
  });

  it('looks at the glazing while it rises', () => {
    const now = escapeLook(DONE, look, eye, PLACE);
    const to = new THREE.Vector3(PLACE.x - now.eye.x, PLACE.top + ESCAPE_LOOK.aim - now.eye.y, PLACE.z - now.eye.z).normalize();
    expect(facing(now).angleTo(to)).toBeLessThan(7 * DEG);
  });

  it('moves one way only, easing in and out', () => {
    const end = escapeLook(DONE, look, eye, PLACE);
    let last = { ...look };
    const steps = [];
    for (let s = 0; s <= DONE + 1e-9; s += 0.05) {
      const now = escapeLook(s, look, eye, PLACE);
      expect(now.pitch).toBeGreaterThanOrEqual(last.pitch - 1e-12);
      expect(Math.abs(end.yaw - now.yaw)).toBeLessThanOrEqual(Math.abs(end.yaw - last.yaw) + 1e-12);
      steps.push(now.pitch - last.pitch);
      last = now;
    }
    const middle = steps[Math.round(steps.length / 2)];
    expect(steps[3]).toBeLessThan(middle / 2);
    expect(steps.at(-1)).toBeLessThan(middle / 2);
  });

  it('turns the short way round', () => {
    // Behind the player by a hair over half a turn one way: the other way is shorter.
    const from = { yaw: 3, pitch: 0 };
    const at = eyeAt(-Math.sin(3) * 2, Math.cos(3) * 2);
    const end = escapeLook(DONE, from, at, PLACE);
    expect(Math.abs(end.yaw - from.yaw)).toBeLessThanOrEqual(Math.PI);
    const level = facing({ yaw: end.yaw, pitch: 0 });
    expect(level.dot(new THREE.Vector3(-at.x, 0, -at.z).normalize())).toBeCloseTo(1, 9);
    // However many turns the player's yaw has been wound, no turn is unwound.
    for (const turns of [-7, 5]) {
      const wound = { yaw: 3 + turns * 2 * Math.PI, pitch: 0 };
      const up = escapeLook(DONE, wound, at, PLACE);
      expect(up.yaw - wound.yaw).toBeCloseTo(end.yaw - from.yaw, 9);
    }
  });

  it('keeps its yaw when the eye is all but under the middle', () => {
    const end = escapeLook(DONE, { yaw: 2.2, pitch: 0 }, eyeAt(0.1, -0.2), PLACE);
    expect(end.yaw).toBe(2.2);
    expect(end.pitch).toBeCloseTo(84 * DEG);
  });

  it('never tips past 84 degrees', () => {
    const end = escapeLook(DONE, look, eyeAt(0.4, 0.3), PLACE);
    expect(end.pitch).toBeCloseTo(84 * DEG, 9);
  });

  it('is the player\'s own look where there is no skylight', () => {
    expect(escapeLook(DONE, look, eye, null)).toEqual(look);
  });

  it('leaves the look it is given alone', () => {
    const given = { yaw: 0.4, pitch: -0.15 };
    escapeLook(DONE, given, eye, PLACE);
    expect(given).toEqual({ yaw: 0.4, pitch: -0.15 });
  });
});

describe('the time since the escape', () => {
  const look = { yaw: 0, pitch: 0 };
  const eye = eyeAt(0, 2);

  it('counts the frames while escaped, and starts over once that is left', () => {
    const up = new EscapeLookUp();
    expect(up.update(0.5, false, look, eye, PLACE)).toBe(look);
    const frame = () => up.update(1 / 60, true, look, eye, PLACE);
    for (let i = 0; i < 6; i++) frame();
    expect(frame().pitch).toBeGreaterThan(0);
    expect(up.seconds).toBeCloseTo(7 / 60);
    for (let i = 0; i < 200; i++) frame();
    expect(frame()).toEqual(escapeLook(RISEN, look, eye, PLACE));
    // A new game, a restart or the menu: the next look is exactly the input's again.
    expect(up.update(1 / 60, false, look, eye, PLACE)).toBe(look);
    expect(up.seconds).toBe(0);
    expect(frame()).toEqual(look);
  });
});

describe('the game', () => {
  /** `Game.render` over a game at the escape chamber, without its renderer, audio or screens. */
  function stage() {
    const sim = new Simulation();
    sim.roomManager.begin(NINE);
    const room = sim.rooms[NINE];
    Object.assign(sim.player.pos, { x: room.origin.x + 1, y: 0, z: room.origin.z + 2 });
    const game = Object.assign(Object.create(Game.prototype), {
      sim,
      state: 'playing',
      time: 0,
      input: { yaw: 0.3, pitch: -0.1, touch: false },
      adaptive: { sample: () => null },
      view: { render: vi.fn() },
      audio: { setListener: vi.fn() },
      ui: { update: vi.fn() },
      tutorial: { update: vi.fn() },
      touch: null,
      showDebug: false,
      settings: { showFps: false },
      escapeLook: new EscapeLookUp(),
    });
    const drawn = () => game.view.render.mock.lastCall[3];
    const frames = (seconds) => {
      for (let i = 0; i < Math.round(seconds * 60); i++) game.render(1, 1 / 60);
    };
    return { game, sim, room, drawn, frames };
  }

  it('draws the look up once escaped, on the way and behind the results', () => {
    const { game, sim, room, drawn, frames } = stage();
    frames(0.5);
    expect(drawn()).toEqual({ yaw: 0.3, pitch: -0.1 });
    sim.state = 'escaped';
    frames(1);
    expect(drawn().pitch).toBeGreaterThan(0.3);
    game.state = 'ended';
    frames(2);
    const eye = { x: sim.player.pos.x, y: PLAYER.eye, z: sim.player.pos.z };
    const end = escapeLook(RISEN, game.input, eye, skylightPlace(room));
    expect(drawn().pitch).toBeCloseTo(end.pitch, 9);
    expect(drawn().yaw).toBeCloseTo(end.yaw, 9);
    expect(drawn().eye.y).toBeCloseTo(room.h + 2.4 + ESCAPE_LOOK.past, 9);
    // The input's look and the listener's are the player's still.
    expect([game.input.yaw, game.input.pitch]).toEqual([0.3, -0.1]);
    expect(game.audio.setListener.mock.lastCall[1]).toBe(0.3);
  });

  it('gives the look back with a new game', () => {
    const { sim, drawn, frames } = stage();
    sim.state = 'escaped';
    frames(3);
    sim.newGame();
    frames(0.1);
    expect(drawn()).toEqual({ yaw: 0.3, pitch: -0.1 });
  });
});

describe('the camera once escaped', () => {
  it('stands still, however the last step was caught', () => {
    const sim = new Simulation();
    const player = sim.player;
    player.grounded = true;
    player.flags |= FLAG_WALKING;
    Object.assign(player.prevPos, { x: 0, y: 0, z: 1.1 });
    Object.assign(player.pos, { x: 0, y: 0, z: 1 });
    Object.assign(player.vel, { x: 0, y: 0, z: -6 });
    sim.state = 'escaped';
    const camera = new THREE.PerspectiveCamera(75, 16 / 9);
    camera.rotation.order = 'YXZ';
    const view = Object.assign(Object.create(SceneView.prototype), {
      sim,
      camera,
      shake: { update: () => ({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 }) },
      bobPhase: 0,
      bobAmount: 1,
      landDip: 0,
    });
    const frame = (alpha) => view.updateCamera(alpha, 1 / TICK_RATE, { yaw: 0, pitch: 80 * DEG });
    for (let i = 0; i < 120; i++) frame((i % 7) / 7);
    const still = camera.position.clone();
    const turned = camera.quaternion.clone();
    for (let i = 0; i < 30; i++) {
      frame((i % 5) / 5);
      expect(camera.position.distanceTo(still)).toBeLessThan(1e-4);
      expect(camera.quaternion.angleTo(turned)).toBeLessThan(1e-4);
    }
    expect(still.z).toBeCloseTo(1, 4);
    expect(still.y).toBeCloseTo(PLAYER.eye, 4);
  });
});
