// The escape chamber beyond the main exit. Entering its centre ends the game.
export default {
  id: 9,
  kind: 'escape',
  name: 'ESCAPE CHAMBER',
  objective: 'Step into the light.',
  hint: '',
  w: 8,
  d: 8,
  h: 6,
  entranceX: 0,
  maxEchoes: 0,
  accent: 'white',
  decor: { theme: 'lab', skylight: { x: 0, z: 0, radius: 1.35 } },
  objects: [],
};
