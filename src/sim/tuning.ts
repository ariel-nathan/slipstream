/** Kart handling numbers, shared by the physics (world.ts) and the bots (bot.ts). */
import { TICK_RATE } from "./constants.ts";

/** Engine top speed, m/s. */
export const VMAX = 30;
/** Engine acceleration at standstill (falls linearly to 0 at top speed): 0 -> 95% in ~3 s. */
export const ACCEL = 30;
/** Boost raises the top speed by this factor and adds acceleration. */
export const BOOST_MULT = 1.35;
export const BOOST_ACCEL = 16;
export const BRAKE = 34;
export const REVERSE_ACCEL = 12;
export const REVERSE_MAX = 9;
/** Rolling resistance + quadratic drag when coasting. */
export const COAST = 3.5;
export const DRAG2 = 0.004;

/** Smallest turning radius at walking pace, m. */
export const TURN_RADIUS_MIN = 3.4;
/** Absolute yaw-rate cap, rad/s. */
export const YAW_CAP = 2.5;
/** Lateral grip (m/s^2) at low speed; it drops by GRIP_DROP at top speed (slight understeer). */
export const GRIP_LAT = 27;
export const GRIP_DROP = 5;

/** How fast velocity re-aligns with the heading, 1/s. */
export const GRIP = 14;
export const DRIFT_GRIP = 2.8;
/** Drift yaw rate = dir * (BASE + MOD * m), m in [-1, 1] (+1 = steering into the drift). */
export const DRIFT_BASE = 1.2;
export const DRIFT_MOD = 0.6;
export const DRIFT_MIN_SPEED = 10;
/** Seconds of drifting (at neutral steer) to charge each boost tier. */
export const DRIFT_TIERS = [0.6, 1.3, 2.2] as const;
/** Boost ticks granted on release, by tier 0..3. */
export const DRIFT_BOOST_TICKS = [
	0,
	Math.round(0.5 * TICK_RATE),
	Math.round(1.0 * TICK_RATE),
	Math.round(1.6 * TICK_RATE),
] as const;

/**
 * Max yaw rate (rad/s) while gripping at forward speed v: limited by the
 * steering geometry at low speed and by lateral grip at high speed.
 */
export function maxYawRate(v: number): number {
	const a = v < 0 ? -v : v;
	if (a < 1e-3) return 0;
	const q = a / VMAX;
	const grip = GRIP_LAT - GRIP_DROP * q * q;
	return Math.min(a / TURN_RADIUS_MIN, YAW_CAP, grip / a);
}

/* ---- Input forgiveness (all in ticks at TICK_RATE). ---- */

/**
 * Crest coyote: a kart airborne for at most this many ticks still counts as
 * grounded for grip and engine, so tiny crests don't eat inputs. (Steering
 * and drift starts already work for CONTROL_AIR ticks; a buffered Drift press
 * waits out longer flights. The hop alone needs real contact: hopping off a
 * crest only lengthened the flight.)
 */
export const COYOTE_AIR_TICKS = 3;
/**
 * After a Drift press, steering starts the drift within this many ticks. The
 * window only runs while a drift could start (steerable and above
 * DRIFT_MIN_SPEED), so a press in the air or below drift speed is buffered.
 */
export const DRIFT_ARM_TICKS = 30;
/** A buffered press always gets at least this many ready ticks after landing / reaching drift speed. */
export const DRIFT_BUFFER_TICKS = 10;
/** Releasing Drift for at most this many ticks and re-pressing keeps the drift (chatter); the boost lands this much later. */
export const DRIFT_RELEASE_COYOTE_TICKS = 2;
/** Holding Brake for at most this many ticks doesn't cancel a drift. */
export const DRIFT_BRAKE_TAP_TICKS = 3;
/** Wall impact speed (m/s, into the wall) that cancels a drift; scrapes below it don't. */
export const DRIFT_CANCEL_IMPACT = 7;

/**
 * Start boost: ticks Accel has been held when the light turns green (the GO
 * tick counts as 1). Held 1..START_GOOD_MAX gets a boost, the best one inside
 * [START_PERFECT_MIN, START_PERFECT_MAX]; held longer than START_STALL_AFTER
 * (jumped the gun) stalls the engine briefly.
 */
export const START_PERFECT_MIN = Math.round(0.15 * TICK_RATE);
export const START_PERFECT_MAX = Math.round(0.45 * TICK_RATE);
export const START_GOOD_MAX = Math.round(0.6 * TICK_RATE);
export const START_STALL_AFTER = Math.round(1.0 * TICK_RATE);
export const START_PERFECT_BOOST_TICKS = Math.round(1.0 * TICK_RATE);
export const START_GOOD_BOOST_TICKS = Math.round(0.5 * TICK_RATE);
export const START_STALL_TICKS = Math.round(0.4 * TICK_RATE);

/** Start result for a hold of `held` ticks at GO: 2 perfect, 1 good, 0 nothing, -1 stall. */
export function startTier(held: number): -1 | 0 | 1 | 2 {
	if (held <= 0) return 0;
	if (held > START_STALL_AFTER) return -1;
	if (held > START_GOOD_MAX) return 0;
	return held >= START_PERFECT_MIN && held <= START_PERFECT_MAX ? 2 : 1;
}
