/**
 * Seeded track generation and track-space queries.
 *
 * The seed picks an environment (meadow, canyon, alpine, coast) and a layout
 * family (classic, speedway, technical). A track starts as a seeded radial
 * polygon with hairpin "tongues" and an S-jog; every corner is rounded with a
 * circular fillet (tight for sharp turns, roomy for gentle ones) and lightly
 * blurred so curvature eases in and out. It is then given smooth hills (taller
 * in the mountains), a couple of jump crests, banking proportional to
 * curvature and a smoothly varying width, then resampled every ~1 m of 3D arc
 * length. Candidates that self-intersect, come too close to themselves or
 * curve too hard for their width are rejected and regenerated from a
 * deterministic sub-seed; candidates that miss their layout's features
 * (hairpins, an S-section, no hairpins on a speedway...) are scored down.
 */
import {
	atan2,
	clamp,
	hashInt,
	mod,
	mulberry32,
	PI,
	sin,
	smoothstep,
	TAU,
} from "./math.ts";
import type {
	Environment,
	Layout,
	Track,
	TrackJump,
	TrackProjection,
	TrackSample,
} from "./types.ts";

const GATE_COUNT = 12;
const MAX_ATTEMPTS = 400;
const MAX_BANK = (12 * PI) / 180;
/** Steepest banking a hand-made banked corner may reach (the skyway's). */
const EDIT_MAX_BANK = (22 * PI) / 180;
/** Extra clearance (m) between non-neighbouring parts of the road. */
const CLEARANCE = 7;
/** Start straight window behind / ahead of the line (m) that must be calm. */
const START_BACK = 60;
const START_AHEAD = 45;
/*
 * Ramps (docs/track-design-research.md). Run-up length (m) and lip slope:
 * min + span * rng. The road falls back to its base level over RAMP_FALL m
 * past the lip, so at 30 m/s a kart flies ~30 m (~1 s) and lands on the flat.
 */
const RAMP_RUN: [number, number] = [15, 4];
const RAMP_LIP_SLOPE: [number, number] = [0.2, 0.05];
const RAMP_FALL = 18;
const RAMP_CHANCE = 0.9;
/**
 * Where a ramp fits: straight road from `before` m ahead of the lip to `after`
 * m past it, no bend sharper than `maxK` (1/m: the landing drifts < 3 m off
 * line), and a size scale. The full ramp first, then a smaller kicker.
 */
const RAMP_FITS: [number, number, number, number][] = [
	[30, 60, 1 / 150, 1],
	[22, 42, 1 / 85, 0.8],
	[18, 34, 1 / 60, 0.7],
];
/** Lip at least this far from the start line, behind / ahead (m), and from a crest. */
const RAMP_START_BEHIND = 140;
const RAMP_START_AHEAD = 120;
const RAMP_CREST_GAP = 140;

/** The seeded rotation (any plain seed is one of these). Order is load-bearing. */
export const ENVIRONMENTS: readonly Environment[] = [
	"meadow",
	"canyon",
	"alpine",
	"coast",
];
/** Layout families of the seeded rotation. */
export const LAYOUTS: readonly Layout[] = ["classic", "speedway", "technical"];
/** Environments with their own seed range (envSeed), each with its own layout. */
export const EXTRA_ENVIRONMENTS: readonly Environment[] = ["skyway", "city"];
export const ALL_ENVIRONMENTS: readonly Environment[] = [
	...ENVIRONMENTS,
	...EXTRA_ENVIRONMENTS,
];
export const ALL_LAYOUTS: readonly Layout[] = [...LAYOUTS, "ribbon", "streets"];
/** The layout an extra environment's seeds get. */
export const EXTRA_LAYOUT: Partial<Record<Environment, Layout>> = {
	skyway: "ribbon",
	city: "streets",
};

/**
 * Extra environments live in their own seed range, so no seed that existed
 * before them changes: bit 29 set (bits 30-31 clear; bit 30 marks custom
 * tracks, trackcode.ts), bits 24-28 the index into EXTRA_ENVIRONMENTS, bits
 * 0-23 the track number. Random and daily seeds stay in 1..99999.
 */
export const EXTRA_SEED_BASE = 0x20000000;
const EXTRA_NUMBER_MASK = 0xffffff;
/** Short names for the seed text form (`sky-42`, `city-7`). */
const EXTRA_TAGS: Partial<Record<Environment, string>> = {
	skyway: "sky",
	city: "city",
};

export function isExtraSeed(seed: number): boolean {
	return seed >>> 29 === 1;
}

/** Seed of track number `n` (0..2^24-1) of an extra environment. */
export function envSeed(env: Environment, n: number): number {
	const i = Math.max(0, EXTRA_ENVIRONMENTS.indexOf(env));
	return (EXTRA_SEED_BASE | (i << 24) | (n & EXTRA_NUMBER_MASK)) >>> 0;
}

/** The extra environment of a seed in their range, else null. */
function extraEnv(seed: number): Environment | null {
	if (!isExtraSeed(seed)) return null;
	const i = (seed >>> 24) & 0x1f;
	return (
		EXTRA_ENVIRONMENTS[i] ??
		(EXTRA_ENVIRONMENTS[i % EXTRA_ENVIRONMENTS.length] as Environment)
	);
}

/** A seed as text: `sky-42` / `city-7` for the extra range, else the number. */
export function seedLabel(seed: number): string {
	const env = extraEnv(seed >>> 0);
	if (env && seed >>> 0 === envSeed(env, seed & EXTRA_NUMBER_MASK))
		return `${EXTRA_TAGS[env]}-${seed & EXTRA_NUMBER_MASK}`;
	return String(seed >>> 0);
}

/** Inverse of seedLabel (also takes a plain number); null if it is neither. */
export function parseSeedLabel(text: string): number | null {
	const t = text.trim().toLowerCase();
	const m = /^([a-z]+)-(\d{1,8})$/.exec(t);
	if (m) {
		const env = EXTRA_ENVIRONMENTS.find((e) => EXTRA_TAGS[e] === m[1]);
		return env ? envSeed(env, Number(m[2])) : null;
	}
	if (!/^\d+$/.test(t)) return null;
	const n = Number(t);
	return Number.isFinite(n) ? n >>> 0 : null;
}

/**
 * A random track seed from two uniform numbers in [0, 1): every environment
 * equally likely (a third of rolls land on skyway or city), track 1..99999.
 */
export function rollSeed(a: number, b: number): number {
	const n = 1 + Math.floor(b * 99999);
	const share = EXTRA_ENVIRONMENTS.length / ALL_ENVIRONMENTS.length;
	if (a >= share) return n;
	const env = EXTRA_ENVIRONMENTS[
		Math.floor((a / share) * EXTRA_ENVIRONMENTS.length)
	] as Environment;
	return envSeed(env, n);
}

/** The seed's environment and layout (fixed before any candidate is built). */
export function trackStyle(seed: number): { env: Environment; layout: Layout } {
	const extra = extraEnv(seed >>> 0);
	if (extra) return { env: extra, layout: EXTRA_LAYOUT[extra] as Layout };
	const env = ENVIRONMENTS[
		hashInt(seed, 0xe417) % ENVIRONMENTS.length
	] as Environment;
	// Classic is the most common; the mountains lean technical, the coast fast.
	const u = (hashInt(seed, 0x1a70) % 1000) / 1000;
	const fast = env === "coast" ? 0.4 : env === "meadow" ? 0.3 : 0.22;
	const tech = env === "alpine" || env === "canyon" ? 0.38 : 0.28;
	const layout: Layout =
		u < fast ? "speedway" : u < fast + tech ? "technical" : "classic";
	return { env, layout };
}

interface Built {
	track: Track;
	score: number;
	/** How it was made, for specFromSeed (trackspec.ts). */
	shape: BuiltShape;
}

/**
 * The polygon a track was built from and what was rolled for it: enough for
 * trackspec.ts to turn any seed into an editable spec (specFromSeed).
 */
export interface BuiltShape {
	/** Polygon corners after the length rescale (m) and their fillet picks (0..1). */
	px: number[];
	pz: number[];
	picks: number[];
	/** mulberry32 state the hills, width, palette and name were rolled from. */
	hillSeed: number;
	/** Start line as a fraction of the planar loop. */
	start: number;
	/** Crests: centre and half-width as lap fractions from the start line. */
	crests: { at: number; half: number }[];
	/** Ramps: lip as a lap fraction from the start line, run-up and rise (m). */
	ramps: ShapeRamp[];
}

/** A ramp of a hand-made track: lip at lap fraction `at` from the line. */
export interface ShapeRamp {
	at: number;
	run: number;
	rise: number;
}

/**
 * Knobs of a hand-made track (trackspec.ts); generated tracks have none. The
 * polygon is used as is (no length rescale).
 */
export interface CustomShape {
	/** Start line as a fraction of the planar loop, null = the calmest stretch. */
	start: number | null;
	/** Hill amplitude factor (1 = the environment's usual). */
	hills: number;
	/** Number of crests, null = rolled as for a generated track. */
	crests: number | null;
	/** Ramps where they are, null = placed as for a generated track. */
	ramps: ShapeRamp[] | null;
	/** Seed of the ramp stream (generated tracks use the track seed's). */
	rampSeed: number;
	/**
	 * Elevation and width offsets (m) by planar arc length on the dense loop,
	 * and optionally a banking gain (1 = as generated; banking may then reach
	 * EDIT_MAX_BANK).
	 */
	offsets(
		x: Float64Array,
		z: Float64Array,
		cum: Float64Array,
	): {
		elev(s: number): number;
		width(s: number): number;
		bank?(s: number): number;
	};
}

/** Layout features found by scoreFeatures. */
interface Features {
	hairpins: number;
	sSection: boolean;
	/** Distinct corners (runs of curvature above ~1/45 m). */
	corners: number;
	lengthOk: boolean;
	/** Lap length (m). */
	length: number;
}

