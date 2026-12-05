import { expect, test } from "bun:test";
import {
	FrameGovernor,
	type GovernorAction,
	pickTier,
} from "../src/client/quality.ts";

const phone = { mobile: true, cores: 8, memory: 8, webgpu: true };

test("auto tier: desktop high, phones medium only when clearly strong", () => {
	expect(pickTier({ ...phone, mobile: false, software: false })).toBe("high");
	expect(pickTier({ ...phone, mobile: false, software: true })).toBe("low");
	expect(pickTier({ ...phone, software: false })).toBe("medium");
	// Safari reports no memory: cores and WebGPU decide.
	expect(pickTier({ ...phone, memory: 0, software: false })).toBe("medium");
	expect(pickTier({ ...phone, memory: 4, software: false })).toBe("low");
	expect(pickTier({ ...phone, webgpu: false, software: false })).toBe("low");
});

/**
 * Feeds `seconds` of frames, each as long as `fps` (a rate, or a function of
 * the governor's current scale) says; returns the actions in order.
 */
function run(
	g: FrameGovernor,
	fps: number | ((scale: number) => number),
	seconds: number,
): GovernorAction[] {
	const out: GovernorAction[] = [];
	for (let t = 0; t < seconds * 1000; ) {
		const ms = 1000 / (typeof fps === "number" ? fps : fps(g.scale));
		t += ms;
		const a = g.frame(ms);
		if (a) out.push(a);
	}
	return out;
}

test("governor: fill-rate bound frames trade resolution, then recover", () => {
	const g = new FrameGovernor();
	// Frame rate goes with the pixel count, capped by a 60 Hz display.
	const gpu = (load: number) => (s: number) => Math.min(60, load / (s * s));
	run(g, gpu(30), 6);
	expect(g.scale).toBeCloseTo(0.7);
	// Load drops (a quieter part of the track): back to full resolution.
	run(g, gpu(70), 30);
	expect(g.scale).toBe(1);
});

test("governor: a cut that buys nothing is undone, then a lower tier", () => {
	const g = new FrameGovernor();
	// Capped at 30 fps whatever the resolution (e.g. iOS Low Power Mode).
	const acts = run(g, 30, 6.1);
	expect(g.scale).toBe(1);
	expect(acts).toContain("downgrade");
});

test("governor: a 50 / 48 Hz display is not slow, judder at that rate is", () => {
	// Vsync-locked: every refresh gets its frame (49.9 fps reads under 50).
	for (const hz of [49.9, 48]) {
		const g = new FrameGovernor();
		expect(run(g, hz, 20)).toEqual([]);
		expect(g.scale).toBe(1);
	}
	// ~48 fps on a 60 Hz display: a refresh missed every few frames.
	const g = new FrameGovernor();
	let i = 0;
	const judder = () => (i++ % 4 === 0 ? 30 : 60);
	expect(run(g, judder, 1.5)).toEqual(["scale"]);
	expect(g.scale).toBeLessThan(1);
});

test("governor: rAF timestamp jitter on a 50 / 48 Hz display is not slow", () => {
	// Seeded PRNG (LCG) for a deterministic ~N(0, 0.5 ms) timestamp error.
	let seed = 12345;
	const rnd = () => {
		seed = (seed * 1103515245 + 12345) >>> 0;
		return seed / 2 ** 32;
	};
	const noise = () => {
		let u = 0;
		for (let i = 0; i < 12; i++) u += rnd();
		return (u - 6) * 0.5;
	};
	for (const hz of [50, 48]) {
		const g = new FrameGovernor();
		let prev = 0;
		for (let i = 0; i < hz * 120; i++) {
			// Each delta is the refresh plus this stamp's error minus the last's.
			const err = noise();
			expect(g.frame(1000 / hz + err - prev)).toBeNull();
			prev = err;
		}
	}
});

test("governor: a steady 48 fps on a 144 Hz display is slow", () => {
	const g = new FrameGovernor();
	// Held frames (a world rebuild) come once per refresh: 144 Hz.
	for (let i = 0; i < 288; i++) g.idle(1000 / 144);
	// Every frame then takes three refreshes.
	expect(run(g, 48, 1.1)).toEqual(["scale"]);
});

test("governor: ignores a throttled background tab", () => {
	const g = new FrameGovernor();
	expect(run(g, 2, 20)).toEqual([]);
	expect(g.scale).toBe(1);
});

test("governor: counts headroom only while smooth at full resolution", () => {
	const g = new FrameGovernor();
	run(g, 165, 5);
	expect(g.steady).toBeGreaterThanOrEqual(4);
	run(g, 30, 1.2);
	expect(g.steady).toBe(0);
	// Resolution was cut: smooth again, but not headroom until it's back to 1.
	expect(g.scale).toBeLessThan(1);
	run(g, 165, 2);
	expect(g.steady).toBe(0);
});
