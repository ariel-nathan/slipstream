/**
 * Speed classes (rules.speedClass): Breeze, Gale (today's game), Storm,
 * Tempest. A class scales three things:
 *
 * - speed: engine top speed (and so boosted top speed);
 * - accel: engine acceleration and brakes (so 0 -> top takes about as long);
 * - handling: yaw rates and grip. The kart turns as it would at speed/v in
 *   Gale, times `handling`: arcs (grip and drift) get v/handling times wider.
 *   Breeze turns a bit tighter, Tempest about 12% wider: you brake and drift
 *   earlier, like the genre's fastest class.
 *
 * Gale is all 1s; multiplying by exactly 1 keeps every float bit-identical,
 * so the default class drives exactly as before classes existed.
 */
import { DRIFT_FULL_SPEED, driftYawRate, maxYawRate, VMAX } from "../tuning.ts";

export interface ClassTuning {
	speed: number;
	accel: number;
	handling: number;
}

export const SPEED_CLASSES: readonly ClassTuning[] = [
	{ speed: 0.82, accel: 0.85, handling: 0.88 },
	{ speed: 1, accel: 1, handling: 1 },
	{ speed: 1.15, accel: 1.12, handling: 1.08 },
	{ speed: 1.3, accel: 1.25, handling: 1.16 },
];

export function classTuning(speedClass: number): ClassTuning {
	return SPEED_CLASSES[speedClass] ?? (SPEED_CLASSES[1] as ClassTuning);
}

/** Max grip yaw rate (rad/s) at forward speed v in class c. */
export function classYawRate(c: ClassTuning, v: number): number {
	return c.handling * maxYawRate(v / c.speed);
}

/** Drift yaw rate for arc m at forward speed v in class c. */
export function classDriftRate(c: ClassTuning, m: number, v: number): number {
	return c.handling * driftYawRate(m, v / c.speed);
}

/** The drift-rate ramp (0..1) at forward speed v in class c (see driftYawRate). */
export function classDriftRamp(c: ClassTuning, v: number): number {
	return Math.min(1, v / c.speed / DRIFT_FULL_SPEED);
}

/**
 * A bot's target speed in class c from its Gale plan `base`: straights go
 * to the class top speed; grip-limited corners scale by sqrt(speed *
 * handling), drift corners (fixed yaw rate) by handling.
 */
export function classPlanSpeed(
	c: ClassTuning,
	base: number,
	drift: boolean,
): number {
	const top = VMAX * c.speed + 2;
	if (base >= VMAX + 2) return top;
	const v = drift ? base * c.handling : base * Math.sqrt(c.speed * c.handling);
	return Math.min(v, top);
}
