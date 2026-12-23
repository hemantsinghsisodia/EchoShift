import * as THREE from 'three';

const POOL = 5;
const CURRENT_SLOTS = 3;

/** Fraction of a point light's energy kept at an anchor that also hosts a shadow-casting spot. */
const POINT_KEPT = 0.25;
/** Spot energy relative to the point light it takes over (the spot only lights its cone, so a little more). */
const SPOT_SHARE = 1.15;
/** Half-angle (radians) of the spot cone. Wide enough to cover a whole room from a 4-6m ceiling. */
const SPOT_ANGLE = 1.2;
const SPOT_PENUMBRA = 0.65;
/** How far the spot's aim point is pulled from straight down toward the room centre (0..1). */
const AIM_TOWARD_CENTRE = 0.55;

/** Ambient fill: white from the lamps above, warm bounce from the pale floor below. */
const HEMI_SKY = 0xffffff;
const HEMI_GROUND = 0xcfc8bc;
const HEMI_BASE = 1.0;

/**
 * A fixed pool of point lights that is re-anchored to the active room (and the next one),
 * so the light count - and therefore the compiled shaders - never change.
 *
 * On shadow tiers a second fixed pool of SpotLights (tier.shadows.count, decided at boot) takes
 * over the current room's primary ceiling anchors as shadow-casting key lights. The spot pool is
 * never resized after construction: switching tier live only toggles `castShadow` and the shadow
 * map size, so shaders recompile at most once per toggle and never on a room change. A tier that
 * asks for more shadow lights than the boot pool holds is clamped to the pool.
 */