/** Shape knobs of a layout family. */
interface Profile {
	/** Target length: min + span * rng (m). */
	len: [number, number];
	/** Polygon points: min + floor(rng * span). */
	points: [number, number];
	/** Loop aspect ratio: min + span * rng. */
	aspect: [number, number];
	/** Point radius jitter: R * (1 - jitter + jitter * rng). */
	jitter: number;
	/** Hairpins: base, plus one with this chance. */
	hairpins: [number, number];
	sChance: number;
	/** Fillet radius multiplier and the floor of the random fillet pick. */
	fillet: number;
	pickMin: number;
	/** Base road width (m) and banking gain (rad per 1/m of curvature). */
	width: number;
	bank: number;
	/** Hill amplitude multiplier. */
	hills: number;
	score(f: Features): number;
	/** Score that accepts a candidate at once. */
	accept: number;
	/** Hairpin tongue chord (m): min + span * rng (default [34, 10]). */
	chord?: [number, number];
	/** Banking limit (rad, default MAX_BANK). */
	maxBank?: number;
	/** Steepest hill grade (rise over run): the hills are scaled down to it. */
	gradeCap?: number;
}

const PROFILES: Record<Layout, Profile> = {
	classic: {
		len: [1120, 380],
		points: [8, 4],
		aspect: [1, 0.5],
		jitter: 0.32,
		hairpins: [1, 0.75],
		sChance: 0.8,
		fillet: 1,
		pickMin: 0,
		width: 15.8,
		bank: 4.6,
		hills: 1,
		score: (f) =>
			Math.min(f.hairpins, 2) * 1.5 +
			(f.sSection ? 1 : 0) +
			(f.lengthOk ? 1 : 0),
		accept: 5,
	},
	// Long sweepers: few points, roomy fillets, no hairpins, wider and banked.
	speedway: {
		len: [1300, 170],
		points: [5, 3],
		aspect: [1.3, 0.5],
		jitter: 0.18,
		hairpins: [0, 0],
		sChance: 0.55,
		fillet: 1.9,
		pickMin: 0.45,
		width: 16.8,
		bank: 6.2,
		hills: 0.75,
		score: (f) =>
			(f.hairpins === 0 ? 2 : 0) +
			(f.sSection ? 0.5 : 0) +
			(f.lengthOk ? 1 : 0),
		accept: 3,
	},
	// Busy: more corners, tighter fillets, two or three hairpins.
	technical: {
		len: [1020, 300],
		points: [10, 4],
		aspect: [1, 0.4],
		jitter: 0.42,
		hairpins: [2, 0.45],
		sChance: 0.9,
		fillet: 0.8,
		pickMin: 0,
		width: 15.2,
		bank: 4.6,
		hills: 1,
		score: (f) =>
			Math.min(f.hairpins, 3) * 1.5 +
			(f.sSection ? 1 : 0) +
			(f.lengthOk ? 1 : 0) +
			(f.corners >= 10 ? 1 : 0),
		accept: 6,
	},
	// Skyway: long, sweeping and banked, with wide hairpins and big height
	// changes (docs/map-concepts.md): fewer points, roomy fillets, a wide
	// hairpin tongue, banking up to 22 degrees and hills up to 17% grade.
	ribbon: {
		len: [1420, 260],
		points: [6, 3],
		aspect: [1.1, 0.5],
		jitter: 0.3,
		hairpins: [1, 0.55],
		sChance: 0.75,
		fillet: 1.6,
		pickMin: 0.35,
		width: 16.4,
		bank: 11,
		hills: 1,
		chord: [58, 14],
		maxBank: (22 * PI) / 180,
		gradeCap: 0.17,
		score: (f) =>
			(f.length >= 1350 && f.length <= 1800 ? 1.5 : 0) +
			(f.sSection ? 1 : 0) +
			(f.corners >= 5 ? 1 : 0),
		accept: 3.5,
	},
	// City: the polygon is a loop of city blocks (streetsPolygon), so most
	// corners are 90 degree street corners with tight fillets.
	streets: {
		len: [1080, 220],
		points: [0, 0],
		aspect: [1, 0],
		jitter: 0,
		hairpins: [0, 0],
		sChance: 0,
		fillet: 0.85,
		pickMin: 0,
		width: 14.8,
		bank: 2.5,
		hills: 0.4,
		gradeCap: 0.08,
		score: (f) =>
			(f.length >= 950 && f.length <= 1400 ? 1 : 0) +
			(f.corners >= 8 ? 1 : 0) +
			(f.corners >= 11 ? 1 : 0),
		accept: 3,
	},
};

/** Hill amplitude (m, +-) by environment: base + span * rng. */
const HILLS: Record<Environment, [number, number]> = {
	meadow: [10, 5],
	canyon: [12, 4],
	alpine: [13, 4],
	coast: [6, 5],
	skyway: [24, 8],
	city: [3, 2],
};

export function generateTrack(seed: number): Track {
	return generateBuilt(seed).track;
}

/** The polygon and rolls behind generateTrack(seed) (see BuiltShape). */
export function seedShape(seed: number): {
	env: Environment;
	layout: Layout;
	shape: BuiltShape;
} {
	const built = generateBuilt(seed);
	const { env, layout } = built.track.theme;
	return { env, layout, shape: built.shape };
}

function generateBuilt(seed: number): Built {
	const { env, layout } = trackStyle(seed);
	const accept = PROFILES[layout].accept;
	let best: Built | null = null;
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		const built = buildCandidate(
			seed,
			hashInt(seed, attempt, 0x7ac4),
			env,
			layout,
		);
		if (!built) continue;
		if (built.score >= accept) return built;
		if (!best || built.score > best.score) best = built;
	}
	return best ?? buildFallback(seed, env);
}

function buildCandidate(
	seed: number,
	sub: number,
	env: Environment,
	layout: Layout,
): Built | null {
	const P = PROFILES[layout];
	// Calls are counted: mulberry32's state after k calls is sub + k * step,
	// which lets specFromSeed resume the stream where buildFromPolygon took it.
	const stream = mulberry32(sub);
	let calls = 0;
	const rng = () => {
		calls++;
		return stream();
	};
	const targetLen = P.len[0] + P.len[1] * rng();
	if (layout === "streets") {
		const poly = streetsPolygon(rng);
		if (!poly) return null;
		// Roughly to size first: filleting works in metres.
		let per = 0;
		for (let i = 0; i < poly.px.length; i++) {
			const j = (i + 1) % poly.px.length;
			per += dist2(
				poly.px[i] as number,
				poly.pz[i] as number,
				poly.px[j] as number,
				poly.pz[j] as number,
			);
		}
		const f = targetLen / per;
		poly.px = poly.px.map((v) => v * f);
		poly.pz = poly.pz.map((v) => v * f);
		const hillSeed = (sub + Math.imul(calls, 0x6d2b79f5)) >>> 0;
		const built = buildFromPolygon(
			seed,
			rng,
			poly.px,
			poly.pz,
			poly.picks,
			targetLen,
			env,
			layout,
		);
		if (built) built.shape.hillSeed = hillSeed;
		return built;
	}
	const n = P.points[0] + Math.floor(rng() * P.points[1]);
	const aspect = P.aspect[0] + P.aspect[1] * rng();
	// Mean radius in metres such that the loop comes out near the target length.
	const R = targetLen / (TAU * 1.25);
	const ang: number[] = [];
	const rad: number[] = [];
	for (let i = 0; i < n; i++) {
		const a = (TAU * (i + (rng() - 0.5) * 0.5)) / n;
		const sa = sin(a) / aspect;
		const ca = cosr(a);
		const ellipse = 1 / Math.sqrt(sa * sa + ca * ca);
		ang.push(a);
		rad.push(R * (1 - P.jitter + P.jitter * rng()) * ellipse);
	}
	// Hairpins: replace a point by a two-point tongue (pointing in or out)
	// whose tip points sit ~32-42 m apart, giving a U-turn of radius ~16-21 m.
	// They are spread around the loop, never on neighbouring points.
	const tongue = new Int8Array(n);
	const hairpins = P.hairpins[0] + (rng() < P.hairpins[1] ? 1 : 0);
	const firstT = Math.floor(rng() * n);
	for (let h = 0; h < hairpins; h++) {
		const gap = Math.floor((h * n) / hairpins);
		const at = (firstT + gap + (h > 0 ? Math.floor(rng() * 2) : 0)) % n;
		if (tongue[at] || tongue[(at + 1) % n] || tongue[(at + n - 1) % n])
			continue;
		tongue[at] = rng() < 0.6 ? -1 : 1;
	}
	const px: number[] = [];
	const pz: number[] = [];
	const push = (a: number, r: number) => {
		px.push(sin(a) * r);
		pz.push(cosr(a) * r);
	};
	for (let i = 0; i < n; i++) {
		const a = ang[i] as number;
		const r = rad[i] as number;
		const t = tongue[i] as number;
		if (t === 0) {
			push(a, r);
			continue;
		}
		// Shoulders at the loop radius, tips pushed in (or out): a U with near-parallel legs.
		const tipR = t < 0 ? r * (0.3 + 0.15 * rng()) : r * (1.35 + 0.2 * rng());
		const [c0, c1] = P.chord ?? [34, 10];
		const chord = c0 + c1 * rng();
		const tipHalf = chord / 2 / tipR;
		const shoulderHalf = (chord + 4 * rng()) / 2 / r;
		push(a - shoulderHalf, r);
		push(a - tipHalf, tipR);
		push(a + tipHalf, tipR);
		push(a + shoulderHalf, r);
	}
	// S-section: on the longest edge, insert two points offset to opposite sides.
	if (rng() < P.sChance) {
		let e = 0;
		let eLen = 0;
		for (let i = 0; i < px.length; i++) {
			const j = (i + 1) % px.length;
			const l = dist2(
				px[i] as number,
				pz[i] as number,
				px[j] as number,
				pz[j] as number,
			);
			if (l > eLen) {
				eLen = l;
				e = i;
			}
		}
		const j = (e + 1) % px.length;
		const ax = px[e] as number;
		const az = pz[e] as number;
		const ex = (px[j] as number) - ax;
		const ez = (pz[j] as number) - az;
		const o = (0.09 + 0.05 * rng()) * eLen * (rng() < 0.5 ? -1 : 1);
		const nx = -ez / eLen;
		const nz = ex / eLen;
		const p1 = 0.33 + 0.04 * rng();
		const p2 = 0.63 + 0.04 * rng();
		px.splice(e + 1, 0, ax + ex * p1 + nx * o, ax + ex * p2 - nx * o);
		pz.splice(e + 1, 0, az + ez * p1 + nz * o, az + ez * p2 - nz * o);
	}
	// Fillet radius per polygon vertex: tight for sharp turns, roomy for gentle ones.
	const radii: number[] = [];
	for (let i = 0; i < px.length; i++)
		radii.push(P.pickMin + (1 - P.pickMin) * rng());
	const hillSeed = (sub + Math.imul(calls, 0x6d2b79f5)) >>> 0;
	const built = buildFromPolygon(
		seed,
		rng,
		px,
		pz,
		radii,
		targetLen,
		env,
		layout,
	);
	if (built) built.shape.hillSeed = hillSeed;
	return built;
}

