// Night look: blends the environment's day lighting (captured after each
// theme is applied) toward moonlight. Fog closes in and turns deep blue, the
// sun becomes a cool, dim moon (same direction, so shadows stay put), the
// sky/ground fill drops, the sky darkens and shows stars. Level 0 restores
// the captured day values exactly; dusk drives the level per frame.
import * as THREE from "three/webgpu";
import type { Sky } from "./sky.ts";

const NIGHT_ZENITH = new THREE.Color(0x040817);
const NIGHT_HORIZON = new THREE.Color(0x1b2550);
const NIGHT_FOG = new THREE.Color(0x0f1530);
const MOON = new THREE.Color(0x9db4ff);
const HEMI_SKY = new THREE.Color(0x3a4c8a);
const HEMI_GROUND = new THREE.Color(0x141826);

export interface NightLook {
	/** Remember the current (day) values: call after applying a theme. */
	capture(): void;
	/** Blend to night level 0..1. */
	apply(level: number): void;
}

export function createNightLook(
	fog: THREE.Fog,
	sun: THREE.DirectionalLight,
	hemi: THREE.HemisphereLight,
	sky: Sky,
): NightLook {
	const day = {
		zenith: new THREE.Color(),
		horizon: new THREE.Color(),
		fog: new THREE.Color(),
		near: 0,
		far: 0,
		sun: new THREE.Color(),
		sunI: 0,
		hemiSky: new THREE.Color(),
		hemiGround: new THREE.Color(),
		hemiI: 0,
	};
	const zen = new THREE.Color();
	const hor = new THREE.Color();
	let level = -1;
	return {
		capture() {
			day.zenith.copy(sky.zenith);
			day.horizon.copy(sky.horizon);
			day.fog.copy(fog.color);
			day.near = fog.near;
			day.far = fog.far;
			day.sun.copy(sun.color);
			day.sunI = sun.intensity;
			day.hemiSky.copy(hemi.color);
			day.hemiGround.copy(hemi.groundColor);
			day.hemiI = hemi.intensity;
			level = -1;
		},
		apply(next) {
			const t = Math.max(0, Math.min(1, next));
			if (t === level) return;
			level = t;
			sky.setColors(
				zen.copy(day.zenith).lerp(NIGHT_ZENITH, t),
				hor.copy(day.horizon).lerp(NIGHT_HORIZON, t),
			);
			sky.setNight(t);
			fog.color.copy(day.fog).lerp(NIGHT_FOG, t);
			fog.near = day.near * (1 - 0.5 * t);
			fog.far = day.far * (1 - 0.45 * t);
			sun.color.copy(day.sun).lerp(MOON, t);
			sun.intensity = day.sunI * (1 - t) + 0.55 * t;
			hemi.color.copy(day.hemiSky).lerp(HEMI_SKY, t);
			hemi.groundColor.copy(day.hemiGround).lerp(HEMI_GROUND, t);
			hemi.intensity = day.hemiI * (1 - t) + 0.4 * t;
		},
	};
}
