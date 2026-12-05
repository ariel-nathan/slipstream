/**
 * Shared contracts. Units: metres, seconds, radians. +Y is up.
 * Heading/yaw 0 faces +Z; positive yaw turns toward +X (right-handed about +Y).
 *
 * Ownership: the sim owns these shapes. Other modules read them and must not
 * add fields. The sim may ADD fields (never rename/remove the documented ones).
 */

/** Button bits in Input.buttons. */
export const Button = {
	Accel: 1,
	Brake: 2,
	Drift: 4,
	Item: 8,
	/** Respawn on the track centreline (instant reset). */
	Reset: 16,
} as const;

/**
 * One tick of player intent. Integer-only so it is deterministic and packs
 * into a few bytes: steer is -127..127 (negative = left), buttons is a bitfield.
 */
export interface Input {
	steer: number;
	buttons: number;
}

export const NEUTRAL_INPUT: Readonly<Input> = { steer: 0, buttons: 0 };

/**
 * A closed track built from one seeded curve. Everything (road mesh,
 * collision, bots, laps, minimap) derives from these samples.
 * Per-sample vectors are packed xyz in Float64Arrays of length count*3.
 * Sample i sits at arc-length s = i * spacing; the curve closes (sample
 * count wraps to 0).
 */
export interface Track {
	seed: number;
	/** Total centreline length in metres. */
	length: number;
	count: number;
	spacing: number;
	position: Float64Array;
	/** Unit direction of travel. */
	tangent: Float64Array;
	/** Unit road "up" including banking. */
	normal: Float64Array;
	/** Unit vector to the driver's right across the road (tangent x normal points right). */
	right: Float64Array;
	/** Full drivable road width in metres (wall to wall). */
	width: Float64Array;
	/** Arc-length of lap gates, in order; gates[0] is the start/finish line. */
	gates: number[];
	/** Visual/style parameters chosen from the seed (palette index, scenery density...). */
	theme: TrackTheme;
}

export interface TrackTheme {
	/** 0..1 hue shift the renderer may use to vary palettes per track. */
	hue: number;
	/** 0..1 scenery density. */
	scenery: number;
	/** Display name, generated from the seed. */
	name: string;
}

/** Result of sampling the track at an arc-length (interpolated). */
export interface TrackSample {
	x: number;
	y: number;
	z: number;
	tx: number;
	ty: number;
	tz: number;
	nx: number;
	ny: number;
	nz: number;
	rx: number;
	ry: number;
	rz: number;
	width: number;
}

/** Result of projecting a world point onto the track. */
export interface TrackProjection {
	/** Arc-length of the closest centreline point, [0, length). */
	s: number;
	/** Signed distance from the centreline along `right` (positive = right). */
	lateral: number;
	/** Height above the road surface along its normal. */
	height: number;
}

export type DriftDir = -1 | 0 | 1;

export interface KartState {
	id: number;
	/** World position of the kart's ground contact point. */
	x: number;
	y: number;
	z: number;
	/** Heading about world +Y. */
	yaw: number;
	vx: number;
	vy: number;
	vz: number;
	/** Ground normal under the kart (unit). Renderer tilts the kart to this. */
	upX: number;
	upY: number;
	upZ: number;
	/** Visual steer -1..1 (smoothed), for wheel/body animation. */
	steer: number;
	/** Track-space cache, updated every tick. */
	s: number;
	lateral: number;
	/** Drift state. driftLevel 0 = none, 1..3 = boost tiers charged. */
	drift: DriftDir;
	driftLevel: number;
	/** Remaining boost ticks (>0 = boosting). */
	boost: number;
	/** Race progress. lap counts completed laps; progress is laps*length + s for ranking. */
	lap: number;
	nextGate: number;
	progress: number;
	/** 1-based race position, recomputed every tick. */
	place: number;
	/** Tick the kart crossed the finish line, or -1. */
	finishTick: number;
	/** Ticks since this kart last touched the ground (0 = grounded). */
	air: number;
	/** Slipstream charge 0..1 while drafting behind another kart. */
	draft: number;
	/** Impact speed (m/s) of a collision this tick, 0 if none. For audio/camera. */
	bump: number;
}

export type Phase = "countdown" | "racing" | "finished";

export interface World {
	tick: number;
	phase: Phase;
	/** Tick the current phase started. */
	phaseTick: number;
	/** Laps to complete. */
	laps: number;
	karts: KartState[];
}

/** Renderer-facing, interpolated kart pose. See src/sim/view.ts. */
export interface KartView {
	id: number;
	x: number;
	y: number;
	z: number;
	yaw: number;
	upX: number;
	upY: number;
	upZ: number;
	speed: number;
	steer: number;
	drift: DriftDir;
	driftLevel: number;
	boosting: boolean;
	air: boolean;
	draft: number;
	bump: number;
}
