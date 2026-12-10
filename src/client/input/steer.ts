/**
 * Steering curves for digital keys and the mouse. Pure functions (no DOM),
 * client-side only: the sim just sees the resulting steer value.
 *
 * Smooth keyboard steering (Settings → Controls → Keyboard steering): a
 * two-stage turn-in, quick to half lock and slower to full, so a tap is a
 * small correction and a hold still reaches full lock in about 0.23 s. At
 * speed the most a key can steer drops to 0.65, except while drifting, where
 * steer only shapes the arc and inward must reach 1 for the tightest line.
 */
import { DRIFT_MIN_SPEED, VMAX } from "../../sim/tuning.ts";

/** Move v toward target by at most rate * dt. */
export function approach(
	v: number,
	target: number,
	rate: number,
	dt: number,
): number {
	const d = target - v;
	const step = rate * dt;
	return Math.abs(d) <= step ? target : v + Math.sign(d) * step;
}

/** Turn-in rates, 1/s: 0 → KNEE at RISE_FAST, then KNEE → 1 at RISE_SLOW. */
const RISE_FAST = 6;
const RISE_SLOW = 3.5;
const KNEE = 0.5;
/** Release, and reversal until past centre, 1/s. */
const RETURN = 10;
/** Keyboard steer limit at top speed; full lock up to drift speed. */
const CAP_TOP = 0.65;
const CAP_FROM = DRIFT_MIN_SPEED / VMAX;
/** Mouse response: gentle near centre, full lock at the end of travel. */
const MOUSE_EXP = 1.3;

/** Most a key may steer at `speedFrac` (forward speed / VMAX). */
export function keyboardCap(speedFrac: number, drifting: boolean): number {
	if (drifting) return 1;
	const t = Math.min(1, Math.max(0, (speedFrac - CAP_FROM) / (1 - CAP_FROM)));
	return 1 - (1 - CAP_TOP) * t;
}

/** Advance smooth digital steer `v` toward key direction `dir` (-1, 0, 1) by `dt` s. */
export function smoothSteer(
	v: number,
	dir: number,
	dt: number,
	cap = 1,
): number {
	const d = Math.sign(dir);
	// Back toward centre: release, the other key, or a lower cap.
	if (v !== 0 && (d === 0 || Math.sign(v) !== d || Math.abs(v) > cap)) {
		const stop = d === Math.sign(v) ? d * cap : 0;
		const dist = Math.abs(v - stop);
		const step = RETURN * dt;
		if (step < dist) return v - Math.sign(v) * step;
		if (stop !== 0 || d === 0) return stop;
		// Past centre: the rest of the frame turns in the new way.
		dt -= dist / RETURN;
		v = 0;
	}
	if (d === 0) return 0;
	let a = Math.abs(v);
	if (a < KNEE) {
		const toKnee = (KNEE - a) / RISE_FAST;
		if (dt <= toKnee) return d * Math.min(cap, a + RISE_FAST * dt);
		a = KNEE;
		dt -= toKnee;
	}
	return d * Math.min(cap, a + RISE_SLOW * dt);
}

/** Mouse wheel position v (-1..1) to steer. */
export function mouseCurve(v: number): number {
	return Math.sign(v) * Math.abs(v) ** MOUSE_EXP;
}
