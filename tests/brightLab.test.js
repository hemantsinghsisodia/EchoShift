import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { KINDS } from '../src/render/LabSurfaces.js';

const dirSize = (dir) => fs.readdirSync(dir).reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0);

describe('surface textures', () => {
  it('ships every surface map it loads, and no unused ones', () => {
    expect(Object.keys(KINDS).sort()).toEqual(['ceiling', 'floor', 'wall']);
    for (const [kind, maps] of Object.entries(KINDS)) {
      expect(maps, kind).toEqual(['albedo', 'normal', 'orm']);
      for (const map of maps) {
        for (const size of ['1k', '512']) {
          const file = `public/textures/${kind}_${map}_${size}.webp`;
          expect(fs.existsSync(file), file).toBe(true);
        }
      }
    }
    expect(fs.readdirSync('public/textures').filter((f) => f.includes('emissive'))).toEqual([]);
    expect(dirSize('public/textures') + dirSize('public/models')).toBeLessThan(3 * 1024 * 1024);
  });
});
