/**
 * The race simulation: arcade kart physics on the track surface, drift boosts,
 * kart-kart and wall collisions, laps/gates/placing.
 * Deterministic: fixed DT, sim math only (see math.ts), no hidden state
 * outside World (module scratch is fully rewritten every call).
 */
import {
	type Alley,
	type AlleyProjection,
	alleyS,
	alleyU,
	inAlleySpan,
	projectAlley,
	sampleAlley,
	trackAlley,
} from "./branch.ts";
import { COUNTDOWN_TICKS, DT, LAPS, MAX_LAPS, TICK_RATE } from "./constants.ts";
import { edgeOpen, openEdges } from "./edges.ts";
import {
	Feature,
	landTrick,
	MUD_ACCEL,
	mudSpeed,
	OIL_GRIP,
	OIL_STEER,
	slipYaw,
	stepSweepers,
	stepTrick,
	surfaceAt,
	touchOil,
	touchPad,
	tryTrick,
} from "./features.ts";
import {
	emptyThing,
	HIT_KEEP,
	HIT_STEER,
	initItems,
	knocked,
	stepItems,
	thingSlots,
	useItem,
} from "./items.ts";
import { atan2, clamp, cos, mod, sin, wrapAngle } from "./math.ts";
import {
	chainCharge,
	classTuning,
	grantBoost,
	initSparks,
	MECHANIC_KART_FIELDS,
	stepMechanics,
	topSpeedFactor,
	useSurge,
} from "./mechanics/index.ts";
import {
	cleanRules,
	type RaceRules,
	ruleFlags,
	rulesFromBytes,
} from "./rules.ts";
import { emptyTrackSample, projectInto, sampleTrack } from "./track.ts";
import {
	ACCEL,
	BOOST_ACCEL,
	BOOST_MULT,
	BRAKE,
	COAST,
	COYOTE_AIR_TICKS,
	DRAG2,
	DRIFT_ARM_TICKS,
	DRIFT_BOOST_TICKS,
	DRIFT_BRAKE_TAP_TICKS,
	DRIFT_BUFFER_TICKS,
	DRIFT_CANCEL_IMPACT,
	DRIFT_CHARGE_IN,
	DRIFT_FULL_SPEED,
	DRIFT_GRIP,
	DRIFT_MIN_SPEED,
	DRIFT_RELEASE_COYOTE_TICKS,
	DRIFT_TIERS,
	DRIFT_TURN_EASE,
	driftTurnFor,
	driftYawRate,
	GRACE_TICKS,
	GRAVITY,
	GRIP,
	maxYawRate,
	REVERSE_ACCEL,
	REVERSE_MAX,
	START_GOOD_BOOST_TICKS,
	START_PERFECT_BOOST_TICKS,
	START_STALL_TICKS,
	startTier,
	VMAX,
} from "./tuning.ts";
import {
	Button,
	type Input,
	type ItemThing,
	type KartState,
	NEUTRAL_INPUT,
	type Track,
	type TrackProjection,
	type World,
} from "./types.ts";

/* Tuning that only the physics needs. */
/** Fraction of along-slope gravity applied while grounded (arcade: hills matter a bit). */
const SLOPE_GRAVITY = 0.6;
/**
 * Below this speed (m/s) a grounded kart that isn't driving (no throttle or
 * reverse, or both pedals) stops dead and holds on a slope, as long as the
 * slope's pull is within COAST friction: no creeping downhill.
 */
const HOLD_SPEED = 0.5;
const KART_RADIUS = 1.1;
const KART_HALF_WIDTH = 0.8;
const KART_RESTITUTION = 0.35;
/** Inverse-mass factor for being pushed forward (vs 1 sideways or backward). */
const PUSH_FORWARD_GIVE = 0.2;
/** Speed (m/s) a kart off the throttle can at most be shoved up to. */
const PUSH_IDLE_MAX = 4;
const WALL_BOUNCE = 0.3;
const WALL_SCRUB = 0.4;
/** Steering input slew (per second) toward / back to centre. */
const STEER_RATE = 7;
const STEER_RETURN = 10;
/** Ticks airborne after which steering authority is lost (hops stay steerable). */
const CONTROL_AIR = 16;
const AIR_YAW = 0.9;
const HOP_SPEED = 1.7;
const DRIFT_STEER_MIN = 0.3;
/** Speed scrub (fraction/s) from sliding: gentle while drifting, heavy when sideways. */
const SLIDE_SCRUB = 0.18;
const SIDEWAYS_SCRUB = 5;
const STUCK_SPEED = 1.5;
const STUCK_TICKS = 3 * TICK_RATE;
const AIR_RESPAWN_TICKS = 3 * TICK_RATE;
/**
 * Falling off an open edge: the kart counts as off the road once its centre
 * is past the edge or this far (m) under the road; it is put back once this
 * far (m) under, or after FALL_TICKS, FALL_BACK m back along the road. A fall
 * costs about 2.5 s all told (docs/map-concepts.md).
 */
const FALL_UNDER = 1.5;
const FALL_DEPTH = 5;
const FALL_TICKS = Math.round(1.2 * TICK_RATE);
const FALL_BACK = 6;
/** Sideways speed kept per tick while falling (the kart drops, not glides). */
const FALL_DRAG = 0.93;
/** After the first finisher, the race ends this many ticks later at the latest. */
export const FINISH_TIMEOUT_TICKS = 30 * TICK_RATE;
const GRID_FIRST = 6;
const GRID_ROW = 6.5;
const GRID_STAGGER = 3;
const GRID_LATERAL = 3.2;

/* Scratch (rewritten before every use). */
const S = emptyTrackSample();
const proj: TrackProjection = { s: 0, lateral: 0, height: 0 };
const order: number[] = [];
const prevS: number[] = [];
const knockInput: Input = { steer: 0, buttons: 0 };

