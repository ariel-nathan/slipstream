/**
 * Hand-made tracks: a TrackSpec (trackcode.ts) built into a Track through the
 * same polygon path as seeded generation (buildFromPolygon), the reverse for
 * any seed (specFromSeed, for "remix"), and the drivability checks an editor
 * shows (checkTrack).
 *
 * Determinism: specs are integers on fixed grids (quantizeSpec), and building
 * uses only the sim's own float path, so every machine gets the same Track.
 */
import { placeFeatures, seedPins } from "./features.ts";
import { atan2, hashInt, mod, mulberry32, PI, sin } from "./math.ts";
import {
	buildFromPolygon,
	type CustomShape,
	generateTrack,
	type ShapeRamp,
	seedShape,
} from "./track.ts";
import {
	customSeed,
	decodeSpec,
	encodeSpec,
	featureToPin,
	pinToFeature,
	quantizeSpec,
	rampFeature,
	rampSize,
	SPEC_BANK_STEP,
	SPEC_ELEV_STEP,
	SPEC_EXTENT,
	SPEC_FRACTION,
	SPEC_GRID,
	SPEC_HILLS_DEFAULT,
	SPEC_MAX_FEATURES,
	SPEC_MIN_POINTS,
	SPEC_PICK_MAX,
	SPEC_PIN_KINDS,
	SPEC_RAMP,
	SPEC_WIDTH_STEP,
	type SpecPoint,
	type TrackSpec,
} from "./trackcode.ts";
import { BOOST_MULT, VMAX } from "./tuning.ts";
import type { Track } from "./types.ts";

/** Lap length range (m) a hand-made track must fall in. */
export const MIN_TRACK_LENGTH = 600;
export const MAX_TRACK_LENGTH = 2000;
/**
 * Steepest allowed slope (rise over run) away from jump crests. Seeded hills
 * reach about 0.19; a crest's own ramps are steeper by design.
 */
export const MAX_GRADE = 0.2;
/** Corners closer than this (m) along an edge count as one. */
const MIN_EDGE = 4;
/** Turn at a polygon corner (rad) beyond which filleting gives a cusp. */
const CUSP_TURN = 2.75;
/**
 * Seeded generation's limits (track.ts buildFromPolygon / clearOfItself);
 * the lateral one has a little slack for the code's grid (seeds land within
 * 0.82 once remixed).
 */
const MAX_CURVATURE = 1 / 11;
const MAX_LATERAL = 0.83;
const CLEARANCE = 7;
/** Sim gravity (world.ts) and the boosted top speed: what a crest must not launch. */
const GRAVITY = 14;
const LAUNCH_SPEED = VMAX * BOOST_MULT;
/** Past a ramp's lip: the drop and the landing (m), exempt from the slope checks. */
const RAMP_CLEAR_AFTER = 30;
/**
 * Straight road a ramp needs (m before and after the lip) and the sharpest
 * bend allowed there; seeded kickers fit [18, 34] at 1/60 on the planar loop.
 */
const RAMP_STRAIGHT: [number, number] = [18, 34];
const RAMP_K = 1 / 50;
/**
 * The start line needs this stretch (m behind, ahead) under START_K: no
 * corner tighter than a 25 m radius (seeded tracks stay under 1/31).
 */
const START_BACK = 60;
const START_AHEAD = 45;
const START_K = 1 / 25;

export type IssueKind =
	| "points"
	| "cusp"
	| "curvature"
	| "width"
	| "clearance"
	| "length"
	| "grade"
	| "launch"
	| "ramp"
	| "start";

/** Something that makes a spec undrivable, and where. */
export interface Issue {
	kind: IssueKind;
	/** Sample range on the built track (inclusive; to < from wraps), -1 if none. */
	from: number;
	to: number;
	/** Polygon corner it is about, -1 if none. */
	point: number;
	/** Where to point at (m, world x / z). */
	x: number;
	z: number;
	/** A short explanation for the editor. */
	message: string;
}

export interface SpecBuild {
	/** The spec as quantized (what the code holds and the track was built from). */
	spec: TrackSpec;
	code: Uint8Array;
	/** Null if the polygon can't be built at all (see issues). */
	track: Track | null;
	/** Its ramps: lip as a fraction of the planar loop from the line (as codes store them). */
	ramps: ShapeRamp[];
	issues: Issue[];
}

