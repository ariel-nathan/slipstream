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
export type Landmark =
	| "windmill"
	| "arch"
	| "chalet"
	| "lighthouse"
	| "clocktower"
	| "none";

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
export function withMood<T extends Mood>(look: T, over: MoodOverride): T {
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
	road: {
		asphalt: number;
		kerb: number;
		kerbWhite: number;
		/** Glowing road edges and bands (emissive, so they bloom); 0 = none. */
		neon?: number;
	};
	/** Open sky all round: stars by day too, below the horizon, and a nebula. */
	space?: boolean;
	/** This environment's own night (instead of the shared NIGHT_LOOK). */
	night?: MoodOverride;
	/** Kart lights stay on at least this much by day (0..1, render only). */
	kartLights?: number;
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
		/** The ground lies this far (m) below the lowest road, unshaped by it. */
		drop?: number;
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
		/** City blocks along the streets (0..1 how built-up; city.ts). */
		buildings?: number;
		/** Glowing hoops floating beside the road (skyway). */
		hoops?: number;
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
		fog: { color: 0xcdd7f2, start: 70, dense: 680, max: 0.9, height: 220 },
		ink: 0x1b3a4e,
		ground: {
			grass: 0x98c97c,
			grassDark: 0x88bd70,
			worn: 0xc2d6a0,
			dirt: 0xc7a07c,
			rock: 0xb0abbe,
			sand: 0xf2e1bc,
			flowers: 1,
			stripes: 1,
			strata: 0,
		},
		water: { deep: 0x2f8fd6, shallow: 0x7fe0f0 },
		road: { asphalt: 0x8b8593, kerb: 0xee4a43, kerbWhite: 0xf7f4ee },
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
			rock: 0xcf8c68,
			rockDark: 0xa96d5b,
			grass: 0xe9c79f,
			grassDark: 0xddb58a,
			sand: 0xf3dcb4,
			dirt: 0xcf9068,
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
			cloudShade: 0xd9c6dc,
			cloudCover: 0.3,
		},
		fog: { color: 0xe6d2dc, start: 80, dense: 650, max: 0.9, height: 240 },
		ink: 0x283454,
		ground: {
			grass: 0xe9c79f,
			grassDark: 0xddb58a,
			worn: 0xf0d5b0,
			dirt: 0xcf9068,
			rock: 0xc47a5c,
			sand: 0xf3dcb4,
			flowers: 0.12,
			stripes: 0,
			strata: 1,
		},
		water: { deep: 0x2f8fb6, shallow: 0x8fd8c8 },
		road: { asphalt: 0x9a8a88, kerb: 0xef6a3a, kerbWhite: 0xf7efe2 },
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
			leaf0: 0x3f7f68,
			leaf1: 0x376f5d,
			leaf2: 0x4d8c70,
			leaf3: 0x30614f,
			pine0: 0x3f7c6c,
			pine1: 0x356b5e,
			trunk: 0x6e4a36,
			rock: 0xa3a3bc,
			rockDark: 0x82809e,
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
		fog: { color: 0xd2dcf4, start: 60, dense: 640, max: 0.86, height: 260 },
		ink: 0x1d3552,
		ground: {
			grass: 0xeef3fb,
			grassDark: 0xd3deef,
			worn: 0xdfe7f3,
			dirt: 0xaaa8c0,
			rock: 0x9894b0,
			sand: 0xc9d4e4,
			flowers: 0,
			stripes: 0.35,
			strata: 0,
		},
		water: { deep: 0x2a7fb0, shallow: 0x9fe3ea },
		road: { asphalt: 0x878aa0, kerb: 0x2f6fe0, kerbWhite: 0xf4f7fb },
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
			leaf0: 0x6cbc72,
			leaf1: 0x4ea46e,
			leaf2: 0x92cc6c,
			leaf3: 0x478f66,
			trunk: 0xb08a5e,
			rock: 0xb3adb8,
			rockDark: 0x8f8a9c,
			grass: 0x9fcf7c,
			grassDark: 0x8cc06d,
			sand: 0xf6e3b0,
			bush: 0x6fb266,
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
			grass: 0x9fcf7c,
			grassDark: 0x8cc06d,
			dirt: 0xd2b48e,
			rock: 0xb3adb8,
			sand: 0xf6e3b0,
			flowers: 0.5,
			stripes: 0.8,
			strata: 0,
		},
		water: { deep: 0x1c86c9, shallow: 0x62e2dc },
		road: { asphalt: 0x8d8a96, kerb: 0x14aac8, kerbWhite: 0xf7f4ee },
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
	// A glowing ribbon high in a clear night: the road is the light, the
	// stars are everywhere (below the horizon too), the ground is a dim haze
	// far below. Rails where it is hard, open edges where it is easy.
	skyway: {
		palette: {
			barrierBlue: 0x6a3cff,
			white: 0x7ef2ff,
			yellow: 0xff5ad8,
			offWhite: 0xd8d0ff,
			darkMetal: 0x2a2450,
			grass: 0x1d1840,
			grassDark: 0x181436,
			stand: 0x3b3170,
			standSeat: 0xff5ad8,
			roof: 0x6a3cff,
			roofDark: 0x4a2cc0,
			wall: 0x2e285a,
			metal: 0x9a92d8,
		},
		light: {
			lit: 0xc9c4ff,
			shadow: 0x4a3f8c,
			fill: 0.14,
			terminator: 0.05,
			softness: 0.03,
			exposure: 1.05,
			elevation: [0.75, 0.25],
		},
		sky: {
			zenith: 0x05051a,
			horizon: 0x2a1450,
			glow: 0xd6c8ff,
			glowStrength: 0.08,
			cloud: 0x2a2450,
			cloudShade: 0x1a1636,
			cloudCover: 0,
		},
		fog: { color: 0x1a1240, start: 120, dense: 900, max: 0.85, height: 400 },
		ink: 0x0b0820,
		ground: {
			grass: 0x1d1840,
			grassDark: 0x181436,
			worn: 0x1d1840,
			dirt: 0x241c4a,
			rock: 0x2a2450,
			sand: 0x2a2450,
			flowers: 0,
			stripes: 0,
			strata: 0,
		},
		water: { deep: 0x0d0a2a, shallow: 0x2a1f60 },
		road: { asphalt: 0x2a2258, kerb: 0xff4fd8, kerbWhite: 0x5ef0ff, neon: 1 },
		space: true,
		// Already night: the "night" rule only deepens it a little.
		night: {
			light: { lit: 0xa49ee6, shadow: 0x2f2766, fill: 0.12 },
			sky: { zenith: 0x02020c, horizon: 0x1c0d3c, glowStrength: 0.06 },
			fog: { color: 0x100b2c, start: 100, dense: 760 },
			ink: 0x060414,
		},
		kartLights: 0.85,
		terrain: {
			hills: 30,
			bumps: 4,
			peaks: 40,
			ring: [200, 520],
			terrace: 0,
			lake: false,
			sea: false,
			drop: 140,
		},
		scenery: {
			trees: ["round", "pine"],
			small: ["rock", "rock"],
			treeBias: 0,
			grove: 0.9,
			density: 0,
			rock: 0.94,
			bush: 0.86,
			treeTop: 1,
			sway: 0,
			landmark: "none",
			balloons: 0,
			hoops: 14,
		},
	},
	// Old-town streets on a bright afternoon: paved squares, street trees,
	// blocks of houses and shops along every street, a clock tower.
	city: {
		palette: {
			grass: 0xd9cfbf,
			grassDark: 0xcfc3b0,
			sand: 0xe8dcc6,
			dirt: 0xc4b39a,
			rock: 0xb8b0b4,
			rockDark: 0x958c98,
			leaf0: 0x6fb862,
			leaf1: 0x5aa25e,
			leaf2: 0x8fc96a,
			leaf3: 0x4b8f66,
			bush: 0x6aad66,
			bushFlower: 0xff7eb6,
			barrierBlue: 0x3b4a6b,
			roof: 0xc8553d,
			roofDark: 0x9c3f2e,
			wall: 0xf4e8d4,
			standSeat: 0x2f86d8,
		},
		light: {
			lit: 0xfff6ea,
			shadow: 0x8c8fc4,
			fill: 0.07,
			terminator: 0.04,
			softness: 0.02,
			exposure: 1,
			elevation: [0.5, 0.3],
		},
		sky: {
			zenith: 0x2a9ae0,
			horizon: 0xd4ecf8,
			glow: 0xffe9cc,
			glowStrength: 0.22,
			cloud: 0xffffff,
			cloudShade: 0xb8c0da,
			cloudCover: 0.3,
		},
		fog: { color: 0xd6dcef, start: 90, dense: 700, max: 0.85, height: 240 },
		ink: 0x2a2a48,
		ground: {
			grass: 0xd9cfbf,
			grassDark: 0xcfc3b0,
			worn: 0xcfc6b8,
			dirt: 0xc4b39a,
			rock: 0xb8b0b4,
			sand: 0xe8dcc6,
			flowers: 0,
			stripes: 0,
			strata: 0,
		},
		water: { deep: 0x2a7fb8, shallow: 0x5cc4d8 },
		road: { asphalt: 0x6f6c7c, kerb: 0xe8e2d6, kerbWhite: 0x9d97a6 },
		terrain: {
			hills: 2,
			bumps: 0.4,
			peaks: 30,
			ring: [260, 560],
			terrace: 0,
			lake: false,
			sea: false,
		},
		scenery: {
			trees: ["round", "round"],
			small: ["bush", "rock"],
			treeBias: 0,
			grove: 0.62,
			density: 0.35,
			rock: 0.97,
			bush: 0.8,
			treeTop: 7.2,
			sway: 0.7,
			landmark: "clocktower",
			balloons: 1,
			buildings: 1,
		},
	},
};
