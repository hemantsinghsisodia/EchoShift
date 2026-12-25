import * as THREE from 'three';
import { FOG_COLOR } from './Renderer.js';
import { energyShared } from './EnergyMaterials.js';
import { FADE, reactorDrive } from './ReactorView.js';

const DARK = 1.0;
/** Seconds for full power to come back in the escape chamber. Short: a sprinting player hits the exit (and its white fade) ~0.4 s after entering. */
const RELIEF = 0.6;

/**
 * Ending sequence visuals: the lab powers down (lights, neon, light cones fade), a beat of
 * darkness, then pulsing red emergency lighting with red fog and a sustained rumble. Once the player is
 * in the escape chamber, full power eases back in (white lamps, normal fog, no rumble).
 */
export class EndingFX {
  constructor({ lightRig, mats, scene, shake, coneMats, labEnv = null }) {
    this.labEnv = labEnv;
    this.lightRig = lightRig;
    this.mats = mats;
    this.scene = scene;
    this.shake = shake;
    this.coneMats = Object.values(coneMats);
    this.coneBase = this.coneMats.map((m) => m.uniforms.uIntensity.value);
    this.active = false;
    this.t = 0;
    /** 0..1: how far full power has come back around a player who reached the escape chamber. */
    this.relief = 0;
    /** Scratch for reactorDrive. */
    this.drive = {};
    this.fogBase = new THREE.Color(FOG_COLOR);
    this.fogRed = new THREE.Color(0x1c0306);
    this.neonRed = new THREE.Color(1.6, 0.08, 0.12);
    this.phase = 'idle';
  }

  start() {
    this.active = true;
    this.t = 0;
    this.relief = 0;
    this.phase = 'powerdown';
  }

  reset() {
    this.active = false;
    this.t = 0;
    this.relief = 0;
    this.phase = 'idle';
    this.apply(1, 0, 0);
  }

  /** surge: the reactor's (see reactorDrive), which holds its glow up while the lab's power fails. */
  apply(power, emergency, time, surge = 0) {
    this.lightRig.power = power;
    this.lightRig.emergency = emergency;
    for (const key of ['blue', 'blueDim', 'green', 'amber', 'purple', 'cyan', 'wireOn', 'wireOff']) {
      const m = this.mats[key];
      // Amber keeps only a trace: the door strips still guide the player without lighting up the blackout.
      m.color.copy(m.userData.baseColor).multiplyScalar(Math.max(key === 'amber' ? 0.1 : 0.3, power));
    }
    energyShared.uPower.value = Math.max(0.3, power);
    const neon = this.mats.neon;
    neon.color.copy(neon.userData.baseColor).multiplyScalar(Math.max(0.03, power));
    if (emergency > 0) {
      const pulse = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(time * 5), 2);
      neon.color.lerp(this.neonRed.clone().multiplyScalar(pulse), emergency);
    }
    this.coneMats.forEach((m, i) => {
      m.uniforms.uIntensity.value = this.coneBase[i] * Math.max(0.05, power) * (1 - 0.7 * emergency);
    });
    // The lamp faces and their reflection in the floor follow the strips: out with the power, red in the emergency.
    const lamp = this.mats.lamp;
    if (lamp) {
      lamp.color.copy(lamp.userData.baseColor).multiplyScalar(Math.max(0.01, power * power));
      if (emergency > 0) {
        const pulse = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(time * 5), 2);
        lamp.color.lerp(this.neonRed.clone().multiplyScalar(1.6 * pulse), emergency);
      }
    }
    if (this.mats.lab) {
      this.mats.lab.uLampGain.value = power * (1 - emergency);
      // The coloured glow keeps a trace in the blackout, like the strips and energy cores that throw it.
      this.mats.lab.uGlowLook.value.z = Math.max(0.3, power, surge);
      this.mats.lab.uGlowRise.value = surge;
    }
    // In a bright lab the reflections and the fog would light the blackout on their own: both follow the power.
    this.labEnv?.setPower(Math.max(0.02, power) * (1 - 0.6 * emergency));
    this.scene.fog.color.copy(this.fogBase).multiplyScalar(power).lerp(this.fogRed, emergency);
    this.scene.background.copy(this.scene.fog.color);
    this.shake.sustained = emergency * 0.22;
  }

  /**
   * elapsed: seconds of simulation time since the ending began (keeps FX in step with the sim).
   * inChamber: the current room is the escape chamber, so ease from the phase's lighting back to full power.
   */
  update(dt, time, elapsed = null, inChamber = false) {
    if (!this.active) return;
    this.t = elapsed ?? this.t + dt;
    const t = this.t;
    let power;
    let emergency = 0;
    if (t < FADE) {
      const k = t / FADE;
      const flick = k > 0.3 ? (Math.sin(time * 60) > 0.3 ? 1 : 0.4) : 1;
      power = (1 - k) * flick;
    } else if (t < FADE + DARK) {
      this.phase = 'dark';
      power = 0.02;
    } else {
      this.phase = 'emergency';
      power = 0.25;
      emergency = Math.min(1, (t - FADE - DARK) / 0.6);
    }
    if (inChamber) this.relief = Math.min(1, this.relief + dt / RELIEF);
    const back = THREE.MathUtils.smoothstep(this.relief, 0, 1);
    const surge = reactorDrive(t, this.drive).surge * (1 - this.relief);
    this.apply(THREE.MathUtils.lerp(power, 1, back), emergency * (1 - back), time, surge);
  }
}