/** Build a spec into a Track (no checks; see buildSpec / checkTrack). Null if it can't be built. */
export function trackFromSpec(input: TrackSpec): Track | null {
	const spec = quantizeSpec(input);
	if (polygonIssues(spec).length > 0) return null;
	return buildTrack(spec, encodeSpec(spec)).track;
}

/** The track a code describes, or null for a bad code. */
export function trackFromCode(code: Uint8Array): Track | null {
	const spec = decodeSpec(code);
	return spec ? trackFromSpec(spec) : null;
}

/** The track of a race: the code's if there is one, else the seed's. */
export function loadTrack(seed: number, code?: Uint8Array | null): Track {
	return (code && trackFromCode(code)) || generateTrack(seed);
}

/** A code is valid when it decodes and its track passes every check. */
export function validCode(code: Uint8Array): boolean {
	const spec = decodeSpec(code);
	return spec !== null && checkTrack(spec).length === 0;
}

/** Everything that makes a spec undrivable; empty means it is fine. */
export function checkTrack(spec: TrackSpec): Issue[] {
	return buildSpec(spec).issues;
}

/** Build a spec and check it (one build: what the editor calls on every change). */
export function buildSpec(input: TrackSpec): SpecBuild {
	const spec = quantizeSpec(input);
	if (spec.points.length < SPEC_MIN_POINTS)
		return {
			spec,
			code: new Uint8Array(0),
			track: null,
			ramps: [],
			issues: [
				issue("points", -1, -1, -1, 0, 0, "A track needs at least 4 corners."),
			],
		};
	const code = encodeSpec(spec);
	const bad = polygonIssues(spec);
	if (bad.length > 0)
		return { spec, code, track: null, ramps: [], issues: bad };
	const { track, ramps } = buildTrack(spec, code);
	if (!track)
		return {
			spec,
			code,
			track: null,
			ramps: [],
			issues: [
				issue(
					"cusp",
					-1,
					-1,
					-1,
					0,
					0,
					"This shape can't be rounded into a road.",
				),
			],
		};
	return { spec, code, track, ramps, issues: trackIssues(track) };
}

/**
 * Any seed as an editable spec: the accepted candidate's polygon (centred,
 * on the code's grid), its fillet picks and the stream its hills were rolled
 * from, so trackFromSpec gives back the same track up to the grid.
 */
export function specFromSeed(seed: number): TrackSpec {
	const { env, layout, shape } = seedShape(seed);
	// Its ramps and feature pins, made explicit (the remix's own seed differs).
	const seeded = generateTrack(seed);
	const features = [
		...shape.ramps.map((r) => rampFeature(r.at, r.run, r.rise)),
		...seedPins(seeded).map((p) => pinToFeature(p, seeded.length)),
	].slice(0, SPEC_MAX_FEATURES);
	let x0 = Number.POSITIVE_INFINITY;
	let x1 = Number.NEGATIVE_INFINITY;
	let z0 = Number.POSITIVE_INFINITY;
	let z1 = Number.NEGATIVE_INFINITY;
	for (let i = 0; i < shape.px.length; i++) {
		x0 = Math.min(x0, shape.px[i] as number);
		x1 = Math.max(x1, shape.px[i] as number);
		z0 = Math.min(z0, shape.pz[i] as number);
		z1 = Math.max(z1, shape.pz[i] as number);
	}
	// Centred on the grid; a polygon too big for it is scaled down to fit.
	const cx = Math.round((x0 + x1) / 2 / SPEC_GRID) * SPEC_GRID;
	const cz = Math.round((z0 + z1) / 2 / SPEC_GRID) * SPEC_GRID;
	const half = Math.max(x1 - cx, cx - x0, z1 - cz, cz - z0);
	const f = half > SPEC_EXTENT ? SPEC_EXTENT / half : 1;
	return quantizeSpec({
		env,
		layout,
		night: false,
		hillSeed: shape.hillSeed,
		hills: SPEC_HILLS_DEFAULT,
		crests: 0,
		start: Math.round(shape.start * SPEC_FRACTION) % SPEC_FRACTION,
		points: shape.px.map((x, i) => ({
			x: (x - cx) * f,
			z: ((shape.pz[i] as number) - cz) * f,
			pick: Math.round((shape.picks[i] as number) * SPEC_PICK_MAX),
			elev: 0,
			width: 0,
		})),
		features,
	});
}