function newKart(id: number): KartState {
	return {
		id,
		x: 0,
		y: 0,
		z: 0,
		yaw: 0,
		vx: 0,
		vy: 0,
		vz: 0,
		upX: 0,
		upY: 1,
		upZ: 0,
		steer: 0,
		s: 0,
		lateral: 0,
		drift: 0,
		driftLevel: 0,
		boost: 0,
		lap: -1,
		nextGate: 0,
		progress: 0,
		place: id + 1,
		finishTick: -1,
		lapTick: -1,
		gateTick: -1,
		air: 0,
		bump: 0,
		branch: 0,
		buttons: 0,
		driftCharge: 0,
		driftArm: 0,
		driftLock: 0,
		driftGap: 0,
		brakeHold: 0,
		grace: 0,
		stuck: 0,
		startHold: 0,
		stall: 0,
		driftTurn: 0,
		item: 0,
		itemRoll: 0,
		hit: 0,
		slip: 0,
		trick: 0,
		...MECHANIC_KART_FIELDS,
	};
}

export interface WorldOptions {
	/** Items on (default true). Off: pure racing. */
	items?: boolean;
	/** Laps to race (default LAPS), 1..MAX_LAPS. */
	laps?: number;
	/** Optional mechanics (default: none, today's game). See rules.ts. */
	rules?: Partial<RaceRules> | null;
}

/** Laps to race: LAPS unless finite, else floored into 1..MAX_LAPS. */
function raceLaps(laps: number | undefined): number {
	if (laps === undefined || !Number.isFinite(laps)) return LAPS;
	return clamp(Math.floor(laps), 1, MAX_LAPS);
}

/** Grid: two staggered columns behind gates[0], first row 6 m back. */
export function createWorld(
	track: Track,
	kartCount: number,
	opts: WorldOptions = {},
): World {
	const karts: KartState[] = [];
	const L = track.length;
	for (let i = 0; i < kartCount; i++) {
		const k = newKart(i);
		const row = Math.floor(i / 2);
		const col = i % 2;
		const s = mod(-(GRID_FIRST + row * GRID_ROW + col * GRID_STAGGER), L);
		const lat = col === 0 ? -GRID_LATERAL : GRID_LATERAL;
		sampleTrack(track, s, S);
		k.x = S.x + S.rx * lat;
		k.y = S.y + S.ry * lat;
		k.z = S.z + S.rz * lat;
		k.yaw = atan2(S.tx, S.tz);
		k.upX = S.nx;
		k.upY = S.ny;
		k.upZ = S.nz;
		k.s = s;
		k.lateral = lat;
		k.progress = s - L;
		karts.push(k);
	}
	const world: World = {
		tick: 0,
		phase: "countdown",
		phaseTick: 0,
		laps: raceLaps(opts.laps),
		karts,
		items: opts.items ?? true,
		pods: [],
		things: [],
		rules: cleanRules(opts.rules),
		sparks: [],
	};
	initItems(world, track);
	initSparks(world, track);
	updatePlaces(world);
	return world;
}

export function stepWorld(
	world: World,
	track: Track,
	inputs: readonly Input[],
): void {
	world.tick++;
	const karts = world.karts;
	const n = karts.length;
	for (let i = 0; i < n; i++) {
		const k = karts[i] as KartState;
		k.bump = 0;
		k.jolt = 0;
		k.joltBy = -1;
		k.joltIn = 0;
	}

	if (world.phase === "countdown") {
		const go = world.tick - world.phaseTick >= COUNTDOWN_TICKS;
		for (let i = 0; i < n; i++) {
			const k = karts[i] as KartState;
			const input = inputs[k.id] ?? NEUTRAL_INPUT;
			const b = input.buttons | 0;
			k.startHold = b & Button.Accel ? k.startHold + 1 : 0;
			slewSteer(k, input);
			k.buttons = b;
		}
		if (go) {
			world.phase = "racing";
			world.phaseTick = world.tick;
			for (let i = 0; i < n; i++) {
				const k = karts[i] as KartState;
				const tier = startTier(k.startHold);
				if (tier === 2) k.boost = START_PERFECT_BOOST_TICKS;
				else if (tier === 1) k.boost = START_GOOD_BOOST_TICKS;
				else if (tier === -1) k.stall = START_STALL_TICKS;
				k.startHold = 0;
			}
		}
		return;
	}

	for (let i = 0; i < n; i++) {
		const k = karts[i] as KartState;
		prevS[i] = k.s;
		const input = inputs[k.id] ?? NEUTRAL_INPUT;
		if (world.items) useItem(world, track, k, input);
		if (world.rules.surge)
			useSurge(
				world,
				k,
				input,
				world.phase === "racing" && k.finishTick < 0 && !knocked(k),
			);
		drive(k, input, track, world.rules, topSpeedFactor(world, k));
	}
	interact(karts);
	stepSweepers(world, track);
	const racing = world.phase === "racing";
	for (let i = 0; i < n; i++) {
		const k = karts[i] as KartState;
		constrain(k, track);
		if (racing && k.finishTick < 0)
			advanceRace(k, track, world, prevS[i] as number);
		watchdog(k, track);
	}
	stepItems(world, track);
	stepMechanics(world, track);
	if (racing) {
		updatePlaces(world);
		let first = -1;
		let done = true;
		for (let i = 0; i < n; i++) {
			const ft = (karts[i] as KartState).finishTick;
			if (ft < 0) done = false;
			else if (first < 0 || ft < first) first = ft;
		}
		if (done || (first >= 0 && world.tick - first >= FINISH_TIMEOUT_TICKS)) {
			world.phase = "finished";
			world.phaseTick = world.tick;
		}
	}
}

function slewSteer(k: KartState, input: Input): void {
	const target = clamp(input.steer, -127, 127) / 127;
	const back = target * k.steer < 0 || Math.abs(target) < Math.abs(k.steer);
	const rate = (back ? STEER_RETURN : STEER_RATE) * DT;
	k.steer += clamp(target - k.steer, -rate, rate);
}

/**
 * Controls, drift state machine, grip, engine, gravity, integration.
 * `top`: engine top-speed factor from the race rules (exactly 1 by default).
 */
