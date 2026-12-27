import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { loadEchoModel } from '../src/render/EchoModel.js';
import { loadHunterModel } from '../src/render/HunterModel.js';
import { loadLabKit } from '../src/render/LabDecor.js';
import { KINDS, loadLabSurfaces } from '../src/render/LabSurfaces.js';
import { loadLabLight } from '../src/render/LabLight.js';
import { Simulation } from '../src/core/Simulation.js';

afterEach(() => vi.restoreAllMocks());

describe('the loaders report how far they are', () => {
  it.each([
    ['Echo', loadEchoModel, false],
    ['Hunter', loadHunterModel, false],
    ['kit', loadLabKit, null],
  ])('the %s model, from its download', async (name, load, missing) => {
    vi.spyOn(GLTFLoader.prototype, 'load').mockImplementation((url, onLoad, onProgress, onError) => {
      onProgress?.({ loaded: 1, total: 4 });
      onProgress?.({ loaded: 4, total: 4 });
      onError(new Error('gone'));
    });
    const seen = [];
    expect(await load((f) => seen.push(f))).toBe(missing);
    expect(seen).toEqual([0.25, 1]);
  });

  it('the surfaces, by the maps that have arrived', async () => {
    vi.spyOn(THREE.TextureLoader.prototype, 'load').mockImplementation((url, onLoad) => queueMicrotask(() => onLoad(new THREE.Texture())));
    const maps = Object.values(KINDS).flat().length;
    const seen = [];
    const pack = await loadLabSurfaces('low', 2, (f) => seen.push(f));
    expect(pack).not.toBeNull();
    expect(seen).toEqual(Array.from({ length: maps }, (_, i) => (i + 1) / maps));
    // And as before without anyone to tell.
    expect(await loadLabSurfaces('low', 2)).not.toBeNull();
  });

  it('the baked light, step by step', async () => {
    const sim = new Simulation();
    const file = fs.readFileSync('public/light/lab_light.bin');
    const fetcher = async () => ({ ok: true, arrayBuffer: async () => file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) });
    const seen = [];
    expect(await loadLabLight(sim.rooms, sim.corridors, { fetcher, onProgress: (f) => seen.push(f) })).not.toBeNull();
    expect(seen).toEqual([0.3, 0.7, 1]);
  });
});
