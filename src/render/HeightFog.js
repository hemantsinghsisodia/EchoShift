import * as THREE from 'three';

/** Height falloff (1/m): fog density halves roughly every 2.5 m of altitude. */
export const FOG_FALLOFF = 0.28;
/** Density multiplier = 1 + strength * (FLOOR_GAIN * exp(-falloff * y) - FLOOR_BIAS). Mean stays near 1 at eye level. */
const FLOOR_GAIN = 1.4;
const FLOOR_BIAS = 0.6;

/**
 * Density multiplier of the height fog at altitude `y` (metres), for a fog `strength` of 0..1.
 * Mirrors the GLSL in `fog_fragment` below; strength 0 is exactly the plain exponential-squared fog.
 */
export function heightFogMultiplier(y, strength) {
  return 1 + strength * (FLOOR_GAIN * Math.exp(-Math.max(y, 0) * FOG_FALLOFF) - FLOOR_BIAS);
}

/**
 * Exponential-squared fog that gets denser near the floor and thins toward the ceiling.
 *
 * It is a `THREE.Fog` in disguise: three only uploads colour/near/far for it, so `near` carries the
 * density and `far` the height strength, and the patched `fog_fragment` chunk (installed once at
 * import) turns the linear-fog branch into this look. Every fog-enabled material - including GLTF
 * decor - picks it up with no per-material hook, `color` can still be lerped (EndingFX), and flipping
 * `strength` between 0 and 1 is a live tier change with no shader recompile. Strength 0 matches
 * the old `FogExp2` pixel for pixel.
 */
export class HeightFog extends THREE.Fog {
  constructor(color, density, strength = 0) {
    super(color, density, strength);
  }

  get density() {
    return this.near;
  }

  set density(value) {
    this.near = value;
  }

  get strength() {
    return this.far;
  }

  set strength(value) {
    this.far = value;
  }
}

let installed = false;

/** Patch three's fog shader chunks once, before any material compiles. Safe to call repeatedly. */
export function installHeightFog() {
  if (installed) return;
  installed = true;
  const C = THREE.ShaderChunk;
  C.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG
	varying float vFogDepth;
	varying float vFogY;
#endif
`;
  // World altitude of the vertex: camera height plus the view-space offset rotated back to world Y.
  C.fog_vertex = /* glsl */ `
#ifdef USE_FOG
	vFogDepth = - mvPosition.z;
	vFogY = cameraPosition.y + dot( viewMatrix[ 1 ].xyz, mvPosition.xyz );
#endif
`;
  C.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
	uniform vec3 fogColor;
	varying float vFogDepth;
	varying float vFogY;
	#ifdef FOG_EXP2
		uniform float fogDensity;
	#else
		uniform float fogNear;
		uniform float fogFar;
	#endif
#endif
`;
  C.fog_fragment = /* glsl */ `
#ifdef USE_FOG
	#ifdef FOG_EXP2
		float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
	#else
		// HeightFog: fogNear = density, fogFar = height strength. The ray's mean altitude drives the density.
		float fogAlt = max( 0.5 * ( cameraPosition.y + vFogY ), 0.0 );
		float fogDens = fogNear * ( 1.0 + fogFar * ( ${FLOOR_GAIN.toFixed(1)} * exp( - fogAlt * ${FOG_FALLOFF.toFixed(2)} ) - ${FLOOR_BIAS.toFixed(1)} ) );
		float fogFactor = 1.0 - exp( - fogDens * fogDens * vFogDepth * vFogDepth );
	#endif
	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
#endif
`;
}

installHeightFog();
