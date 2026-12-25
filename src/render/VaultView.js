import * as THREE from 'three';
import { energyShared } from './EnergyMaterials.js';
import { kitMesh, merge, placed } from './ViewParts.js';

/**
 * A vault door's surround on both faces of the wall round a laser doorway (see tools/build_lab_kit.py): a frame, three
 * steel jaws with locking bolts and a strip of state. While the laser is on the jaws are shut round the opening; while
 * it is off they are back in the frame. That only repeats what the laser itself shows. Drawing only: nothing collides
 * with it, and nothing of it comes within the opening. A room has one when its config gives `decor.vault: { laser }`,
 * the id of the laser in the doorway.
 */
export const VAULT = {
  /** How far outside the laser's opening everything keeps (m), to its sides and over it. */
  margin: 0.04,
  /** Its outline: half its width, its height, and the cut of its upper corners (m). */
  half: 2.05,
  top: 4,
  chamfer: 0.4,
  /** The most it stands off a face of the wall (m). */
  depth: 0.22,
  /** How far each jaw slides back (m). */
  travel: 0.15,
  /** The opening the kit's parts are modelled round (m). */
  opening: { width: 2.4, height: 3.2 },
};

export const VAULT_PARTS = ['vault_frame', 'vault_jaw_side', 'vault_jaw_top', 'vault_strip_state'];

export const VAULT_MOVE = {
  /** Opening: a spring a little under critical damping (rad/s, ratio): home in about 0.3 s, a hair past, and settled. */
  open: { omega: 12, damping: 0.75 },
  /** Shutting: a slam. A steady pull brings the jaws home in `time` s, and they rebound once with `bounce` of the speed. */
  shut: { time: 0.3, bounce: 0.25 },
  /** The longest step of the motion (s), so that it runs the same at any frame rate. */
  step: 1 / 240,
};

const spec = (room) => room.cfg.decor?.vault;

/**
 * Where the vault is, room-local: the middle of the doorway (`x`, `z`), its `width` and `height`, which are the laser's,
 * and the two `faces` of the wall it is in, each with the turn (`ry`) that makes the kit's +z look out of it. Null in a
 * room without one.
 */
export function vaultPlace(room) {
  const vault = spec(room);
  if (!vault) return null;
  const { min, max } = room.byId[vault.laser].box;
  const middle = (min[2] + max[2]) / 2;
  // The wall the laser stands in: the piece that ends where the doorway begins.
  const wall = room.geometry.walls.find((w) => w.min[2] <= middle && w.max[2] >= middle && Math.abs(w.max[0] - min[0]) < 1e-6);
  const { x, z } = room.origin;
  return {
    x: (min[0] + max[0]) / 2 - x,
    z: middle - z,
    width: max[0] - min[0],
    height: max[1],
    faces: [{ z: wall.max[2] - z, ry: 0 }, { z: wall.min[2] - z, ry: Math.PI }],
  };
}

/** A copy of `geometry` with its right and left changed over, its triangles still facing out. */
function mirrored(geometry) {
  const out = geometry.clone().applyMatrix4(new THREE.Matrix4().makeScale(-1, 1, 1));
  const { index } = out;
  for (let i = 0; i < index.count; i += 3) {
    const second = index.getX(i + 1);
    index.setX(i + 1, index.getX(i + 2));
    index.setX(i + 2, second);
  }
  return out;
}

/** The strip's light: unlit like the lab's strips, and failing with the lab's power. */
function createStripMaterial() {
  const material = new THREE.MeshBasicMaterial();
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uPower = energyShared.uPower;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uPower;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= uPower;');
  };
  material.customProgramCacheKey = () => 'vault-strip';
  return material;
}

