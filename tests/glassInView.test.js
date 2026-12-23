import { describe, it, expect } from 'vitest';
import { Simulation } from '../src/core/Simulation.js';
import { glassInView } from '../src/render/SceneView.js';

describe('refractive glass visibility', () => {
  const setup = () => {
    const { rooms } = new Simulation();
    const glassRoom = rooms.findIndex((r) => r.geometry.glass.length > 0);
    return { rooms, g: glassRoom };
  };

  it('is drawn in the glass room and nowhere else while the doors are shut', () => {
    const { rooms, g } = setup();
    for (let i = 0; i < rooms.length; i++) expect(glassInView(rooms, i), `room ${i + 1}`).toBe(i === g);
  });

  it('is drawn from the room before while the door into the glass room is not fully closed', () => {
    const { rooms, g } = setup();
    rooms[g - 1].exitDoor.openAmount = 0.01;
    expect(glassInView(rooms, g - 1)).toBe(true);
    rooms[g - 1].exitDoor.openAmount = 0;
    // The glass room's own exit leads away from the glass: it says nothing about the view from the room before.
    rooms[g].exitDoor.openAmount = 1;
    expect(glassInView(rooms, g - 1)).toBe(false);
  });

  it('is drawn from the room after while the glass room\'s exit is not fully closed', () => {
    const { rooms, g } = setup();
    rooms[g].exitDoor.openAmount = 0.5;
    expect(glassInView(rooms, g + 1)).toBe(true);
    rooms[g].exitDoor.openAmount = 0;
    rooms[g + 1].exitDoor.openAmount = 1;
    expect(glassInView(rooms, g + 1)).toBe(false);
  });

  it('ignores open doors two rooms away', () => {
    const { rooms, g } = setup();
    for (const r of rooms) if (r.exitDoor) r.exitDoor.openAmount = 1;
    expect(glassInView(rooms, g - 2)).toBe(false);
    expect(glassInView(rooms, g + 2)).toBe(false);
    expect(glassInView(rooms, rooms.length - 1)).toBe(false);
  });
});
