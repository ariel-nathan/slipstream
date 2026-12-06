// Night look: the same Mood shape as the per-environment day looks (looks.ts),
// given as an override. At night the light becomes a cool, dim moon (same
// direction, so shadows stay put) over a deep blue shadow tint, fog closes in
// and turns deep blue, and the sky darkens and shows stars. Level 0 restores
// the captured day mood exactly; dusk drives the level per frame and the
// blend runs only when the level changes (no allocation).
import * as THREE from "three/webgpu";
import { type Mood, type MoodOverride, withMood } from "./looks.ts";

/** Night values (sRGB hex like looks.ts): a MoodOverride over the day look. */
export const NIGHT_LOOK = {
	light: {
		/** Moonlit side: shadow tint + the moon (0x9db4ff at 0.55). */
		lit: 0x7b8dcf,
		/** Shadow side and cast shadows: deep blue, never black. */
		shadow: 0x1a2350,
		fill: 0.1,
	},
	sky: {
		zenith: 0x040817,
		horizon: 0x1b2550,
		/** Moon glow around the disc. */
		glow: 0xc4d3ff,
		glowStrength: 0.1,
		/** Cel cumulus at night: dim lit tops, near-black undersides. */
		cloud: 0x3c4259,
		cloudShade: 0x23293c,
	},
	fog: { color: 0x0f1530, start: 38, dense: 360 },
	/** Ink a touch deeper than the night scene so lines still read. */
	ink: 0x070b1c,
} satisfies MoodOverride;

export interface NightLook {
	/**
	 * Remember the day mood: call after applying a theme. `over` is the
	 * environment's own night (Look.night), else the one given at creation.
	 */
	capture(day: Mood, over?: MoodOverride): void;
	/** Blend to night level 0..1 (applies the blended mood). */
	apply(level: number): void;
}

const _a = new THREE.Color();
const _b = new THREE.Color();
const lerpHex = (a: number, b: number, t: number) =>
	_a.setHex(a).lerp(_b.setHex(b), t).getHex();
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** `out` = a..b at t, colours blended in linear space. */
export function lerpMood(a: Mood, b: Mood, t: number, out: Mood): Mood {
	const L = out.light;
	L.lit = lerpHex(a.light.lit, b.light.lit, t);
	L.shadow = lerpHex(a.light.shadow, b.light.shadow, t);
	L.fill = lerp(a.light.fill, b.light.fill, t);
	L.terminator = lerp(a.light.terminator, b.light.terminator, t);
	L.softness = lerp(a.light.softness, b.light.softness, t);
	L.exposure = lerp(a.light.exposure, b.light.exposure, t);
	L.elevation = a.light.elevation;
	const S = out.sky;
	S.zenith = lerpHex(a.sky.zenith, b.sky.zenith, t);
	S.horizon = lerpHex(a.sky.horizon, b.sky.horizon, t);
	S.glow = lerpHex(a.sky.glow, b.sky.glow, t);
	S.glowStrength = lerp(a.sky.glowStrength, b.sky.glowStrength, t);
	S.cloud = lerpHex(a.sky.cloud, b.sky.cloud, t);
	S.cloudShade = lerpHex(a.sky.cloudShade, b.sky.cloudShade, t);
	S.cloudCover = lerp(a.sky.cloudCover, b.sky.cloudCover, t);
	const F = out.fog;
	F.color = lerpHex(a.fog.color, b.fog.color, t);
	F.start = lerp(a.fog.start, b.fog.start, t);
	F.dense = lerp(a.fog.dense, b.fog.dense, t);
	F.max = lerp(a.fog.max, b.fog.max, t);
	F.height = lerp(a.fog.height, b.fog.height, t);
	out.ink = lerpHex(a.ink, b.ink, t);
	return out;
}

const cloneMood = (m: Mood): Mood => ({
	light: { ...m.light },
	sky: { ...m.sky },
	fog: { ...m.fog },
	ink: m.ink,
});

/**
 * Drives `applyMood` (index.ts) between the day mood and its night override,
 * and the sky's stars / moon disc.
 */
export function createNightLook(
	applyMood: (m: Mood) => void,
	setStars: (level: number) => void,
	night: MoodOverride = NIGHT_LOOK,
): NightLook {
	let day: Mood | null = null;
	let dark: Mood | null = null;
	let out: Mood | null = null;
	let level = -1;
	return {
		capture(m, over) {
			day = cloneMood(m);
			dark = cloneMood(withMood(m, over ?? night));
			out = cloneMood(m);
			level = -1;
		},
		apply(next) {
			const t = Math.max(0, Math.min(1, next));
			if (t === level || !day || !dark || !out) return;
			// Level 0 right after capture: the day mood is already applied.
			const fresh = level < 0;
			level = t;
			setStars(t);
			if (fresh && t === 0) return;
			applyMood(t === 0 ? day : lerpMood(day, dark, t, out));
		},
	};
}
