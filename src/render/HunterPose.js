/**
 * What the Hunter's body does, worked out from what the simulated Hunter is doing: how far the blades are open, how
 * hot it glows, which way it faces. No Three.js here; HunterView applies it to the model.
 */

/** Ticks a target must have been silent before the blades fall back: shorter gaps in its noise change nothing. */
export const LOST_TICKS = 12;
/** How far open while searching. Under 0.4, short of where the shutters cut deepest through the rear blades. */
export const LOST_OPEN = 0.36;
const PATROL_OPEN = 0.022;
const BREATH = 0.008;
/** The strike: the blades slam shut in this long, then stay shut for this long. */
export const CATCH_SHUT = 0.105;
export const CATCH_HOLD = 0.6;
/** How far it jabs forward on a catch (m). */
export const LUNGE = 0.12;

const PATROL_HEAT = 0.3;
const LOST_HEAT = 0.58;
const FLASH_HEAT = 1.5;

/** Seconds each blade movement takes; with its easing it is 90% of the way in the time the design asks. */
const SECONDS = { patrol: 0.5, hunt: 0.5, lost: 0.62, catch: CATCH_SHUT };
/** Seconds to turn 90% of the way to a new heading. */
const TURN = { patrol: 0.4, hunt: 0.15, lost: 0.4, catch: 0.4 };
const HEAT_SECONDS = 0.15;
/** A catch's flash fades slower, long enough to be seen. */
const FLASH_SECONDS = 0.35;
/** How fast the blades may open again once there is room (share of the whole swing per second). */
const RELEASE = 4;

/**
 * The furthest any part of the model is from its own vertical axis (m), by how far open: measured from hunter.glb as
 * the view poses it, taking the worst of everything up to that opening. tests/hunterView.test.js holds it to the model.
 */
const REACH = [
  [0, 0.233],
  [0.05, 0.233],
  [0.1, 0.237],
  [0.15, 0.263],
  [0.2, 0.302],
  [0.25, 0.34],
  [0.3, 0.379],
  [0.35, 0.419],
  [0.4, 0.458],
  [0.45, 0.495],
  [0.5, 0.531],
  [0.55, 0.565],
  [0.6, 0.596],
  [0.65, 0.625],
  [0.7, 0.648],
  [0.75, 0.667],
  [0.8, 0.679],
  [0.85, 0.687],
  [0.9, 0.688],
  [1.1, 0.688],
];

export function reachAt(open) {
  let i = 1;
  while (i < REACH.length - 1 && REACH[i][0] < open) i++;
  const [a, ra] = REACH[i - 1];
  const [b, rb] = REACH[i];
  return ra + (rb - ra) * Math.min(1, Math.max(0, (open - a) / (b - a)));
}

/** The most the blades may be open with nothing solid within `clearance` metres of the axis. */
export function openForClearance(clearance) {
  const last = REACH[REACH.length - 1];
  if (clearance >= last[1]) return last[0];
  if (clearance <= REACH[0][1]) return 0;
  let i = 1;
  while (REACH[i][1] < clearance) i++;
  const [a, ra] = REACH[i - 1];
  const [b, rb] = REACH[i];
  // A hair inside, so that reading the reach back never comes out above what was asked for.
  return a + (b - a) * ((clearance - ra) / (rb - ra)) * (1 - 1e-9);
}

/** Past the mark and back: 90% of the way at a third of the time, about 5% over at two thirds. */
const snap = (u) => 1 + 2.2 * (u - 1) ** 3 + 1.2 * (u - 1) ** 2;
const gentle = (u) => u * u * (3 - 2 * u);
const slam = (u) => u * u;
const EASE = { patrol: gentle, hunt: snap, lost: gentle, catch: slam };

const hash = (n) => {
  const v = Math.sin(n * 91.345) * 47453.21;
  return v - Math.floor(v);
};

/** Irregular jerks of 3 to 8% of the swing, `t` seconds into the search. */
function twitchAt(t) {
  const slot = Math.floor(t / 0.21);
  if (hash(slot + 1) < 0.35) return 0;
  const f = t / 0.21 - slot;
  if (f >= 0.6) return 0;
  const size = 0.03 + 0.05 * hash(slot + 1.5);
  return (hash(slot + 1.7) < 0.5 ? -size : size) * Math.sin((Math.PI * f) / 0.6);
}