function cosr(a: number): number {
	return sin(a + PI / 2);
}

/* ------------------------------------------------------------------------ */
/* City streets                                                              */

/**
 * A loop of city blocks: a grid of blocks with uneven column widths and row
 * heights, a few blocks taken off the edge (notches give the left-right
 * street jogs), and the outline of what is left as the polygon, so nearly
 * every corner is a 90 degree street corner. One outside corner becomes a
 * roundabout: the road veers out, sweeps 180 degrees round an island and
 * veers back (a plaza with a monument in the middle). Unit coordinates (one
 * block is about 1); buildFromPolygon rescales to the target length.
 */
function streetsPolygon(
	rng: () => number,
): { px: number[]; pz: number[]; picks: number[] } | null {
	const C = 4 + Math.floor(rng() * 3);
	const R = 3 + Math.floor(rng() * 2);
	const xs = [0];
	for (let i = 0; i < C; i++)
		xs.push((xs[i] as number) + 0.7 + 0.6 * rng() + (i === 1 ? 0.4 : 0));
	const zs = [0];
	for (let j = 0; j < R; j++) zs.push((zs[j] as number) + 0.7 + 0.6 * rng());
	const filled = new Uint8Array(C * R).fill(1);
	const at = (i: number, j: number) =>
		i >= 0 && j >= 0 && i < C && j < R ? (filled[j * C + i] as number) : 0;
	const valid = (): boolean => {
		let count = 0;
		let first = -1;
		for (let k = 0; k < C * R; k++)
			if (filled[k]) {
				count++;
				if (first < 0) first = k;
			}
		if (count < Math.ceil(C * R * 0.6)) return false;
		// No pinch points: two blocks touching only at a corner.
		for (let j = -1; j < R; j++)
			for (let i = -1; i < C; i++) {
				const a = at(i, j);
				const b = at(i + 1, j);
				const c = at(i, j + 1);
				const d = at(i + 1, j + 1);
				if (a === d && b === c && a !== b) return false;
			}
		// Connected.
		const seen = new Uint8Array(C * R);
		const stack = [first];
		seen[first] = 1;
		let reached = 0;
		while (stack.length > 0) {
			const k = stack.pop() as number;
			reached++;
			const i = k % C;
			const j = (k - i) / C;
			for (const [di, dj] of [
				[1, 0],
				[-1, 0],
				[0, 1],
				[0, -1],
			] as const) {
				const ni = i + di;
				const nj = j + dj;
				if (!at(ni, nj) || seen[nj * C + ni]) continue;
				seen[nj * C + ni] = 1;
				stack.push(nj * C + ni);
			}
		}
		return reached === count;
	};
	let notches = 2 + Math.floor(rng() * 3);
	for (let tries = 0; tries < 60 && notches > 0; tries++) {
		const i = Math.floor(rng() * C);
		const j = Math.floor(rng() * R);
		if (!at(i, j)) continue;
		if (at(i - 1, j) && at(i + 1, j) && at(i, j - 1) && at(i, j + 1)) continue;
		filled[j * C + i] = 0;
		if (valid()) notches--;
		else filled[j * C + i] = 1;
	}
	// Outline, counter-clockwise around the blocks (x right, z up).
	const W = C + 1;
	const next = new Map<number, number>();
	let edges = 0;
	const edge = (ai: number, aj: number, bi: number, bj: number) => {
		next.set(aj * W + ai, bj * W + bi);
		edges++;
	};
	for (let j = 0; j < R; j++)
		for (let i = 0; i < C; i++) {
			if (!at(i, j)) continue;
			if (!at(i, j - 1)) edge(i, j, i + 1, j);
			if (!at(i + 1, j)) edge(i + 1, j, i + 1, j + 1);
			if (!at(i, j + 1)) edge(i + 1, j + 1, i, j + 1);
			if (!at(i - 1, j)) edge(i, j + 1, i, j);
		}
	const loop: number[] = [];
	const start = next.keys().next().value as number;
	let v = start;
	do {
		loop.push(v);
		const nv = next.get(v);
		if (nv === undefined) return null;
		v = nv;
	} while (v !== start && loop.length <= edges);
	if (loop.length !== edges) return null;
	// Corners only (drop the points along straight edges).
	let px: number[] = [];
	let pz: number[] = [];
	const m = loop.length;
	for (let k = 0; k < m; k++) {
		const a = loop[(k + m - 1) % m] as number;
		const b = loop[k] as number;
		const c = loop[(k + 1) % m] as number;
		const d1 = [(b % W) - (a % W), Math.floor(b / W) - Math.floor(a / W)];
		const d2 = [(c % W) - (b % W), Math.floor(c / W) - Math.floor(b / W)];
		if (d1[0] === d2[0] && d1[1] === d2[1]) continue;
		px.push(xs[b % W] as number);
		pz.push(zs[Math.floor(b / W)] as number);
	}
	let picks = px.map(() => 0.15 + 0.55 * rng());
	// The roundabout: on an outside (left, counter-clockwise) corner whose two
	// streets are long enough for the veer out and back.
	const n = px.length;
	const RHO = 0.4;
	const E = Math.SQRT2 * RHO;
	const off = Math.floor(rng() * n);
	for (let q = 0; q < n; q++) {
		const k = (q + off) % n;
		const a = (k + n - 1) % n;
		const b = (k + 1) % n;
		const ux = (px[k] as number) - (px[a] as number);
		const uz = (pz[k] as number) - (pz[a] as number);
		const wx = (px[b] as number) - (px[k] as number);
		const wz = (pz[b] as number) - (pz[k] as number);
		const lu = Math.sqrt(ux * ux + uz * uz);
		const lw = Math.sqrt(wx * wx + wz * wz);
		if (ux * wz - uz * wx <= 0 || lu < 1.3 || lw < 1.3) continue;
		const u = [ux / lu, uz / lu] as const;
		const w = [wx / lw, wz / lw] as const;
		const P = [px[k] as number, pz[k] as number] as const;
		const at2 = (ca: number, cb: number): [number, number] => [
			P[0] + u[0] * ca + w[0] * cb,
			P[1] + u[1] * ca + w[1] * cb,
		];
		const ring: [number, number][] = [at2(-E, 0)];
		const rp = RHO * 1.08;
		for (const deg of [225, 270, 315, 360, 405]) {
			const t = (deg * PI) / 180;
			ring.push(at2(RHO + rp * cosr(t), -RHO + rp * sin(t)));
		}
		ring.push(at2(0, E));
		px.splice(k, 1, ...ring.map((r) => r[0]));
		pz.splice(k, 1, ...ring.map((r) => r[1]));
		picks.splice(k, 1, 0.3, 1, 1, 1, 1, 1, 0.3);
		break;
	}
	if (rng() < 0.5) {
		px = px.reverse();
		pz = pz.reverse();
		picks = picks.reverse();
	}
	return { px, pz, picks };
}

/**
 * City widths: the longest straight is the boulevard (wide), another
 * straight away from the start is a narrow lane between the buildings, both
 * eased in over a few metres so corners keep their room.
 */
function streetWidths(
	width: Float64Array,
	kWide: Float64Array,
	count: number,
	spacing: number,
	length: number,
	rng: () => number,
): void {
	const runs: { a: number; len: number }[] = [];
	let origin = 0;
	for (let i = 1; i < count; i++)
		if (Math.abs(kWide[i] as number) > Math.abs(kWide[origin] as number))
			origin = i;
	let cur = -1;
	for (let q = 0; q <= count; q++) {
		const i = (origin + q) % count;
		const straight = q < count && Math.abs(kWide[i] as number) < 1 / 160;
		if (straight && cur < 0) cur = q;
		if (!straight && cur >= 0) {
			runs.push({ a: origin + cur, len: (q - cur) * spacing });
			cur = -1;
		}
	}
	if (runs.length === 0) return;
	const shape = (run: { a: number; len: number }, w: number, ease: number) => {
		const inset = 12;
		for (let d = inset; d <= run.len - inset; d += spacing) {
			const i = (run.a + Math.round(d / spacing)) % count;
			const e = Math.min(d - inset, run.len - inset - d) / ease;
			const t = smoothstep(Math.min(1, e));
			const was = width[i] as number;
			const to = was + (w - was) * t;
			width[i] = w > was ? Math.max(was, to) : Math.min(was, to);
		}
	};
	runs.sort((x, y) => y.len - x.len || x.a - y.a);
	const blvd = runs[0] as { a: number; len: number };
	if (blvd.len > 110) shape(blvd, 19, 25);
	const nearStart = (r: { a: number; len: number }) => {
		const a = (r.a % count) * spacing;
		const b = a + r.len;
		const rel = (s: number) => mod(s + length / 2, length) - length / 2;
		return (rel(a) > -120 && rel(a) < 100) || (rel(b) > -120 && rel(b) < 100);
	};
	const lanes = runs.filter(
		(r) => r !== blvd && r.len >= 55 && r.len <= 170 && !nearStart(r),
	);
	if (lanes.length > 0) {
		const lane = lanes[Math.floor(rng() * lanes.length)] as typeof blvd;
		shape(lane, 11.5, 14);
	}
}