/** World offset specFromSeed(seed) moved the seed's track by (to compare them). */
export function specOffset(seed: number): { x: number; z: number } {
	const { shape } = seedShape(seed);
	const x0 = Math.min(...shape.px);
	const x1 = Math.max(...shape.px);
	const z0 = Math.min(...shape.pz);
	const z1 = Math.max(...shape.pz);
	return {
		x: Math.round((x0 + x1) / 2 / SPEC_GRID) * SPEC_GRID,
		z: Math.round((z0 + z1) / 2 / SPEC_GRID) * SPEC_GRID,
	};
}

// ---------------------------------------------------------------- building

/**
 * The spec's road, with its features: explicit ramps and pins, or (features
 * null) both placed as for a generated track from streams of hillSeed.
 */
function buildTrack(
	spec: TrackSpec,
	code: Uint8Array,
): { track: Track | null; ramps: ShapeRamp[] } {
	const pts = spec.points;
	const explicit = spec.features;
	const custom: CustomShape = {
		start: spec.start === null ? null : spec.start / SPEC_FRACTION,
		hills: spec.hills / SPEC_HILLS_DEFAULT,
		crests: spec.crests === 0 ? null : spec.crests - 1,
		ramps:
			explicit
				?.filter((f) => f.kind === SPEC_RAMP)
				.map((f) => ({ at: f.s / SPEC_FRACTION, ...rampSize(f) })) ?? null,
		rampSeed: hashInt(spec.hillSeed, 0x4a3e),
		offsets: (x, z, cum) => cornerOffsets(pts, x, z, cum),
	};
	const built = buildFromPolygon(
		customSeed(code),
		mulberry32(spec.hillSeed),
		pts.map((p) => p.x),
		pts.map((p) => p.z),
		pts.map((p) => p.pick / SPEC_PICK_MAX),
		0,
		spec.env,
		spec.layout,
		false,
		custom,
	);
	if (!built) return { track: null, ramps: [] };
	const track = built.track;
	track.features = explicit
		? explicit
				.filter((f) => SPEC_PIN_KINDS.includes(f.kind))
				.map((f) => featureToPin(f, track.length))
		: placeFeatures(track, mulberry32(hashInt(spec.hillSeed, 0xfea7)));
	return { track, ramps: built.shape.ramps };
}

/**
 * Per-corner elevation and width offsets and banking gain, blended along the
 * loop with a cosine ease between the planar arc lengths nearest each corner.
 * Banking is left out (generated banking) unless some corner is banked.
 */
function cornerOffsets(
	pts: SpecPoint[],
	x: Float64Array,
	z: Float64Array,
	cum: Float64Array,
): ReturnType<CustomShape["offsets"]> {
	const m = x.length;
	const L = cum[m] as number;
	const banked = pts.some((p) => (p.bank ?? 0) !== 0);
	const flat = !banked && pts.every((p) => p.elev === 0 && p.width === 0);
	if (flat) return { elev: () => 0, width: () => 0 };
	const knots = pts.map((p) => {
		let best = 0;
		let bestD = Number.POSITIVE_INFINITY;
		for (let i = 0; i < m; i++) {
			const dx = (x[i] as number) - p.x;
			const dz = (z[i] as number) - p.z;
			const d = dx * dx + dz * dz;
			if (d < bestD) {
				bestD = d;
				best = i;
			}
		}
		return {
			s: cum[best] as number,
			elev: p.elev * SPEC_ELEV_STEP,
			width: p.width * SPEC_WIDTH_STEP,
			bank: 1 + (p.bank ?? 0) * SPEC_BANK_STEP,
		};
	});
	knots.sort((a, b) => a.s - b.s);
	const n = knots.length;
	const blend = (s: number, key: "elev" | "width" | "bank"): number => {
		const u = mod(s, L);
		let j = 0;
		while (j < n && (knots[j]?.s as number) <= u) j++;
		const a = knots[(j + n - 1) % n] as (typeof knots)[number];
		const b = knots[j % n] as (typeof knots)[number];
		const span = mod(b.s - a.s, L) || L;
		const t = mod(u - a.s, L) / span;
		const w = (1 - sin(PI * t + PI / 2)) / 2;
		return a[key] + (b[key] - a[key]) * w;
	};
	return {
		elev: (s) => blend(s, "elev"),
		width: (s) => blend(s, "width"),
		...(banked ? { bank: (s: number) => blend(s, "bank") } : {}),
	};
}

