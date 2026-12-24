import { describe, it, expect } from 'vitest';
import { HunterPose, LOST_OPEN, LOST_TICKS, LUNGE, openForClearance, reachAt } from '../src/render/HunterPose.js';

/** As much of a Hunter as its pose reads: at the origin, its patrol's first leg toward -Z. */
function fakeHunter(patch = {}) {
  return {
    spawn: { x: 0, z: 0 },
    pos: { x: 0, z: 0 },
    prevPos: { x: 0, z: 0 },
    patrol: [{ x: 0, z: 0 }, { x: 0, z: -7 }],
    target: null,
    lostTicks: 0,
    ...patch,
  };
}

const east = { pos: { x: 4, z: 0 } };
const EAST = -Math.PI / 2;

/** `seconds` at `hz` steps a second; returns what each step left. */
function run(pose, seconds, { hz = 60, clearance, each } = {}) {
  const out = [];
  const steps = Math.round(seconds * hz);
  for (let i = 0; i < steps; i++) {
    each?.(i);
    pose.update(1 / hz, { clearance });
    out.push({ t: (i + 1) / hz, open: pose.open, heat: pose.heat, twitch: pose.twitch, yaw: pose.yaw, lunge: pose.lunge });
  }
  return out;
}

const at = (frames, t) => frames.find((f) => f.t >= t - 1e-9);
const range = (values) => [Math.min(...values), Math.max(...values)];

/** A pose that has been hunting for a second. */
function hunting(patch = {}) {
  const hunter = fakeHunter({ target: east, ...patch });
  const pose = new HunterPose(hunter);
  run(pose, 1);
  return { hunter, pose };
}

