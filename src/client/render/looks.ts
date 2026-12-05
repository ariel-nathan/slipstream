// Environment looks: everything a theme changes is data here (colours, light,
// fog, terrain shape, scenery mix). The renderer applies them through the
// shared materials' uniforms and the palette texture, so a theme never adds a
// shader program; only the scenery geometry differs (same attribute layout).
import type { Environment } from "../../sim/index.ts";
import type { ColorName } from "./palette.ts";

/** Tree slot 0/1 and small-prop slot 0/1 shapes (see scenery.ts). */
export type TreeShape =
	| "round"
	| "pine"
	| "snowPine"
	| "fir"
	| "cactus"
	| "hoodoo"
	| "palm";
export type SmallShape = "bush" | "rock" | "snowbank" | "snowRock" | "grass";
export type Landmark = "windmill" | "arch" | "chalet" | "lighthouse";

/**
 * The time-of-day part of a look: light, shadow tint, fog, sky, ink and
 * exposure. Everything here is uniforms (no recompiles), applied in one place
 * (applyMood in index.ts). A night or weather variant overrides any subset of
 * it with `withMood(look, { light: {...}, fog: {...}, ... })`.
 * Colours are sRGB hex.
 */
export interface Mood {
	light: {
		/** Sunlit side: albedo * lit (~white, so the palette shows as authored). */
		lit: number;
		/**
		 * Shadow side and cast shadows: albedo * shadow. A hue-shifted tint at
		 * ~0.6-0.65x value (lavender-blue by day), never near-black.
		 */
		shadow: number;
		/** Up-facing lift of the shadow tint (0 = flat). */
		fill: number;
		/** N.L of the terminator and its minimum anti-alias half-width. */
		terminator: number;
		softness: number;
		/** Tone-mapping exposure (neutral curve). */
		exposure: number;
		/** Sun elevation in radians: min + span * hash. */
		elevation: [number, number];
	};
	sky: {
		/** Gradient: deeper saturated zenith, paler horizon. */
		zenith: number;
		horizon: number;
		/** Sun-side glow added to the sky (linear multiplier colour). */
		glow: number;
		glowStrength: number;
		/** Cel cumulus: lit tops and the blue-grey undersides. */
		cloud: number;
		cloudShade: number;
		/** 0..1 how much of the sky the clouds cover (meadow 0.35). */
		cloudCover: number;
	};
	/**
	 * Aerial perspective: exponential fog toward `color` from `start` metres,
	 * 90% of `max` by `dense` metres, thinning toward `height` (world Y).
	 */
	fog: {
		color: number;
		start: number;
		dense: number;
		max: number;
		height: number;
	};
	/** Ink outline colour (a dark teal-navy by day). */
	ink: number;
}

/** A partial Mood: any subset of each group (for night / weather variants). */
export type MoodOverride = { [K in keyof Mood]?: Partial<Mood[K]> };

/** `look` with some of its mood replaced (the rest of the look is shared). */
export function withMood(look: Look, over: MoodOverride): Look {
	return {
		...look,
		light: { ...look.light, ...over.light },
		sky: { ...look.sky, ...over.sky },
		fog: { ...look.fog, ...over.fog },
		ink: over.ink ?? look.ink,
	};
}

export interface Look extends Mood {
	/** Palette entries replaced in this environment (sRGB hex). */
	palette: Partial<Record<ColorName, number>>;
	ground: {
		grass: number;
		grassDark: number;
		/** Runoff colour near the track (lerped from grass when absent). */
		worn?: number;
		dirt: number;
		rock: number;
		sand: number;
		/** 0..1 amounts of the shared ground shader's features. */
		flowers: number;
		stripes: number;
		strata: number;
	};
	water: { deep: number; shallow: number };
	road: { asphalt: number; kerb: number; kerbWhite: number };
	terrain: {
		hills: number;
		bumps: number;
		peaks: number;
		/** Far ring of peaks starts / is full at these distances from the road. */
		ring: [number, number];
		/** Terrace step (m) for mesas; 0 = smooth. */
		terrace: number;
		lake: boolean;
		/** The sea fills one side of the map. */
		sea: boolean;
	};
	scenery: {
		trees: [TreeShape, TreeShape];
		small: [SmallShape, SmallShape];
		/** Shift toward tree slot 1 (pine-like) in [-0.5, 0.5]. */
		treeBias: number;
		/** Grove noise threshold (lower = more forest). */
		grove: number;
		density: number;
		/** Rocks above this pick, small slot 0 above `bush`. */
		rock: number;
		bush: number;
		/** Height of the tallest tree shape at scale 1 (camera skyline). */
		treeTop: number;
		/** Wind sway multiplier for the foliage shader (0 for rock and cactus). */
		sway: number;
		landmark: Landmark;
		balloons: number;
	};
}