function drive(
	k: KartState,
	input: Input,
	track: Track,
	rules: RaceRules,
	top: number,
): void {
	// Speed class (rules.speedClass): all factors are 1 in the default class.
	const cls = classTuning(rules.speedClass);
	const b = input.buttons | 0;
	const pressed = b & ~k.buttons;
	k.buttons = b;
	if (k.grace > 0) k.grace--;
	if (pressed & Button.Reset && k.grace < GRACE_TICKS - 20) {
		respawn(k, track, (b & Button.Drift) !== 0);
		return;
	}
	// Knocked by an item: engine off, no drift, little steering (items.ts).
	const spun = knocked(k);
	let accel = !spun && (b & Button.Accel) !== 0;
	if (k.stall > 0) {
		k.stall--;
		accel = false;
	}
	const brake = !spun && (b & Button.Brake) !== 0;
	k.brakeHold = brake ? Math.min(k.brakeHold + 1, 255) : 0;
	const driftHeld = !spun && (b & Button.Drift) !== 0;
	let steerIn = clamp(input.steer, -127, 127) / 127;
	// Sliding on oil: light steering, no drift (features.ts).
	const sliding = k.slip !== 0;
	if (sliding && k.drift !== 0) cancelDrift(k);
	const authority = spun ? HIT_STEER : sliding ? OIL_STEER : 1;
	if (authority < 1) {
		steerIn *= authority;
		knockInput.steer = input.steer * authority;
		slewSteer(k, knockInput);
	} else slewSteer(k, input);
	// Drift + steer well into a flight is an air trick, not a buffered drift.
	const tricked =
		(pressed & Button.Drift) !== 0 && !spun && tryTrick(k, steerIn);

	roadFrame(k, track);
	const nx = S.nx;
	const ny = S.ny;
	const nz = S.nz;
	// Heading projected into the road plane, and the kart's right (f x n).
	let fx = sin(k.yaw);
	let fy = 0;
	let fz = cos(k.yaw);
	const fn = fx * nx + fz * nz;
	fx -= fn * nx;
	fy -= fn * ny;
	fz -= fn * nz;
	const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
	fx /= fl;
	fy /= fl;
	fz /= fl;
	let rx = fy * nz - fz * ny;
	let ry = fz * nx - fx * nz;
	let rz = fx * ny - fy * nx;

	let vn = k.vx * nx + k.vy * ny + k.vz * nz;
	const px = k.vx - vn * nx;
	const py = k.vy - vn * ny;
	const pz = k.vz - vn * nz;
	let vf = px * fx + py * fy + pz * fz;
	let vs = px * rx + py * ry + pz * rz;
	/** Forward speed as the default class sees it (handling lookups). */
	const vu = vf / cls.speed;

	// Crest coyote: a few ticks off the ground still count as grounded.
	const contact = k.air <= COYOTE_AIR_TICKS;
	const steerable = k.air < CONTROL_AIR;

	// Drift state machine.
	if (!driftHeld) {
		// A release shorter than the coyote window (key chatter) keeps the drift.
		if (k.drift !== 0) {
			k.driftGap++;
			if (k.driftGap > DRIFT_RELEASE_COYOTE_TICKS) releaseDrift(k, rules);
		}
		k.driftLock = 0;
		k.driftArm = 0;
	} else {
		k.driftGap = 0;
		// Re-pressing during a release gap just carries on with the drift.
		if (pressed & Button.Drift && k.drift === 0 && !tricked) {
			k.driftArm = DRIFT_ARM_TICKS;
			// The hop needs real ground contact: hopping off a crest would only
			// stretch the flight past CONTROL_AIR (the drift itself still starts).
			if (k.air === 0 && vf > 3 && k.driftLock === 0) vn += HOP_SPEED;
		}
		if (k.drift === 0 && k.driftArm > 0 && k.driftLock === 0) {
			if (!steerable || vu <= DRIFT_MIN_SPEED) {
				// Buffered: the window waits for landing / drift speed.
				if (k.driftArm < DRIFT_BUFFER_TICKS) k.driftArm = DRIFT_BUFFER_TICKS;
			} else if (Math.abs(steerIn) > DRIFT_STEER_MIN) {
				k.drift = steerIn > 0 ? 1 : -1;
				k.driftCharge = 0;
				k.driftLevel = 0;
				k.driftArm = 0;
				// Smooth entry: the arc starts at the yaw rate the kart already
				// had (wide if it was barely turning) and eases toward the stick.
				const was = k.steer * k.drift * maxYawRate(vu);
				const ramp = Math.min(1, vu / DRIFT_FULL_SPEED);
				k.driftTurn = clamp(driftTurnFor(was / ramp), -1, 1);
			} else {
				k.driftArm--;
			}
		}
	}
	if (
		k.drift !== 0 &&
		(k.brakeHold > DRIFT_BRAKE_TAP_TICKS || vu < DRIFT_MIN_SPEED * 0.6)
	)
		cancelDrift(k);

	// Yaw.
	let omega: number; // positive = turning right
	if (steerable) {
		if (k.drift !== 0) {
			const want = clamp(steerIn * k.drift, -1, 1);
			const ease = DRIFT_TURN_EASE * DT;
			k.driftTurn += clamp(want - k.driftTurn, -ease, ease);
			const m = k.driftTurn;
			omega = k.drift * driftYawRate(m, vu) * cls.handling;
			// Charges on the ground only (not during the hop or over jumps).
			if (contact)
				k.driftCharge +=
					DT * (1 + DRIFT_CHARGE_IN * m) * cls.handling * chainCharge(rules, k);
			const c = k.driftCharge;
			k.driftLevel =
				c >= DRIFT_TIERS[2]
					? 3
					: c >= DRIFT_TIERS[1]
						? 2
						: c >= DRIFT_TIERS[0]
							? 1
							: 0;
		} else {
			omega = k.steer * maxYawRate(vu) * cls.handling * (vf >= 0 ? 1 : -1);
		}
	} else {
		omega = k.steer * AIR_YAW;
	}
	if (sliding && contact) omega += slipYaw(k);
	if (omega !== 0) {
		const a = omega * DT;
		k.yaw = wrapAngle(k.yaw - a);
		// Rotate the frame right by a; express the (unchanged) velocity in it.
		const ca = cos(a);
		const sa = sin(a);
		const nfx = fx * ca + rx * sa;
		const nfy = fy * ca + ry * sa;
		const nfz = fz * ca + rz * sa;
		rx = rx * ca - fx * sa;
		ry = ry * ca - fy * sa;
		rz = rz * ca - fz * sa;
		fx = nfx;
		fy = nfy;
		fz = nfz;
		const nvf = vf * ca + vs * sa;
		vs = vs * ca - vf * sa;
		vf = nvf;
	}

	let hold = false;
	if (contact) {
		// Surface features under the wheels (pads, oil; mud below).
		const sp2 = vf * vf + vs * vs;
		const spd = Math.sqrt(sp2);
		// (Pads, mud and oil are on the main road; the alley has none.)
		const surf = k.branch !== 0 ? 0 : surfaceAt(track, k.s, k.lateral);
		if (surf === Feature.Pad) vf += touchPad(k);
		else if (surf === Feature.Oil) touchOil(k, spd);
		// Grip: rotate the velocity toward the heading (magnitude kept), then scrub.
		const g =
			(k.slip !== 0 ? OIL_GRIP : k.drift !== 0 ? DRIFT_GRIP : GRIP) *
			cls.handling;
		const vsN = vs * (1 - Math.min(1, g * DT));
		const vfN = Math.sqrt(Math.max(0, sp2 - vsN * vsN)) * (vf >= 0 ? 1 : -1);
		const slip = spd > 0.5 ? Math.abs(vs) / spd : 0;
		const loss = Math.min(
			0.5,
			(SLIDE_SCRUB * slip + SIDEWAYS_SCRUB * Math.max(0, slip - 0.6)) * DT,
		);
		vf = vfN * (1 - loss);
		vs = vsN * (1 - loss);
		if (spun) {
			vf *= HIT_KEEP;
			vs *= HIT_KEEP;
		}

		// Engine / brakes.
		const boosting = k.boost > 0;
		const vmax = (boosting ? VMAX * BOOST_MULT : VMAX) * top;
		const brk = BRAKE * cls.accel;
		let a = 0;
		if (brake && !accel) {
			if (vf > 0.3) a = -brk;
			else if (vf > -REVERSE_MAX) a = -REVERSE_ACCEL;
		} else if (brake && accel) {
			// Both: hold position-ish (brake if rolling).
			a = vf > 0.3 ? -brk * 0.6 : vf < -0.3 ? brk * 0.6 : -vf / DT;
		} else if (accel || boosting) {
			if (vf < 0) a = brk;
			else
				a =
					(boosting ? ACCEL + BOOST_ACCEL : ACCEL) *
					cls.accel *
					(1 - vf / vmax);
		} else {
			const drag = COAST + DRAG2 * vf * vf;
			a = vf > 0 ? -drag : vf < 0 ? drag : 0;
			if (Math.abs(a * DT) > Math.abs(vf)) a = -vf / DT;
		}
		const mud = surf === Feature.Mud && !boosting;
		vf += (mud && a > 0 ? a * MUD_ACCEL : a) * DT;
		if (mud) vf = mudSpeed(vf);
		// Parked: static friction holds the kart against the slope.
		const pull =
			GRAVITY * SLOPE_GRAVITY * ny * Math.sqrt(Math.max(0, 1 - ny * ny));
		hold =
			k.air === 0 &&
			!boosting &&
			accel === brake &&
			pull <= COAST &&
			vf * vf + vs * vs < HOLD_SPEED * HOLD_SPEED;
		if (hold) {
			vf = 0;
			vs = 0;
		}
	}
	if (k.boost > 0) k.boost--;
	if (k.slip > 0) k.slip--;
	else if (k.slip < 0) k.slip++;

	// Recompose and apply gravity.
	k.vx = fx * vf + rx * vs + nx * vn;
	k.vy = fy * vf + ry * vs + ny * vn;
	k.vz = fz * vf + rz * vs + nz * vn;
	if (k.air === 0) {
		// Normal component pulls into the road (snapped away by constrain);
		// along-slope component is scaled down (and cancelled while holding).
		const gn = -GRAVITY * ny;
		const sg = hold ? 0 : SLOPE_GRAVITY;
		const tx = GRAVITY * ny * nx;
		const ty = -GRAVITY + GRAVITY * ny * ny;
		const tz = GRAVITY * ny * nz;
		k.vx += (nx * gn + tx * sg) * DT;
		k.vy += (ny * gn + ty * sg) * DT;
		k.vz += (nz * gn + tz * sg) * DT;
	} else {
		k.vy -= GRAVITY * DT;
	}
	k.x += k.vx * DT;
	k.y += k.vy * DT;
	k.z += k.vz * DT;
}

