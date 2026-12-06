/**
 * Shared contracts. Units: metres, seconds, radians. +Y is up.
 * Heading/yaw 0 faces +Z; positive yaw turns toward +X (right-handed about +Y).
 *
 * Ownership: the sim owns these shapes. Other modules read them and must not
 * add fields. The sim may ADD fields (never rename/remove the documented ones).
 */

import type { RaceRules } from "./rules.ts";

/** Button bits in Input.buttons. */
export const Button = {
	Accel: 1,
	Brake: 2,
	Drift: 4,
	Item: 8,
	/** Respawn on the track centreline at the current spot, facing forward (instant reset). Edge-triggered. */
	Reset: 16,
	/** Surge meter (rules.surge): tap to boost, hold to shield. */
	Surge: 32,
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
 * Held items (KartState.item). Gust: a ball of wind fired along the track.
 * Eddy: a little whirlwind left on the road. Tailwind: a strong short boost.
 * See src/sim/items.ts.
 */
export const Item = {
	None: 0,
	Gust: 1,
	Eddy: 2,
	Tailwind: 3,
} as const;

/**
 * A live item on the track (a fired Gust or a dropped Eddy), in track space.
 * World.things has a fixed number of slots; kind 0 marks a free one.
 */
export interface ItemThing {
	/** 0 free, Item.Gust or Item.Eddy. */
	kind: number;
	/** Kart id that used it. */
	owner: number;
	/** Arc length and lateral offset (see TrackProjection). */
	s: number;
	lat: number;
	/** Velocity along s and across the road, m/s (0 for an Eddy). */
	vs: number;
	vl: number;
	/** Ticks since it appeared. */
	age: number;
	/** Wall bounces left (Gust). */
	bounces: number;
}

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
	/**
	 * Signed horizontal curvature per sample (1/m, lightly smoothed; positive =
	 * the road turns right). Handy for kerbs, signage and camera.
	 */
	curvature: Float64Array;
	/** Arc-length of lap gates, in order; gates[0] is the start/finish line. */
	gates: number[];
	/**
	 * Jumps built into the road's elevation (ramps and crests), in lap order.
	 * The rest of the track features (pads, mud, oil, sweepers) are derived
	 * from the curve by trackFeatures() in features.ts.
	 */
	jumps: TrackJump[];
	/**
	 * Optional explicit feature pins (a track code's); absent = placed from
	 * the seed by placeFeatures().
	 */
	features?: readonly FeaturePin[];
	/**
	 * City streets only: a canal crossing the town. The road goes over it on
	 * humpback bridges (crests in `jumps`, at `canal.bridges`). Absent elsewhere.
	 */
	canal?: TrackCanal;
	/** Visual/style parameters chosen from the seed (palette index, scenery density...). */
	theme: TrackTheme;
}

/**
 * A straight canal across the town, in the track's plane (x, z): it runs
 * along the unit direction (dx, dz) from (x, z) + t0 * (dx, dz) to
 * (x, z) + t1 * (dx, dz), `half` metres either side of that line (water and
 * quays). Everywhere it meets the road there is a humpback bridge.
 */
export interface TrackCanal {
	x: number;
	z: number;
	dx: number;
	dz: number;
	t0: number;
	t1: number;
	half: number;
	/** Arc lengths of the bridges (the crossings), in lap order. */
	bridges: number[];
}

/**
 * A jump in the road. A ramp rises `rise` metres over `run` metres to a lip at
 * `s`, then the road drops away (a launch). A crest is a smooth hump topping
 * out at `s`. Both are full road width; Drift + steer in a long enough flight is an air trick.
 */
/**
 * A track feature in its plain, serialisable form (track codes carry these;
 * features.ts expands them). kind: Feature.* (1 pad, 2 mud, 3 oil, 4 sweeper
 * gate). s: arc length (m) where it starts. lat: lateral offset (m, +
 * right); for mud only its sign counts (the inside wall it runs along).
 * param: mud length (m); a sweeper gate's phase (ticks, 0..SWEEP_PERIOD);
 * 0 otherwise.
 */