/** `a` turned toward `b` by the share `k`, the short way round. */
function turnToward(a, b, k) {
  const gap = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + gap * k;
}

const heading = (dx, dz) => Math.atan2(-dx, -dz);
const share = (dt, seconds) => 1 - Math.exp((-Math.LN10 * dt) / seconds);

export class HunterPose {
  constructor(hunter) {
    this.hunter = hunter;
    this.time = 0;
    this.facing = 0;
    this.reset();
  }

  /** Back to the closed patrol pose, facing from the spawn point to the first leg of the patrol, at once. */
  reset() {
    const h = this.hunter;
    const from = h.spawn ?? h.pos;
    const next = h.patrol?.find((p) => Math.hypot(p.x - from.x, p.z - from.z) > 0.3);
    if (next) this.facing = heading(next.x - from.x, next.z - from.z);
    this.goal = this.facing;
    this.state = 'patrol';
    this.since = 0;
    this.strikeLeft = 0;
    this.base = PATROL_OPEN;
    this.from = PATROL_OPEN;
    this.limit = 1;
    this.open = PATROL_OPEN;
    this.heat = PATROL_HEAT;
    this.twitch = 0;
    this.yaw = this.facing;
    this.hover = 0;
    this.lunge = 0;
  }

  /** It has just caught something. */
  strike() {
    this.strikeLeft = CATCH_SHUT + CATCH_HOLD;
    this.enter('catch');
    this.heat = FLASH_HEAT;
  }

  enter(state) {
    this.state = state;
    this.since = 0;
    this.from = this.base;
  }

  wanted() {
    if (this.strikeLeft > 1e-9) return 'catch';
    const h = this.hunter;
    if (!h.target) return 'patrol';
    return h.lostTicks >= LOST_TICKS ? 'lost' : 'hunt';
  }

  /** `clearance`: how far the nearest solid thing is from the axis, at the blades' height (m). */
  update(dt, { clearance = Infinity } = {}) {
    if (!(dt > 0)) return;
    const h = this.hunter;
    const state = this.wanted();
    if (state !== this.state) this.enter(state);
    this.time += dt;
    this.since += dt;
    this.strikeLeft = Math.max(0, this.strikeLeft - dt);

    let target = 0;
    if (state === 'patrol') target = PATROL_OPEN + BREATH * Math.sin((this.time * Math.PI * 2) / 3.2);
    else if (state === 'hunt') target = 1;
    else if (state === 'lost') target = LOST_OPEN;
    const u = Math.min(1, this.since / SECONDS[state]);
    this.base = this.from + (target - this.from) * EASE[state](u);
    this.twitch = state === 'lost' ? twitchAt(this.since) : 0;

    this.lunge = state === 'catch' && this.since < 0.28 ? LUNGE * Math.sin((Math.PI * this.since) / 0.28) : 0;
    const allowed = openForClearance(clearance - this.lunge);
    this.limit = allowed < this.limit ? allowed : Math.min(allowed, this.limit + RELEASE * dt);
    this.open = Math.min(Math.max(0, this.base + this.twitch), this.limit);

    let heat = PATROL_HEAT + 0.08 * Math.sin((this.time * Math.PI * 2) / 2.6);
    if (state === 'hunt') heat = 1;
    else if (state === 'lost') heat = LOST_HEAT + 0.16 * Math.sin(this.time * 23) * Math.sin(this.time * 7.3);
    else if (state === 'catch') heat = LOST_HEAT;
    this.heat += (heat - this.heat) * share(dt, state === 'catch' ? FLASH_SECONDS : HEAT_SECONDS);

    const dx = h.pos.x - h.prevPos.x;
    const dz = h.pos.z - h.prevPos.z;
    if (state === 'hunt') {
      const tx = h.target.pos.x - h.pos.x;
      const tz = h.target.pos.z - h.pos.z;
      if (tx * tx + tz * tz > 0.0025) this.goal = heading(tx, tz);
    } else if (state !== 'catch' && dx * dx + dz * dz > 1e-8) {
      this.goal = heading(dx, dz);
    }
    this.facing = turnToward(this.facing, this.goal, share(dt, TURN[state]));
    const sway = state === 'lost' ? 0.28 * Math.sin(this.since * 3.4) * Math.min(1, this.since * 2) : 0;
    this.yaw = this.facing + sway;

    this.hover = 0.03 * Math.sin(this.time * 2.1);
  }
}