describe('HunterPose', () => {
  it('is closed on patrol, breathing 2 to 3% open, with a slow red pulse', () => {
    const pose = new HunterPose(fakeHunter());
    const frames = run(pose, 8);
    const [shut, wide] = range(frames.map((f) => f.open));
    expect(shut).toBeGreaterThanOrEqual(0.012);
    expect(wide).toBeLessThanOrEqual(0.031);
    expect(wide - shut).toBeGreaterThan(0.012);
    const [dim, bright] = range(frames.map((f) => f.heat));
    expect(dim).toBeGreaterThan(0.18);
    expect(bright).toBeLessThan(0.42);
    expect(bright - dim).toBeGreaterThan(0.1);
    expect(frames.every((f) => f.twitch === 0 && f.lunge === 0)).toBe(true);
  });

  it('turns to the way it walks in about 0.4 s', () => {
    const hunter = fakeHunter();
    const pose = new HunterPose(hunter);
    expect(pose.yaw).toBeCloseTo(0, 6);
    hunter.pos = { x: 2.2 / 60, z: 0 };
    const frames = run(pose, 1.2);
    expect(Math.abs(at(frames, 0.15).yaw)).toBeLessThan(Math.abs(EAST) * 0.7);
    expect(at(frames, 0.42).yaw).toBeLessThan(EAST * 0.88);
    expect(pose.yaw).toBeCloseTo(EAST, 2);
  });

  it('snaps open with a small overshoot when it hears someone, white hot, and turns to them', () => {
    const hunter = fakeHunter();
    const pose = new HunterPose(hunter);
    run(pose, 1);
    hunter.target = east;
    const frames = run(pose, 1);
    expect(at(frames, 0.08).open).toBeLessThan(0.9);
    expect(at(frames, 0.19).open).toBeGreaterThanOrEqual(0.9);
    const peak = Math.max(...frames.map((f) => f.open));
    expect(peak).toBeGreaterThan(1.02);
    expect(peak).toBeLessThan(1.08);
    expect(pose.open).toBeCloseTo(1, 6);
    expect(at(frames, 0.2).heat).toBeGreaterThan(0.9);
    expect(Math.abs(at(frames, 0.16).yaw - EAST)).toBeLessThan(Math.abs(EAST) * 0.11);
  });

  it('falls half open when the noise stops, red, flickering, with jerks of 3 to 8%', () => {
    const { hunter, pose } = hunting();
    hunter.lostTicks = LOST_TICKS;
    const frames = run(pose, 3);
    expect(Math.abs(at(frames, 0.55).open - at(frames, 0.55).twitch - LOST_OPEN)).toBeLessThan(0.07);
    const settled = frames.filter((f) => f.t > 0.7);
    for (const f of settled) expect(Math.abs(f.open - LOST_OPEN)).toBeLessThanOrEqual(0.081);
    const jerks = settled.map((f) => Math.abs(f.twitch)).filter((j) => j > 0);
    expect(Math.max(...jerks)).toBeGreaterThan(0.03);
    expect(Math.max(...jerks)).toBeLessThanOrEqual(0.08);
    expect(jerks.length).toBeLessThan(settled.length * 0.7);
    const [dim, bright] = range(settled.map((f) => f.heat));
    expect(bright).toBeLessThan(0.8);
    expect(bright - dim).toBeGreaterThan(0.1);
  });

  it('does not move a blade while a target is only briefly silent', () => {
    const { hunter, pose } = hunting();
    const frames = run(pose, 2, { each: (i) => (hunter.lostTicks = i % 6) });
    for (const f of frames) expect(f.open).toBeCloseTo(1, 6);
  });

  it('slams shut on a catch and stays shut, whatever it still hears, with a flash and a short lunge', () => {
    const { pose } = hunting();
    pose.strike();
    expect(pose.heat).toBeGreaterThan(1.2);
    const frames = run(pose, 1.6);
    expect(at(frames, 0.11).open).toBeLessThanOrEqual(0.1);
    for (const f of frames) if (f.t > 0.12 && f.t < 0.7) expect(f.open).toBeLessThanOrEqual(0.001);
    expect(at(frames, 0.5).heat).toBeLessThan(0.7);
    const jab = Math.max(...frames.map((f) => f.lunge));
    expect(jab).toBeGreaterThan(0.08);
    expect(jab).toBeLessThanOrEqual(LUNGE);
    expect(at(frames, 0.4).lunge).toBe(0);
    expect(pose.open).toBeCloseTo(1, 3);
  });

  it('is closed and facing its patrol again at once after a reset', () => {
    const { hunter, pose } = hunting();
    pose.strike();
    run(pose, 0.05);
    hunter.target = null;
    pose.reset();
    expect(pose.open).toBeLessThanOrEqual(0.03);
    expect(pose.yaw).toBeCloseTo(0, 6);
    expect(pose.lunge).toBe(0);
    const frames = run(pose, 1);
    for (const f of frames) expect(f.open).toBeLessThanOrEqual(0.031);
  });

  it('ends in the same pose at 30 and at 120 steps a second', () => {
    const [slow, fast] = [30, 120].map((hz) => {
      const hunter = fakeHunter();
      const pose = new HunterPose(hunter);
      run(pose, 1, { hz });
      hunter.target = east;
      run(pose, 0.2, { hz });
      hunter.lostTicks = LOST_TICKS;
      run(pose, 0.4, { hz });
      return pose;
    });
    expect(Math.abs(slow.open - fast.open)).toBeLessThan(0.02);
    expect(Math.abs(slow.heat - fast.heat)).toBeLessThan(0.02);
    expect(Math.abs(slow.yaw - fast.yaw)).toBeLessThan(0.02 * Math.PI);
  });

  it('changes nothing in a step of no time', () => {
    const { hunter, pose } = hunting();
    hunter.target = null;
    const before = JSON.stringify([pose.open, pose.heat, pose.yaw, pose.time, pose.hover, pose.state]);
    pose.update(0, { clearance: 0.3 });
    expect(JSON.stringify([pose.open, pose.heat, pose.yaw, pose.time, pose.hover, pose.state])).toBe(before);
  });

  it('gives an opening for a clearance that stays inside it', () => {
    for (let c = 0.45; c <= 1.0001; c += 0.005) expect(reachAt(openForClearance(c)), `at ${c.toFixed(3)}`).toBeLessThanOrEqual(c);
    expect(openForClearance(0.45)).toBeGreaterThan(0.3);
    expect(openForClearance(1)).toBeGreaterThanOrEqual(1.08);
    expect(openForClearance(0.1)).toBe(0);
  });

  it('never opens further than there is room for, not even in the snap, and draws in as a wall comes near', () => {
    const hunter = fakeHunter({ target: east });
    const pose = new HunterPose(hunter);
    for (const f of run(pose, 1, { clearance: 0.5 })) expect(reachAt(f.open)).toBeLessThanOrEqual(0.5);
    expect(reachAt(pose.open)).toBeGreaterThan(0.45);
    run(pose, 1);
    expect(pose.open).toBeCloseTo(1, 3);
    let clearance = 0.9;
    for (let i = 0; i < 60; i++) {
      clearance = Math.max(0.45, clearance - 2.2 / 60);
      pose.update(1 / 60, { clearance });
      expect(reachAt(pose.open)).toBeLessThanOrEqual(clearance);
    }
  });
});
