// Bakes the lab's light into public/light/lab_light.bin: node tools/bake_light.mjs
// Run it after any change to a room's walls, benches, floors, size or lamps (a test says when).
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { Simulation } from '../src/core/Simulation.js';
import { bakeLight } from '../src/render/LightBake.js';
import { encodeLight, lightFingerprint, lightScene } from '../src/render/LightFile.js';

const out = fileURLToPath(new URL('../public/light/lab_light.bin', import.meta.url));
const started = performance.now();
const seconds = () => ((performance.now() - started) / 1000).toFixed(1);
const verbose = process.argv.includes('--verbose');

const sim = new Simulation();
const map = bakeLight(lightScene(sim.rooms, sim.corridors), { log: (line) => verbose && console.log(`${seconds()} s  ${line}`) });
const bytes = encodeLight(map, lightFingerprint(sim.rooms, sim.corridors), (planes) => deflateSync(planes, { level: 9 }));
mkdirSync(fileURLToPath(new URL('../public/light', import.meta.url)), { recursive: true });
writeFileSync(out, bytes);
console.log(`${map.width} x ${map.height} texels of ${map.texel} m, ${(bytes.length / 1024).toFixed(0)} KB, ${seconds()} s -> ${out}`);
