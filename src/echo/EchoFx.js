import * as THREE from 'three';
import { NO_REFLECTION_LAYER } from '../render/FloorReflector.js';

/** Horizontal speed above which the motion ribbon records a new point. */
export const TRAIL_SPEED = 0.5;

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

/** Extra draw-call budget. Touch quality uses the shorter trail and fewer motes. */
export function fxBudget(quality) {
  if (quality === 'low') return { trail: 8, particles: 12 };
  return { trail: 16, particles: 24 };
}

/**
 * Hologram extras for one Echo: a world-space motion ribbon, a soft glow on the floor under
 * its feet and rising projector motes. All are skipped for the timeline ghost.
 */
export class EchoFx {
  constructor(group, look, quality = 'high', preview = false) {
    this.group = group;
    this.preview = preview;
    this.budget = fxBudget(quality);
    this.trail = [];
    this._world = new THREE.Vector3();
    this._local = new THREE.Vector3();
    this._inverse = new THREE.Matrix4();
    this.floor = null;
    this.trailMesh = null;
    this.points = null;
    if (preview) return;
    this._buildFloor(look);
    this._buildTrail(look);
    this._buildParticles(look);
  }

  /**
   * Record or drop ribbon points. A swap clears the history so the ribbon never
   * stretches across the room.
   */
  noteMotion({ speed, swapped, x, y, z }) {
    if (this.preview) return;
    if (swapped) {
      this.trail.length = 0;
      return;
    }
    if (speed >= TRAIL_SPEED) {
      const last = this.trail[this.trail.length - 1];
      if (!last || (last.x - x) ** 2 + (last.z - z) ** 2 > 0.008) {
        this.trail.push({ x, y: y + 1.05, z });
      }
      while (this.trail.length > this.budget.trail) this.trail.shift();
    } else if (this.trail.length) {
      this.trail.shift();
    }
  }

  update({ dt, speed, swapped, frozen, dissolve, x, y, z, time }) {
    this.noteMotion({ speed, swapped, x, y, z });
    if (this.preview) return;
    this._writeTrail(dissolve);
    this._stepParticles(dt, dissolve, frozen);
    const floor = this.floor.material.uniforms;
    floor.uOpacity.value = dissolve;
    floor.uRing.value = 0.8 + (frozen ? 0 : 0.03 * Math.sin(time * 2.4));
  }

  dispose() {
    this.trailMesh?.geometry.dispose();
    this.trailMesh?.material.dispose();
    this.points?.geometry.dispose();
    this.points?.material.dispose();
    this.floor?.geometry.dispose();
    this.floor?.material.dispose();
  }

  /** A soft blue pool under the feet with a thin ring in it. It also grounds the figure where nothing casts shadows. */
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
          float pool = 0.6 * (1.0 - smoothstep(0.05, 1.0, r));
          float thin = max(fwidth(r), 0.012);
          float ring = 0.85 * (1.0 - smoothstep(thin, thin * 2.4, abs(r - uRing)));
          float a = max(pool, ring) * uOpacity;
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

  _buildTrail(look) {
    const n = this.budget.trail;
    const positions = new Float32Array(n * 2 * 3);
    const fade = new Float32Array(n * 2);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aFade', new THREE.BufferAttribute(fade, 1));
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: look.line.clone() },
        uOpacity: { value: 1 },
      },
      vertexShader: `
        attribute float aFade;
        varying float vFade;
        void main() {
          vFade = aFade;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uColor;
        uniform float uOpacity;
        varying float vFade;
        void main() {
          float a = vFade * uOpacity * 0.6;
          gl_FragColor = vec4(uColor, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.trailMesh = new THREE.Mesh(geo, mat);
    this.trailMesh.frustumCulled = false;
    this.trailMesh.visible = false;
    this.group.add(this.trailMesh);
  }

  _writeTrail(dissolve) {
    const mesh = this.trailMesh;
    const pts = this.trail;
    mesh.material.uniforms.uOpacity.value = dissolve;
    if (pts.length < 2) {
      mesh.visible = false;
      return;
    }
    mesh.visible = true;
    this.group.updateWorldMatrix(true, false);
    this._inverse.copy(this.group.matrixWorld).invert();
    const pos = mesh.geometry.attributes.position;
    const fade = mesh.geometry.attributes.aFade;
    const width = 0.07;
    const n = pts.length;
    for (let i = 0; i < this.budget.trail; i++) {
      const a = pts[Math.min(i, n - 1)];
      const b = pts[Math.min(i + 1, n - 1)];
      let dx = b.x - a.x;
      let dz = b.z - a.z;
      const len = Math.hypot(dx, dz) || 1;
      dx /= len;
      dz /= len;
      const px = -dz * width;
      const pz = dx * width;
      const t = n <= 1 ? 1 : i / (n - 1);
      for (const side of [-1, 1]) {
        this._world.set(a.x + px * side, a.y, a.z + pz * side);
        this._local.copy(this._world).applyMatrix4(this._inverse);
        const vi = i * 2 + (side < 0 ? 0 : 1);
        pos.setXYZ(vi, this._local.x, this._local.y, this._local.z);
        fade.setX(vi, i < n ? t : 0);
      }
    }
    pos.needsUpdate = true;
    fade.needsUpdate = true;
    mesh.geometry.setDrawRange(0, n * 2);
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
