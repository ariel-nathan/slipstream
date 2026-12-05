// Night look: blends the environment's day lighting (captured after each
// theme is applied) toward moonlight. Fog closes in and turns deep blue, the
// sun becomes a cool, dim moon (same direction, so shadows stay put), the
// sky/ground fill drops, the sky darkens and shows stars. Level 0 restores
// the captured day values exactly; dusk drives the level per frame.
//
// Every night value lives in NIGHT_LOOK, shaped as an override of the
// per-environment look (looks.ts): when the look structure gains shadow
// tint / exposure / ink fields, the night override moves there as one more
// set of values, and this file only blends.
import * as THREE from "three/webgpu";
import type { Sky } from "./sky.ts";

/** Night values (sRGB hex like looks.ts; intensities absolute). */
export const NIGHT_LOOK = {
	sky: {
		zenith: 0x040817,
		horizon: 0x1b2550,
		/** Cloud body / lit side at night (linear rgb, they stay near black). */
		cloud: [0.018, 0.022, 0.045],
		cloudShade: [0.045, 0.055, 0.1],
		/** Moon glow colour around the disc, and its strength vs day glow. */
		glow: [0.55, 0.65, 1.0],
		glowScale: 0.4,
	},
	fog: { color: 0x0f1530, nearScale: 0.5, farScale: 0.55 },
	sun: {
		color: 0x9db4ff,
		intensity: 0.55,
		hemiSky: 0x3a4c8a,
		hemiGround: 0x141826,
		hemi: 0.4,
	},
	/** For the art pass's tinted shadows: deep blue at night (unused yet). */
	shadowTint: 0x1a2350,
};

export type NightSky = typeof NIGHT_LOOK.sky;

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
	const N = NIGHT_LOOK;
	const night = {
		zenith: new THREE.Color(N.sky.zenith),
		horizon: new THREE.Color(N.sky.horizon),
		fog: new THREE.Color(N.fog.color),
		moon: new THREE.Color(N.sun.color),
		hemiSky: new THREE.Color(N.sun.hemiSky),
		hemiGround: new THREE.Color(N.sun.hemiGround),
	};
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
	const mix = (a: number, b: number, t: number) => a * (1 - t) + b * t;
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
				zen.copy(day.zenith).lerp(night.zenith, t),
				hor.copy(day.horizon).lerp(night.horizon, t),
			);
			sky.setNight(t, N.sky);
			fog.color.copy(day.fog).lerp(night.fog, t);
			fog.near = day.near * mix(1, N.fog.nearScale, t);
			fog.far = day.far * mix(1, N.fog.farScale, t);
			sun.color.copy(day.sun).lerp(night.moon, t);
			sun.intensity = mix(day.sunI, N.sun.intensity, t);
			hemi.color.copy(day.hemiSky).lerp(night.hemiSky, t);
			hemi.groundColor.copy(day.hemiGround).lerp(night.hemiGround, t);
			hemi.intensity = mix(day.hemiI, N.sun.hemi, t);
		},
	};
}