/** A room's vault: frame and jaws in the kit material (`ctx.kitMaterial`), and the strip in the state's colour. */
export class VaultView {
  constructor(sim, room, ctx) {
    this.sim = sim;
    this.room = room;
    this.mats = ctx.mats;
    /** The jaws move by the simulation's clock, so that a paused game leaves them still. */
    this.simTimed = true;
    this.laser = room.byId[spec(room).laser];

    const { x, z, faces } = vaultPlace(room);
    /** Both faces' copies of a part as one geometry; `pick` says which copy each face takes. */
    const both = (key, pick) =>
      ctx.kit.merged(`vault:${room.index}:${key}`, () => merge(faces.map((face, i) => placed(pick(i), { z: face.z - z, ry: face.ry }))));
    const part = (geometry) => {
      const mesh = kitMesh(ctx, geometry);
      mesh.castShadow = mesh.receiveShadow = true;
      return mesh;
    };
    const geo = (name) => ctx.kit.geometry(name);

    this.frame = part(both('frame', () => geo('vault_frame')));
    // The side jaw is modelled as the right-hand one. The far face is turned round, which changes its right and left
    // over, so each of the two takes the mirror image on one face.
    const other = ctx.kit.merged('vault:mirrored', () => mirrored(geo('vault_jaw_side')));
    this.right = part(both('right', (i) => (i ? other : geo('vault_jaw_side'))));
    this.left = part(both('left', (i) => (i ? geo('vault_jaw_side') : other)));
    this.top = part(both('top', () => geo('vault_jaw_top')));
    this.strip = new THREE.Mesh(both('strip', () => geo('vault_strip_state')), createStripMaterial());

    this.group = new THREE.Group();
    this.group.position.set(room.origin.x + x, 0, room.origin.z + z);
    this.group.add(this.frame, this.left, this.right, this.top, this.strip);
    this.snap();
    this.update(0, 1, 0);
  }

  /** Puts the jaws where the laser says, at rest. */
  snap() {
    /** How far back the jaws are (0 shut, 1 open), their speed (per s), and whether this slam has rebounded. */
    this.open = this.laser.active ? 0 : 1;
    this.speed = 0;
    this.rebounded = false;
    this.roomClock = this.room.clock;
  }

  /** `alpha` goes unused: `dt` is simulated time, which already runs as smoothly as the frames. */
  update(time, alpha, dt = 0) {
    // The room's clock starts again with a restart, and the jaws are where they belong at once.
    if (this.room.clock < this.roomClock) this.snap();
    this.roomClock = this.room.clock;
    const { step } = VAULT_MOVE;
    for (let left = dt; left > 1e-9; left -= step) this.advance(Math.min(left, step));
    this.pose();
    this.strip.material.color.copy(this.mats[this.laser.active ? 'red' : 'green'].userData.baseColor);
  }

  /** `dt` seconds of the jaws' movement. */
  advance(dt) {
    if (this.laser.active) {
      const { time, bounce } = VAULT_MOVE.shut;
      this.speed -= (2 / time ** 2) * dt;
      this.open += this.speed * dt;
      if (this.open > 0) return;
      // Home: one rebound off the stop, and never past it.
      this.speed = !this.rebounded && this.speed < -1 ? -bounce * this.speed : 0;
      this.rebounded = true;
      this.open = 0;
      return;
    }
    const { omega, damping } = VAULT_MOVE.open;
    this.rebounded = false;
    this.speed += (omega * omega * (1 - this.open) - 2 * damping * omega * this.speed) * dt;
    this.open += this.speed * dt;
    if (Math.abs(1 - this.open) < 1e-4 && Math.abs(this.speed) < 1e-2) {
      this.open = 1;
      this.speed = 0;
    } else if (this.open < 0) {
      this.open = 0;
      this.speed = 0;
    }
  }

  /** Sets the jaws `open` of the way back. */
  pose() {
    const back = this.open * VAULT.travel;
    this.left.position.x = -back;
    this.right.position.x = back;
    this.top.position.y = back;
  }

  dispose() {
    this.strip.material.dispose();
  }
}
