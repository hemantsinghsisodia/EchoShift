import * as THREE from 'three';

/** The maps baked per surface by tools/bake_surfaces.py. */
export const KINDS = {
  floor: ['albedo', 'normal', 'orm'],
  wall: ['albedo', 'normal', 'orm'],
  ceiling: ['albedo', 'normal', 'orm'],
  // The walls' plates: their shader draws the seams, bevels and bolts, so the ceramic's colour is all they read.
  plate: ['albedo'],
};

let black = null;

function blackEmissive() {
  if (black) return black;
  black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  black.colorSpace = THREE.NoColorSpace;
  black.wrapS = black.wrapT = THREE.RepeatWrapping;
  black.needsUpdate = true;
  return black;
}

function loadTexture(url, srgb, anisotropy) {
  const loader = new THREE.TextureLoader();
  return new Promise((resolve, reject) => {
    loader.load(
      url,
      (tex) => {
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = anisotropy;
        tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        resolve(tex);
      },
      undefined,
      () => reject(new Error(url)),
    );
  });
}

/**
 * Loads the baked floor, wall, ceiling and plate sets. `quality` 'low' uses the 512 maps; `anisotropy` is the tier's filtering level
 * (8x on every surface map is a visible share of the frame on an integrated GPU, the grazing floor angles cost most).
 * Resolves to null if any file fails, so the flat panel materials stay in place. `onProgress(fraction)` counts the maps.
 */
export function loadLabSurfaces(quality = 'high', anisotropy = quality === 'low' ? 2 : 8, onProgress) {
  const size = quality === 'low' ? '512' : '1k';
  const base = import.meta.env.BASE_URL;
  const jobs = [];
  let arrived = 0;
  for (const [kind, maps] of Object.entries(KINDS)) {
    for (const map of maps) {
      const srgb = map === 'albedo';
      const url = `${base}textures/${kind}_${map}_${size}.webp`;
      jobs.push(
        loadTexture(url, srgb, anisotropy).then((tex) => {
          onProgress?.(++arrived / jobs.length);
          return [kind, map, tex];
        }),
      );
    }
  }
  return Promise.all(jobs)
    .then((loaded) => {
      const pack = {
        floor: { emissive: blackEmissive() },
        wall: { emissive: blackEmissive() },
        ceiling: { emissive: blackEmissive() },
        plate: { emissive: blackEmissive() },
      };
      for (const [kind, map, tex] of loaded) pack[kind][map] = tex;
      return pack;
    })
    .catch(() => null);
}