/** Canal half width (water and quays, m) and its humpback bridges' rise and half length (m). */
export const CANAL_HALF = 8;
const BRIDGE_RISE = 2.3;
const BRIDGE_HALF = 15;
/** The canal runs on this far (m) past its outermost bridges. */
const CANAL_REACH = 130;

/**
 * A straight canal across the town: a line square to a calm straight that
 * meets the road only on calm straights (2 to 4 times, each nearly square,
 * well apart along the lap and away from the start) and keeps clear of the
 * road everywhere else. Every crossing becomes a humpback bridge. Works on
 * the planar loop (sample i at planar arc length i * sp); null if no line
 * fits.
 */
function planCanal(
	flat: Float64Array,
	n: number,
	sp: number,
	absK: Float64Array,
	startS: number,
	L: number,
	sub: number,
): {
	x: number;
	z: number;
	dx: number;
	dz: number;
	t0: number;
	t1: number;
	crossings: number[];
} | null {
	const rng = mulberry32(sub);
	const calm = windowMax(
		absK,
		Math.round((BRIDGE_HALF + 10) / sp),
		Math.round((BRIDGE_HALF + 10) / sp),
	);
	const px = (i: number) => flat[mod(i, n) * 3] as number;
	const pz = (i: number) => flat[mod(i, n) * 3 + 2] as number;
	const lap = (a: number, b: number) => Math.abs(mod(a - b + L / 2, L) - L / 2);
	const okSpot = (s: number) => {
		const r = mod(s - startS + L / 2, L) - L / 2;
		return (
			(calm[mod(Math.round(s / sp), n)] as number) < 1 / 160 &&
			(r > START_AHEAD + BRIDGE_HALF + 15 ||
				r < -(START_BACK + BRIDGE_HALF + 15))
		);
	};
	/** Road centre to canal centre, at the least, away from the bridges (m). */
	const need = 10.5 + CANAL_HALF + 6;
	const stride = Math.max(1, Math.round(9 / sp));
	const off = Math.floor(rng() * n);
	let single: ReturnType<typeof planCanal> = null;
	for (let q = 0; q < n; q += stride) {
		const i = (q + off) % n;
		if (!okSpot(i * sp)) continue;
		const tx = px(i + 1) - px(i - 1);
		const tz = pz(i + 1) - pz(i - 1);
		const tl = Math.sqrt(tx * tx + tz * tz) || 1;
		// Square to the road here.
		const dx = -tz / tl;
		const dz = tx / tl;
		const ox = px(i);
		const oz = pz(i);
		// Every crossing of the line with the loop, along the line.
		const hits: { t: number; s: number; ok: boolean }[] = [];
		for (let j = 0; j < n; j++) {
			const ax = px(j);
			const az = pz(j);
			const ex = px(j + 1) - ax;
			const ez = pz(j + 1) - az;
			const den = dx * ez - dz * ex;
			if (Math.abs(den) < 1e-9) continue;
			// o + t d = a + u e
			const wx = ax - ox;
			const wz = az - oz;
			const t = (wx * ez - wz * ex) / den;
			const u = (wx * dz - wz * dx) / den;
			if (u < 0 || u >= 1) continue;
			const el = Math.sqrt(ex * ex + ez * ez) || 1;
			const s = (j + u) * sp;
			const square = Math.abs((dx * ex + dz * ez) / el) < 0.35;
			hits.push({ t, s, ok: square && okSpot(s) });
		}
		hits.sort((a, b) => a.t - b.t);
		let h0 = 0;
		for (let h = 1; h < hits.length; h++)
			if (
				Math.abs((hits[h] as { t: number }).t) <
				Math.abs((hits[h0] as { t: number }).t)
			)
				h0 = h;
		if (!hits[h0]?.ok) continue;
		// Take in bridges either way while they qualify and stay well apart
		// along the lap; the canal ends short of the first one that doesn't.
		const used = [hits[h0] as { t: number; s: number }];
		let lo = h0;
		let hi = h0;
		const fits = (c: { s: number; ok: boolean }) =>
			c.ok && used.every((u) => lap(u.s, c.s) >= 230);
		while (
			hi + 1 < hits.length &&
			fits(hits[hi + 1] as { s: number; ok: boolean })
		) {
			hi++;
			used.push(hits[hi] as { t: number; s: number });
		}
		while (lo > 0 && fits(hits[lo - 1] as { s: number; ok: boolean })) {
			lo--;
			used.push(hits[lo] as { t: number; s: number });
		}
		const tLo = (hits[lo] as { t: number }).t;
		const tHi = (hits[hi] as { t: number }).t;
		const t0 = Math.max(
			tLo - CANAL_REACH,
			lo > 0 ? (hits[lo - 1] as { t: number }).t + need + 6 : -Infinity,
		);
		const t1 = Math.min(
			tHi + CANAL_REACH,
			hi + 1 < hits.length
				? (hits[hi + 1] as { t: number }).t - need - 6
				: Infinity,
		);
		if (tLo - t0 < 30 || t1 - tHi < 30) continue;
		// Clear of the road away from its bridges.
		let ok = true;
		for (let j = 0; j < n && ok; j += 2) {
			const s = j * sp;
			if (used.some((c) => lap(s, c.s) < BRIDGE_HALF + 22)) continue;
			const wx = px(j) - ox;
			const wz = pz(j) - oz;
			const t = Math.max(t0, Math.min(t1, wx * dx + wz * dz));
			const ex = wx - dx * t;
			const ez = wz - dz * t;
			if (ex * ex + ez * ez < need * need) ok = false;
		}
		if (!ok) continue;
		const plan = {
			x: ox,
			z: oz,
			dx,
			dz,
			t0,
			t1,
			crossings: used.map((c) => c.s).sort((a, b) => a - b),
		};
		// Rather a canal right across the town (two bridges or more).
		if (used.length >= 2) return plan;
		single ??= plan;
	}
	return single;
}

/** A rounded-rectangle oval; always valid. Only used if every candidate failed. */
function buildFallback(seed: number, env: Environment): Built {
	const built = buildFromPolygon(
		seed,
		mulberry32(seed ^ 0x5eed),
		[-170, 170, 170, -170],
		[-70, -70, 70, 70],
		[1, 1, 1, 1],
		1000,
		env,
		"classic",
		false,
	);
	if (!built) throw new Error("fallback track failed");
	built.shape.hillSeed = (seed ^ 0x5eed) >>> 0;
	return built;
}

/* ------------------------------------------------------------------------ */

/**
 * Round every polygon corner with a circular fillet (radius picked from the
 * turn angle and a 0..1 random `pick`), then blur the result slightly so
 * curvature ramps in and out like a clothoid. Returns a closed polyline
 * sampled every ~0.5 m, or null if a corner is a cusp.
 */