function releaseDrift(k: KartState, rules: RaceRules): void {
	const level = k.driftLevel;
	if (level > 0 && k.grace === 0)
		grantBoost(rules, k, DRIFT_BOOST_TICKS[level as 1 | 2 | 3]);
	k.drift = 0;
	k.driftLevel = 0;
	k.driftCharge = 0;
	k.driftGap = 0;
	k.driftTurn = 0;
}

/** Drop the drift without a boost; Drift must be released before the next one. */
function cancelDrift(k: KartState): void {
	k.drift = 0;
	k.driftLevel = 0;
	k.driftCharge = 0;
	k.driftGap = 0;
	k.driftTurn = 0;
	k.driftLock = 1;
}

/** Kart-kart collisions (circles). */
function interact(karts: KartState[]): void {
	const n = karts.length;
	const minD = 2 * KART_RADIUS;
	for (let i = 0; i < n; i++) {
		const a = karts[i] as KartState;
		for (let j = i + 1; j < n; j++) {
			const b = karts[j] as KartState;
			const dx = b.x - a.x;
			const dy = b.y - a.y;
			const dz = b.z - a.z;
			if (dy > 2.5 || dy < -2.5) continue;
			const d2 = dx * dx + dz * dz;
			if (d2 >= minD * minD || a.grace > 0 || b.grace > 0) continue;
			let d = Math.sqrt(d2);
			let ux: number;
			let uz: number;
			if (d < 1e-6) {
				ux = cos(a.yaw);
				uz = -sin(a.yaw);
				d = 0;
			} else {
				ux = dx / d;
				uz = dz / d;
			}
			// a is pushed along -u, b along +u. Each kart's give along that line
			// (an inverse mass) is low for being shoved forward: see pushGive.
			const ga = pushGive(a, -ux, -uz);
			const gb = pushGive(b, ux, uz);
			const pen = minD - d;
			const wa = ga / (ga + gb);
			const wb = gb / (ga + gb);
			a.x -= ux * pen * wa;
			a.z -= uz * pen * wa;
			b.x += ux * pen * wb;
			b.z += uz * pen * wb;
			const rel = (b.vx - a.vx) * ux + (b.vz - a.vz) * uz;
			if (rel < 0) {
				const jimp = (-(1 + KART_RESTITUTION) * rel) / (ga + gb);
				const avx = a.vx;
				const avz = a.vz;
				const bvx = b.vx;
				const bvz = b.vz;
				shove(a, -ux * jimp, -uz * jimp);
				shove(b, ux * jimp, uz * jimp);
				// For the race-rule mechanics (sparks, bump trades): see jolt().
				jolt(a, b.id, a.vx - avx, a.vz - avz, avx * ux + avz * uz);
				jolt(b, a.id, b.vx - bvx, b.vz - bvz, -(bvx * ux + bvz * uz));
				const hit = -rel;
				if (hit > a.bump) a.bump = hit;
				if (hit > b.bump) b.bump = hit;
			}
		}
	}
}

