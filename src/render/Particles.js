import * as THREE from 'three';
import { coneVolume } from './LightCones.js';
import { NO_REFLECTION_LAYER } from './FloorReflector.js';

const DUST = 700;
const BURST = 900;
/** Cone volumes the dust shader can light up at once (the current room's ceiling lights, nodes and furnaces). */
export const MAX_DUST_CONES = 10;

/** Ambient dust (GPU-animated) plus a pooled CPU burst system for sparks and echo effects. */
export class Particles {
  constructor(scene, pixelRatio = 1) {
    const dustGeo = new THREE.BufferGeometry();
    const pos = new Float32Array(DUST * 3);
    const seed = new Float32Array(DUST);
    for (let i = 0; i < DUST; i++) {
      pos[i * 3] = Math.random() - 0.5;
      pos[i * 3 + 1] = Math.random() - 0.5;
      pos[i * 3 + 2] = Math.random() - 0.5;
      seed[i] = Math.random();
    }
    dustGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    dustGeo.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
    this.dustMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uCenter: { value: new THREE.Vector3() },
        uSize: { value: new THREE.Vector3(10, 5, 10) },
        uScale: { value: 14 * pixelRatio },
        uColor: { value: new THREE.Color(0.45, 0.6, 1.0) },
        uFade: { value: 1 },
        uLit: { value: 0 },
        uConeCount: { value: 0 },
        uConeA: { value: Array.from({ length: MAX_DUST_CONES }, () => new THREE.Vector4()) },
        uConeB: { value: Array.from({ length: MAX_DUST_CONES }, () => new THREE.Vector4()) },
      },
      vertexShader: /* glsl */ `
        attribute float seed;
        uniform float uTime;
        uniform vec3 uCenter;
        uniform vec3 uSize;
        uniform float uScale;
        uniform float uLit;
        uniform int uConeCount;
        uniform vec4 uConeA[${MAX_DUST_CONES}]; // tip centre xyz, height
        uniform vec4 uConeB[${MAX_DUST_CONES}]; // base radius, colour rgb
        varying float vSeed;
        varying float vLit;
        varying vec3 vTint;
        void main() {
          vec3 p = position;
          p.y = fract(p.y + 0.5 + uTime * 0.008 * (0.3 + seed)) - 0.5;
          p.x += sin(uTime * 0.25 + seed * 40.0) * 0.015;
          p.z += cos(uTime * 0.21 + seed * 23.0) * 0.015;
          // Lit tiers: a slow curl on top of the base drift.
          p.x += uLit * sin(uTime * 0.07 + p.y * 9.0 + seed * 6.0) * 0.012;
          p.z += uLit * cos(uTime * 0.06 + p.y * 7.0 + seed * 9.0) * 0.012;
          vec3 wp = uCenter + p * uSize;
          float lit = 0.0;
          vec3 tint = vec3(0.0);
          if (uLit > 0.5) {
            // Mirrors coneInfluence() in LightCones.js.
            for (int i = 0; i < ${MAX_DUST_CONES}; i++) {
              if (i >= uConeCount) break;
              vec4 a = uConeA[i];
              vec4 b = uConeB[i];
              float t = (a.y - wp.y) / a.w;
              float r = b.x * t;
              float d = length(wp.xz - a.xz);
              float inside = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.85, 1.0, t)) * (1.0 - smoothstep(0.55, 1.0, d / max(r, 1e-3)));
              lit += inside;
              tint += b.yzw * inside;
            }
          }
          vTint = tint / max(lit, 1e-3);
          vLit = min(lit, 1.0);
          vec4 mv = modelViewMatrix * vec4(wp, 1.0);
          gl_PointSize = (0.5 + seed * 1.2) * (1.0 + 0.5 * vLit) * uScale / max(1.0, -mv.z);
          vSeed = seed;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uTime;
        uniform float uFade;
        varying float vSeed;
        varying float vLit;
        varying vec3 vTint;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float tw = 0.18 + 0.14 * sin(uTime * 1.5 + vSeed * 30.0);
          // Motes inside a shaft glint: brighter, tinted by the light, with a gentle extra twinkle.
          tw += vLit * 0.2 * (0.5 + 0.5 * sin(uTime * 2.7 + vSeed * 91.0));
          float a = (1.0 - smoothstep(0.0, 0.5, d)) * tw * (1.0 + 1.3 * vLit) * uFade;
          vec3 col = mix(uColor, mix(vTint, vec3(1.0), 0.45), vLit * 0.8);
          gl_FragColor = vec4(col * a, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.dust = new THREE.Points(dustGeo, this.dustMat);
    this.dust.frustumCulled = false;
    this.dust.layers.set(NO_REFLECTION_LAYER);
    scene.add(this.dust);

    this.bPos = new Float32Array(BURST * 3);
    this.bVel = new Float32Array(BURST * 3);
    this.bCol = new Float32Array(BURST * 3);
    this.bLife = new Float32Array(BURST);
    this.bMax = new Float32Array(BURST).fill(1);
    this.bSize = new Float32Array(BURST);
    this.bGrav = new Float32Array(BURST);
    this.bAlpha = new Float32Array(BURST);
    this.next = 0;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.bPos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(this.bCol, 3));
    g.setAttribute('size', new THREE.BufferAttribute(this.bSize, 1));
    g.setAttribute('alpha', new THREE.BufferAttribute(this.bAlpha, 1).setUsage(THREE.DynamicDrawUsage));
    this.burstGeo = g;
    this.burstMat = new THREE.ShaderMaterial({
      uniforms: { uScale: { value: 40 * pixelRatio } },
      vertexShader: /* glsl */ `
        attribute float size;
        attribute float alpha;
        attribute vec3 color;
        uniform float uScale;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = size * uScale / max(0.5, -mv.z);
          vColor = color;
          vAlpha = alpha;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          // A solid middle: a spark that is soft all over is lost against a pale wall.
          float a = (1.0 - smoothstep(0.22, 0.5, d)) * min(1.0, vAlpha * 1.5);
          if (a < 0.01) discard;
          gl_FragColor = vec4(vColor * a * 1.2, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      // Laid over what is behind (the colour above is already multiplied by its alpha), not added to it: an added
      // spark vanishes against a pale wall, this one still glows against a dark one.
      premultipliedAlpha: true,
    });
    this.burstPoints = new THREE.Points(g, this.burstMat);
    this.burstPoints.frustumCulled = false;
    this.burstPoints.layers.set(NO_REFLECTION_LAYER);
    scene.add(this.burstPoints);
    this.tmpColor = new THREE.Color();
    this.coneTmp = new THREE.Vector3();
  }

  /** Atmosphere tiers (Medium+) light the dust inside light cones; Low keeps the plain dust. */
  /** Point sizes are in device pixels, so they follow the renderer's pixel ratio. */
  setPixelRatio(pixelRatio) {
    this.dustMat.uniforms.uScale.value = 14 * pixelRatio;
    this.burstMat.uniforms.uScale.value = 40 * pixelRatio;
  }

  setLit(on) {
    this.dustMat.uniforms.uLit.value = on ? 1 : 0;
    if (!on) this.dustMat.uniforms.uConeCount.value = 0;
  }

  /**
   * Hand the dust shader the cones currently lit in the room (visible cone meshes, up to
   * MAX_DUST_CONES). Call once per frame; a no-op when lit dust is off.
   */
  setCones(cones) {
    const u = this.dustMat.uniforms;
    if (u.uLit.value < 0.5) return;
    let n = 0;
    for (const mesh of cones) {
      if (n >= MAX_DUST_CONES) break;
      if (!mesh.visible) continue;
      mesh.getWorldPosition(this.coneTmp);
      const v = coneVolume(this.coneTmp, mesh.scale);
      u.uConeA.value[n].set(v.x, v.topY, v.z, v.height);
      const c = mesh.material.uniforms.uColor.value;
      u.uConeB.value[n].set(v.radius, c.r, c.g, c.b);
      n++;
    }
    u.uConeCount.value = n;
  }

  setRoom(room) {
    this.dustMat.uniforms.uCenter.value.set(room.origin.x, room.h / 2, room.origin.z);
    this.dustMat.uniforms.uSize.value.set(room.w, room.h, room.d);
    // The small bright escape chamber would read as snow with the full dust load.
    this.dustMat.uniforms.uFade.value = room.kind === 'escape' ? 0.45 : 1;
  }

  /**
   * opts: count, color, speed, up, spread (sphere radius), life, gravity, size, ring (horizontal ring emission)
   */
  burst(pos, opts = {}) {
    const { count = 40, color = 0x5fe3ff, speed = 2, up = 1, spread = 0.2, life = 1, gravity = 3, size = 0.12, ring = false, height = 0 } = opts;
    const c = this.tmpColor.set(color);
    for (let n = 0; n < count; n++) {
      const i = this.next;
      this.next = (this.next + 1) % BURST;
      const th = Math.random() * Math.PI * 2;
      const ph = ring ? Math.PI / 2 : Math.acos(2 * Math.random() - 1);
      const dx = Math.sin(ph) * Math.cos(th);
      const dy = ring ? 0 : Math.cos(ph);
      const dz = Math.sin(ph) * Math.sin(th);
      this.bPos[i * 3] = pos.x + dx * spread;
      this.bPos[i * 3 + 1] = pos.y + (ring ? Math.random() * height : dy * spread);
      this.bPos[i * 3 + 2] = pos.z + dz * spread;
      const s = speed * (0.4 + Math.random() * 0.8);
      this.bVel[i * 3] = dx * s;
      this.bVel[i * 3 + 1] = dy * s + up * (0.5 + Math.random());
      this.bVel[i * 3 + 2] = dz * s;
      this.bCol[i * 3] = c.r;
      this.bCol[i * 3 + 1] = c.g;
      this.bCol[i * 3 + 2] = c.b;
      this.bMax[i] = life * (0.6 + Math.random() * 0.6);
      this.bLife[i] = this.bMax[i];
      this.bSize[i] = size * (0.6 + Math.random() * 0.8);
      this.bGrav[i] = gravity;
    }
    this.burstGeo.attributes.color.needsUpdate = true;
    this.burstGeo.attributes.size.needsUpdate = true;
  }

  update(dt, time) {
    this.dustMat.uniforms.uTime.value = time;
    for (let i = 0; i < BURST; i++) {
      if (this.bLife[i] <= 0) {
        this.bAlpha[i] = 0;
        continue;
      }
      this.bLife[i] -= dt;
      const k = i * 3;
      this.bVel[k + 1] -= this.bGrav[i] * dt;
      this.bVel[k] *= 1 - 1.5 * dt;
      this.bVel[k + 2] *= 1 - 1.5 * dt;
      this.bPos[k] += this.bVel[k] * dt;
      this.bPos[k + 1] += this.bVel[k + 1] * dt;
      this.bPos[k + 2] += this.bVel[k + 2] * dt;
      this.bAlpha[i] = Math.max(0, this.bLife[i] / this.bMax[i]);
    }
    this.burstGeo.attributes.position.needsUpdate = true;
    this.burstGeo.attributes.alpha.needsUpdate = true;
  }
}
