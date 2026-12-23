export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;

export const CYCLE_SECONDS = 15;
export const CYCLE_TICKS = CYCLE_SECONDS * TICK_RATE;
/** Record one echo frame every N simulation ticks (60 Hz / 2 = 30 Hz). */
export const RECORD_EVERY = 2;

export const PLAYER = {
  radius: 0.35,
  height: 1.8,
  eye: 1.6,
  walkSpeed: 4.2,
  sprintSpeed: 7.0,
  jumpVelocity: 6.4,
  gravity: 18,
  stepHeight: 0.35,
  groundAccel: 40,
  airAccel: 8,
  strideLength: 2.1,
};

export const ECHO_RADIUS = 0.3;
export const ECHO_SPAWN_TICKS = 24;
export const ECHO_COLLAPSE_TICKS = 30;
export const PARADOX_TICKS = 3;

export const INTERACT_RANGE = 2.2;
export const INTERACT_ANGLE = 0.6;
export const ECHO_INTERACT_SLACK = 0.4;

export const KILL_Y = -3;
export const DEATH_DELAY_TICKS = 36;

export const DOOR_BLOCK_THRESHOLD = 0.85;
export const CORRIDOR_LENGTH = 4;
export const DOOR_WIDTH = 2.4;
export const WALL_THICKNESS = 0.4;

/** Frame flag marking a discontinuity (a swap): replay jumps instead of interpolating. */
export const FLAG_BLINK = 16;

export const ABILITIES = {
  swapRange: 10,
  swapCooldown: 3,
  freezeRange: 12,
  freezeDuration: 5,
  freezeCooldown: 8,
  targetAngle: 0.3,
  eyeHeight: 1.5,
  targetHeight: 1.1,
};

export const PARADOX_COST = { swap: 4, freeze: 3, sacrifice: 5, collapse: 6 };

export const COLORS = {
  blue: 0x2a6cff,
  green: 0x27ff8a,
  red: 0xff2a3a,
  white: 0xeef6ff,
  /** The objective: exit doors and energy nodes ready to charge. */
  amber: 0xffb020,
  purple: 0xa55bff,
  cyan: 0x5fe3ff,
};

export const TIMELINE = {
  sectionTicks: 2 * TICK_RATE,
  cursorStepTicks: 0.5 * TICK_RATE,
};

export const TIMELINE_COST = {
  delete: 5,
  freeze: 3,
  reverse: 6,
  restart: 6,
};

export const CORRUPTION = {
  baseChance: 0.02,
  paradoxChance: 0.003,
  stareTicks: 1.5 * TICK_RATE,
  pauseTicks: 0.5 * TICK_RATE,
  earlyTicks: TICK_RATE,
  visualTicks: 0.75 * TICK_RATE,
};

export const HUNTER = {
  speed: 2.2,
  radius: 0.45,
  height: 1.4,
  echoHearingScale: 12,
  playerWalkRange: 3,
  playerSprintRange: 8,
  targetLockTicks: TICK_RATE,
  lostTargetTicks: 3 * TICK_RATE,
  stuckTicks: 1.5 * TICK_RATE,
  catchDistance: 0.8,
};