function filletLoop(
	px: number[],
	pz: number[],
	picks: number[],
	scale: number,
): { x: Float64Array; z: Float64Array } | null {
	const n = px.length;
	const turn: number[] = [];
	const rad: number[] = [];
	const tanHalf: number[] = [];
	for (let i = 0; i < n; i++) {
		const a = (i + n - 1) % n;
		const b = (i + 1) % n;
		const ix = (px[i] as number) - (px[a] as number);
		const iz = (pz[i] as number) - (pz[a] as number);
		const ox = (px[b] as number) - (px[i] as number);
		const oz = (pz[b] as number) - (pz[i] as number);
		const th = atan2(ix * oz - iz * ox, ix * ox + iz * oz);
		if (Math.abs(th) > 2.75) return null;
		const at = Math.abs(th);
		const p = picks[i] as number;
		// `scale` only ever widens the hairpin-class turns (they are at the limit).
		const r =
			at > 1.25
				? (14 + 9 * p) * Math.max(1, scale)
				: (16 + (1 - at / 1.25) * (30 + 110 * p)) * scale;
		turn.push(th);
		rad.push(r);
		const h = at / 2;
		tanHalf.push(sin(h) / cosr(h));
	}
	// Shrink fillets that would overlap along an edge.
	for (let pass = 0; pass < 2; pass++) {
		for (let i = 0; i < n; i++) {
			const j = (i + 1) % n;
			const len = dist2(
				px[i] as number,
				pz[i] as number,
				px[j] as number,
				pz[j] as number,
			);
			const di = (rad[i] as number) * (tanHalf[i] as number);
			const dj = (rad[j] as number) * (tanHalf[j] as number);
			const room = 0.92 * len;
			if (di + dj > room) {
				const f = room / (di + dj);
				rad[i] = (rad[i] as number) * f;
				rad[j] = (rad[j] as number) * f;
			}
		}
	}
	const xs: number[] = [];
	const zs: number[] = [];
	const STEP = 0.5;
	for (let i = 0; i < n; i++) {
		const a = (i + n - 1) % n;
		const b = (i + 1) % n;
		let ux = (px[i] as number) - (px[a] as number);
		let uz = (pz[i] as number) - (pz[a] as number);
		const ul = Math.sqrt(ux * ux + uz * uz);
		ux /= ul;
		uz /= ul;
		let wx = (px[b] as number) - (px[i] as number);
		let wz = (pz[b] as number) - (pz[i] as number);
		const wl = Math.sqrt(wx * wx + wz * wz);
		wx /= wl;
		wz /= wl;
		const th = turn[i] as number;
		const r = rad[i] as number;
		const d = r * (tanHalf[i] as number);
		const ax = (px[i] as number) - ux * d;
		const az = (pz[i] as number) - uz * d;
		// Centre: rotate the incoming direction by +-90 degrees toward the turn.
		const sg = th >= 0 ? 1 : -1;
		const cx = ax - uz * sg * r;
		const cz = az + ux * sg * r;
		const steps = Math.max(1, Math.ceil((Math.abs(th) * r) / STEP));
		const vx = ax - cx;
		const vz = az - cz;
		for (let k = 0; k < steps; k++) {
			const phi = (th * k) / steps;
			const c = cosr(phi);
			const s = sin(phi);
			xs.push(cx + vx * c - vz * s);
			zs.push(cz + vx * s + vz * c);
		}
		// Straight to the next fillet's start.
		const bx = (px[i] as number) + wx * d;
		const bz = (pz[i] as number) + wz * d;
		const dn = (rad[b] as number) * (tanHalf[b] as number);
		const ex = (px[b] as number) - wx * dn;
		const ez = (pz[b] as number) - wz * dn;
		const sl = dist2(bx, bz, ex, ez);
		const ss = Math.max(1, Math.ceil(sl / STEP));
		for (let k = 0; k < ss; k++) {
			xs.push(bx + ((ex - bx) * k) / ss);
			zs.push(bz + ((ez - bz) * k) / ss);
		}
	}
	// Uniform resample, then blur to ease curvature in and out.
	const m0 = xs.length;
	const cum = new Float64Array(m0 + 1);
	const fx = Float64Array.from(xs);
	const fz = Float64Array.from(zs);
	for (let i = 0; i < m0; i++) {
		const j = (i + 1) % m0;
		cum[i + 1] =
			(cum[i] as number) +
			dist2(fx[i] as number, fz[i] as number, fx[j] as number, fz[j] as number);
	}
	const count = Math.round((cum[m0] as number) / STEP);
	const res = resampleClosed(fx, new Float64Array(m0), fz, cum, count, 0);
	let ox: Float64Array = new Float64Array(count);
	let oz: Float64Array = new Float64Array(count);
	for (let i = 0; i < count; i++) {
		ox[i] = res[i * 3] as number;
		oz[i] = res[i * 3 + 2] as number;
	}
	for (let pass = 0; pass < 3; pass++) {
		ox = smooth(ox, 7);
		oz = smooth(oz, 7);
	}
	return { x: ox, z: oz };
}

