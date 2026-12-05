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

export interface Look {
	/** Palette entries replaced in this environment (sRGB hex). */
	palette: Partial<Record<ColorName, number>>;
	sky: {
		zenith: number;
		horizon: number;
		/** Sun-side glow added to the sky (linear multiplier colour). */
		glow: number;
		glowStrength: number;
		cloud: number;
		cloudShade: number;
		/** Cloud noise threshold: higher = fewer clouds (meadow 0.2). */
		cloudCover: number;
	};
	fog: { color: number; near: number; far: number };
	sun: {
		color: number;
		intensity: number;
		/** Elevation in radians: min + span * hash. */
		elevation: [number, number];
		hemiSky: number;
		hemiGround: number;
		hemi: number;
	};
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
		sky: {
			zenith: 0x3d8eea,
			horizon: 0xcfe9ff,
			glow: 0xffeccb,
			glowStrength: 0.22,
			cloud: 0xe4ecfb,
			cloudShade: 0xfffefb,
			cloudCover: 0.2,
		},
		fog: { color: 0xcfe9ff, near: 200, far: 1400 },
		sun: {
			color: 0xfff3df,
			intensity: 3.0,
			elevation: [0.6, 0.25],
			hemiSky: 0xcfe3ff,
			hemiGround: 0x8fae6a,
			hemi: 1.0,
		},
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
		sky: {
			zenith: 0x4a7fc4,
			horizon: 0xffcf9e,
			glow: 0xff9a50,
			glowStrength: 0.55,
			cloud: 0xe7a98a,
			cloudShade: 0xffe2c4,
			cloudCover: 0.32,
		},
		fog: { color: 0xf5cfa4, near: 240, far: 1500 },
		sun: {
			color: 0xffc58e,
			intensity: 3.3,
			elevation: [0.32, 0.1],
			hemiSky: 0xffd9b3,
			hemiGround: 0xb5653d,
			hemi: 0.9,
		},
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
		sky: {
			zenith: 0x3d7ad6,
			horizon: 0xdde9f7,
			glow: 0xe6f0ff,
			glowStrength: 0.18,
			cloud: 0xb3c4e4,
			cloudShade: 0xf7faff,
			cloudCover: 0.14,
		},
		fog: { color: 0xd9e5f3, near: 160, far: 1200 },
		sun: {
			color: 0xeef4ff,
			intensity: 2.8,
			elevation: [0.5, 0.2],
			hemiSky: 0xcfe0ff,
			hemiGround: 0xa6b8d6,
			hemi: 1.15,
		},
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
		sky: {
			zenith: 0x2f9be8,
			horizon: 0xc4ecff,
			glow: 0xfff0c8,
			glowStrength: 0.2,
			cloud: 0xc9dcf7,
			cloudShade: 0xffffff,
			cloudCover: 0.24,
		},
		fog: { color: 0xc8ecff, near: 240, far: 1550 },
		sun: {
			color: 0xfff6e6,
			intensity: 3.1,
			elevation: [0.65, 0.25],
			hemiSky: 0xd2f0ff,
			hemiGround: 0x9fc98a,
			hemi: 1.05,
		},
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
