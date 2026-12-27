import { describe, it, expect } from 'vitest';
import { gpuName, isWindows, readGpu } from '../src/core/gpu.js';

describe('the graphics card name', () => {
  it.each([
    ['ANGLE (NVIDIA, NVIDIA GeForce RTX 4050 Laptop GPU (0x000028A1) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'NVIDIA GeForce RTX 4050 Laptop GPU'],
    ['ANGLE (Intel, Intel(R) UHD Graphics (0x00009BC4) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'Intel UHD Graphics'],
    ['ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'AMD Radeon Graphics'],
    ['ANGLE (NVIDIA GeForce GTX 1060 6GB Direct3D11 vs_5_0 ps_5_0)', 'NVIDIA GeForce GTX 1060 6GB'],
    ['ANGLE (NVIDIA, Vulkan 1.3.242 (NVIDIA GeForce RTX 3060 (0x00002503)), NVIDIA)', 'NVIDIA GeForce RTX 3060'],
    ['ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1080/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 390.12)', 'NVIDIA GeForce GTX 1080'],
    ['ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics 640, OpenGL 4.1)', 'Intel Iris Plus Graphics 640'],
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)', 'Apple M1'],
    ['ANGLE (NVIDIA, NVIDIA GeForce GTX 980 Direct3D11 vs_5_0 ps_5_0), or similar', 'NVIDIA GeForce GTX 980'],
    ['GeForce GTX 980/PCIe/SSE2, or similar', 'GeForce GTX 980'],
    ['Apple GPU', 'Apple GPU'],
    ['Mali-G78', 'Mali-G78'],
  ])('%s -> %s', (raw, name) => {
    expect(gpuName(raw)).toBe(name);
  });

  it('is empty when the browser hides it', () => {
    for (const raw of ['', undefined, null, 'WebKit WebGL', 'Generic Renderer', 'Mozilla', 'Unknown']) expect(gpuName(raw), String(raw)).toBe('');
  });

  it('is read unmasked where the browser allows it, plain where not, and empty when the context will not say', () => {
    const gl = (info) => ({
      RENDERER: 1,
      getExtension: () => info,
      getParameter: (p) => (p === 1 ? 'WebKit WebGL' : 'ANGLE (x, y, z)'),
    });
    expect(readGpu(gl({ UNMASKED_RENDERER_WEBGL: 2 }))).toBe('ANGLE (x, y, z)');
    expect(readGpu(gl(null))).toBe('WebKit WebGL');
    expect(
      readGpu({
        getExtension: () => {
          throw new Error('lost');
        },
      }),
    ).toBe('');
  });

  it('tells Windows from the user agent, and nothing where there is none', () => {
    expect(isWindows({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' })).toBe(true);
    expect(isWindows({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe(false);
    expect(isWindows({ userAgent: 'Mozilla/5.0 (Linux; Android 14)' })).toBe(false);
    expect(isWindows({})).toBe(false);
    expect(isWindows(null)).toBe(false);
  });
});
