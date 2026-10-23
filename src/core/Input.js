import { isTouchDevice } from './device.js';

const JUMP_BUFFER_MS = 130;
const STICK_DEAD = 0.3;
const STICK_SPRINT = 0.9;

/** Keyboard, pointer-lock mouse, and touch input. Produces an immutable snapshot per simulation tick. */
export class Input {
  constructor(element, settings) {
    this.element = element;
    this.settings = settings;
    this.touch = isTouchDevice();
    this.keys = new Set();
    this.yaw = 0;
    this.pitch = 0;
    this.jumpAt = -Infinity;
    this.interactQueued = false;
    this.swapQueued = false;
    this.freezeQueued = false;
    this.moveX = 0;
    this.moveY = 0;
    this.sprintHeld = false;
    this.locked = this.touch;
    this.enabled = false;
    this.handlers = { restart: null, lockChange: null, keyDown: null };

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    window.addEventListener('keydown', (e) => this.onKeyDown(e));
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
    document.addEventListener('mousemove', (e) => this.onMouseMove(e));
    document.addEventListener('pointerlockchange', () => {
      if (this.touch) return;
      this.locked = document.pointerLockElement === this.element;
      if (!this.locked) this.keys.clear();
      this.handlers.lockChange?.(this.locked);
    });
    document.addEventListener('mousedown', (e) => {
      if (this.locked && this.enabled && e.button === 0) this.interactQueued = true;
    });
  }

  requestLock() {
    if (this.touch) {
      this.locked = true;
      return;
    }
    try {
      const p = this.element.requestPointerLock();
      if (p && p.catch) p.catch(() => {});
    } catch {
      /* pointer lock can be refused right after an exit; the pause screen lets the user retry */
    }
  }

  exitLock() {
    if (this.touch) return;
    if (document.pointerLockElement) document.exitPointerLock();
  }

  /** Joystick axes in -1..1. Positive Y is forward. */
  setMove(x, y) {
    this.moveX = x;
    this.moveY = y;
  }

  setSprint(on) {
    this.sprintHeld = !!on;
  }

  addLook(dx, dy) {
    const touchScale = this.touch ? 2.2 : 1;
    const s = 0.0022 * (this.settings.sensitivity ?? 1) * touchScale;
    this.yaw -= dx * s;
    this.pitch -= dy * s;
    this.pitch = Math.max(-1.5, Math.min(1.5, this.pitch));
  }

  press(action) {
    if (action === 'jump') this.jumpAt = performance.now();
    if (action === 'interact') this.interactQueued = true;
    if (action === 'swap') this.swapQueued = true;
    if (action === 'freeze') this.freezeQueued = true;
    if (action === 'restart') this.handlers.restart?.();
  }

  onKeyDown(e) {
    if (e.repeat) {
      // F3 is the FPS overlay toggle everywhere; swallow its repeats so the browser's find bar never opens.
      if (e.code === 'F3' || (this.enabled && ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code))) e.preventDefault();
      return;
    }
    if (this.handlers.keyDown?.(e.code)) {
      e.preventDefault();
      return;
    }
    if (!this.enabled) return;
    if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
    this.keys.add(e.code);
    if (e.code === 'Space') this.jumpAt = performance.now();
    if (e.code === 'KeyE') this.interactQueued = true;
    if (e.code === 'KeyQ') this.swapQueued = true;
    if (e.code === 'KeyF') this.freezeQueued = true;
    if (e.code === 'KeyR') this.handlers.restart?.();
  }

  onMouseMove(e) {
    if (this.touch || !this.locked || !this.enabled) return;
    this.addLook(e.movementX, e.movementY);
  }

  setLook(yaw, pitch = 0) {
    this.yaw = yaw;
    this.pitch = pitch;
  }

  snapshot() {
    const k = this.keys;
    const jump = performance.now() - this.jumpAt < JUMP_BUFFER_MS;
    if (jump) this.jumpAt = -Infinity;
    const interact = this.interactQueued;
    const swap = !!this.swapQueued;
    const freeze = !!this.freezeQueued;
    this.interactQueued = false;
    this.swapQueued = false;
    this.freezeQueued = false;
    const stick = Math.hypot(this.moveX, this.moveY);
    return {
      forward: k.has('KeyW') || k.has('ArrowUp') || this.moveY > STICK_DEAD,
      back: k.has('KeyS') || k.has('ArrowDown') || this.moveY < -STICK_DEAD,
      left: k.has('KeyA') || k.has('ArrowLeft') || this.moveX < -STICK_DEAD,
      right: k.has('KeyD') || k.has('ArrowRight') || this.moveX > STICK_DEAD,
      sprint: k.has('ShiftLeft') || k.has('ShiftRight') || this.sprintHeld || stick > STICK_SPRINT,
      jump,
      interact,
      swap,
      freeze,
      yaw: this.yaw,
      pitch: this.pitch,
    };
  }
}

export function idleInput(yaw = 0, pitch = 0) {
  return { forward: false, back: false, left: false, right: false, sprint: false, jump: false, interact: false, swap: false, freeze: false, yaw, pitch };
}