export interface FeaturePin {
	kind: number;
	s: number;
	lat: number;
	param: number;
}

export interface TrackJump {
	/** Arc length of the lip / top. */
	s: number;
	/** Run-up length before the lip (m). */
	run: number;
	/** Height of the lip above the surrounding road (m). */
	rise: number;
	ramp: boolean;
}

/**
 * Where the track is set: drives the renderer's sky, palette and scenery, and
 * the hills. The first four are the seeded rotation; skyway (a neon road in
 * a night sky, with open edges a kart can fall off) and city (streets between
 * buildings) come from their own seed range (track.ts envSeed).
 */
export type Environment =
	| "meadow"
	| "canyon"
	| "alpine"
	| "coast"
	| "skyway"
	| "city";

/**
 * Shape family of the layout. ribbon: long banked sweepers, wide hairpins and
 * big height changes (skyway). streets: a loop of city blocks with 90 degree
 * corners, a boulevard, a narrow lane and a roundabout (city).
 */
export type Layout =
	| "classic"
	| "speedway"
	| "technical"
	| "ribbon"
	| "streets";

export interface TrackTheme {
	/** Environment theme (picked from the seed). */
	env: Environment;
	/** Layout family (picked from the seed). */
	layout: Layout;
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
	/**
	 * Race progress. lap counts completed laps: it is -1 on the grid (behind
	 * the line), becomes 0 when the kart first crosses gates[0] at the start,
	 * and the kart finishes when lap reaches World.laps. HUD lap = clamp(lap + 1, 1, laps).
	 * Gates must be passed in order (nextGate indexes track.gates); reversing
	 * over a gate un-passes it. progress = lap*length + s (continuous, negative
	 * on the grid) and drives ranking. Frozen once the kart finishes.
	 */
	lap: number;
	nextGate: number;
	progress: number;
	/**
	 * 1-based race position, recomputed every tick while racing: finished karts
	 * first (by finishTick), then by progress, ties by id. Frozen when the phase
	 * becomes "finished".
	 */
	place: number;
	/** Tick the kart crossed the finish line, or -1 (stays -1 for karts timed out by the 30 s rule). */
	finishTick: number;
	/** Tick the kart last crossed the line forward (lap went up), or -1. Exact lap times. */
	lapTick: number;
	/** Tick the kart last passed a gate forward (the line included), or -1. Exact splits. */
	gateTick: number;
	/** Ticks since this kart last touched the ground (0 = grounded). */
	air: number;
	/**
	 * Which road the kart is on: 0 the main loop, 1 the city alley
	 * (branch.ts). In the alley, s is still a main-track arc length (the
	 * alley maps onto the stretch it bypasses), so laps and places hold.
	 */
	branch: number;
	/** Impact speed (m/s) of a collision this tick, 0 if none. For audio/camera. */
	bump: number;
	/* ---- Sim-internal bookkeeping (part of the state for rollback; renderers may ignore). ---- */
	/** Input buttons seen last tick (edge detection: hop, drift, reset). */
	buttons: number;
	/** Drift charge accumulated, in neutral-steer seconds (driftLevel thresholds: DRIFT_TIERS). */
	driftCharge: number;
	/**
	 * Ticks left in which steering will turn a Drift press into a drift. Only
	 * counts down while a drift could start, so presses in the air or below
	 * drift speed are buffered (see DRIFT_ARM_TICKS / DRIFT_BUFFER_TICKS).
	 */
	driftArm: number;
	/** 1 after a drift was cancelled (brake/wall) until Drift is released. */
	driftLock: number;
	/** Ticks Drift has been released while drifting (the drift ends, with its boost, past DRIFT_RELEASE_COYOTE_TICKS). */
	driftGap: number;
	/** Consecutive ticks Brake has been held (a tap up to DRIFT_BRAKE_TAP_TICKS doesn't cancel a drift). */
	brakeHold: number;
	/** Ticks of post-respawn grace: no kart collisions, no drift boosts. */
	grace: number;
	/** Ticks spent driving (Accel or Brake held) without headway: stuck or wrong way (auto-respawn at 3 s). */
	stuck: number;
	/** Ticks Accel has been held during the countdown (start boost tiers: see startTier in tuning.ts). */
	startHold: number;
	/** Engine stall ticks left after jumping the start (Accel does nothing while > 0). */
	stall: number;
	/**
	 * Drift arc while drifting, -1..1: -1 wide (counter-steer), 0 neutral, +1
	 * tight (steering in). Eases toward the stick (DRIFT_TURN_EASE); 0 when not drifting.
	 */
	driftTurn: number;
	/** Held item (Item.*), 0 = empty slot. */
	item: number;
	/** Ticks of the pickup roll left; the item can be used once it reaches 0. */
	itemRoll: number;
	/**
	 * Ticks left after an item hit. While above HIT_SAFE_TICKS the kart is
	 * knocked (spin, engine off, scrubbing speed); the rest is a short window
	 * in which items pass through it. See items.ts.
	 */
	hit: number;
	/**
	 * Oil slide: ticks left (the sign is the way the tail swings), 0 = none.
	 * Low grip, light steering and a fishtail that swings out and back. See features.ts.
	 */
	slip: number;
	/**
	 * Air trick: signed spin ticks (+ = spinning right, 0 = none). Each
	 * TRICK_SPIN_TICKS is one full spin; see features.ts.
	 */
	trick: number;
	/* ---- Race-rule mechanics (src/sim/mechanics; 0 / unused with default rules). ---- */
	/** Sparks held (rules.sparks). */
	sparks: number;
	/** Slipstream meter, ticks in a wake (rules.draft). */
	draft: number;
	/** Neon lane glow meter, ticks (rules.neon). */
	glow: number;
	/** Ticks until a bump counts again for sparks / bump trades. */
	bumpCool: number;
	/** Velocity change (m/s) this kart took from kart contact this tick. */
	jolt: number;
	/** Kart index that caused `jolt`, -1 = none. */
	joltBy: number;
	/** This kart's speed into that kart just before the contact, m/s. */
	joltIn: number;
	/** Item power level of the held item (rules.power; 0 otherwise). */
	itemLevel: number;
	/** Ticks left of a Tailwind L3 shoulder (rules.power). */
	ram: number;
	/** Surge meter units (rules.surge). */
	surge: number;
	/** Ticks the Surge button has been held (rules.surge). */
	surgeHold: number;
}