// ---------------------------------------------------------------- checks

function issue(
	kind: IssueKind,
	from: number,
	to: number,
	point: number,
	x: number,
	z: number,
	message: string,
): Issue {
	return { kind, from, to, point, x, z, message };
}

/** Problems visible on the polygon alone (they keep it from being built). */
function polygonIssues(spec: TrackSpec): Issue[] {
	const pts = spec.points;
	const n = pts.length;
	const out: Issue[] = [];
	if (n < SPEC_MIN_POINTS)
		out.push(
			issue("points", -1, -1, -1, 0, 0, "A track needs at least 4 corners."),
		);
	for (let i = 0; i < n; i++) {
		const a = pts[(i + n - 1) % n] as SpecPoint;
		const p = pts[i] as SpecPoint;
		const b = pts[(i + 1) % n] as SpecPoint;
		const ix = p.x - a.x;
		const iz = p.z - a.z;
		const ox = b.x - p.x;
		const oz = b.z - p.z;
		if (Math.sqrt(ox * ox + oz * oz) < MIN_EDGE) {
			out.push(
				issue(
					"points",
					-1,
					-1,
					i,
					(p.x + b.x) / 2,
					(p.z + b.z) / 2,
					"Two corners sit on top of each other.",
				),
			);
			continue;
		}
		if (Math.sqrt(ix * ix + iz * iz) < MIN_EDGE) continue;
		const turn = Math.abs(atan2(ix * oz - iz * ox, ix * ox + iz * oz));
		if (turn > CUSP_TURN)
			out.push(
				issue(
					"cusp",
					-1,
					-1,
					i,
					p.x,
					p.z,
					"This corner folds back on itself. Open it up.",
				),
			);
	}
	return out;
}

/** Problems of the built track, as sample ranges. */
function trackIssues(track: Track): Issue[] {
	const n = track.count;
	const P = track.position;
	const out: Issue[] = [];
	const L = track.length;
	if (L < MIN_TRACK_LENGTH || L > MAX_TRACK_LENGTH)
		out.push(
			issue(
				"length",
				-1,
				-1,
				-1,
				P[0] as number,
				P[2] as number,
				L < MIN_TRACK_LENGTH
					? `Too short: ${Math.round(L)} m of road (${MIN_TRACK_LENGTH} m at least).`
					: `Too long: ${Math.round(L)} m of road (${MAX_TRACK_LENGTH} m at most).`,
			),
		);

	const curv = new Uint8Array(n);
	const wide = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		const k = Math.abs(track.curvature[i] as number);
		if (k > MAX_CURVATURE) curv[i] = 1;
		else if (k * ((track.width[i] as number) / 2 + 1.5) > MAX_LATERAL)
			wide[i] = 1;
	}
	runs(
		track,
		curv,
		out,
		"curvature",
		"Too tight to drive. Open the corner up.",
	);
	runs(
		track,
		wide,
		out,
		"width",
		"Too tight for a road this wide. Narrow it or open the corner.",
	);
	runs(
		track,
		closeToItself(track),
		out,
		"clearance",
		"The road runs too close to itself. No crossings or bridges.",
	);

	// Slope and vertical convexity (finite differences over a few metres),
	// except on the jumps (crests and ramps), meant to be steep and to launch.
	const h = track.spacing;
	const y = (i: number) => P[mod(i, n) * 3 + 1] as number;
	const crest = new Uint8Array(n);
	for (const j of track.jumps) {
		// A crest spans +-run/0.7 (its width); a ramp its run-up, the drop past
		// the lip and the landing.
		const from = j.ramp ? j.run + 4 : (j.run / 0.7) * 1.3;
		const to = j.ramp ? RAMP_CLEAR_AFTER : (j.run / 0.7) * 1.3;
		const mid = Math.round(j.s / h);
		for (let o = -Math.ceil(from / h); o <= Math.ceil(to / h); o++)
			crest[mod(mid + o, n)] = 1;
	}
	const steep = new Uint8Array(n);
	const launch = new Uint8Array(n);
	let worst = 0;
	for (let i = 0; i < n; i++) {
		if (crest[i]) continue;
		const g = Math.abs(y(i + 2) - y(i - 2)) / (4 * h);
		if (g > MAX_GRADE) {
			steep[i] = 1;
			worst = Math.max(worst, g);
		}
		const lift = -(y(i + 3) - 2 * y(i) + y(i - 3)) / (9 * h * h);
		if (LAUNCH_SPEED * LAUNCH_SPEED * lift > GRAVITY) launch[i] = 1;
	}
	runs(
		track,
		steep,
		out,
		"grade",
		`Too steep: ${Math.round(worst * 100)}% (${MAX_GRADE * 100}% at most).`,
	);
	runs(
		track,
		launch,
		out,
		"launch",
		"This rise would throw karts into the air. Ease the height change.",
	);

	// A ramp needs straight road into the lip and over the landing.
	const bent = new Uint8Array(n);
	for (const j of track.jumps) {
		if (!j.ramp) continue;
		const mid = Math.round(j.s / h);
		const from = -Math.round(RAMP_STRAIGHT[0] / h);
		const to = Math.round(RAMP_STRAIGHT[1] / h);
		let bad = false;
		for (let o = from; o <= to; o++)
			if (Math.abs(track.curvature[mod(mid + o, n)] as number) > RAMP_K)
				bad = true;
		if (bad) for (let o = from; o <= to; o++) bent[mod(mid + o, n)] = 1;
	}
	runs(
		track,
		bent,
		out,
		"ramp",
		"A ramp needs straight road: about 20 m before the lip and 35 m after.",
	);

	// The start line sits at s = 0: it needs a calm run-up and getaway.
	const back = Math.round(START_BACK / h);
	const ahead = Math.round(START_AHEAD / h);
	const busy = new Uint8Array(n);
	let calm = true;
	for (let o = -back; o <= ahead; o++)
		if (Math.abs(track.curvature[mod(o, n)] as number) > START_K) calm = false;
	if (!calm) {
		for (let o = -back; o <= ahead; o++) busy[mod(o, n)] = 1;
		runs(
			track,
			busy,
			out,
			"start",
			"The start needs a calmer stretch: about 100 m without sharp turns.",
		);
	}
	return out;
}

