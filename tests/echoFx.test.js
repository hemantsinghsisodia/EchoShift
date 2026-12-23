import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { EchoFx, fxBudget } from '../src/echo/EchoFx.js';
import { echoLook } from '../src/echo/EchoMaterial.js';

describe('echo hologram effects', () => {
  it('uses fewer motes on touch quality', () => {
    expect(fxBudget('low')).toEqual({ particles: 12 });
    expect(fxBudget('high')).toEqual({ particles: 24 });
    const low = new EchoFx(new THREE.Group(), echoLook(1), 'low');
    const high = new EchoFx(new THREE.Group(), echoLook(1), 'high');
    expect(low.motes).toHaveLength(12);
    expect(high.motes).toHaveLength(24);
    low.dispose();
    high.dispose();
  });

  it('takes its floor pool away while the Echo is in the air', () => {
    const group = new THREE.Group();
    const fx = new EchoFx(group, echoLook(1), 'high');
    const pool = group.getObjectByName('echoFloor').material.uniforms.uOpacity;
    const run = (grounded) => {
      for (let i = 0; i < 30; i++) fx.update({ dt: 1 / 60, frozen: false, dissolve: 1, time: i / 60, grounded });
    };
    run(true);
    expect(pool.value).toBe(1);
    run(false);
    expect(pool.value).toBe(0);
    run(true);
    expect(pool.value).toBe(1);
    fx.dispose();
  });
});
