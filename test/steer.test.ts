import { expect, test } from "bun:test";
import { keyboardCap, smoothSteer } from "../src/client/input/steer.ts";

const DT = 1 / 60;

/** Hold one key for `frames` at 60 fps from `v`; returns the final steer. */
function hold(dir: number, frames: number, cap = 1, v = 0): number {
	for (let i = 0; i < frames; i++) v = smoothSteer(v, dir, DT, cap);
	return v;
}

test("smooth keyboard steering: small taps, high-speed limit, none in a drift", () => {
	// A 50 ms tap is a small correction, not a third of full lock.
	const tap = hold(1, 3);
	expect(tap).toBeGreaterThanOrEqual(0.25);
	expect(tap).toBeLessThanOrEqual(0.31);
	// Full lock in about 0.23 s at low speed.
	expect(hold(1, 12)).toBeLessThan(1);
	expect(hold(1, 15)).toBe(1);

	// Top speed: a held key settles at 0.65, still enough to start a drift.
	const top = keyboardCap(1, false);
	expect(hold(-1, 60, top)).toBeCloseTo(-0.65, 5);
	expect(top).toBeGreaterThan(0.3);
	// Drifting lifts the cap so the arc can tighten fully.
	expect(hold(-1, 30, keyboardCap(1, true), -0.65)).toBe(-1);

	// The other key from full lock: back past centre within 0.1 s, then turning.
	expect(hold(1, 7, 1, -1)).toBeGreaterThan(0);
});