/** Turn flagged samples into issues, one per run (runs may wrap the seam). */
function runs(
	track: Track,
	flags: Uint8Array,
	out: Issue[],
	kind: IssueKind,
	message: string,
): void {
	const n = flags.length;
	let first = -1;
	for (let i = 0; i < n; i++)
		if (!flags[i]) {
			first = i;
			break;
		}
	if (first < 0) {
		out.push(
			issue(
				kind,
				0,
				n - 1,
				-1,
				track.position[0] as number,
				track.position[2] as number,
				message,
			),
		);
		return;
	}
	let start = -1;
	for (let q = 1; q <= n; q++) {
		const i = (first + q) % n;
		if (flags[i] && start < 0) start = i;
		if (!flags[i] && start >= 0) {
			const end = (i + n - 1) % n;
			const len = mod(end - start, n);
			const mid = (start + Math.floor(len / 2)) % n;
			out.push(
				issue(
					kind,
					start,
					end,
					-1,
					track.position[mid * 3] as number,
					track.position[mid * 3 + 2] as number,
					message,
				),
			);
			start = -1;
		}
	}
}

/**
 * Samples where two non-neighbouring parts of the road come within their
 * half-widths plus CLEARANCE (the rule seeded generation uses), both sides.
 */
function closeToItself(track: Track): Uint8Array {
	const { position, width, count, spacing } = track;
	const flags = new Uint8Array(count);
	const CELL = 40;
	const cells = new Map<number, number[]>();
	const key = (cx: number, cz: number) => (cx + 4096) * 8192 + (cz + 4096);
	for (let i = 0; i < count; i += 2) {
		const k = key(
			Math.floor((position[i * 3] as number) / CELL),
			Math.floor((position[i * 3 + 2] as number) / CELL),
		);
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
		for (let ox = -1; ox <= 1; ox++)
			for (let oz = -1; oz <= 1; oz++) {
				const list = cells.get(key(cxi + ox, czi + oz));
				if (!list) continue;
				for (const j of list) {
					const need = (wi + (width[j] as number)) / 2 + CLEARANCE;
					const di = Math.abs(i - j);
					if (Math.min(di, count - di) * spacing <= need * 1.7 + 6) continue;
					const dx = x - (position[j * 3] as number);
					const dz = z - (position[j * 3 + 2] as number);
					if (dx * dx + dz * dz < need * need) {
						flags[i] = 1;
						flags[j] = 1;
					}
				}
			}
	}
	return flags;
}