export function buildFromPolygon(
	seed: number,
	rng: () => number,
	cx: number[],
	cz: number[],
	picks: number[],
	targetLen: number,
	env: Environment,
	layout: Layout,
	validate = true,
	custom?: CustomShape,
): Built | null {
	const P = PROFILES[layout];
	// 1. Filleted loop, polygon rescaled once so the length lands near the target
	// (a hand-made polygon is used as drawn).
	let dense = filletLoop(cx, cz, picks, P.fillet);
	if (!dense) return null;
	let sx = cx;
	let sz = cz;
	if (!custom) {
		const firstLen = polyLength(dense.x, dense.z);
		const f = targetLen / firstLen;
		sx = cx.map((v) => v * f);
		sz = cz.map((v) => v * f);
		dense = filletLoop(sx, sz, picks, P.fillet);
		if (!dense) return null;
	}
	const dx = dense.x;
	const dz = dense.z;
	const m = dx.length;
	const cum2 = new Float64Array(m + 1);
	for (let i = 0; i < m; i++) {
		const j = (i + 1) % m;
		cum2[i + 1] =
			(cum2[i] as number) +
			dist2(dx[i] as number, dz[i] as number, dx[j] as number, dz[j] as number);
	}
	const L2 = cum2[m] as number;

	// 2. Coarse 1 m planar resample for curvature analysis.
	const n2 = Math.max(64, Math.round(L2));
	const sp2 = L2 / n2;
	const zeros = new Float64Array(m);
	const flat = resampleClosed(dx, zeros, dz, cum2, n2, 0);
	const k2 = smooth(smooth(planarCurvature(flat, n2, sp2), 4), 4);
	if (validate) {
		let maxK = 0;
		for (let i = 0; i < n2; i++)
			maxK = Math.max(maxK, Math.abs(k2[i] as number));
		if (maxK > 1 / 11) return null;
	}

	// 3. Start line: the calmest window of the loop.
	const winBack = Math.round(START_BACK / sp2);
	const winAhead = Math.round(START_AHEAD / sp2);
	const absK = new Float64Array(n2);
	for (let i = 0; i < n2; i++) absK[i] = Math.abs(k2[i] as number);
	const startCost = windowMax(absK, winBack, winAhead);
	let start = 0;
	for (let i = 1; i < n2; i++)
		if ((startCost[i] as number) < (startCost[start] as number)) start = i;
	const startS2 =
		custom && custom.start !== null ? custom.start * L2 : start * sp2;

	// 4. Elevation as a function of planar arc length: smooth hills + crests.
	const hillA = [3 + 4 * rng(), 2 + 3 * rng(), 0.6 + 1.6 * rng()];
	const hillP = [rng() * TAU, rng() * TAU, rng() * TAU];
	const [hBase, hSpan] = HILLS[env];
	const amp = (hBase + hSpan * rng()) * P.hills * (custom ? custom.hills : 1);
	const hill = (s: number): number => {
		const u = (s - startS2) / L2;
		let h = 0;
		for (let k = 0; k < 3; k++)
			h += (hillA[k] as number) * sin(TAU * (k + 1) * u + (hillP[k] as number));
		return h;
	};
	// Normalise hills to +-amp.
	let hMin = Number.POSITIVE_INFINITY;
	let hMax = Number.NEGATIVE_INFINITY;
	for (let i = 0; i < n2; i++) {
		const h = hill(i * sp2);
		if (h < hMin) hMin = h;
		if (h > hMax) hMax = h;
	}
	let hScale = (2 * amp) / Math.max(1e-6, hMax - hMin);
	if (P.gradeCap !== undefined) {
		let g = 0;
		for (let i = 0; i < n2; i++)
			g = Math.max(g, Math.abs(hill((i + 1) * sp2) - hill(i * sp2)) / sp2);
		if (g * hScale > P.gradeCap) hScale = P.gradeCap / g;
	}
	const hMid = (hMax + hMin) / 2;
	// Crests sit on straight bits away from the start.
	const crestCost = windowMax(absK, Math.round(40 / sp2), Math.round(40 / sp2));
	const crests: { s: number; h: number; w: number }[] = [];
	// City streets (crests left automatic): a canal across the town, with a
	// humpback bridge wherever the road meets it. Those are the crests.
	const canal =
		layout === "streets" && (!custom || custom.crests === null)
			? planCanal(flat, n2, sp2, absK, startS2, L2, hashInt(seed, 0xca7a1))
			: null;
	if (canal)
		for (const c of canal.crossings)
			crests.push({ s: c, h: BRIDGE_RISE, w: BRIDGE_HALF });
	const rolled = canal ? 0 : 1 + (rng() < 0.55 ? 1 : 0);
	const wantCrests = custom && custom.crests !== null ? custom.crests : rolled;
	for (let c = 0; c < wantCrests; c++) {
		let bestI = -1;
		let bestC = 1 / 220;
		const offset = Math.floor(rng() * n2);
		for (let q = 0; q < n2; q++) {
			const i = (q + offset) % n2;
			const rel = mod(i * sp2 - startS2 + L2 / 2, L2) - L2 / 2;
			if (rel > -110 && rel < 90) continue;
			let near = false;
			for (const cr of crests)
				if (Math.abs(mod(i * sp2 - cr.s + L2 / 2, L2) - L2 / 2) < 220)
					near = true;
			if (near) continue;
			const cc = crestCost[i] as number;
			if (cc < bestC) {
				bestC = cc;
				bestI = i;
				if (cc < 1 / 900) break;
			}
		}
		if (bestI >= 0)
			crests.push({ s: bestI * sp2, h: 2.6 + 0.6 * rng(), w: 22 + 4 * rng() });
	}
	// A ramp goes on the straightest stretch away from the start: a quadratic
	// run-up to a lip, then the road falls away (see RAMP_* and the research
	// notes in docs/track-design-research.md). A crest too close to it goes.
	// Its own rng keeps the rest of the track (width, theme, name) as it was
	// before ramps existed.
	const frng = mulberry32(custom ? custom.rampSeed : hashInt(seed, 0x4a3e));
	const ramps: { s: number; run: number; rise: number }[] =
		custom?.ramps?.map((r) => ({
			s: mod(startS2 + r.at * L2, L2),
			run: r.run,
			rise: r.rise,
		})) ?? [];
	// Every track gets at least one jump if the road allows.
	const wantRamp = frng() < RAMP_CHANCE || crests.length === 0;
	const offset = Math.floor(frng() * n2);
	const run = RAMP_RUN[0] + RAMP_RUN[1] * frng();
	const slope = RAMP_LIP_SLOPE[0] + RAMP_LIP_SLOPE[1] * frng();
	// A full ramp on a long straight, else a smaller kicker on a shorter one.
	for (const [before, after, maxK, scale] of RAMP_FITS) {
		if (!wantRamp || ramps.length > 0 || custom?.ramps) break;
		const landCost = windowMax(
			absK,
			Math.round(before / sp2),
			Math.round(after / sp2),
		);
		let bestI = -1;
		let bestC = maxK;
		for (let q = 0; q < n2; q++) {
			const i = (q + offset) % n2;
			const rel = mod(i * sp2 - startS2 + L2 / 2, L2) - L2 / 2;
			if (rel > -RAMP_START_BEHIND && rel < RAMP_START_AHEAD) continue;
			// A bridge keeps its hump: no ramp near it.
			if (
				canal?.crossings.some(
					(c) =>
						Math.abs(mod(i * sp2 - c + L2 / 2, L2) - L2 / 2) < RAMP_CREST_GAP,
				)
			)
				continue;
			const cc = landCost[i] as number;
			if (cc < bestC) {
				bestC = cc;
				bestI = i;
			}
		}
		if (bestI >= 0)
			ramps.push({
				s: bestI * sp2,
				run: run * scale,
				rise: (slope * scale * run * scale) / 2,
			});
	}
	const crestOnly = crests.filter(
		(c) =>
			!ramps.some(
				(r) => Math.abs(mod(c.s - r.s + L2 / 2, L2) - L2 / 2) < RAMP_CREST_GAP,
			),
	);
	const elevation = (s: number): number => {
		let h = (hill(s) - hMid) * hScale;
		for (const c of crestOnly) {
			const d = mod(s - c.s + L2 / 2, L2) - L2 / 2;
			const x = d / c.w;
			if (x > -1 && x < 1) {
				const b = 1 - x * x;
				h += c.h * b * b;
			}
		}
		for (const r of ramps) {
			const d = mod(s - r.s + L2 / 2, L2) - L2 / 2;
			if (d > -r.run && d <= 0) {
				const u = (d + r.run) / r.run;
				h += r.rise * u * u;
			} else if (d > 0 && d < RAMP_FALL) {
				h += r.rise * (1 - smoothstep(d / RAMP_FALL));
			}
		}
		return h;
	};

	// 5. 3D dense curve and uniform arc-length resample starting at the line.
	const offsets = custom?.offsets(dx, dz, cum2);
	const dy = new Float64Array(m);
	for (let i = 0; i < m; i++) dy[i] = elevation(cum2[i] as number);
	if (offsets)
		for (let i = 0; i < m; i++)
			dy[i] = (dy[i] as number) + offsets.elev(cum2[i] as number);
	const cum3 = new Float64Array(m + 1);
	let startS3 = 0;
	for (let i = 0; i < m; i++) {
		const j = (i + 1) % m;
		const seg = dist3(
			dx[i] as number,
			dy[i] as number,
			dz[i] as number,
			dx[j] as number,
			dy[j] as number,
			dz[j] as number,
		);
		cum3[i + 1] = (cum3[i] as number) + seg;
		const a = cum2[i] as number;
		const b = cum2[i + 1] as number;
		if (startS2 >= a && startS2 < b)
			startS3 = (cum3[i] as number) + ((startS2 - a) / (b - a)) * seg;
	}
	const length = cum3[m] as number;
	const count = Math.round(length);
	const spacing = length / count;
	const position = resampleClosed(dx, dy, dz, cum3, count, startS3);
	/** Planar arc length (step 1) to the final arc length from the line. */
	const finalS = (s2: number): number => {
		let lo = 0;
		let hi = m;
		while (hi - lo > 1) {
			const mid = (lo + hi) >> 1;
			if ((cum2[mid] as number) <= s2) lo = mid;
			else hi = mid;
		}
		const a = cum2[lo] as number;
		const b = cum2[lo + 1] as number;
		const t = b > a ? (s2 - a) / (b - a) : 0;
		const s3 =
			(cum3[lo] as number) +
			t * ((cum3[lo + 1] as number) - (cum3[lo] as number));
		return mod(s3 - startS3, length);
	};
	const jumps: TrackJump[] = [
		...ramps.map((r) => ({
			s: finalS(r.s),
			run: r.run,
			rise: r.rise,
			ramp: true,
		})),
		...crestOnly.map((c) => ({
			s: finalS(c.s),
			run: c.w * 0.7,
			rise: c.h,
			ramp: false,
		})),
	].sort((a, b) => a.s - b.s);

	// 6. Frames, curvature, width.
	const tangent = new Float64Array(count * 3);
	for (let i = 0; i < count; i++) {
		const a = ((i + count - 1) % count) * 3;
		const b = ((i + 1) % count) * 3;
		let tx = (position[b] as number) - (position[a] as number);
		let ty = (position[b + 1] as number) - (position[a + 1] as number);
		let tz = (position[b + 2] as number) - (position[a + 2] as number);
		const l = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
		tx /= l;
		ty /= l;
		tz /= l;
		tangent[i * 3] = tx;
		tangent[i * 3 + 1] = ty;
		tangent[i * 3 + 2] = tz;
	}
	const curvature = smooth(
		smooth(planarCurvature(position, count, spacing), 3),
		3,
	);
	const kWide = smooth(smooth(curvature, 12), 12);
	const width = new Float64Array(count);
	const wA = [1.8, 0.8];
	const wF = [1 + Math.floor(rng() * 3), 4 + Math.floor(rng() * 3)];
	const wP = [rng() * TAU, rng() * TAU];
	const streets = layout === "streets";
	for (let i = 0; i < count; i++) {
		const s = i * spacing;
		const u = s / length;
		let w = P.width;
		for (let k = 0; k < 2; k++)
			w +=
				(wA[k] as number) *
				sin(TAU * (wF[k] as number) * u + (wP[k] as number));
		// City streets keep a steadier width (lanes and boulevards come below).
		w = streets ? P.width + (w - P.width) * 0.3 : clamp(w, 14, 18.5);
		// Widen through tight corners.
		const ak = Math.abs(kWide[i] as number);
		w += 2.5 * smoothstep((ak - 1 / 70) / (1 / 22 - 1 / 70));
		// Wide start straight.
		const rel = mod(s + length / 2, length) - length / 2;
		const blend =
			rel < 0
				? smoothstep((rel + START_BACK + 50) / 50)
				: smoothstep((START_AHEAD + 35 - rel) / 35);
		w = Math.max(w, 14 + 6.5 * blend);
		width[i] = clamp(w, 14, 20.5);
	}
	if (streets) streetWidths(width, kWide, count, spacing, length, rng);
	if (offsets)
		for (let i = 0; i < count; i++) {
			const s2 = mod(startS2 + ((i * spacing) / length) * L2, L2);
			width[i] = clamp((width[i] as number) + offsets.width(s2), 12, 22);
		}

	if (validate) {
		for (let i = 0; i < count; i++) {
			const k = Math.abs(curvature[i] as number);
			if (k > 1 / 11) return null;
			if (k * ((width[i] as number) / 2 + 1.5) > 0.78) return null;
		}
		// The newer layouts keep a metre more, so a remix (on the code's grid) still passes.
		const extra = layout === "ribbon" || layout === "streets" ? 1.5 : 0;
		if (!clearOfItself(position, width, count, spacing, extra)) return null;
	}

	// Banking proportional to (widely smoothed) curvature; normal = up rotated about the tangent.
	const kBank = smooth(smooth(curvature, 8), 8);
	const normal = new Float64Array(count * 3);
	const right = new Float64Array(count * 3);
	// Hand-made banking (track codes): a gain on the generated banking.
	const bankGain = offsets?.bank;
	for (let i = 0; i < count; i++) {
		const o = i * 3;
		const tx = tangent[o] as number;
		const ty = tangent[o + 1] as number;
		const tz = tangent[o + 2] as number;
		const maxBank = bankGain ? EDIT_MAX_BANK : (P.maxBank ?? MAX_BANK);
		const gain = bankGain
			? bankGain(mod(startS2 + ((i * spacing) / length) * L2, L2))
			: 1;
		const bank = clamp((kBank[i] as number) * P.bank * gain, -maxBank, maxBank);
		const cb = cosr(bank);
		const sb = sin(bank);
		// Rodrigues: up*cos + (t x up)*sin + t*(t.up)*(1-cos), t x up = (-tz, 0, tx)
		let nx = -tz * sb + tx * ty * (1 - cb);
		let ny = cb + ty * ty * (1 - cb);
		let nz = tx * sb + tz * ty * (1 - cb);
		const d = nx * tx + ny * ty + nz * tz;
		nx -= d * tx;
		ny -= d * ty;
		nz -= d * tz;
		const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
		nx /= nl;
		ny /= nl;
		nz /= nl;
		normal[o] = nx;
		normal[o + 1] = ny;
		normal[o + 2] = nz;
		// right = tangent x normal
		let rx = ty * nz - tz * ny;
		let ry = tz * nx - tx * nz;
		let rz = tx * ny - ty * nx;
		const rl = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
		rx /= rl;
		ry /= rl;
		rz /= rl;
		right[o] = rx;
		right[o + 1] = ry;
		right[o + 2] = rz;
	}

	const gates: number[] = [];
	for (let g = 0; g < GATE_COUNT; g++) gates.push((g * length) / GATE_COUNT);

	const score = P.score(scoreFeatures(curvature, count, spacing, length));
	const track: Track = {
		seed,
		length,
		count,
		spacing,
		position,
		tangent,
		normal,
		right,
		width,
		curvature,
		gates,
		jumps,
		...(canal
			? {
					canal: {
						x: canal.x,
						z: canal.z,
						dx: canal.dx,
						dz: canal.dz,
						t0: canal.t0,
						t1: canal.t1,
						half: CANAL_HALF,
						bridges: canal.crossings.map(finalS).sort((a, b) => a - b),
					},
				}
			: {}),
		theme: {
			env,
			layout,
			hue: rng(),
			scenery: 0.35 + 0.65 * rng(),
			name: trackName(rng, env, layout),
		},
	};
	const shape: BuiltShape = {
		px: sx,
		pz: sz,
		picks,
		hillSeed: 0,
		start: startS2 / L2,
		crests: crests.map((c) => ({
			at: mod(c.s - startS2, L2) / L2,
			half: c.w / L2,
		})),
		ramps: ramps.map((r) => ({
			at: mod(r.s - startS2, L2) / L2,
			run: r.run,
			rise: r.rise,
		})),
	};
	return { track, score, shape };
}

