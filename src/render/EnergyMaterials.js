import * as THREE from 'three';

/** Shared clock and lab-power level for every energy material (set once per frame by SceneView / EndingFX). */
export const energyShared = { uTime: { value: 0 }, uPower: { value: 1 } };

const VERTEX = /* glsl */ `
  varying vec3 vN;
  varying vec3 vV;
  varying float vH;
  varying float vSeed;
  varying vec3 vP;
  void main() {
    vP = position;
    vH = position.y + 0.5;
    vSeed = fract(modelMatrix[3].x * 0.137 + modelMatrix[3].z * 0.291);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vN = normalize(normalMatrix * normal);
    vV = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
  }
`;

/**
 * Hot energy core: a saturated rim around a white-hot centre (HDR, well above the bloom
 * threshold). ACES desaturates anything bright, so the colour lives in the rim and the halo the
 * bloom pass builds around it, while the centre is allowed to burn out to white.
 */
const CORE_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uHot;
  uniform float uPulse;
  uniform float uPower;
  varying vec3 vN;
  varying vec3 vV;
  varying float vSeed;
  void main() {
    float ndv = clamp(abs(dot(normalize(vN), normalize(vV))), 0.0, 1.0);
    float core = pow(ndv, 5.0);
    float rim = pow(1.0 - ndv, 1.6);
    float flick = 0.9 + 0.1 * sin(uTime * uPulse + vSeed * 40.0) + 0.04 * sin(uTime * 23.0 + vSeed * 9.0);
    // The centre stays mostly coloured: a white-hot one is lost against a pale wall.
    vec3 hot = mix(uColor * 0.8, mix(vec3(1.0), uColor, 0.8) * uHot, core);
    vec3 col = (hot + uColor * rim * 1.1) * flick;
    gl_FragColor = vec4(col * uPower, 1.0);
  }
`;

/**
 * Flame / energy column: translucent, fading out toward the tip and the silhouette, hot at the
 * base and coloured further up, with a travelling flicker. Meant for tall thin shapes whose local
 * Y runs 0..1 along their height.
 */
const FLAME_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uHot;
  uniform float uPulse;
  uniform float uPower;
  varying vec3 vN;
  varying vec3 vV;
  varying float vH;
  varying float vSeed;
  void main() {
    float ndv = clamp(abs(dot(normalize(vN), normalize(vV))), 0.0, 1.0);
    float t = clamp(vH, 0.0, 1.0);
    float lick = 0.5 + 0.5 * sin(uTime * uPulse - t * 7.0 + vSeed * 31.0);
    float body = smoothstep(0.0, 0.06, t) * (1.0 - smoothstep(0.35 + 0.35 * lick, 1.0, t));
    float a = body * pow(ndv, 1.1) * (0.75 + 0.5 * lick);
    vec3 col = mix(uColor * 1.6, mix(vec3(1.0), uColor, 0.7) * uHot, pow(1.0 - t, 5.0) * ndv);
    gl_FragColor = vec4(col * uPower, min(a, 1.0));
  }
`;

/**
 * A glass ball with a swirling core in the state colour. The ball itself is mostly opaque, so the colour still reads
 * against a white wall; a pale rim and one glint make it glass. Centred on its own origin.
 */
const ORB_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  uniform float uHot;
  uniform float uPower;
  varying vec3 vN;
  varying vec3 vV;
  varying vec3 vP;
  varying float vSeed;
  void main() {
    vec3 n = normalize(vN);
    float ndv = clamp(abs(dot(n, normalize(vV))), 0.0, 1.0);
    vec3 p = normalize(vP);
    float around = atan(p.z, p.x);
    // Two arms of light winding up the ball as it turns.
    float swirl = sin(2.0 * around + 7.0 * p.y - uTime * 2.2 + 1.6 * sin(4.0 * p.y + uTime * 1.3 + vSeed * 6.0));
    float arm = smoothstep(0.1, 0.95, swirl);
    float core = pow(ndv, 2.5);
    vec3 col = uColor * (0.55 + 0.45 * core + uHot * 0.55 * arm * core + 0.25 * arm);
    float rim = pow(1.0 - ndv, 3.0);
    col = mix(col, vec3(0.9, 0.95, 1.0), rim * 0.6);
    col += vec3(1.4) * pow(max(dot(n, normalize(vec3(-0.35, 0.55, 0.76))), 0.0), 60.0);
    gl_FragColor = vec4(col * uPower, clamp(0.72 + 0.28 * max(core, arm) + 0.2 * rim, 0.0, 0.97));
  }