/** Record k's velocity change (dx, dz) from kart `by` if it is this tick's biggest. */
function jolt(k: KartState, by: number, dx: number, dz: number, into: number) {
	const d = Math.sqrt(dx * dx + dz * dz);
	if (d <= k.jolt) return;
	k.jolt = d;
	k.joltBy = by;
	k.joltIn = into;
}

/**
 * How readily k gives way to a push along unit (dx, dz): an inverse mass.
 * Boosting karts are heavier. Being shoved forward meets the kart's own
 * rolling inertia (PUSH_FORWARD_GIVE), so contact from behind mostly stops
 * the kart that ran in rather than launching the one it hit; sideways and
 * slowing pushes act in full (so rebounds never cascade down a queue).
 */
function pushGive(k: KartState, dx: number, dz: number): number {
	const fx = sin(k.yaw);
	const fz = cos(k.yaw);
	const f = dx * fx + dz * fz;
	const g = speedsUp(k, f, fx, fz) ? PUSH_FORWARD_GIVE : 1;
	return (k.boost > 0 ? 0.5 : 1) * (1 - f * f + g * f * f);
}

/** Does a push with forward part f speed k up (rather than slow it)? */
function speedsUp(k: KartState, f: number, fx: number, fz: number): boolean {
	return f > 0 && k.vx * fx + k.vz * fz >= 0;
}

/**
 * Apply contact impulse (jx, jz) to k with the same anisotropy as pushGive.
 * A kart off the throttle is never shoved past PUSH_IDLE_MAX (or its own
 * speed, if faster): bumps nudge it, they don't drive it.
 */
function shove(k: KartState, jx: number, jz: number): void {
	const fx = sin(k.yaw);
	const fz = cos(k.yaw);
	const m = k.boost > 0 ? 0.5 : 1;
	let f = jx * fx + jz * fz;
	const sx = jx - f * fx;
	const sz = jz - f * fz;
	if (speedsUp(k, f, fx, fz)) f *= PUSH_FORWARD_GIVE;
	const sp0 = Math.sqrt(k.vx * k.vx + k.vz * k.vz);
	k.vx += (f * fx + sx) * m;
	k.vz += (f * fz + sz) * m;
	if (k.boost > 0 || (k.buttons & Button.Accel && k.stall === 0)) return;
	const lim = Math.max(sp0, PUSH_IDLE_MAX);
	const sp1 = Math.sqrt(k.vx * k.vx + k.vz * k.vz);
	if (sp1 > lim) {
		k.vx *= lim / sp1;
		k.vz *= lim / sp1;
	}
}

/** The frame of the road under k (the alley's while it is in the alley) into S. */
function roadFrame(k: KartState, track: Track): void {
	const al = k.branch !== 0 ? trackAlley(track) : null;
	if (al) sampleAlley(al, alleyU(al, k.s, track.length), S);
	else sampleTrack(track, k.s, S);
}

const aproj: AlleyProjection = { u: 0, lateral: 0, height: 0, beyond: false };

/**
 * Which road k is on, with its projection in `proj` (s always a main-track
 * arc length) and its frame in S. A kart moves onto the alley only once it
 * is past the main road's wall where the alley's road is (its mouth), and
 * back once it is past the alley's walls inside the main road (or past its
 * open end), so each road keeps its walls everywhere else.
 */
function roadUnder(k: KartState, track: Track, al: Alley): void {
	const L = track.length;
	if (k.branch === 0) {
		projectInto(track, k.x, k.y, k.z, k.s, proj);
		sampleTrack(track, proj.s, S);
		if (
			Math.abs(proj.lateral) <= S.width * 0.5 - KART_HALF_WIDTH ||
			proj.lateral * al.side <= 0 ||
			!inAlleySpan(al, proj.s, L, 2)
		)
			return;
		projectAlley(al, k.x, k.y, k.z, aproj);
		if (
			aproj.beyond ||
			Math.abs(aproj.lateral) > al.width * 0.5 - KART_HALF_WIDTH ||
			Math.abs(aproj.height) > 2.5
		)
			return;
		k.branch = 1;
	} else {
		projectAlley(al, k.x, k.y, k.z, aproj);
		if (
			aproj.beyond ||
			Math.abs(aproj.lateral) > al.width * 0.5 - KART_HALF_WIDTH
		) {
			projectInto(track, k.x, k.y, k.z, alleyS(al, aproj.u, L), proj);
			sampleTrack(track, proj.s, S);
			if (Math.abs(proj.lateral) <= S.width * 0.5 - KART_HALF_WIDTH) {
				k.branch = 0;
				return;
			}
		}
	}
	proj.s = alleyS(al, aproj.u, L);
	proj.lateral = aproj.lateral;
	proj.height = aproj.height;
	sampleAlley(al, aproj.u, S);
}