/** Find the layout's features: hairpins, an S-section, corners, length in range. */
function scoreFeatures(
	curvature: Float64Array,
	count: number,
	spacing: number,
	length: number,
): Features {
	const k = smooth(curvature, 5);
	// Find the calmest sample to start the scan, so corners don't straddle the seam.
	let origin = 0;
	for (let i = 1; i < count; i++)
		if (Math.abs(k[i] as number) < Math.abs(k[origin] as number)) origin = i;
	interface Corner {
		start: number;
		end: number;
		angle: number;
	}
	const corners: Corner[] = [];
	let cur: Corner | null = null;
	for (let q = 0; q <= count; q++) {
		const i = (origin + q) % count;
		const v = k[i] as number;
		const sign = v > 1 / 45 ? 1 : v < -1 / 45 ? -1 : 0;
		if (cur && (sign === 0 || sign !== Math.sign(cur.angle) || q === count)) {
			cur.end = q;
			corners.push(cur);
			cur = null;
		}
		if (!cur && sign !== 0 && q < count) cur = { start: q, end: q, angle: 0 };
		if (cur) {
			cur.angle += v * spacing;
		}
	}
	// Hairpin: >= ~145 degrees of turning within 80 m.
	let hairpins = 0;
	const win = Math.round(80 / spacing);
	let acc = 0;
	for (let o = 0; o < win; o++)
		acc += (k[(origin + o) % count] as number) * spacing;
	for (let q = 0; q < count; q++) {
		if (Math.abs(acc) > 2.55) {
			hairpins++;
			// Skip past this hairpin.
			const skip = Math.min(win, count - q - 1);
			for (let o = 0; o < skip; o++) {
				acc -= (k[(origin + q + o) % count] as number) * spacing;
				acc += (k[(origin + q + o + win) % count] as number) * spacing;
			}
			q += skip;
			if (q >= count) break;
		}
		acc -= (k[(origin + q) % count] as number) * spacing;
		acc += (k[(origin + q + win) % count] as number) * spacing;
	}
	let sSection = false;
	for (let i = 0; i < corners.length; i++) {
		const a = corners[i] as Corner;
		const b = corners[(i + 1) % corners.length] as Corner;
		if (a === b) continue;
		const gap = mod(b.start - a.end, count) * spacing;
		if (
			Math.sign(a.angle) !== Math.sign(b.angle) &&
			Math.abs(a.angle) > 0.6 &&
			Math.abs(b.angle) > 0.6 &&
			gap < 60
		)
			sSection = true;
	}
	return {
		hairpins,
		sSection,
		corners: corners.filter((c) => Math.abs(c.angle) > 0.3).length,
		lengthOk: length >= 900 && length <= 1500,
		length,
	};
}

/** True if no two non-neighbouring parts of the road come within width + clearance. */
function clearOfItself(
	position: Float64Array,
	width: Float64Array,
	count: number,
	spacing: number,
	extra = 0,
): boolean {
	const CELL = 40;
	// Spatial hash of every 2nd sample.
	const cells = new Map<number, number[]>();
	const key = (x: number, z: number) =>
		(Math.floor(x / CELL) + 4096) * 8192 + (Math.floor(z / CELL) + 4096);
	for (let i = 0; i < count; i += 2) {
		const k = key(position[i * 3] as number, position[i * 3 + 2] as number);
		let list = cells.get(k);
		if (!list) {
			list = [];
			cells.set(k, list);
		}
		list.push(i);
	}
	for (let i = 0; i < count; i++) {
		const x = position[i * 3] as number;
		const z = position[i * 3 + 2] as number;
		const wi = width[i] as number;
		const cxi = Math.floor(x / CELL);
		const czi = Math.floor(z / CELL);
		for (let ox = -1; ox <= 1; ox++) {
			for (let oz = -1; oz <= 1; oz++) {
				const list = cells.get((cxi + ox + 4096) * 8192 + (czi + oz + 4096));
				if (!list) continue;
				for (const j of list) {
					const need = (wi + (width[j] as number)) / 2 + CLEARANCE + extra;
					const di = Math.abs(i - j);
					const ring = Math.min(di, count - di) * spacing;
					if (ring <= need * 1.7 + 6) continue;
					const ddx = x - (position[j * 3] as number);
					const ddz = z - (position[j * 3 + 2] as number);
					if (ddx * ddx + ddz * ddz < need * need) return false;
				}
			}
		}
	}
	return true;
}

/* ------------------------------------------------------------------------ */

function dist2(ax: number, az: number, bx: number, bz: number): number {
	const x = bx - ax;
	const z = bz - az;
	return Math.sqrt(x * x + z * z);
}

function dist3(
	ax: number,
	ay: number,
	az: number,
	bx: number,
	by: number,
	bz: number,
): number {
	const x = bx - ax;
	const y = by - ay;
	const z = bz - az;
	return Math.sqrt(x * x + y * y + z * z);
}

/**
 * Resample a closed polyline (with cumulative arc lengths `cum`, length m+1)
 * into `count` evenly spaced xyz points starting at arc length s0.
 */
function resampleClosed(
	xs: Float64Array,
	ys: Float64Array,
	zs: Float64Array,
	cum: Float64Array,
	count: number,
	s0: number,
): Float64Array {
	const m = xs.length;
	const L = cum[m] as number;
	const out = new Float64Array(count * 3);
	const step = L / count;
	// Locate s0.
	let j = 0;
	while (j < m - 1 && (cum[j + 1] as number) <= s0) j++;
	let base = 0; // lap offset added to cum while walking past the seam
	for (let i = 0; i < count; i++) {
		const s = s0 + i * step;
		while ((cum[j + 1] as number) + base <= s) {
			j++;
			if (j >= m) {
				j = 0;
				base += L;
			}
		}
		const a = (cum[j] as number) + base;
		const b = (cum[j + 1] as number) + base;
		const t = b > a ? (s - a) / (b - a) : 0;
		const k = (j + 1) % m;
		out[i * 3] =
			(xs[j] as number) + ((xs[k] as number) - (xs[j] as number)) * t;
		out[i * 3 + 1] =
			(ys[j] as number) + ((ys[k] as number) - (ys[j] as number)) * t;
		out[i * 3 + 2] =
			(zs[j] as number) + ((zs[k] as number) - (zs[j] as number)) * t;
	}
	return out;
}

/** Signed horizontal curvature (1/m, positive = turning right) of a closed sampled curve. */
function planarCurvature(
	p: Float64Array,
	n: number,
	spacing: number,
): Float64Array {
	const tx = new Float64Array(n);
	const tz = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const a = ((i + n - 1) % n) * 3;
		const b = ((i + 1) % n) * 3;
		const x = (p[b] as number) - (p[a] as number);
		const z = (p[b + 2] as number) - (p[a + 2] as number);
		const l = Math.sqrt(x * x + z * z) || 1;
		tx[i] = x / l;
		tz[i] = z / l;
	}
	const k = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const a = (i + n - 1) % n;
		const b = (i + 1) % n;
		const dtx = (tx[b] as number) - (tx[a] as number);
		const dtz = (tz[b] as number) - (tz[a] as number);
		// right (horizontal) = (-tz, tx)
		k[i] = (dtx * -(tz[i] as number) + dtz * (tx[i] as number)) / (2 * spacing);
	}
	return k;
}

/** Circular box filter of radius r. */
function smooth(v: Float64Array, r: number): Float64Array {
	const n = v.length;
	const out = new Float64Array(n);
	let acc = 0;
	for (let o = -r; o <= r; o++) acc += v[mod(o, n)] as number;
	const inv = 1 / (2 * r + 1);
	for (let i = 0; i < n; i++) {
		out[i] = acc * inv;
		acc += (v[(i + r + 1) % n] as number) - (v[mod(i - r, n)] as number);
	}
	return out;
}

/** For each i, max of v over [i-back, i+ahead] (circular). */
function windowMax(v: Float64Array, back: number, ahead: number): Float64Array {
	const n = v.length;
	const out = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		let m = 0;
		for (let o = -back; o <= ahead; o++) {
			const x = v[mod(i + o, n)] as number;
			if (x > m) m = x;
		}
		out[i] = m;
	}
	return out;
}

