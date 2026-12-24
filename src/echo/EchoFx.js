import * as THREE from 'three';
import { NO_REFLECTION_LAYER } from '../render/FloorReflector.js';

let sprite = null;

/** A soft round dot, made once and shared: a bare point is drawn as a square. */
function moteSprite() {
  if (sprite) return sprite;
  const size = 16;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) / (size / 2);
      data.set([255, 255, 255, Math.round(255 * Math.max(0, Math.min(1, (1 - r) * 2.2)))], (y * size + x) * 4);
    }
  }
  sprite = new THREE.DataTexture(data, size, size);
  sprite.magFilter = THREE.LinearFilter;
  sprite.minFilter = THREE.LinearFilter;
  sprite.needsUpdate = true;
  return sprite;
}

/** Extra draw-call budget. Touch quality uses fewer motes. */
export function fxBudget(quality) {
  return { particles: quality === 'low' ? 12 : 24 };
}

/**
 * Hologram extras for one Echo: a soft glow on the floor under its feet and rising projector
 * motes. Both are skipped for the timeline ghost.
 */
export class EchoFx {
  constructor(group, look, quality = 'high', preview = false) {
    this.group = group;
    this.preview = preview;
    this.budget = fxBudget(quality);
    this.floor = null;
    this.points = null;
    this.ground = 1;
    if (preview) return;
    this._buildFloor(look);
    this._buildParticles(look);
  }

  update({ dt, frozen, dissolve, time, grounded = true }) {
    if (this.preview) return;
    this._stepParticles(dt, dissolve, frozen);
    // The pool belongs to the floor: it goes while the Echo is in the air, rather than floating along under its feet.
    this.ground = THREE.MathUtils.clamp(this.ground + (grounded ? dt : -dt) * 10, 0, 1);
    const floor = this.floor.material.uniforms;
    floor.uOpacity.value = dissolve * this.ground;
    floor.uRing.value = 0.8 + (frozen ? 0 : 0.03 * Math.sin(time * 2.4));
  }

  dispose() {
    this.points?.geometry.dispose();
    this.points?.material.dispose();
    this.floor?.geometry.dispose();
    this.floor?.material.dispose();
  }

  /** A soft blue pool under the feet with a faint hairline ring in it. It also grounds the figure where nothing casts shadows. */
  _buildFloor(look) {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uGlow: { value: look.base.clone().lerp(look.line, 0.35) },
        uLine: { value: look.line.clone() },
        uRing: { value: 0.8 },
        uOpacity: { value: 0 },
      },
      vertexShader: `
        varying vec2 vAt;
        void main() {
          vAt = uv * 2.0 - 1.0;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uGlow;
        uniform vec3 uLine;
        uniform float uRing;
        uniform float uOpacity;
        varying vec2 vAt;
        void main() {
          float r = length(vAt);
          float pool = 0.68 * (1.0 - smoothstep(0.0, 0.95, r));
          float thin = max(fwidth(r), 0.008);
          float ring = 0.3 * (1.0 - smoothstep(thin * 0.4, thin * 1.4, abs(r - uRing)));
          float a = (pool + ring * (1.0 - pool)) * uOpacity;
          if (a < 0.004) discard;
          gl_FragColor = vec4(mix(uGlow, uLine, ring), a);
        }
      `,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.2), mat);
    this.floor.name = 'echoFloor';
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.position.y = 0.015;
    this.group.add(this.floor);
  }

  _buildParticles(look) {
    const count = this.budget.particles;
    const positions = new Float32Array(count * 3);
    this.motes = [];
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2;
      const rad = 0.25 + (i % 5) * 0.06;
      const y = (i / count) * 1.6;
      positions[i * 3] = Math.cos(ang) * rad;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = Math.sin(ang) * rad;
      this.motes.push({ ang, rad, y, speed: 0.35 + (i % 4) * 0.12 });
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      color: look.line.clone(),
      map: moteSprite(),
      size: 0.03,
      transparent: true,
      depthWrite: false,
      sizeAttenuation: true,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.layers.set(NO_REFLECTION_LAYER);
    this.points.frustumCulled = false;
    this.group.add(this.points);
  }

  _stepParticles(dt, dissolve, frozen) {
    if (!this.points) return;
    this.points.material.opacity = 0.85 * dissolve;
    if (frozen) return;
    const pos = this.points.geometry.attributes.position;
    for (let i = 0; i < this.motes.length; i++) {
      const m = this.motes[i];
      m.y += dt * m.speed;
      if (m.y > 1.7) m.y = 0;
      pos.setXYZ(i, Math.cos(m.ang) * m.rad, m.y, Math.sin(m.ang) * m.rad);
    }
    pos.needsUpdate = true;
  }
}
