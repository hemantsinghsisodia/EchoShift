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
});