const NAME_A = [
	"Cop",
	"Sil",
	"Am",
	"Cin",
	"Hal",
	"Mar",
	"Ver",
	"Thun",
	"Ash",
	"Bram",
	"Cal",
	"Dun",
	"Em",
	"Fen",
	"Gil",
	"Haz",
	"Ir",
	"Jun",
	"Kes",
	"Lark",
	"Mis",
	"Nor",
	"Oak",
	"Pyr",
	"Quil",
	"Rav",
	"Sal",
	"Tal",
	"Um",
	"Wil",
	"Zeph",
	"Brin",
	"Cor",
	"Glen",
	"Sorr",
	"Vel",
];
const NAME_B = [
	"per",
	"ver",
	"ber",
	"der",
	"ra",
	"lo",
	"ri",
	"wen",
	"mar",
	"ta",
	"",
	"",
	"",
];
/** Name endings, flavoured by environment. */
const NAME_C: Record<Environment, readonly string[]> = {
	meadow: [
		"ford",
		"mere",
		"wick",
		"holm",
		"vale",
		"brook",
		"wood",
		"field",
		"moor",
		"haven",
	],
	canyon: [
		"stone",
		"rock",
		"dust",
		"flat",
		"spire",
		"crest",
		"glow",
		"reach",
		"fall",
		"gate",
	],
	alpine: [
		"fell",
		"crest",
		"spire",
		"fall",
		"frost",
		"holm",
		"pine",
		"vale",
		"gate",
		"reach",
	],
	coast: [
		"haven",
		"mouth",
		"sand",
		"port",
		"wick",
		"shell",
		"line",
		"ness",
		"cliff",
		"mere",
	],
	skyway: [
		"star",
		"glow",
		"lume",
		"nova",
		"spark",
		"veil",
		"halo",
		"drift",
		"shine",
		"comet",
	],
	city: [
		"gate",
		"bridge",
		"market",
		"cross",
		"quay",
		"wick",
		"borough",
		"row",
		"field",
		"stead",
	],
};
/** Suffixes: the environment's own, and a few that describe the layout. */
const NAME_D: Record<Environment, readonly string[]> = {
	meadow: [
		"Downs",
		"Meadows",
		"Raceway",
		"Hollow",
		"Ridge",
		"Run",
		"Circuit",
		"Park",
	],
	canyon: [
		"Canyon",
		"Mesa",
		"Gulch",
		"Buttes",
		"Rim",
		"Badlands",
		"Draw",
		"Arches",
	],
	alpine: [
		"Pass",
		"Summit",
		"Peaks",
		"Glacier",
		"Heights",
		"Col",
		"Ridge",
		"Ascent",
	],
	coast: [
		"Coast",
		"Bay",
		"Cove",
		"Shores",
		"Point",
		"Headland",
		"Strand",
		"Lagoon",
	],
	skyway: [
		"Skyway",
		"Starlane",
		"Ribbon",
		"Nebula",
		"Aurora",
		"Orbit",
		"Lightway",
		"Zenith",
	],
	city: [
		"Plaza",
		"Quarter",
		"Old Town",
		"Arcade",
		"Lanes",
		"Square",
		"Boulevard",
		"Downtown",
	],
};
const LAYOUT_D: Record<Layout, readonly string[]> = {
	classic: ["Circuit", "Loop", "Raceway"],
	speedway: ["Speedway", "Ring", "Sprint"],
	technical: ["Switchbacks", "Esses", "Bends"],
	ribbon: ["Skyway", "Spiral", "Ribbon"],
	streets: ["Grand Prix", "Street Circuit", "Run"],
};

function pick<T>(rng: () => number, arr: readonly T[]): T {
	return arr[Math.floor(rng() * arr.length)] as T;
}

function trackName(
	rng: () => number,
	env: Environment,
	layout: Layout,
): string {
	const stem = `${pick(rng, NAME_A)}${pick(rng, NAME_B)}${pick(rng, NAME_C[env])}`;
	const suffix =
		rng() < 0.3 ? pick(rng, LAYOUT_D[layout]) : pick(rng, NAME_D[env]);
	return `${stem} ${suffix}`;
}

/* ------------------------------------------------------------------------ */

/** Wrap an arc length into [0, track.length). */
export function wrapS(track: Track, s: number): number {
	return mod(s, track.length);
}

/** Signed shortest arc distance from a to b, in (-L/2, L/2]. */
export function deltaS(track: Track, a: number, b: number): number {
	const L = track.length;
	let d = mod(b - a, L);
	if (d > L / 2) d -= L;
	return d;
}

export function sampleTrack(
	track: Track,
	s: number,
	out: TrackSample,
): TrackSample {
	const u = mod(s, track.length) / track.spacing;
	const fi = Math.floor(u);
	const t = u - fi;
	const i0 = fi >= track.count ? 0 : fi;
	const i1 = i0 + 1 >= track.count ? 0 : i0 + 1;
	const a = i0 * 3;
	const b = i1 * 3;
	const P = track.position;
	const T = track.tangent;
	const N = track.normal;
	const R = track.right;
	out.x = (P[a] as number) + ((P[b] as number) - (P[a] as number)) * t;
	out.y =
		(P[a + 1] as number) + ((P[b + 1] as number) - (P[a + 1] as number)) * t;
	out.z =
		(P[a + 2] as number) + ((P[b + 2] as number) - (P[a + 2] as number)) * t;
	out.tx = (T[a] as number) + ((T[b] as number) - (T[a] as number)) * t;
	out.ty =
		(T[a + 1] as number) + ((T[b + 1] as number) - (T[a + 1] as number)) * t;
	out.tz =
		(T[a + 2] as number) + ((T[b + 2] as number) - (T[a + 2] as number)) * t;
	out.nx = (N[a] as number) + ((N[b] as number) - (N[a] as number)) * t;
	out.ny =
		(N[a + 1] as number) + ((N[b + 1] as number) - (N[a + 1] as number)) * t;
	out.nz =
		(N[a + 2] as number) + ((N[b + 2] as number) - (N[a + 2] as number)) * t;
	out.rx = (R[a] as number) + ((R[b] as number) - (R[a] as number)) * t;
	out.ry =
		(R[a + 1] as number) + ((R[b + 1] as number) - (R[a + 1] as number)) * t;
	out.rz =
		(R[a + 2] as number) + ((R[b + 2] as number) - (R[a + 2] as number)) * t;
	const W = track.width;
	out.width = (W[i0] as number) + ((W[i1] as number) - (W[i0] as number)) * t;
	return out;
}

export function emptyTrackSample(): TrackSample {
	return {
		x: 0,
		y: 0,
		z: 0,
		tx: 0,
		ty: 0,
		tz: 1,
		nx: 0,
		ny: 1,
		nz: 0,
		rx: -1,
		ry: 0,
		rz: 0,
		width: 16,
	};
}

/** Half-window (samples) searched around the hint before walking. */
const HINT_WINDOW = 12;
const projSample = emptyTrackSample();

/**
 * Allocation-free projection used by the sim's hot path. With a hint (the
 * previous arc length) only a small window is scanned, then the search walks
 * outward while the distance keeps falling. Without a hint, a full scan.
 */
export function projectInto(
	track: Track,
	x: number,
	y: number,
	z: number,
	hintS: number,
	out: TrackProjection,
): TrackProjection {
	const n = track.count;
	const P = track.position;
	let best = 0;
	let bestD = Number.POSITIVE_INFINITY;
	const d2 = (k: number): number => {
		const o = k * 3;
		const ex = x - (P[o] as number);
		const ey = y - (P[o + 1] as number);
		const ez = z - (P[o + 2] as number);
		return ex * ex + ey * ey + ez * ez;
	};
	if (hintS >= 0 && hintS < Number.POSITIVE_INFINITY) {
		const c = Math.floor(mod(hintS, track.length) / track.spacing + 0.5);
		let bestO = 0;
		for (let o = -HINT_WINDOW; o <= HINT_WINDOW; o++) {
			const k = mod(c + o, n);
			const d = d2(k);
			if (d < bestD) {
				bestD = d;
				best = k;
				bestO = o;
			}
		}
		if (bestO === HINT_WINDOW || bestO === -HINT_WINDOW) {
			const dir = bestO > 0 ? 1 : -1;
			for (let step = 0; step < n; step++) {
				const k = mod(best + dir, n);
				const d = d2(k);
				if (d >= bestD) break;
				bestD = d;
				best = k;
			}
		}
	} else {
		for (let k = 0; k < n; k++) {
			const d = d2(k);
			if (d < bestD) {
				bestD = d;
				best = k;
			}
		}
	}
	// Refine onto the adjacent segment on the side the point lies.
	const T = track.tangent;
	const o = best * 3;
	const ex = x - (P[o] as number);
	const ey = y - (P[o + 1] as number);
	const ez = z - (P[o + 2] as number);
	const along =
		ex * (T[o] as number) +
		ey * (T[o + 1] as number) +
		ez * (T[o + 2] as number);
	const a = along >= 0 ? best : mod(best - 1, n);
	const b = a + 1 >= n ? 0 : a + 1;
	const ao = a * 3;
	const bo = b * 3;
	const sx = (P[bo] as number) - (P[ao] as number);
	const sy = (P[bo + 1] as number) - (P[ao + 1] as number);
	const sz = (P[bo + 2] as number) - (P[ao + 2] as number);
	const fx = x - (P[ao] as number);
	const fy = y - (P[ao + 1] as number);
	const fz = z - (P[ao + 2] as number);
	const sl = sx * sx + sy * sy + sz * sz;
	const t = clamp(sl > 0 ? (fx * sx + fy * sy + fz * sz) / sl : 0, 0, 1);
	let s = (a + t) * track.spacing;
	if (s >= track.length) s -= track.length;
	const S = sampleTrack(track, s, projSample);
	const qx = x - S.x;
	const qy = y - S.y;
	const qz = z - S.z;
	out.s = s;
	out.lateral = qx * S.rx + qy * S.ry + qz * S.rz;
	out.height = qx * S.nx + qy * S.ny + qz * S.nz;
	return out;
}

export function projectToTrack(
	track: Track,
	x: number,
	y: number,
	z: number,
	hintS = -1,
): TrackProjection {
	return projectInto(track, x, y, z, hintS, { s: 0, lateral: 0, height: 0 });
}

/** Heading (yaw) that faces along the track tangent at arc length s. */
export function trackYaw(track: Track, s: number): number {
	const S = sampleTrack(track, s, projSample);
	return atan2(S.tx, S.tz);
}
function polyLength(xs: Float64Array, zs: Float64Array): number {
	const m = xs.length;
	let l = 0;
	for (let i = 0; i < m; i++) {
		const j = (i + 1) % m;
		l += dist2(
			xs[i] as number,
			zs[i] as number,
			xs[j] as number,
			zs[j] as number,
		);
	}
	return l;
}