export const LOOKS: Record<Environment, Look> = {
	meadow: {
		palette: {},
		light: {
			lit: 0xfffbf2,
			shadow: 0x9497cc,
			fill: 0.06,
			terminator: 0.04,
			softness: 0.02,
			exposure: 1,
			elevation: [0.6, 0.25],
		},
		sky: {
			zenith: 0x1d9ee6,
			horizon: 0xc9effc,
			glow: 0xfff1d6,
			glowStrength: 0.18,
			cloud: 0xffffff,
			cloudShade: 0xb3bfdc,
			cloudCover: 0.35,
		},
		fog: { color: 0xd3e2f6, start: 70, dense: 600, max: 0.9, height: 220 },
		ink: 0x1b3a4e,
		ground: {
			grass: 0x6cc456,
			grassDark: 0x52ad4b,
			dirt: 0xb98a5c,
			rock: 0x9aa0aa,
			sand: 0xf0dba2,
			flowers: 1,
			stripes: 1,
			strata: 0,
		},
		water: { deep: 0x2f8fd6, shallow: 0x7fe0f0 },
		road: { asphalt: 0x5d6274, kerb: 0xe8403b, kerbWhite: 0xf7f4ee },
		terrain: {
			hills: 16,
			bumps: 3,
			peaks: 85,
			ring: [140, 420],
			terrace: 0,
			lake: true,
			sea: false,
		},
		scenery: {
			trees: ["round", "pine"],
			small: ["bush", "rock"],
			treeBias: 0,
			grove: 0.53,
			density: 1,
			rock: 0.94,
			bush: 0.86,
			treeTop: 7.2,
			sway: 1,
			landmark: "windmill",
			balloons: 3,
		},
	},
	// Red-rock desert in a late-afternoon sun: terraced mesas, hoodoos, cacti.
	canyon: {
		palette: {
			leaf0: 0x6fa35a,
			leaf1: 0x5b8f4e,
			leaf2: 0x86b866,
			leaf3: 0x4f7d48,
			bush: 0x9aa36a,
			bushFlower: 0xffb347,
			trunk: 0x8a6a4a,
			rock: 0xc9774a,
			rockDark: 0x9c5236,
			grass: 0xe6b47c,
			grassDark: 0xd49a62,
			sand: 0xf0d29a,
			dirt: 0xc8743f,
			roof: 0x2f6fd0,
			roofDark: 0x2456a8,
			standSeat: 0xe0733a,
			barrierBlue: 0x2f6fd0,
			wall: 0xf3e2c8,
		},
		light: {
			lit: 0xfff1df,
			shadow: 0x9c8cc4,
			fill: 0.05,
			terminator: 0.06,
			softness: 0.02,
			exposure: 1,
			elevation: [0.32, 0.1],
		},
		sky: {
			zenith: 0x2b8fd8,
			horizon: 0xf3dcc4,
			glow: 0xffb47a,
			glowStrength: 0.4,
			cloud: 0xfff4e8,
			cloudShade: 0xc4a8c8,
			cloudCover: 0.3,
		},
		fog: { color: 0xe6d2dc, start: 80, dense: 650, max: 0.9, height: 240 },
		ink: 0x283454,
		ground: {
			grass: 0xe6b47c,
			grassDark: 0xd49a62,
			worn: 0xedc79a,
			dirt: 0xc8743f,
			rock: 0xb85d3a,
			sand: 0xf0d29a,
			flowers: 0.12,
			stripes: 0,
			strata: 1,
		},
		water: { deep: 0x2f8fb6, shallow: 0x8fd8c8 },
		road: { asphalt: 0x665e60, kerb: 0xe86a35, kerbWhite: 0xf7efe2 },
		terrain: {
			hills: 5,
			bumps: 2,
			peaks: 72,
			ring: [90, 300],
			terrace: 13,
			lake: false,
			sea: false,
		},
		scenery: {
			trees: ["cactus", "hoodoo"],
			small: ["bush", "rock"],
			treeBias: -0.12,
			grove: 0.6,
			density: 0.8,
			rock: 0.88,
			bush: 0.8,
			treeTop: 7.5,
			sway: 0,
			landmark: "arch",
			balloons: 3,
		},
	},
	// Snow, pines and cold blue light under tall peaks.
	alpine: {
		palette: {
			leaf0: 0x2f7a5e,
			leaf1: 0x276d55,
			leaf2: 0x3d8a66,
			leaf3: 0x22604c,
			pine0: 0x2a6f57,
			pine1: 0x225f4c,
			trunk: 0x6e4a36,
			rock: 0x8f97a8,
			rockDark: 0x6b7386,
			grass: 0xeef3fb,
			grassDark: 0xcfdbee,
			bush: 0xeef3fb,
			bushFlower: 0xcfdbee,
			roof: 0xb7412f,
			roofDark: 0x8f3224,
			standSeat: 0x2f5fc8,
		},
		light: {
			lit: 0xf8fbff,
			shadow: 0x8d9fd6,
			fill: 0.07,
			terminator: 0.04,
			softness: 0.02,
			exposure: 1,
			elevation: [0.5, 0.2],
		},
		sky: {
			zenith: 0x1f8fe0,
			horizon: 0xd6eefc,
			glow: 0xeef6ff,
			glowStrength: 0.15,
			cloud: 0xffffff,
			cloudShade: 0xadbcdc,
			cloudCover: 0.28,
		},
		fog: { color: 0xd6e0f4, start: 60, dense: 560, max: 0.9, height: 260 },
		ink: 0x1d3552,
		ground: {
			grass: 0xeef3fb,
			grassDark: 0xd3deef,
			worn: 0xdfe7f3,
			dirt: 0x9aa3b4,
			rock: 0x7d8597,
			sand: 0xc9d4e4,
			flowers: 0,
			stripes: 0.35,
			strata: 0,
		},
		water: { deep: 0x2a7fb0, shallow: 0x9fe3ea },
		road: { asphalt: 0x575f72, kerb: 0x2f6fd8, kerbWhite: 0xf4f7fb },
		terrain: {
			hills: 20,
			bumps: 3,
			peaks: 160,
			ring: [120, 420],
			terrace: 0,
			lake: true,
			sea: false,
		},
		scenery: {
			trees: ["snowPine", "fir"],
			small: ["snowbank", "snowRock"],
			treeBias: 0,
			grove: 0.5,
			density: 1,
			rock: 0.93,
			bush: 0.83,
			treeTop: 7.6,
			sway: 0.6,
			landmark: "chalet",
			balloons: 2,
		},
	},
	// Seaside: green dunes, beaches, palms and a lighthouse on the shore.
	coast: {
		palette: {
			leaf0: 0x4cc26a,
			leaf1: 0x2fae6a,
			leaf2: 0x7ad65c,
			leaf3: 0x2a9a5e,
			trunk: 0xb08a5e,
			rock: 0x9e988c,
			rockDark: 0x7a756c,
			grass: 0x86cf62,
			grassDark: 0x6fbf55,
			sand: 0xf6e3b0,
			bush: 0x5dbb5a,
			bushFlower: 0xff6f91,
			roof: 0x2f86d8,
			roofDark: 0x2468ad,
			standSeat: 0xff7a5a,
			barrierBlue: 0x23a7c4,
		},
		light: {
			lit: 0xfffcf4,
			shadow: 0x8fa0d2,
			fill: 0.06,
			terminator: 0.04,
			softness: 0.02,
			exposure: 1,
			elevation: [0.65, 0.25],
		},
		sky: {
			zenith: 0x12a4e6,
			horizon: 0xc6f1fb,
			glow: 0xfff3d4,
			glowStrength: 0.16,
			cloud: 0xffffff,
			cloudShade: 0xb0c2de,
			cloudCover: 0.32,
		},
		fog: { color: 0xd0e6f6, start: 80, dense: 650, max: 0.9, height: 220 },
		ink: 0x173d50,
		ground: {
			grass: 0x86cf62,
			grassDark: 0x6fbf55,
			dirt: 0xc9a77a,
			rock: 0x9e988c,
			sand: 0xf6e3b0,
			flowers: 0.5,
			stripes: 0.8,
			strata: 0,
		},
		water: { deep: 0x1c86c9, shallow: 0x62e2dc },
		road: { asphalt: 0x5f6472, kerb: 0x1fa9c4, kerbWhite: 0xf7f4ee },
		terrain: {
			hills: 9,
			bumps: 2,
			peaks: 60,
			ring: [160, 440],
			terrace: 0,
			lake: false,
			sea: true,
		},
		scenery: {
			trees: ["palm", "round"],
			small: ["grass", "rock"],
			treeBias: -0.1,
			grove: 0.56,
			density: 0.9,
			rock: 0.93,
			bush: 0.82,
			treeTop: 8,
			sway: 1,
			landmark: "lighthouse",
			balloons: 2,
		},
	},
};