/** Track constraints: projection, walls, ground contact, up vector. */
function constrain(k: KartState, track: Track): void {
	const sBefore = k.s;
	const al = trackAlley(track);
	if (al) roadUnder(k, track, al);
	else {
		projectInto(track, k.x, k.y, k.z, k.s, proj);
		sampleTrack(track, proj.s, S);
	}
	k.s = proj.s;
	k.lateral = proj.lateral;

	const limit = S.width * 0.5 - KART_HALF_WIDTH;
	// Open edges (skyway, edges.ts): past the edge, or under the road, the
	// kart falls: no wall, no ground, little drift sideways; it is put back
	// on the road a few metres before where it went off (fallRespawn).
	const edges = openEdges(track);
	if (edges !== null) {
		const off = Math.abs(proj.lateral) - S.width * 0.5;
		if (off > 0 || proj.height < -FALL_UNDER) {
			// Progress stays where it went off: a fall never moves you on.
			k.s = sBefore;
			k.air++;
			k.vx *= FALL_DRAG;
			k.vz *= FALL_DRAG;
			if (proj.height < -FALL_DEPTH || k.air > FALL_TICKS)
				fallRespawn(k, track);
			return;
		}
	}
	const railed =
		edges === null ||
		!edgeOpen(edges, track, proj.s, proj.lateral > 0 ? 1 : -1);
	if (railed && (proj.lateral > limit || proj.lateral < -limit)) {
		const side = proj.lateral > 0 ? 1 : -1;
		const pen = proj.lateral - side * limit;
		k.x -= S.rx * pen;
		k.y -= S.ry * pen;
		k.z -= S.rz * pen;
		k.lateral = side * limit;
		const vr = k.vx * S.rx + k.vy * S.ry + k.vz * S.rz;
		if (vr * side > 0) {
			const impact = vr * side;
			const spd = Math.sqrt(k.vx * k.vx + k.vy * k.vy + k.vz * k.vz);
			const kk = vr * (1 + WALL_BOUNCE);
			k.vx -= S.rx * kk;
			k.vy -= S.ry * kk;
			k.vz -= S.rz * kk;
			const scrub = Math.min(0.4, (WALL_SCRUB * impact) / Math.max(spd, 1));
			k.vx *= 1 - scrub;
			k.vy *= 1 - scrub;
			k.vz *= 1 - scrub;
			if (impact > 1 && impact > k.bump) k.bump = impact;
			if (impact > DRIFT_CANCEL_IMPACT && k.drift !== 0) cancelDrift(k);
			// Nudge the nose along the wall so the kart doesn't keep grinding into it.
			const hx = sin(k.yaw);
			const hz = cos(k.yaw);
			if ((hx * S.rx + hz * S.rz) * side > 0) {
				const dir = hx * S.tx + hz * S.tz >= 0 ? 1 : -1;
				const want = atan2(S.tx * dir, S.tz * dir);
				const f = Math.min(0.6, 0.12 + impact * 0.04);
				k.yaw = wrapAngle(k.yaw + wrapAngle(want - k.yaw) * f);
			}
		}
	}

	const h = proj.height;
	if (h <= 0) {
		k.x -= S.nx * h;
		k.y -= S.ny * h;
		k.z -= S.nz * h;
		const vn = k.vx * S.nx + k.vy * S.ny + k.vz * S.nz;
		if (vn < 0) {
			if (k.air > 20 && -vn > 3 && -vn * 0.5 > k.bump) k.bump = -vn * 0.5;
			k.vx -= S.nx * vn;
			k.vy -= S.ny * vn;
			k.vz -= S.nz * vn;
		}
		if (k.trick !== 0) landTrick(k);
		k.air = 0;
	} else {
		k.air++;
		stepTrick(k);
	}

	const t = k.air === 0 ? 0.3 : 0.04;
	let ux = k.upX + (S.nx - k.upX) * t;
	let uy = k.upY + (S.ny - k.upY) * t;
	let uz = k.upZ + (S.nz - k.upZ) * t;
	const ul = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
	ux /= ul;
	uy /= ul;
	uz /= ul;
	k.upX = ux;
	k.upY = uy;
	k.upZ = uz;
}

/** Gates in order; crossing gates[0] counts a lap. Reversing over a gate un-passes it. */
function advanceRace(
	k: KartState,
	track: Track,
	world: World,
	s0: number,
): void {
	const L = track.length;
	const gates = track.gates;
	const g = gates.length;
	let ds = k.s - s0;
	if (ds > L / 2) ds -= L;
	else if (ds < -L / 2) ds += L;
	if (ds > 0) {
		const G = gates[k.nextGate] as number;
		const d = mod(G - s0, L);
		if (d > 0 && d <= ds) {
			if (k.nextGate === 0) {
				k.lap++;
				k.lapTick = world.tick;
			}
			k.gateTick = world.tick;
			k.nextGate = (k.nextGate + 1) % g;
		}
	} else if (ds < 0) {
		const prev = (k.nextGate + g - 1) % g;
		const G = gates[prev] as number;
		const d = mod(s0 - G, L);
		if (d < -ds) {
			k.nextGate = prev;
			if (prev === 0) k.lap--;
		}
	}
	k.progress = k.lap * L + k.s;
	if (k.lap >= world.laps) {
		k.finishTick = world.tick;
		k.progress = world.laps * L + k.s;
	}
}

/**
 * Auto-respawn after 3 s of driving (throttle or reverse held) without making
 * headway (stuck, or going the wrong way), or when airborne too long. A kart
 * left without input is never moved (Reset is always there).
 */