`;

/**
 * Unlit HDR energy material. `kind` 'core' is opaque (vortex cores, plain orbs), 'flame' is translucent and soft
 * (columns of fire/plasma), 'orb' is the node's glass ball. `hot` is the peak HDR value of the hot part.
 */
export function createEnergyMaterial(hex, { kind = 'core', hot = 4, pulse = 8 } = {}) {
  const flame = kind === 'flame';
  const orb = kind === 'orb';
  const m = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(hex) },
      uHot: { value: hot },
      uPulse: { value: pulse },
      ...energyShared,
    },
    vertexShader: VERTEX,
    fragmentShader: orb ? ORB_FRAGMENT : flame ? FLAME_FRAGMENT : CORE_FRAGMENT,
    transparent: flame || orb,
    blending: THREE.NormalBlending,
    depthWrite: !flame,
    side: flame ? THREE.DoubleSide : THREE.FrontSide,
  });
  m.userData.energy = true;
  return m;
}

/**
 * Door sweep: a bright band that rides up the panel while a door moves (progress 0..1 from closed
 * to open, so it travels down again as the door closes) and is invisible when the door rests.
 * Additive and drawn on a slightly oversized box, so it shows on every face of the panel.
 */
export function createDoorSweepMaterial(hex) {
  const m = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(hex) },
      uProgress: { value: 0 },
      uAmount: { value: 0 },
      ...energyShared,
    },
    vertexShader: /* glsl */ `
      varying vec3 vP;
      void main() {
        vP = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uProgress;
      uniform float uAmount;
      uniform float uTime;
      varying vec3 vP;
      void main() {
        float y = vP.y + 0.5;
        float d = y - mix(-0.15, 1.15, uProgress);
        float band = exp(-d * d * 220.0);
        float trail = smoothstep(-0.4, 0.0, d) * (1.0 - smoothstep(0.0, 0.03, d)) * 0.22;
        float lines = 0.8 + 0.2 * sin(y * 90.0 - uTime * 12.0);
        float a = (band + trail) * lines * uAmount;
        gl_FragColor = vec4(mix(uColor, vec3(1.0), 0.25) * a * 1.15, a * 0.6);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  return m;
}

/** Sweep strength for a door at `openAmount` (0 closed .. 1 open): zero when it rests, peaking mid-travel. */
export function doorSweepAmount(openAmount) {
  if (!(openAmount > 0 && openAmount < 1)) return 0;
  return Math.sin(Math.PI * openAmount) ** 0.6;
}

/**
 * Shared energy materials by state colour: core (opaque), flame (additive column) and orb (the node's glass ball).
 * Views swap between them as an object's state changes, so nothing allocates per frame.
 */
export function createEnergyMaterials(colors) {
  const make = (hex, hot) => ({
    core: createEnergyMaterial(hex, { kind: 'core', hot }),
    flame: createEnergyMaterial(hex, { kind: 'flame', hot: hot * 0.9, pulse: 11 }),
    orb: createEnergyMaterial(hex, { kind: 'orb', hot }),
  });
  return {
    red: make(colors.red, 2.6),
    green: make(colors.green, 2.4),
    amber: make(colors.amber, 2.4),
    blue: make(colors.blue, 2.8),
  };
}