export class LightRig {
  constructor(scene, tier = null) {
    this.scene = scene;
    this.hemi = new THREE.HemisphereLight(HEMI_SKY, HEMI_GROUND, HEMI_BASE);
    scene.add(this.hemi);
    this.lights = [];
    for (let i = 0; i < POOL; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 24, 1.7);
      scene.add(l);
      this.lights.push({ light: l, base: 0, gain: 1, color: new THREE.Color(), pos: new THREE.Vector3() });
    }
    this.spots = [];
    const spotCount = tier?.shadows.count ?? 0;
    for (let i = 0; i < spotCount; i++) {
      // distance 0 = no attenuation cutoff; the shadow camera far plane is fitted per room in assign().
      const l = new THREE.SpotLight(0xffffff, 0, 0, SPOT_ANGLE, SPOT_PENUMBRA, 1.7);
      l.shadow.bias = -0.0004;
      l.shadow.normalBias = 0.035;
      l.shadow.radius = 3;
      l.shadow.camera.near = 0.35;
      l.shadow.camera.far = 12;
      scene.add(l, l.target);
      this.spots.push({ light: l, base: 0, color: new THREE.Color(), pos: new THREE.Vector3(), point: -1, spot: true });
    }
    this.all = [...this.lights, ...this.spots];
    this.shadowCount = 0;
    this.applyTier(tier);
    this.mode = 'normal';
    this.power = 1;
    this.emergency = 0;
    this.baseIntensity = 14;
    this.lastTime = 0;
    this.red = new THREE.Color(1, 0.06, 0.08);
    this.centre = new THREE.Vector3();
    this.aim = new THREE.Vector3();
    this.axis = new THREE.Vector3();
  }

  /**
   * Live tier change: enable shadows on the first `tier.shadows.count` spots (up to the boot pool)
   * and resize their shadow maps. Returns the number of shadow-casting lights now active.
   */
  applyTier(tier) {
    const want = Math.min(tier?.shadows.count ?? 0, this.spots.length);
    const size = tier?.shadows.mapSize || 1024;
    this.spots.forEach((s, i) => {
      const cast = i < want;
      s.light.castShadow = cast;
      const shadow = s.light.shadow;
      if (shadow.mapSize.x !== size) {
        shadow.mapSize.set(size, size);
        shadow.map?.dispose();
        shadow.map = null;
      }
    });
    this.shadowCount = want;
    return want;
  }

  flicker(seconds = 0.3) {
    this.flickerUntil = this.lastTime + seconds;
  }

  assign(currentInfo, nextInfo) {
    const anchors = [];
    currentInfo?.lights.slice(0, CURRENT_SLOTS).forEach((l) => anchors.push(l));
    nextInfo?.lights.slice(0, POOL - anchors.length).forEach((l) => anchors.push(l));
    this.lights.forEach((slot, i) => {
      const a = anchors[i];
      if (a) {
        slot.pos.copy(a.pos);
        slot.color.copy(a.color);
        slot.gain = a.gain ?? 1;
        slot.base = this.baseIntensity * slot.gain;
      } else {
        slot.base = 0;
        slot.gain = 1;
      }
      slot.light.position.copy(slot.pos);
      slot.light.color.copy(slot.color);
    });
    this.assignSpots(currentInfo, Math.min(CURRENT_SLOTS, currentInfo?.lights.length ?? 0));
  }

  /** Hand the current room's primary anchors (nearest the room centre first, then the farthest apart) to the spot pool. */
  assignSpots(currentInfo, anchorCount) {
    for (const s of this.spots) {
      s.point = -1;
      s.base = 0;
    }
    if (!currentInfo || !anchorCount || !this.spots.length) return;
    const b = currentInfo.room.bounds;
    this.centre.set((b.minX + b.maxX) / 2, 0, (b.minZ + b.maxZ) / 2);
    const taken = [];
    this.spots.forEach((s) => {
      let best = -1;
      let bestScore = Infinity;
      for (let i = 0; i < anchorCount; i++) {
        if (taken.includes(i)) continue;
        const p = this.lights[i].pos;
        // First spot: closest to the centre. Later spots: farthest from those already placed.
        let score = Math.hypot(p.x - this.centre.x, p.z - this.centre.z);
        if (taken.length) {
          score = -Math.min(...taken.map((t) => Math.hypot(p.x - this.lights[t].pos.x, p.z - this.lights[t].pos.z)));
        }
        if (score < bestScore) {
          bestScore = score;
          best = i;
        }
      }
      if (best < 0) return;
      taken.push(best);
      const point = this.lights[best];
      s.point = best;
      s.pos.copy(point.pos);
      s.color.copy(point.color);
      s.base = this.baseIntensity * SPOT_SHARE * point.gain;
      point.base *= POINT_KEPT;
      const light = s.light;
      light.position.copy(s.pos);
      light.color.copy(s.color);
      this.aim.set(
        s.pos.x + (this.centre.x - s.pos.x) * AIM_TOWARD_CENTRE,
        0,
        s.pos.z + (this.centre.z - s.pos.z) * AIM_TOWARD_CENTRE,
      );
      light.target.position.copy(this.aim);
      light.target.updateMatrixWorld();
      // Fit the far plane to the room: the lamp is tilted, so the floor reaches well past its own height along the axis,
      // and three leaves anything beyond the plane unshadowed. Deepest room corner plus a little slack.
      const axis = this.axis.subVectors(this.aim, s.pos).normalize();
      let depth = 0;
      for (const x of [b.minX, b.maxX]) {
        for (const y of [0, currentInfo.room.h ?? s.pos.y]) {
          for (const z of [b.minZ, b.maxZ]) depth = Math.max(depth, (x - s.pos.x) * axis.x + (y - s.pos.y) * axis.y + (z - s.pos.z) * axis.z);
        }
      }
      light.shadow.camera.far = depth + 3;
      light.shadow.camera.updateProjectionMatrix();
    });
  }

  update(time) {
    this.lastTime = time;
    const glitch = time < (this.flickerUntil ?? 0) ? (Math.sin(time * 110) > 0.15 ? 1 : 0.1) : 1;
    const red = this.red;
    for (let i = 0; i < this.all.length; i++) {
      const s = this.all[i];
      const flicker = 0.96 + 0.04 * Math.sin(time * 13 + i * 7.1) * Math.sin(time * 3.3 + i);
      let intensity = s.base * this.power * flicker;
      s.light.color.copy(s.color);
      if (this.emergency > 0) {
        const pulse = 0.5 + 0.5 * Math.sin(time * 5 + (i % 2) * Math.PI);
        s.light.color.lerp(red, this.emergency);
        intensity = THREE.MathUtils.lerp(intensity, s.base * 0.9 * pulse * pulse + (s.spot ? (s.base > 0 ? 1.5 : 0) : 3), this.emergency);
      }
      intensity *= glitch;
      s.light.intensity = intensity;
    }
    // Almost no floor under the ambient: white walls turn any leftover light into a dim grey box instead of a blackout.
    this.hemi.intensity = HEMI_BASE * Math.max(0.02, this.power) * (1 - 0.6 * this.emergency);
  }
}