/**
 * countdown: karts frozen on the grid for COUNTDOWN_TICKS (pressing Accel in
 * the final 0.6 s earns a start boost, best 0.15-0.45 s before GO; holding it
 * for more than 1 s before GO stalls the engine briefly). racing: the race. finished: all
 * karts finished, or 30 s passed since the first finisher. Karts keep
 * simulating in every phase after the countdown (feed finished karts bot
 * inputs); results (lap, progress, finishTick, place) are frozen.
 */
export type Phase = "countdown" | "racing" | "finished";

export interface World {
	tick: number;
	phase: Phase;
	/** Tick the current phase started. */
	phaseTick: number;
	/** Laps to complete. */
	laps: number;
	karts: KartState[];
	/** Items are on for this race (off = pure racing: no pods, no items). */
	items: boolean;
	/**
	 * Per item pod (see podSpots in items.ts): ticks until it is back, 0 = there.
	 * Empty when items are off.
	 */
	pods: number[];
	/** Live gusts and eddies, MAX_THINGS slots (empty when items are off). */
	things: ItemThing[];
	/** Optional mechanics for this race (src/sim/rules.ts). */
	rules: RaceRules;
	/** Per spark spot (see sparkSpots): ticks until it is back. Empty when sparks are off. */
	sparks: number[];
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
	bump: number;
	/** Respawn grace (blink the kart; it passes through others). */
	ghost: boolean;
	/** Item knock left, 1 at the hit -> 0 (the renderer spins the kart once). */
	knock: number;
	/**
	 * Air-trick spin (radians, + = clockwise seen from above like yaw): a
	 * render-only yaw offset for the kart model. Add it to `yaw` for the body;
	 * cameras keep using `yaw` alone.
	 */
	spin: number;
	/** Sliding on oil (for spray effects). */
	slipping: boolean;
}