function watchdog(k: KartState, track: Track): void {
	roadFrame(k, track);
	const fwd = k.vx * S.tx + k.vy * S.ty + k.vz * S.tz;
	const driving = (k.buttons & (Button.Accel | Button.Brake)) !== 0;
	if (driving && fwd < STUCK_SPEED) k.stuck++;
	else k.stuck = 0;
	if (k.stuck > STUCK_TICKS || k.air > AIR_RESPAWN_TICKS)
		respawn(k, track, (k.buttons & Button.Drift) !== 0);
}

/**
 * Back on the road after a fall: FALL_BACK m before where it went off
 * (k.s is held there while falling).
 */
function fallRespawn(k: KartState, track: Track): void {
	k.s = mod(k.s - FALL_BACK, track.length);
	respawn(k, track, (k.buttons & Button.Drift) !== 0);
}

/**
 * Place the kart on the centreline at its current s, facing forward, stopped,
 * ghosted briefly (in the alley: on the alley's centreline, where it was).
 */
function respawn(k: KartState, track: Track, driftHeld: boolean): void {
	roadFrame(k, track);
	k.x = S.x;
	k.y = S.y;
	k.z = S.z;
	k.yaw = atan2(S.tx, S.tz);
	k.vx = 0;
	k.vy = 0;
	k.vz = 0;
	k.upX = S.nx;
	k.upY = S.ny;
	k.upZ = S.nz;
	k.lateral = 0;
	k.steer = 0;
	k.drift = 0;
	k.driftLevel = 0;
	k.driftCharge = 0;
	k.driftArm = 0;
	k.driftLock = driftHeld ? 1 : 0;
	k.driftGap = 0;
	k.driftTurn = 0;
	k.stall = 0;
	k.boost = 0;
	k.air = 0;
	k.stuck = 0;
	k.hit = 0;
	k.slip = 0;
	k.trick = 0;
	k.grace = GRACE_TICKS;
}

function compareKarts(a: KartState, b: KartState): number {
	const fa = a.finishTick >= 0;
	const fb = b.finishTick >= 0;
	if (fa && fb)
		return (
			a.finishTick - b.finishTick || b.progress - a.progress || a.id - b.id
		);
	if (fa) return -1;
	if (fb) return 1;
	return b.progress - a.progress || a.id - b.id;
}

function updatePlaces(world: World): void {
	const karts = world.karts;
	order.length = karts.length;
	for (let i = 0; i < karts.length; i++) order[i] = i;
	order.sort((i, j) =>
		compareKarts(karts[i] as KartState, karts[j] as KartState),
	);
	for (let r = 0; r < order.length; r++)
		(karts[order[r] as number] as KartState).place = r + 1;
}

/* ------------------------------------------------------------------------ */
/* Snapshots                                                                 */

/** Mechanic kart fields: encoded only when a rule toggle is on. */
const RULE_FIELDS = Object.keys(MECHANIC_KART_FIELDS) as (keyof KartState)[];
/** Every other numeric KartState field, in encoding order. */
const KART_FIELDS = (Object.keys(newKart(0)) as (keyof KartState)[]).filter(
	(f) => !RULE_FIELDS.includes(f),
);
/**
 * True when `a` and `b` agree on every field a snapshot of a world with
 * `rules` carries (the mechanic fields only travel with a rule on; without
 * one they are per-tick scratch nothing reads).
 */
export function sameSnapshotKart(
	a: KartState,
	b: KartState,
	rules: RaceRules,
): boolean {
	const x = a as unknown as Record<string, number>;
	const y = b as unknown as Record<string, number>;
	for (const f of KART_FIELDS) if (x[f] !== y[f]) return false;
	if (ruleFlags(rules))
		for (const f of RULE_FIELDS) if (x[f] !== y[f]) return false;
	return true;
}
const PHASES = ["countdown", "racing", "finished"] as const;
/** u8 version, phase, laps, kartCount; f64 tick, phaseTick; u8 speedClass, time, flags. */
const HEADER_BYTES = 4 + 8 + 8 + 3;
/**
 * v7: per-kart slip (oil) and trick (signed air-spin ticks).
 * v8: race rules in the header, mechanic kart fields and spark timers.
 * v9: per-kart branch (main road or the city alley).
 */
const ENCODE_VERSION = 9;
/** Phase byte flag: items are on. */
const ITEMS_FLAG = 0x80;
/** Encoded live item: u8 slot, kind, owner, bounces; u16 age; f64 s, lat, vs, vl. */
const THING_BYTES = 4 + 2 + 4 * 8;

export function cloneWorld(world: World): World {
	const karts: KartState[] = new Array(world.karts.length);
	for (let i = 0; i < world.karts.length; i++)
		karts[i] = { ...(world.karts[i] as KartState) };
	const things: ItemThing[] = new Array(world.things.length);
	for (let i = 0; i < world.things.length; i++)
		things[i] = { ...(world.things[i] as ItemThing) };
	return {
		tick: world.tick,
		phase: world.phase,
		phaseTick: world.phaseTick,
		laps: world.laps,
		karts,
		items: world.items,
		pods: world.pods.slice(),
		things,
		rules: { ...world.rules },
		sparks: world.sparks.slice(),
	};
}

/**
 * Exact binary snapshot: a small header, every kart field as Float64, then
 * (items on) the pod timers and the live items (free slots are skipped),
 * then (sparks on) the spark timers.
 * Layout: u8 version, u8 phase (| ITEMS_FLAG), u8 laps, u8 kartCount,
 * f64 tick, f64 phaseTick, u8 speedClass, u8 time, u8 rule flags,
 * karts... (the mechanic fields too if any rule flag is set), u8 podCount,
 * u16 pods..., u8 thingCount, things..., u8 sparkCount, u16 sparks...
 */
