import { describe, it, expect } from 'vitest';
import { SPARK_RATE, sparkBudget } from '../src/render/LaserSparks.js';
import { createDoorSweepMaterial, createEnergyMaterial, createEnergyMaterials, doorSweepAmount, energyShared } from '../src/render/EnergyMaterials.js';
import { COLORS } from '../src/core/config.js';
import { Simulation } from '../src/core/Simulation.js';
import { createObjectView } from '../src/render/ObjectViews.js';
import { createGeometries } from '../src/render/Geometries.js';
import { createMaterials } from '../src/render/Materials.js';

describe('door sweep', () => {
  it('is invisible while the door rests and peaks mid-travel', () => {
    expect(doorSweepAmount(0)).toBe(0);
    expect(doorSweepAmount(1)).toBe(0);
    expect(doorSweepAmount(0.5)).toBeCloseTo(1, 10);
    expect(doorSweepAmount(0.25)).toBeGreaterThan(0.5);
    expect(doorSweepAmount(-3)).toBe(0);
    expect(doorSweepAmount(7)).toBe(0);
  });

  it('builds an additive, depth-write-free sweep material driven by progress and amount', () => {
    const m = createDoorSweepMaterial(COLORS.cyan);
    expect(m.transparent).toBe(true);
    expect(m.depthWrite).toBe(false);
    expect(m.uniforms.uProgress.value).toBe(0);
    expect(m.uniforms.uAmount.value).toBe(0);
  });

  it('dims with the lab power, so it does not light up a door passed in the blackout', () => {
    const door = new Simulation().rooms[7].exitDoor;
    const view = createObjectView(door, { mats: createMaterials(), geos: createGeometries() });
    const amountAt = (power) => {
      energyShared.uPower.value = power;
      door.openAmount = 0.5;
      view.update(0, 0, 1 / 60);
      return view.sweepMat.uniforms.uAmount.value;
    };
    try {
      const lit = amountAt(1);
      expect(lit).toBeCloseTo(doorSweepAmount(0.5), 10);
      // Squared, like the kit's screens: at the blackout's floor power the band all but goes out.
      expect(amountAt(0.3)).toBeCloseTo(lit * 0.09, 10);
      expect(amountAt(1)).toBeCloseTo(lit, 10);
    } finally {
      energyShared.uPower.value = 1;
    }
  });
});

describe('laser sparks', () => {
  it('spawns a whole number of sparks and carries the remainder', () => {
    let accum = 0;
    let total = 0;
    for (let i = 0; i < 60; i++) {
      const r = sparkBudget(accum, 1 / 60);
      accum = r.accum;
      total += r.count;
    }
    expect(total).toBe(SPARK_RATE);
    expect(accum).toBeLessThan(1);
  });

  it('caps a long stall so a hitch never dumps a burst of sparks', () => {
    const r = sparkBudget(0, 5);
    expect(r.count).toBeLessThanOrEqual(Math.ceil(0.1 * SPARK_RATE));
    expect(sparkBudget(0.5, -1).count).toBe(0);
  });
});

describe('laser emitters', () => {
  it('throws sparks from both ends in turn, even though most frames spawn at most one', () => {
    const laser = new Simulation().rooms.flatMap((r) => r.lasers)[0];
    const hits = [];
    const particles = { burst: (at) => hits.push(at.dir) };
    const view = createObjectView(laser, { mats: createMaterials(), geos: createGeometries(), particles });
    for (let i = 0; i < 600; i++) view.emitSparks(1 / 60);
    const left = hits.filter((d) => d === -1).length;
    expect(hits.length).toBeGreaterThan(60);
    expect(Math.abs(hits.length - 2 * left)).toBeLessThanOrEqual(1);
  });
});

describe('energy materials', () => {
  it('cores are opaque and flames are translucent soft columns', () => {
    const core = createEnergyMaterial(COLORS.red, { kind: 'core' });
    const flame = createEnergyMaterial(COLORS.red, { kind: 'flame' });
    expect(core.transparent).toBe(false);
    expect(core.depthWrite).toBe(true);
    expect(flame.transparent).toBe(true);
    expect(flame.depthWrite).toBe(false);
    expect(core.uniforms.uTime).toBe(flame.uniforms.uTime);
  });

  it('shares one lab-power uniform so a blackout dims every energy material', () => {
    const core = createEnergyMaterial(COLORS.red, { kind: 'core' });
    const flame = createEnergyMaterial(COLORS.green, { kind: 'flame' });
    expect(energyShared.uPower.value).toBe(1);
    expect(core.uniforms.uPower).toBe(energyShared.uPower);
    expect(flame.uniforms.uPower).toBe(energyShared.uPower);
  });

  it('exposes a core and a flame per state colour, all HDR hot (above the bloom threshold)', () => {
    const set = createEnergyMaterials(COLORS);
    expect(Object.keys(set).sort()).toEqual(['amber', 'blue', 'green', 'red']);
    for (const pair of Object.values(set)) {
      expect(pair.core.uniforms.uHot.value).toBeGreaterThan(2);
      expect(pair.flame.uniforms.uHot.value).toBeGreaterThan(2);
    }
  });
});