export function encodeWorld(world: World): Uint8Array {
	const n = world.karts.length;
	let live = 0;
	for (const t of world.things) if (t.kind !== 0) live++;
	const itemBytes = world.items
		? 1 + world.pods.length * 2 + 1 + live * THING_BYTES
		: 0;
	const flags = ruleFlags(world.rules);
	const fields = flags
		? KART_FIELDS.length + RULE_FIELDS.length
		: KART_FIELDS.length;
	const sparkBytes = world.rules.sparks ? 1 + world.sparks.length * 2 : 0;
	const bytes = new Uint8Array(
		HEADER_BYTES + n * fields * 8 + itemBytes + sparkBytes,
	);
	const dv = new DataView(bytes.buffer);
	dv.setUint8(0, ENCODE_VERSION);
	dv.setUint8(1, PHASES.indexOf(world.phase) | (world.items ? ITEMS_FLAG : 0));
	dv.setUint8(2, world.laps);
	dv.setUint8(3, n);
	dv.setFloat64(4, world.tick, true);
	dv.setFloat64(12, world.phaseTick, true);
	dv.setUint8(20, world.rules.speedClass);
	dv.setUint8(21, world.rules.time);
	dv.setUint8(22, flags);
	let o = HEADER_BYTES;
	for (let i = 0; i < n; i++) {
		const k = world.karts[i] as unknown as Record<string, number>;
		for (let f = 0; f < KART_FIELDS.length; f++) {
			dv.setFloat64(o, k[KART_FIELDS[f] as string] as number, true);
			o += 8;
		}
		if (!flags) continue;
		for (let f = 0; f < RULE_FIELDS.length; f++) {
			dv.setFloat64(o, k[RULE_FIELDS[f] as string] as number, true);
			o += 8;
		}
	}
	if (world.items) o = encodeItems(world, dv, o, live);
	if (world.rules.sparks) {
		dv.setUint8(o++, world.sparks.length);
		for (const t of world.sparks) {
			dv.setUint16(o, t, true);
			o += 2;
		}
	}
	return bytes;
}

function encodeItems(
	world: World,
	dv: DataView,
	start: number,
	live: number,
): number {
	let o = start;
	dv.setUint8(o++, world.pods.length);
	for (const p of world.pods) {
		dv.setUint16(o, p, true);
		o += 2;
	}
	dv.setUint8(o++, live);
	for (let i = 0; i < world.things.length; i++) {
		const t = world.things[i] as ItemThing;
		if (t.kind === 0) continue;
		dv.setUint8(o, i);
		dv.setUint8(o + 1, t.kind);
		dv.setUint8(o + 2, t.owner);
		dv.setUint8(o + 3, t.bounces);
		dv.setUint16(o + 4, t.age, true);
		dv.setFloat64(o + 6, t.s, true);
		dv.setFloat64(o + 14, t.lat, true);
		dv.setFloat64(o + 22, t.vs, true);
		dv.setFloat64(o + 30, t.vl, true);
		o += THING_BYTES;
	}
	return o;
}

/** Throws on a snapshot that encodeWorld could not have made. */
export function decodeWorld(bytes: Uint8Array): World {
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const need = (end: number) => {
		if (end > bytes.byteLength) throw new Error("world snapshot truncated");
	};
	need(HEADER_BYTES);
	if (dv.getUint8(0) !== ENCODE_VERSION)
		throw new Error("world snapshot version mismatch");
	const pb = dv.getUint8(1);
	const phase = PHASES[pb & ~ITEMS_FLAG] ?? "racing";
	const items = (pb & ITEMS_FLAG) !== 0;
	const laps = dv.getUint8(2);
	if (laps < 1) throw new Error("world snapshot bad laps");
	const n = dv.getUint8(3);
	const flags = dv.getUint8(22);
	const rules = rulesFromBytes(dv.getUint8(20), dv.getUint8(21), flags);
	const fields = flags
		? KART_FIELDS.length + RULE_FIELDS.length
		: KART_FIELDS.length;
	const karts: KartState[] = [];
	let o = HEADER_BYTES;
	need(o + n * fields * 8 + (items ? 2 : 0));
	for (let i = 0; i < n; i++) {
		const k = newKart(i);
		const r = k as unknown as Record<string, number>;
		for (let f = 0; f < KART_FIELDS.length; f++) {
			r[KART_FIELDS[f] as string] = dv.getFloat64(o, true);
			o += 8;
		}
		if (flags)
			for (let f = 0; f < RULE_FIELDS.length; f++) {
				r[RULE_FIELDS[f] as string] = dv.getFloat64(o, true);
				o += 8;
			}
		karts.push(k);
	}
	const pods: number[] = [];
	const things: ItemThing[] = [];
	if (items) {
		const pc = dv.getUint8(o++);
		need(o + pc * 2 + 1);
		for (let i = 0; i < pc; i++) {
			pods.push(dv.getUint16(o, true));
			o += 2;
		}
		const slots = thingSlots(rules.power);
		for (let i = 0; i < slots; i++) things.push(emptyThing());
		const live = dv.getUint8(o++);
		need(o + live * THING_BYTES);
		for (let i = 0; i < live; i++) {
			const t = things[dv.getUint8(o)];
			if (t?.kind !== 0) throw new Error("world snapshot bad item slot");
			t.kind = dv.getUint8(o + 1);
			t.owner = dv.getUint8(o + 2);
			t.bounces = dv.getUint8(o + 3);
			t.age = dv.getUint16(o + 4, true);
			t.s = dv.getFloat64(o + 6, true);
			t.lat = dv.getFloat64(o + 14, true);
			t.vs = dv.getFloat64(o + 22, true);
			t.vl = dv.getFloat64(o + 30, true);
			o += THING_BYTES;
		}
	}
	const sparks: number[] = [];
	if (rules.sparks) {
		need(o + 1);
		const sc = dv.getUint8(o++);
		need(o + sc * 2);
		for (let i = 0; i < sc; i++) {
			sparks.push(dv.getUint16(o, true));
			o += 2;
		}
	}
	return {
		tick: dv.getFloat64(4, true),
		phase,
		phaseTick: dv.getFloat64(12, true),
		laps,
		karts,
		items,
		pods,
		things,
		rules,
		sparks,
	};
}
